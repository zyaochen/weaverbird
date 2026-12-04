import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ARTIFACT_MAX_BYTES } from '../feishu/artifacts.js';
import { dropSpool, takeSpoolFiles, writeSpoolFile } from './spool.js';

/**
 * Messages an agent posts to its own conversation while it runs (`wb-bot send`).
 *
 * The command runs inside the agent's process tree and has no Feishu credentials: it drops one
 * JSON file per message under `<dataDir>/agent-send/<runId>/` (see spool.ts), and the bot, which
 * knows the run's conversation, sends them in order. A run can only reach its own conversation.
 */

export const SEND_TEXT_MAX_CHARS = 4000;
/** Per run, so a looping agent cannot flood the chat. */
export const SEND_MAX_PER_RUN = 30;

export type SendRequest = { text: string } | { path: string };

/** Checks a request before it is queued; returns why it cannot be sent, or null. */
export function sendRequestProblem(request: SendRequest): string | null {
  if ('text' in request) {
    if (!request.text.trim()) return '消息是空的';
    if (request.text.length > SEND_TEXT_MAX_CHARS) return `文字超过 ${SEND_TEXT_MAX_CHARS} 字, 拆成几条发, 或写进文件用 --file 发`;
    return null;
  }
  if (!isAbsolute(request.path)) return `需要绝对路径: ${request.path}`;
  if (!existsSync(request.path) || !statSync(request.path).isFile()) return `文件不存在: ${request.path}`;
  if (statSync(request.path).size > ARTIFACT_MAX_BYTES) return `文件超过 ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB: ${request.path}`;
  return null;
}

/** Queues one message; the file appears atomically, so the bot never reads half of it. */
export function writeSendRequest(dataDir: string, runId: string, request: SendRequest): void {
  const problem = sendRequestProblem(request);
  if (problem) throw new Error(problem);
  writeSpoolFile(dataDir, 'agent-send', runId, request);
}

/** The run's queued messages, oldest first, removed from the outbox. Unreadable files are dropped. */
export function takeSendRequests(dataDir: string, runId: string): SendRequest[] {
  const out: SendRequest[] = [];
  for (const parsed of takeSpoolFiles(dataDir, 'agent-send', runId)) {
    if (typeof parsed['text'] === 'string') out.push({ text: parsed['text'] });
    else if (typeof parsed['path'] === 'string') out.push({ path: parsed['path'] });
  }
  return out;
}

/** Messages queued after the run ended are not sent. */
export function dropSendRequests(dataDir: string, runId: string): void {
  dropSpool(dataDir, 'agent-send', runId);
}

/** `wb-bot send` arguments: `--file <path>` (repeatable) and the rest as text. */
export function parseSendArgs(argv: readonly string[], cwd: string): SendRequest[] {
  const requests: SendRequest[] = [];
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--file' || arg === '--image') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 后面要跟文件路径`);
      requests.push({ path: resolve(cwd, value) });
      continue;
    }
    words.push(arg);
  }
  const text = words.join(' ');
  return text.trim() ? [{ text }, ...requests] : requests;
}
