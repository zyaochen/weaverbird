import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buttonRow, callbackButton, shortCwd } from '../feishu/card-renderer.js';
import type { BindingStore } from '../binding/store.js';
import { CWD_DENYLIST, validateCwd } from '../security/cwd-guard.js';
import { archiveCurrentSession } from './sessions.js';

/**
 * /adopt: continue in Feishu a Claude Code session started on the computer, and the other way
 * round. Claude Code keeps each session as `<config dir>/projects/<cwd>/<session id>.jsonl`, where
 * the cwd has every character other than a letter or digit replaced by `-`; binding the thread's
 * continuation to that id, and its cwd to the session's, makes the next message resume it.
 */

export const ADOPT_SESSION_ACTION = 'adopt_session';
export const ADOPT_PANE_ACTION = 'adopt_pane';
const LIST_LIMIT = 8;
const TITLE_MAX = 40;
/** A session written to this recently may still be open in a terminal. */
const RECENT_MS = 2 * 60 * 1000;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
/** Files read to find the newest sessions started in a terminal; the rest are runs of bots and scripts. */
const SCAN_LIMIT = 100;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `fromTerminal` is false for sessions started through `claude -p` or the Agent SDK (entrypoint
 * `sdk-cli`, `sdk-ts`, ...), which is how this bot, its ACP agents and scripts run claude; files
 * without an entrypoint count as terminal ones.
 * `cwd` is the directory the session ran in, as recorded in the session.
 */
export type LocalSession = { id: string; title: string; updatedAt: number; fromTerminal: boolean; cwd: string };

type SessionFile = { path: string; id: string; mtimeMs: number; size: number; projectCwd?: string };

function claudeProjectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude'), 'projects');
}

export function claudeProjectDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeProjectsRoot(env), cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

function readSlice(path: string, start: number, length: number): string {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseLines(text: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // a line cut off by the slice boundary
    }
  }
  return records;
}

/** What the user typed, skipping tool results and the wrappers Claude Code puts around commands. */
function userText(record: Record<string, unknown>): string | null {
  if (record['type'] !== 'user' || record['isMeta'] === true || record['isSidechain'] === true) return null;
  const content = (record['message'] as { content?: unknown } | undefined)?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => ((part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : '')).join(' ')
      : '';
  const trimmed = text.replace(/\s+/g, ' ').trim();
  return trimmed && !trimmed.startsWith('<') ? trimmed : null;
}

function firstString(head: Array<Record<string, unknown>>, key: string): string | undefined {
  const value = head.find((record) => typeof record[key] === 'string')?.[key];
  return typeof value === 'string' ? value : undefined;
}

function titleOf(path: string, size: number, head: Array<Record<string, unknown>>): string {
  const tail = parseLines(readSlice(path, Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES)));
  for (const record of tail.reverse()) {
    const title = record['type'] === 'custom-title' ? record['customTitle'] : record['type'] === 'ai-title' ? record['aiTitle'] : record['type'] === 'summary' ? record['summary'] : undefined;
    if (typeof title === 'string' && title.trim()) return title.trim();
  }
  for (const record of head) {
    const text = userText(record);
    if (text) return text;
  }
  return '(没有标题)';
}

function clip(text: string, max: number): string {
  return [...text].length <= max ? text : `${[...text].slice(0, max).join('')}…`;
}

function sessionFiles(dir: string, projectCwd?: string): SessionFile[] {
  if (!existsSync(dir)) return [];
  const files: SessionFile[] = [];
  for (const name of readdirSync(dir)) {
    const id = name.slice(0, -'.jsonl'.length);
    if (!name.endsWith('.jsonl') || !SESSION_ID.test(id)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isFile() && stat.size > 0) files.push({ path, id, mtimeMs: stat.mtimeMs, size: stat.size, ...(projectCwd ? { projectCwd } : {}) });
  }
  return files;
}

/** Reads a session file; null when its directory is unknown (no cwd recorded and none given). */
function readSession(file: SessionFile): LocalSession | null {
  const head = parseLines(readSlice(file.path, 0, Math.min(file.size, HEAD_BYTES)));
  const cwd = file.projectCwd ?? firstString(head, 'cwd');
  if (!cwd) return null;
  return {
    id: file.id,
    title: clip(titleOf(file.path, file.size, head), TITLE_MAX),
    updatedAt: file.mtimeMs,
    fromTerminal: !firstString(head, 'entrypoint')?.startsWith('sdk-'),
    cwd,
  };
}

function newestSessions(files: SessionFile[], limit: number, includeHeadless: boolean, keep: (session: LocalSession) => boolean = () => true): LocalSession[] {
  const sorted = files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions: LocalSession[] = [];
  for (const file of includeHeadless ? sorted : sorted.slice(0, SCAN_LIMIT)) {
    if (sessions.length >= limit) break;
    const session = readSession(file);
    if (session && (session.fromTerminal || includeHeadless) && keep(session)) sessions.push(session);
  }
  return sessions;
}

export type ListOptions = { env?: NodeJS.ProcessEnv; limit?: number; includeHeadless?: boolean };

/**
 * The most recently written Claude Code sessions of `cwd`, newest first; only those started in a
 * terminal unless `includeHeadless` is set.
 */
export function listLocalSessions(cwd: string, options: ListOptions = {}): LocalSession[] {
  return newestSessions(sessionFiles(claudeProjectDir(cwd, options.env), cwd), options.limit ?? LIST_LIMIT, options.includeHeadless ?? false);
}

/** The same across every directory Claude Code has sessions for, leaving out directories that are gone. */
export function listAllLocalSessions(options: ListOptions = {}): LocalSession[] {
  const root = claudeProjectsRoot(options.env);
  if (!existsSync(root)) return [];
  const files = readdirSync(root).flatMap((name) => {
    const dir = join(root, name);
    return statSync(dir).isDirectory() ? sessionFiles(dir) : [];
  });
  return newestSessions(files, options.limit ?? LIST_LIMIT, options.includeHeadless ?? false, (session) => existsSync(session.cwd));
}

/** Sessions whose id starts with `prefix`: in `cwd` first, then in any directory. */
function findByPrefix(cwd: string, prefix: string, env?: NodeJS.ProcessEnv): LocalSession[] {
  const key = prefix.toLowerCase();
  const all = { env, limit: Number.MAX_SAFE_INTEGER, includeHeadless: true };
  const here = listLocalSessions(cwd, all).filter((session) => session.id.startsWith(key));
  if (here.length > 0) return here;
  const root = claudeProjectsRoot(env);
  if (!existsSync(root)) return [];
  const files = readdirSync(root).flatMap((name) => {
    const dir = join(root, name);
    return statSync(dir).isDirectory() ? sessionFiles(dir).filter((file) => file.id.startsWith(key)) : [];
  });
  return newestSessions(files, Number.MAX_SAFE_INTEGER, true);
}

/** A claude running now in a pane of the user's tmux. */
export type LiveSession = { pane: string; where: string; sessionId: string; cwd: string; title: string; busy: boolean };

/** The title /adopt shows for a session: its own title, or the first thing typed into it. */
export function sessionTitle(cwd: string, sessionId: string, env?: NodeJS.ProcessEnv): string {
  const path = join(claudeProjectDir(cwd, env), `${sessionId}.jsonl`);
  if (!existsSync(path)) return '(新会话)';
  const size = statSync(path).size;
  return size > 0 ? readSession({ path, id: sessionId, mtimeMs: 0, size, projectCwd: cwd })?.title ?? '(没有标题)' : '(新会话)';
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function resumeCommand(cwd: string, sessionId: string): string {
  return `cd ${shortCwd(cwd)} && claude --resume ${sessionId}`;
}

export type AdoptListing = {
  sessions: LocalSession[];
  /** The thread's cwd; the listing covers every directory when `allDirs`. */
  cwd: string;
  allDirs: boolean;
  currentId: string | null;
};

/**
 * What /adopt shows: the terminal sessions of the thread's cwd, or of every directory when asked
 * for or when the cwd has none.
 */
export function adoptListing(cwd: string, currentId: string | null, wantAll: boolean, env?: NodeJS.ProcessEnv): AdoptListing {
  if (!wantAll) {
    const sessions = listLocalSessions(cwd, { env });
    if (sessions.some((session) => session.id !== currentId)) return { sessions, cwd, allDirs: false, currentId };
  }
  return { sessions: listAllLocalSessions({ env }), cwd, allDirs: true, currentId };
}

function introText(listing: AdoptListing, fellBack: boolean): string {
  const here = shortCwd(listing.cwd);
  if (!listing.allDirs) return `${here} 下最近在终端里开的 Claude Code 会话 (不含机器人和脚本跑的), 接上后这个对话的下一条消息就接着它聊:`;
  const why = fellBack ? `${here} 下没有在终端里开的会话, 下面是所有目录里最近的; ` : '所有目录里最近在终端里开的 Claude Code 会话; ';
  return `${why}接上后这个对话切到会话所在目录, 下一条消息接着它聊:`;
}

export function renderAdoptCard(listing: AdoptListing, nowMs = Date.now(), wantAll = false, live: LiveSession[] = []): Record<string, unknown> {
  const { cwd, currentId } = listing;
  const elements: Array<Record<string, unknown>> = [];
  if (live.length > 0) {
    elements.push({ tag: 'markdown', content: '电脑上 tmux 里正在跑的 claude, 接管后在这里发的消息直接打进那个窗格, 电脑上打的也会同步过来:', text_size: 'notation' });
    for (const session of live) {
      elements.push({
        tag: 'column_set',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `**${session.title}**\n\`${session.where}\` · ${shortCwd(session.cwd)}${session.busy ? ' · 正在干活' : ''}` }] },
          { tag: 'column', width: 'auto', vertical_align: 'center', elements: [buttonRow([callbackButton('接管', { action: ADOPT_PANE_ACTION, requestId: session.pane })])] },
        ],
      });
    }
  }
  if (currentId) {
    elements.push({ tag: 'markdown', content: `这个对话现在的会话, 回电脑接着用:\n\`${resumeCommand(cwd, currentId)}\`` });
  }
  const others = listing.sessions.filter((session) => session.id !== currentId);
  if (others.length === 0) {
    elements.push({ tag: 'markdown', content: '没有找到在终端里开的 Claude Code 会话.' });
  } else {
    elements.push({ tag: 'markdown', content: introText(listing, listing.allDirs && !wantAll), text_size: 'notation' });
    for (const session of others) {
      const open = nowMs - session.updatedAt < RECENT_MS ? ' · ⚠️ 电脑上可能还开着' : '';
      const where = listing.allDirs ? ` · ${shortCwd(session.cwd)}` : '';
      elements.push({
        tag: 'column_set',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `**${session.title}**\n\`${session.id.slice(0, 8)}\`${where} · ${formatTime(session.updatedAt)}${open}` }] },
          { tag: 'column', width: 'auto', vertical_align: 'center', elements: [buttonRow([callbackButton('接上', { action: ADOPT_SESSION_ACTION, requestId: session.id })])] },
        ],
      });
    }
  }
  if (!listing.allDirs) elements.push({ tag: 'markdown', content: '其他目录的会话: /adopt all', text_size: 'notation' });
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: '接续电脑上的会话' } },
    header: { title: { tag: 'plain_text', content: '🔗 接续电脑上的 Claude Code 会话' }, template: 'blue' },
    body: { elements },
  };
}

export type AdoptScope = { store: BindingStore; botId: string; userOpenId: string; threadId: string };

/**
 * Binds the thread to a local session: the current claude-code session is saved like /new does,
 * the thread's cwd becomes the session's, and the next message resumes it. `key` is a session id
 * or its first characters, looked up in `cwd` first and then in every directory. Returns the reply.
 */
export function adoptLocalSession(scope: AdoptScope, cwd: string, key: string, options: { env?: NodeJS.ProcessEnv; nowMs?: number } = {}): string {
  // An explicit id may name any session, a bot run included.
  const matches = findByPrefix(cwd, key, options.env);
  if (matches.length === 0) return `没有以 ${key} 开头的 Claude Code 会话, 发 /adopt 看列表`;
  if (matches.length > 1) return `有 ${matches.length} 个会话以 ${key} 开头, 多写几位`;
  const target = matches[0]!;
  // Same rule as /switch: the session's own directory is trusted unless it is a protected one.
  const dir = validateCwd(target.cwd, [target.cwd], CWD_DENYLIST);
  if (!dir.ok) return `「${target.title}」所在的目录 ${target.cwd} 现在不能用 (${dir.reason}), 接不上`;
  const { store, botId, userOpenId, threadId } = scope;
  const binding = store.getThreadBinding(botId, userOpenId, threadId);
  if (store.getContinuation(botId, userOpenId, threadId, 'claude-code') === target.id && binding?.cwd === dir.path) {
    return `这个对话已经接着「${target.title}」了`;
  }
  const archived = archiveCurrentSession(scope, 'claude-code', options.nowMs);
  store.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
  // Claude finds a session by the directory it runs in: the thread must run where the session lives.
  store.setCurrentCwd(botId, userOpenId, threadId, dir.path);
  store.upsertContinuation(botId, userOpenId, threadId, 'claude-code', target.id);
  const open = target.fromTerminal && (options.nowMs ?? Date.now()) - target.updatedAt < RECENT_MS;
  return [
    `已接上「${target.title}」, 下一条消息接着它聊`,
    ...(dir.path !== cwd ? [`工作目录切到了 ${shortCwd(dir.path)}`] : []),
    ...(open ? ['⚠️ 它刚刚还在写, 电脑上可能还开着: 两边不要同时用, 先退出电脑上的那个'] : []),
    ...(archived ? [`刚才的会话存为「${archived}」, /switch ${archived} 可以切回去`] : []),
    `回电脑接着用: \`${resumeCommand(dir.path, target.id)}\``,
  ].join('\n');
}

/**
 * Binds the thread to the session of a claude running in a pane: the current claude-code session
 * is saved like /new does, the thread's cwd becomes the pane's, and the session is continued from
 * there. The caller then hands the pane to the conversation. Returns the reply, or an error.
 */
export function adoptLiveSession(scope: AdoptScope, cwd: string, live: Pick<LiveSession, 'sessionId' | 'cwd' | 'title' | 'where'>, options: { nowMs?: number } = {}): { ok: boolean; text: string } {
  const dir = validateCwd(live.cwd, [live.cwd], CWD_DENYLIST);
  if (!dir.ok) return { ok: false, text: `「${live.title}」所在的目录 ${live.cwd} 现在不能用 (${dir.reason}), 接不上` };
  const { store, botId, userOpenId, threadId } = scope;
  const current = store.getContinuation(botId, userOpenId, threadId, 'claude-code');
  const archived = current === live.sessionId ? null : archiveCurrentSession(scope, 'claude-code', options.nowMs);
  store.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
  store.setCurrentCwd(botId, userOpenId, threadId, dir.path);
  store.upsertContinuation(botId, userOpenId, threadId, 'claude-code', live.sessionId);
  return {
    ok: true,
    text: [
      `已接管电脑上的「${live.title}」(tmux ${live.where}), 在这里发的消息会打进那个窗格`,
      '电脑上直接打的回合, 做完后会同步到这个对话; 两边都能接着打',
      ...(dir.path !== cwd ? [`工作目录切到了 ${shortCwd(dir.path)}`] : []),
      ...(archived ? [`刚才的会话存为「${archived}」, /switch ${archived} 可以切回去`] : []),
      '断开: /detach (电脑上的 claude 继续跑)',
    ].join('\n'),
  };
}
