import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buttonRow, callbackButton, shortCwd } from '../feishu/card-renderer.js';
import type { BindingStore } from '../binding/store.js';
import { archiveCurrentSession } from './sessions.js';

/**
 * /adopt: continue in Feishu a Claude Code session started on the computer, and the other way
 * round. Claude Code keeps each session as `<config dir>/projects/<cwd>/<session id>.jsonl`, where
 * the cwd has every character other than a letter or digit replaced by `-`; binding the thread's
 * continuation to that id makes the next message resume it.
 */

export const ADOPT_SESSION_ACTION = 'adopt_session';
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
 * `fromTerminal` is false for sessions started with `claude -p` (entrypoint `sdk-cli`), which is
 * how this bot and other scripts run claude; files without an entrypoint count as terminal ones.
 */
export type LocalSession = { id: string; title: string; updatedAt: number; fromTerminal: boolean };

export function claudeProjectDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude');
  return join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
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

function entrypointOf(head: Array<Record<string, unknown>>): string | undefined {
  const value = head.find((record) => typeof record['entrypoint'] === 'string')?.['entrypoint'];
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

/**
 * The most recently written Claude Code sessions of `cwd`, newest first; only those started in a
 * terminal unless `includeHeadless` is set.
 */
export function listLocalSessions(cwd: string, options: { env?: NodeJS.ProcessEnv; limit?: number; includeHeadless?: boolean } = {}): LocalSession[] {
  const dir = claudeProjectDir(cwd, options.env);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl') && SESSION_ID.test(name.slice(0, -'.jsonl'.length)))
    .map((name) => ({ name, stat: statSync(join(dir, name)) }))
    .filter((file) => file.stat.isFile() && file.stat.size > 0)
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const limit = options.limit ?? LIST_LIMIT;
  const sessions: LocalSession[] = [];
  for (const { name, stat } of options.includeHeadless ? files : files.slice(0, SCAN_LIMIT)) {
    if (sessions.length >= limit) break;
    const path = join(dir, name);
    const head = parseLines(readSlice(path, 0, Math.min(stat.size, HEAD_BYTES)));
    const fromTerminal = entrypointOf(head) !== 'sdk-cli';
    if (!fromTerminal && !options.includeHeadless) continue;
    sessions.push({ id: name.slice(0, -'.jsonl'.length), title: clip(titleOf(path, stat.size, head), TITLE_MAX), updatedAt: stat.mtimeMs, fromTerminal });
  }
  return sessions;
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

export function renderAdoptCard(sessions: LocalSession[], cwd: string, currentId: string | null, nowMs = Date.now()): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [];
  if (currentId) {
    elements.push({ tag: 'markdown', content: `这个对话现在的会话, 回电脑接着用:\n\`${resumeCommand(cwd, currentId)}\`` });
  }
  const others = sessions.filter((session) => session.id !== currentId);
  if (others.length === 0) {
    elements.push({ tag: 'markdown', content: `${shortCwd(cwd)} 下没有在终端里开的 Claude Code 会话. 先 /cwd 切到电脑上用的那个目录再试.` });
  } else {
    elements.push({ tag: 'markdown', content: `${shortCwd(cwd)} 下最近在终端里开的 Claude Code 会话 (不含机器人和脚本跑的), 接上后这个对话的下一条消息就接着它聊:`, text_size: 'notation' });
    for (const session of others) {
      const open = nowMs - session.updatedAt < RECENT_MS ? ' · ⚠️ 电脑上可能还开着' : '';
      elements.push({
        tag: 'column_set',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `**${session.title}**\n\`${session.id.slice(0, 8)}\` · ${formatTime(session.updatedAt)}${open}` }] },
          { tag: 'column', width: 'auto', vertical_align: 'center', elements: [buttonRow([callbackButton('接上', { action: ADOPT_SESSION_ACTION, requestId: session.id })])] },
        ],
      });
    }
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: '接续电脑上的会话' } },
    header: { title: { tag: 'plain_text', content: '🔗 接续电脑上的 Claude Code 会话' }, template: 'blue' },
    body: { elements },
  };
}

export type AdoptScope = { store: BindingStore; botId: string; userOpenId: string; threadId: string };

/**
 * Binds the thread to a local session of `cwd`: the current claude-code session is saved like
 * /new does, then the next message resumes `sessionId`. Returns the reply text.
 */
export function adoptLocalSession(scope: AdoptScope, cwd: string, key: string, options: { env?: NodeJS.ProcessEnv; nowMs?: number } = {}): string {
  // An explicit id may name any session, a bot run included.
  const sessions = listLocalSessions(cwd, { env: options.env, limit: Number.MAX_SAFE_INTEGER, includeHeadless: true });
  const matches = sessions.filter((session) => session.id.startsWith(key.toLowerCase()));
  if (matches.length === 0) return `${shortCwd(cwd)} 下没有以 ${key} 开头的 Claude Code 会话, 发 /adopt 看列表`;
  if (matches.length > 1) return `有 ${matches.length} 个会话以 ${key} 开头, 多写几位`;
  const target = matches[0]!;
  const { store, botId, userOpenId, threadId } = scope;
  if (store.getContinuation(botId, userOpenId, threadId, 'claude-code') === target.id) {
    return `这个对话已经接着「${target.title}」了`;
  }
  const archived = archiveCurrentSession(scope, 'claude-code', options.nowMs);
  store.setCurrentAgent(botId, userOpenId, threadId, 'claude-code');
  // Claude finds a session by the directory it runs in: the thread must run where the session lives.
  store.setCurrentCwd(botId, userOpenId, threadId, cwd);
  store.upsertContinuation(botId, userOpenId, threadId, 'claude-code', target.id);
  const open = target.fromTerminal && (options.nowMs ?? Date.now()) - target.updatedAt < RECENT_MS;
  return [
    `已接上「${target.title}」, 下一条消息接着它聊`,
    ...(open ? ['⚠️ 它刚刚还在写, 电脑上可能还开着: 两边不要同时用, 先退出电脑上的那个'] : []),
    ...(archived ? [`刚才的会话存为「${archived}」, /switch ${archived} 可以切回去`] : []),
    `回电脑接着用: \`${resumeCommand(cwd, target.id)}\``,
  ].join('\n');
}
