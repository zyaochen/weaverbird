import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the bot knows about each claude it keeps running: one JSON file per conversation under
 * `<dataDir>/resident/<botId>/`. The bridge of the running turn writes `turn`, so the hooks and
 * `wb-bot send` inside the long-lived claude act for the current turn and not the first one.
 */

export type ResidentTurn = {
  runId: string;
  replyMessageId: string;
  sourceMessageId: string;
  startedAt: number;
  /** Set when the turn is over; the record keeps the last turn for what claude does on its own after it. */
  endedAt?: number;
  /** Where the turn stopped reading the transcript; what claude writes after it is not the turn's. */
  transcriptEnd?: { path: string; offset: number };
};

export type ResidentRecord = {
  key: string;
  /** tmux session name. */
  name: string;
  cwd: string;
  /** Hash of the claude command line and the env it depends on; a change means a restart. */
  launchHash: string;
  sessionId: string | null;
  claudePid: number | null;
  createdAt: number;
  lastUsedAt: number;
  /** The turn running now, or the last one. */
  turn: ResidentTurn | null;
  /** claude's input box may hold a leftover: a prompt Esc put back, or a key pressed with no dialog up. */
  dirty?: boolean;
  /**
   * A claude the user runs in their own tmux, taken over with /adopt: `pane` is its tmux pane id
   * on the server at `socket`. The bot types into it and never stops or restarts it.
   */
  adopted?: { pane: string; socket: string };
  /** Where cards about this conversation go when no turn of the bot has one (a reply target). */
  replyTo?: string;
  /** Who the conversation is, for hooks that run without the bot's env (an adopted claude). */
  owner?: ResidentOwner;
};

/** The approval context of a conversation, as buildApprovalHookEnv sets it for a run. */
export type ResidentOwner = {
  dataDir: string;
  botId: string;
  sessionId: string;
  userOpenId: string;
  threadId: string;
  agentId: string;
};

/** The tmux pane a record types into: the adopted pane, or the bot's own session. */
export function residentPaneTarget(record: Pick<ResidentRecord, 'name' | 'adopted'>): string {
  return record.adopted?.pane ?? `=${record.name}:`;
}

export function residentKey(botId: string, userOpenId: string, threadId: string): string {
  return createHash('sha256').update(`${botId}\0${userOpenId}\0${threadId}`).digest('hex').slice(0, 12);
}

export function residentSessionName(key: string): string {
  return `wb-${key}`;
}

/** tmux server name of a bot: `tmux -L <socket>`. */
export function residentSocket(botId: string): string {
  return `wb-${botId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function residentDir(dataDir: string, botId: string): string {
  return join(dataDir, 'resident', botId);
}

export function residentRecordPath(dir: string, key: string): string {
  return join(dir, `${key}.json`);
}

/** Prompts the bot typed into a running turn; the bridge of that turn waits for claude to take them. */
export function residentAheadPath(dir: string, key: string): string {
  return join(dir, `${key}.ahead.ndjson`);
}

export function readResidentRecord(path: string): ResidentRecord | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ResidentRecord;
    return typeof parsed?.key === 'string' && typeof parsed.name === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeResidentRecord(dir: string, record: ResidentRecord): void {
  mkdirSync(dir, { recursive: true });
  const path = residentRecordPath(dir, record.key);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, path);
}

export function updateResidentRecord(dir: string, key: string, patch: Partial<ResidentRecord>): ResidentRecord | null {
  const current = readResidentRecord(residentRecordPath(dir, key));
  if (!current) return null;
  const next = { ...current, ...patch };
  writeResidentRecord(dir, next);
  return next;
}

export function removeResidentRecord(dir: string, key: string): void {
  rmSync(residentRecordPath(dir, key), { force: true });
  rmSync(residentAheadPath(dir, key), { force: true });
}

export function listResidentRecords(dir: string): ResidentRecord[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^[A-Za-z0-9_-]+\.json$/.test(name))
    .map((name) => readResidentRecord(join(dir, name)))
    .filter((record): record is ResidentRecord => record !== null);
}

export function appendAhead(dir: string, key: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(residentAheadPath(dir, key), `${JSON.stringify({ text })}\n`);
}

/** Takes back a prompt announced with appendAhead that was not typed after all. */
export function retractAhead(dir: string, key: string, text: string): void {
  appendFileSync(residentAheadPath(dir, key), `${JSON.stringify({ drop: text })}\n`);
}

/**
 * Env of a process started inside a long-lived claude (a hook, `wb-bot send`): the per-turn
 * values replaced with those of the turn running now. Unchanged outside a resident claude.
 */
export function withResidentTurn(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = env['WB_RESIDENT_FILE'];
  if (!file) return env;
  const turn = readResidentRecord(file)?.turn;
  if (!turn) return env;
  return {
    ...env,
    WB_RUN_ID: turn.runId,
    WB_APPROVAL_RUN_ID: turn.runId,
    WB_APPROVAL_REPLY_MESSAGE_ID: turn.replyMessageId,
    WB_APPROVAL_SOURCE_MESSAGE_ID: turn.sourceMessageId,
  };
}
