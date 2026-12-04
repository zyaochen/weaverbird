import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { runMigrations, type MigrationResult } from './migration-runner.js';
import { SCHEMA_SQL } from './schema.js';
import { sleepSync } from './sleep-sync.js';
import { toChatTopicKey } from '../feishu/topic-key.js';

export type ThreadBinding = {
  userOpenId: string;
  threadId: string;
  agentId: string;
  cwd: string | null;
  /** /mode override of the claude consent level; absent = the bot's configured level. */
  consentLevel?: string;
  /** Name of the current session, set by /new <name> or /switch. */
  sessionName?: string;
  /** /model override; absent = the configured model. */
  model?: string;
  /** /effort override (claude); absent = claude's default. */
  effort?: string;
  /** The git worktree /worktree new made for this thread; absent = none. */
  worktree?: ThreadWorktree;
  /** The next claude run forks the session: 'tip', or the message id to cut after (/fork, /rewind). */
  forkAt?: string;
  /** /idlecompact: compact the session after this many idle minutes; absent = off. */
  idleCompactMinutes?: number;
};

export type ThreadWorktree = {
  path: string;
  branch: string;
  /** The thread's cwd before /worktree new; /worktree remove goes back to it. */
  originCwd: string;
};

export type SavedSession = {
  name: string;
  agentId: string;
  continuationToken: string;
  cwd: string | null;
  savedAt: number;
};

/** Saved sessions kept per thread; the oldest go first. */
export const SAVED_SESSION_LIMIT = 20;

export type ScheduledTaskStatus = 'started' | 'skipped_busy' | 'skipped_condition' | 'failed' | 'disabled_not_allowed';

/** The schedule column of a one-shot task (`/cron once`); its time is in runAt. */
export const ONCE_SCHEDULE = '@once';

export type ScheduledTask = {
  id: number;
  ownerOpenId: string;
  chatId: string;
  chatType: string | null;
  schedule: string;
  prompt: string;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  lastStatus: ScheduledTaskStatus | null;
  /** One-shot task: fires once at or after this time (epoch ms); null for a cron task. */
  runAt: number | null;
  /** `--if`: shell command run before each fire; the fire is skipped unless it exits 0. */
  condition: string | null;
};

/** A one-shot task that has had its one fire (run, or skipped by its condition). */
export function isFinishedOnce(task: Pick<ScheduledTask, 'runAt' | 'lastFiredAt'>): boolean {
  return task.runAt !== null && task.lastFiredAt !== null;
}

/** The binding scope (thread id) a scheduled task runs in. */
export function scheduledTaskThreadId(id: number): string {
  return `cron:${id}`;
}

type ScheduledTaskRow = {
  id: number;
  owner_open_id: string;
  chat_id: string;
  chat_type: string | null;
  schedule: string;
  prompt: string;
  enabled: number;
  created_at: number;
  last_fired_at: number | null;
  last_status: string | null;
  run_at: number | null;
  condition: string | null;
};

const SCHEDULED_TASK_COLUMNS = 'id, owner_open_id, chat_id, chat_type, schedule, prompt, enabled, created_at, last_fired_at, last_status, run_at, condition';

function toScheduledTask(row: ScheduledTaskRow): ScheduledTask {
  return {
    id: row.id,
    ownerOpenId: row.owner_open_id,
    chatId: row.chat_id,
    chatType: row.chat_type,
    schedule: row.schedule,
    prompt: row.prompt,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastFiredAt: row.last_fired_at,
    lastStatus: row.last_status as ScheduledTaskStatus | null,
    runAt: row.run_at,
    condition: row.condition,
  };
}

/**
 * `ownerOpenId`'s tasks, read without opening the store for writing: `wb-bot cron list` runs in
 * the agent's process while the bot holds the database.
 */
export function readScheduledTasks(dbPath: string, botId: string, ownerOpenId: string): ScheduledTask[] {
  const db = new (BetterSqlite3 as unknown as { new (path: string, options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number }): InstanceType<typeof BetterSqlite3> })(
    dbPath, { readonly: true, fileMustExist: true, timeout: 5000 },
  );
  try {
    const rows = db.prepare(`SELECT ${SCHEDULED_TASK_COLUMNS} FROM scheduled_task WHERE bot_id = ? AND owner_open_id = ? ORDER BY id`).all(botId, ownerOpenId);
    return (rows as ScheduledTaskRow[]).map(toScheduledTask);
  } finally {
    db.close();
  }
}

export type CwdAlias = {
  name: string;
  path: string;
};

export type InflightCard = {
  userOpenId: string;
  threadId: string;
  sourceMessageId: string;
  replyMessageId: string;
  agentId: string;
  runId?: string | null;
};

export type CardEntity = {
  cardId: string;
  /** 最近一次已占用的 sequence; 下一次更新必须用更大的值. */
  sequence: number;
  streaming: boolean;
};

type ThreadBindingRow = {
  user_open_id: string;
  thread_id: string;
  agent_id: string;
  cwd: string | null;
  consent_level: string | null;
  model: string | null;
  effort: string | null;
  session_name: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_origin: string | null;
  fork_at: string | null;
  idle_compact_minutes: number | null;
};

type InflightCardRow = Record<string, unknown>;

const ALIAS_CHAIN_LIMIT = 8;

export class BindingStore {
  private readonly db: InstanceType<typeof BetterSqlite3>;
  private readonly readOnly: boolean;
  readonly migrationResult: MigrationResult;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new (BetterSqlite3 as unknown as { new (path: string, options?: { timeout?: number }): InstanceType<typeof BetterSqlite3> })(dbPath, { timeout: 5000 });
    this.ensureWalMode();
    this.db.pragma('foreign_keys = ON');
    for (const sql of SCHEMA_SQL) this.db.exec(sql);

    this.migrationResult = runMigrations(this.db);
    this.readOnly = !this.migrationResult.success;
  }

  private ensureWalMode(): void {
    const db = this.db as InstanceType<typeof BetterSqlite3> & {
      pragma(source: string, options?: { simple?: boolean }): unknown;
    };
    const current = String(db.pragma('journal_mode', { simple: true }) ?? '').toLowerCase();
    if (current === 'wal') return;

    const delays = [50, 100, 200, 400, 800, 1600] as const;
    let lastError: unknown;
    for (let i = 0; i <= delays.length; i++) {
      try {
        this.db.pragma('journal_mode = WAL');
        return;
      } catch (error) {
        lastError = error;
        const code = error instanceof Error && 'code' in error
          ? (error as Error & { code?: string }).code
          : undefined;
        if (code !== 'SQLITE_BUSY' && code !== 'SQLITE_LOCKED') throw error;
        if (i === delays.length) break;
        sleepSync(delays[i]!);
        const recheck = String(db.pragma('journal_mode', { simple: true }) ?? '').toLowerCase();
        if (recheck === 'wal') return;
      }
    }
    throw lastError;
  }

  private initialThreadIdCandidates(threadId: string): string[] {
    const normalized = threadId.trim();
    if (!normalized) return [];
    const out = [normalized];
    if (normalized.startsWith('chat:')) {
      out.push(normalized.slice('chat:'.length));
      return out;
    }
    if (normalized.startsWith('root:') || normalized.startsWith('cron:')) return out;
    const chatKey = toChatTopicKey(normalized);
    if (chatKey && chatKey !== normalized) out.push(chatKey);
    return out;
  }

  private listThreadIdCandidates(botId: string, userOpenId: string, threadId: string): string[] {
    const queue = this.initialThreadIdCandidates(threadId);
    const seen = new Set(queue);
    const readAlias = this.db.prepare(
      'SELECT target_thread_id FROM thread_alias WHERE bot_id = ? AND user_open_id = ? AND alias_thread_id = ?',
    );

    for (let i = 0; i < queue.length && i < ALIAS_CHAIN_LIMIT; i += 1) {
      const key = queue[i]!;
      const row = readAlias.get(botId, userOpenId, key) as { target_thread_id?: string } | undefined;
      const target = typeof row?.target_thread_id === 'string' ? row.target_thread_id : null;
      if (!target || seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
      for (const fallback of this.initialThreadIdCandidates(target)) {
        if (seen.has(fallback)) continue;
        seen.add(fallback);
        queue.push(fallback);
      }
    }

    return queue;
  }

  private findThreadBindingRow(botId: string, userOpenId: string, threadId: string): ThreadBindingRow | undefined {
    const stmt = this.db.prepare(
      `SELECT user_open_id, thread_id, agent_id, cwd, consent_level, session_name, model, effort, worktree_path, worktree_branch, worktree_origin, fork_at, idle_compact_minutes
       FROM thread_binding WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?`,
    );
    for (const candidate of this.listThreadIdCandidates(botId, userOpenId, threadId)) {
      const row = stmt.get(botId, userOpenId, candidate) as ThreadBindingRow | undefined;
      if (row) return row;
    }
    return undefined;
  }

  private findContinuationRow(botId: string, userOpenId: string, threadId: string, agentId: string): { thread_id: string; continuation_token: string } | undefined {
    const stmt = this.db.prepare(
      'SELECT thread_id, continuation_token FROM agent_continuation WHERE bot_id = ? AND user_open_id = ? AND thread_id = ? AND agent_id = ?',
    );
    for (const candidate of this.listThreadIdCandidates(botId, userOpenId, threadId)) {
      const row = stmt.get(botId, userOpenId, candidate, agentId) as { thread_id: string; continuation_token: string } | undefined;
      if (row) return row;
    }
    return undefined;
  }

  private findInflightCardRow(botId: string, userOpenId: string, threadId: string, agentId: string): InflightCardRow | undefined {
    const stmt = this.db.prepare(
      'SELECT * FROM inflight_card WHERE bot_id = ? AND user_open_id = ? AND thread_id = ? AND agent_id = ?',
    );
    for (const candidate of this.listThreadIdCandidates(botId, userOpenId, threadId)) {
      const row = stmt.get(botId, userOpenId, candidate, agentId) as InflightCardRow | undefined;
      if (row) return row;
    }
    return undefined;
  }

  private toInflightCard(row: InflightCardRow): InflightCard {
    return {
      userOpenId: row['user_open_id'] as string,
      threadId: row['thread_id'] as string,
      sourceMessageId: row['source_message_id'] as string,
      replyMessageId: row['reply_message_id'] as string,
      agentId: row['agent_id'] as string,
      runId: (row['run_id'] as string | null) ?? undefined,
    };
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * SQLite integrity quick check (lightweight, not full PRAGMA integrity_check).
   * Block E E6 + plan v1.5 §2 Block E (A.M-7): chosen over BEGIN IMMEDIATE
   * to avoid contending the write lock in W2.5 multi-bot scenarios.
   */
  quickCheck(): { ok: boolean; error?: string } {
    try {
      const row = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
      const value = row?.quick_check ?? '';
      if (value === 'ok') return { ok: true };
      return { ok: false, error: value };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  close(): void {
    this.db.close();
  }

  upsertThreadAlias(botId: string, userOpenId: string, aliasThreadId: string, targetThreadId: string): void {
    if (this.readOnly) return;
    if (!aliasThreadId || !targetThreadId) return;
    this.db.prepare(
      `INSERT INTO thread_alias (bot_id, user_open_id, alias_thread_id, target_thread_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bot_id, user_open_id, alias_thread_id)
       DO UPDATE SET target_thread_id = excluded.target_thread_id`,
    ).run(botId, userOpenId, aliasThreadId, targetThreadId);
  }

  getThreadAliasTarget(botId: string, userOpenId: string, aliasThreadId: string): string | null {
    const row = this.db.prepare(
      'SELECT target_thread_id FROM thread_alias WHERE bot_id = ? AND user_open_id = ? AND alias_thread_id = ?',
    ).get(botId, userOpenId, aliasThreadId) as { target_thread_id: string } | undefined;
    return row?.target_thread_id ?? null;
  }

  /** Drops everything stored under exactly this thread id: binding, continuations, saved sessions and aliases to it. */
  clearThreadScope(botId: string, userOpenId: string, threadId: string): void {
    if (this.readOnly) return;
    const clear = this.db.transaction(() => {
      for (const table of ['thread_binding', 'agent_continuation', 'saved_session']) {
        this.db.prepare(`DELETE FROM ${table} WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?`).run(botId, userOpenId, threadId);
      }
      this.db.prepare('DELETE FROM thread_alias WHERE bot_id = ? AND user_open_id = ? AND target_thread_id = ?').run(botId, userOpenId, threadId);
    });
    clear();
  }

  getThreadBinding(botId: string, userOpenId: string, threadId: string): ThreadBinding | null {
    const row = this.findThreadBindingRow(botId, userOpenId, threadId);
    if (!row) return null;
    return {
      userOpenId: row.user_open_id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      cwd: row.cwd,
      ...(row.consent_level ? { consentLevel: row.consent_level } : {}),
      ...(row.session_name ? { sessionName: row.session_name } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.effort ? { effort: row.effort } : {}),
      ...(row.worktree_path && row.worktree_branch && row.worktree_origin
        ? { worktree: { path: row.worktree_path, branch: row.worktree_branch, originCwd: row.worktree_origin } }
        : {}),
      ...(row.fork_at ? { forkAt: row.fork_at } : {}),
      ...(row.idle_compact_minutes ? { idleCompactMinutes: row.idle_compact_minutes } : {}),
    };
  }

  upsertThreadBinding(botId: string, binding: ThreadBinding): void {
    const existing = this.findThreadBindingRow(botId, binding.userOpenId, binding.threadId);
    const threadId = existing?.thread_id ?? binding.threadId;
    this.db.prepare(
      `INSERT INTO thread_binding (bot_id, user_open_id, thread_id, agent_id, cwd)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_open_id, thread_id)
       DO UPDATE SET agent_id = excluded.agent_id, cwd = excluded.cwd`,
    ).run(botId, binding.userOpenId, threadId, binding.agentId, binding.cwd);
  }

  setCurrentAgent(botId: string, userOpenId: string, threadId: string, agentId: string): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    this.upsertThreadBinding(botId, { userOpenId, threadId: existing?.threadId ?? threadId, agentId, cwd: existing?.cwd ?? null });
  }

  setCurrentCwd(botId: string, userOpenId: string, threadId: string, cwd: string | null): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    this.upsertThreadBinding(botId, { userOpenId, threadId: existing?.threadId ?? threadId, agentId: existing?.agentId ?? 'claude-code', cwd });
  }

  setConsentLevel(botId: string, userOpenId: string, threadId: string, consentLevel: string | null): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    if (!existing) this.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
    const storageThreadId = existing?.threadId ?? threadId;
    this.db.prepare('UPDATE thread_binding SET consent_level = ? WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?')
      .run(consentLevel, botId, userOpenId, storageThreadId);
  }

  /** Per-thread options (/model, /effort, /fork, /rewind, /idlecompact); null clears one. */
  setThreadOption(botId: string, userOpenId: string, threadId: string, option: 'model' | 'effort' | 'forkAt' | 'idleCompactMinutes', value: string | number | null): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    if (!existing) this.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
    const storageThreadId = existing?.threadId ?? threadId;
    const column = { model: 'model', effort: 'effort', forkAt: 'fork_at', idleCompactMinutes: 'idle_compact_minutes' }[option];
    this.db.prepare(`UPDATE thread_binding SET ${column} = ? WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?`)
      .run(value, botId, userOpenId, storageThreadId);
  }

  /** Remembers the worktree /worktree new made for the thread; null forgets it. Does not touch cwd. */
  setThreadWorktree(botId: string, userOpenId: string, threadId: string, worktree: ThreadWorktree | null): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    if (!existing) this.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
    this.db.prepare('UPDATE thread_binding SET worktree_path = ?, worktree_branch = ?, worktree_origin = ? WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?')
      .run(worktree?.path ?? null, worktree?.branch ?? null, worktree?.originCwd ?? null, botId, userOpenId, existing?.threadId ?? threadId);
  }

  setSessionName(botId: string, userOpenId: string, threadId: string, name: string | null): void {
    const existing = this.getThreadBinding(botId, userOpenId, threadId);
    if (!existing) this.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
    this.db.prepare('UPDATE thread_binding SET session_name = ? WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?')
      .run(name, botId, userOpenId, existing?.threadId ?? threadId);
  }

  /** Thread ids a saved session of this thread may be stored under (topic aliases included). */
  private sessionThreadIds(botId: string, userOpenId: string, threadId: string): string[] {
    return this.listThreadIdCandidates(botId, userOpenId, threadId);
  }

  listSavedSessions(botId: string, userOpenId: string, threadId: string): SavedSession[] {
    const ids = this.sessionThreadIds(botId, userOpenId, threadId);
    if (ids.length === 0) return [];
    const rows = this.db.prepare(
      `SELECT name, agent_id, continuation_token, cwd, saved_at FROM saved_session
       WHERE bot_id = ? AND user_open_id = ? AND thread_id IN (${ids.map(() => '?').join(', ')})
       ORDER BY saved_at DESC, name`,
    ).all(botId, userOpenId, ...ids) as Array<{ name: string; agent_id: string; continuation_token: string; cwd: string | null; saved_at: number }>;
    return rows.map((row) => ({ name: row.name, agentId: row.agent_id, continuationToken: row.continuation_token, cwd: row.cwd, savedAt: row.saved_at }));
  }

  saveSession(botId: string, userOpenId: string, threadId: string, session: SavedSession): void {
    const storageThreadId = this.getThreadBinding(botId, userOpenId, threadId)?.threadId ?? threadId;
    this.db.prepare(
      `INSERT INTO saved_session (bot_id, user_open_id, thread_id, name, agent_id, continuation_token, cwd, saved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_open_id, thread_id, name)
       DO UPDATE SET agent_id = excluded.agent_id, continuation_token = excluded.continuation_token, cwd = excluded.cwd, saved_at = excluded.saved_at`,
    ).run(botId, userOpenId, storageThreadId, session.name, session.agentId, session.continuationToken, session.cwd, session.savedAt);
    for (const stale of this.listSavedSessions(botId, userOpenId, threadId).slice(SAVED_SESSION_LIMIT)) {
      this.removeSavedSession(botId, userOpenId, threadId, stale.name);
    }
  }

  removeSavedSession(botId: string, userOpenId: string, threadId: string, name: string): boolean {
    const ids = this.sessionThreadIds(botId, userOpenId, threadId);
    if (ids.length === 0) return false;
    const result = this.db.prepare(
      `DELETE FROM saved_session WHERE bot_id = ? AND user_open_id = ? AND name = ? AND thread_id IN (${ids.map(() => '?').join(', ')})`,
    ).run(botId, userOpenId, name, ...ids);
    return result.changes > 0;
  }

  getContinuation(botId: string, userOpenId: string, threadId: string, agentId: string): string | null {
    const row = this.findContinuationRow(botId, userOpenId, threadId, agentId);
    return row?.continuation_token ?? null;
  }

  upsertContinuation(botId: string, userOpenId: string, threadId: string, agentId: string, token: string): void {
    const existing = this.findContinuationRow(botId, userOpenId, threadId, agentId);
    const storageThreadId = existing?.thread_id ?? threadId;
    // A pending /fork or /rewind is done once the run reports a session other than the one it forked.
    if (agentId === 'claude-code' && existing?.continuation_token !== token) this.clearForkAt(botId, userOpenId, storageThreadId);
    this.db.prepare(
      `INSERT INTO agent_continuation (bot_id, user_open_id, thread_id, agent_id, continuation_token)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_open_id, thread_id, agent_id)
       DO UPDATE SET continuation_token = excluded.continuation_token`,
    ).run(botId, userOpenId, storageThreadId, agentId, token);
  }

  clearContinuation(botId: string, userOpenId: string, threadId: string, agentId: string): boolean {
    const existing = this.findContinuationRow(botId, userOpenId, threadId, agentId);
    if (!existing) return false;
    // A fork of the dropped session must not apply to the next one.
    if (agentId === 'claude-code') this.clearForkAt(botId, userOpenId, existing.thread_id);
    const result = this.db.prepare(
      'DELETE FROM agent_continuation WHERE bot_id = ? AND user_open_id = ? AND thread_id = ? AND agent_id = ?',
    ).run(botId, userOpenId, existing.thread_id, agentId);
    return result.changes > 0;
  }

  private clearForkAt(botId: string, userOpenId: string, storageThreadId: string): void {
    this.db.prepare('UPDATE thread_binding SET fork_at = NULL WHERE bot_id = ? AND user_open_id = ? AND thread_id = ?')
      .run(botId, userOpenId, storageThreadId);
  }

  upsertInflightCard(botId: string, card: InflightCard): void {
    if (this.readOnly) return;
    const existing = this.findInflightCardRow(botId, card.userOpenId, card.threadId, card.agentId);
    const storageThreadId = (existing?.['thread_id'] as string | undefined) ?? card.threadId;
    this.db.prepare(
      `INSERT INTO inflight_card (bot_id, user_open_id, thread_id, agent_id, source_message_id, reply_message_id, run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, user_open_id, thread_id, agent_id)
       DO UPDATE SET source_message_id = excluded.source_message_id, reply_message_id = excluded.reply_message_id, run_id = excluded.run_id`,
    ).run(botId, card.userOpenId, storageThreadId, card.agentId, card.sourceMessageId, card.replyMessageId, card.runId ?? null);
  }

  getInflightCard(botId: string, userOpenId: string, threadId: string, agentId: string): InflightCard | null {
    const row = this.findInflightCardRow(botId, userOpenId, threadId, agentId);
    return row ? this.toInflightCard(row) : null;
  }

  listInflightCards(botId: string): InflightCard[] {
    const rows = this.db.prepare(
      'SELECT * FROM inflight_card WHERE bot_id = ? ORDER BY user_open_id ASC, thread_id ASC, agent_id ASC',
    ).all(botId) as Array<InflightCardRow>;
    return rows.map((row) => this.toInflightCard(row));
  }

  clearInflightCard(botId: string, userOpenId: string, threadId: string, agentId: string): boolean {
    const existing = this.findInflightCardRow(botId, userOpenId, threadId, agentId);
    if (!existing) return false;
    const result = this.db.prepare(
      'DELETE FROM inflight_card WHERE bot_id = ? AND user_open_id = ? AND thread_id = ? AND agent_id = ?',
    ).run(botId, userOpenId, existing['thread_id'], agentId);
    return result.changes > 0;
  }

  setAlias(userOpenId: string, name: string, path: string): void {
    this.db.prepare(
      `INSERT INTO cwd_alias (user_open_id, name, path)
       VALUES (?, ?, ?)
       ON CONFLICT(user_open_id, name)
       DO UPDATE SET path = excluded.path`,
    ).run(userOpenId, name, path);
  }

  listAliases(userOpenId: string): CwdAlias[] {
    const rows = this.db.prepare(
      'SELECT name, path FROM cwd_alias WHERE user_open_id = ? ORDER BY name ASC',
    ).all(userOpenId) as Array<{ name: string; path: string }>;
    return rows.map((row) => ({ name: row.name, path: row.path }));
  }

  removeAlias(userOpenId: string, name: string): boolean {
    const result = this.db.prepare('DELETE FROM cwd_alias WHERE user_open_id = ? AND name = ?').run(userOpenId, name);
    return result.changes > 0;
  }

  getCardEntity(botId: string, messageId: string): CardEntity | null {
    const row = this.db.prepare(
      'SELECT card_id, sequence, streaming FROM card_entity WHERE bot_id = ? AND message_id = ?',
    ).get(botId, messageId) as { card_id: string; sequence: number; streaming: number } | undefined;
    return row ? { cardId: row.card_id, sequence: row.sequence, streaming: row.streaming === 1 } : null;
  }

  saveCardEntity(botId: string, messageId: string, entity: CardEntity): void {
    if (this.readOnly) return;
    this.db.prepare(
      `INSERT INTO card_entity (bot_id, message_id, card_id, sequence, streaming, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, message_id)
       DO UPDATE SET card_id = excluded.card_id, sequence = excluded.sequence, streaming = excluded.streaming, updated_at = excluded.updated_at`,
    ).run(botId, messageId, entity.cardId, entity.sequence, entity.streaming ? 1 : 0, Date.now());
  }

  /** 卡片实体只在运行期和重启恢复时有用; 清掉长时间没动过的. */
  pruneCardEntities(olderThanMs: number): number {
    if (this.readOnly) return 0;
    return this.db.prepare('DELETE FROM card_entity WHERE updated_at < ?').run(Date.now() - olderThanMs).changes;
  }

  /** 结束卡按钮的上下文; JSON 由 EventHandler 定义, 这里只存取. */
  saveRunCard(botId: string, replyMessageId: string, originJson: string, inputJson: string | null): void {
    if (this.readOnly) return;
    this.db.prepare(
      `INSERT INTO run_card (bot_id, reply_message_id, origin_json, input_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, reply_message_id)
       DO UPDATE SET origin_json = excluded.origin_json, input_json = excluded.input_json, updated_at = excluded.updated_at`,
    ).run(botId, replyMessageId, originJson, inputJson, Date.now());
  }

  setRunCardArtifacts(botId: string, replyMessageId: string, artifactsJson: string): void {
    if (this.readOnly) return;
    this.db.prepare('UPDATE run_card SET artifacts_json = ?, updated_at = ? WHERE bot_id = ? AND reply_message_id = ?')
      .run(artifactsJson, Date.now(), botId, replyMessageId);
  }

  getRunCard(botId: string, replyMessageId: string): { originJson: string; inputJson: string | null; artifactsJson: string | null } | null {
    const row = this.db.prepare(
      'SELECT origin_json, input_json, artifacts_json FROM run_card WHERE bot_id = ? AND reply_message_id = ?',
    ).get(botId, replyMessageId) as { origin_json: string; input_json: string | null; artifacts_json: string | null } | undefined;
    return row ? { originJson: row.origin_json, inputJson: row.input_json, artifactsJson: row.artifacts_json } : null;
  }

  pruneRunCards(olderThanMs: number): number {
    if (this.readOnly) return 0;
    return this.db.prepare('DELETE FROM run_card WHERE updated_at < ?').run(Date.now() - olderThanMs).changes;
  }

  createScheduledTask(
    botId: string,
    task: Pick<ScheduledTask, 'ownerOpenId' | 'chatId' | 'chatType' | 'schedule' | 'prompt'> & Partial<Pick<ScheduledTask, 'runAt' | 'condition'>>,
  ): ScheduledTask {
    if (this.readOnly) throw new Error('binding store is read-only (migration failed); cannot add scheduled tasks');
    const insert = this.db.transaction(() => {
      const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM scheduled_task WHERE bot_id = ?').get(botId) as { next: number };
      this.db.prepare(
        `INSERT INTO scheduled_task (bot_id, id, owner_open_id, chat_id, chat_type, schedule, prompt, enabled, created_at, run_at, condition)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      ).run(botId, row.next, task.ownerOpenId, task.chatId, task.chatType, task.schedule, task.prompt, Date.now(), task.runAt ?? null, task.condition ?? null);
      return row.next;
    });
    return this.getScheduledTask(botId, insert())!;
  }

  getScheduledTask(botId: string, id: number): ScheduledTask | null {
    const row = this.db.prepare(`SELECT ${SCHEDULED_TASK_COLUMNS} FROM scheduled_task WHERE bot_id = ? AND id = ?`)
      .get(botId, id) as ScheduledTaskRow | undefined;
    return row ? toScheduledTask(row) : null;
  }

  /** All tasks of the bot, or only `ownerOpenId`'s, oldest first. */
  listScheduledTasks(botId: string, ownerOpenId?: string): ScheduledTask[] {
    const rows = ownerOpenId === undefined
      ? this.db.prepare(`SELECT ${SCHEDULED_TASK_COLUMNS} FROM scheduled_task WHERE bot_id = ? ORDER BY id`).all(botId)
      : this.db.prepare(`SELECT ${SCHEDULED_TASK_COLUMNS} FROM scheduled_task WHERE bot_id = ? AND owner_open_id = ? ORDER BY id`).all(botId, ownerOpenId);
    return (rows as ScheduledTaskRow[]).map(toScheduledTask);
  }

  setScheduledTaskEnabled(botId: string, id: number, enabled: boolean): boolean {
    if (this.readOnly) return false;
    return this.db.prepare('UPDATE scheduled_task SET enabled = ? WHERE bot_id = ? AND id = ?').run(enabled ? 1 : 0, botId, id).changes > 0;
  }

  deleteScheduledTask(botId: string, id: number): boolean {
    if (this.readOnly) return false;
    return this.db.prepare('DELETE FROM scheduled_task WHERE bot_id = ? AND id = ?').run(botId, id).changes > 0;
  }

  /**
   * Marks the task as fired for `minuteKey`. Returns false when it already fired in that minute,
   * so a fire happens at most once even if two ticks (or a restart) land in the same minute.
   */
  claimScheduledFire(botId: string, id: number, minuteKey: string): boolean {
    if (this.readOnly) return false;
    return this.db.prepare(
      `UPDATE scheduled_task SET last_fired_minute = ?, last_fired_at = ?
       WHERE bot_id = ? AND id = ? AND (last_fired_minute IS NULL OR last_fired_minute <> ?)`,
    ).run(minuteKey, Date.now(), botId, id, minuteKey).changes > 0;
  }

  setScheduledTaskStatus(botId: string, id: number, status: ScheduledTaskStatus): void {
    if (this.readOnly) return;
    this.db.prepare('UPDATE scheduled_task SET last_status = ? WHERE bot_id = ? AND id = ?').run(status, botId, id);
  }

  /** Keeps a queued message across restarts. Returns the row id, or null when the store is read-only. */
  addFollowUp(botId: string, scopeKey: string, messageId: string, payload: string): number | null {
    if (this.readOnly) return null;
    return Number(this.db.prepare(
      'INSERT INTO follow_up (bot_id, scope_key, message_id, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(botId, scopeKey, messageId, payload, Date.now()).lastInsertRowid);
  }

  updateFollowUp(id: number, payload: string): void {
    if (this.readOnly) return;
    this.db.prepare('UPDATE follow_up SET payload = ? WHERE id = ?').run(payload, id);
  }

  deleteFollowUps(ids: number[]): void {
    if (this.readOnly || ids.length === 0) return;
    const remove = this.db.prepare('DELETE FROM follow_up WHERE id = ?');
    this.db.transaction(() => { for (const id of ids) remove.run(id); })();
  }

  /** The bot's queued messages, oldest first. */
  listFollowUps(botId: string): Array<{ id: number; scopeKey: string; payload: string; createdAt: number }> {
    // Read-only means a migration failed, so the table may not be there.
    if (this.readOnly) return [];
    const rows = this.db.prepare(
      'SELECT id, scope_key, payload, created_at FROM follow_up WHERE bot_id = ? ORDER BY id',
    ).all(botId) as Array<{ id: number; scope_key: string; payload: string; created_at: number }>;
    return rows.map((row) => ({ id: row.id, scopeKey: row.scope_key, payload: row.payload, createdAt: row.created_at }));
  }

  /** 群里是否必须 @bot 才响应; 没设置过默认 true. */
  getRequireMention(botId: string, chatId: string): boolean {
    const row = this.db.prepare(
      'SELECT require_mention FROM group_setting WHERE bot_id = ? AND chat_id = ?',
    ).get(botId, chatId) as { require_mention: number } | undefined;
    return row ? row.require_mention === 1 : true;
  }

  setRequireMention(botId: string, chatId: string, requireMention: boolean, updatedBy: string): void {
    if (this.readOnly) throw new Error('binding store is read-only (migration failed); cannot change group settings');
    this.db.prepare(
      `INSERT INTO group_setting (bot_id, chat_id, require_mention, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, chat_id)
       DO UPDATE SET require_mention = excluded.require_mention, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(botId, chatId, requireMention ? 1 : 0, updatedBy, Date.now());
  }
}
