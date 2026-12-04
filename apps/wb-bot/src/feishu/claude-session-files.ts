import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalGateDir } from '../../../../packages/core/src/paths.js';
import { claudeProjectDir } from '../commands/adopt.js';

/** What claude prints when `--resume` names a session it has no file for. */
const MISSING_SESSION = /No conversation found with session ID/;

export function isMissingClaudeSession(message: string): boolean {
  return MISSING_SESSION.test(message);
}

/**
 * claude keeps a session under the directory it ran in, so after the conversation's cwd moves
 * (/worktree) `--resume` would not find it. Copies the session file to the new directory's place,
 * replacing an older copy there. Returns true when it copied.
 */
export function carryClaudeSession(fromCwd: string, toCwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return false;
  const source = join(claudeProjectDir(fromCwd, env), `${sessionId}.jsonl`);
  if (!existsSync(source)) return false;
  mkdirSync(claudeProjectDir(toCwd, env), { recursive: true });
  copyFileSync(source, join(claudeProjectDir(toCwd, env), `${sessionId}.jsonl`));
  return true;
}

/**
 * Up to 0.2.0 the bot ran claude with its own config dir, `<dataDir>/approval-gate/claude`, so the
 * sessions of those runs are there and claude, now running with the user's config, cannot resume
 * them. Copies the session about to be resumed over when it is only in the old place. Returns true
 * when it copied.
 */
export function restoreLegacyClaudeSession(dataDir: string, cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return false;
  const target = join(claudeProjectDir(cwd, env), `${sessionId}.jsonl`);
  if (existsSync(target)) return false;
  const legacy = join(claudeProjectDir(cwd, { CLAUDE_CONFIG_DIR: join(approvalGateDir(dataDir), 'claude') }), `${sessionId}.jsonl`);
  if (!existsSync(legacy)) return false;
  mkdirSync(claudeProjectDir(cwd, env), { recursive: true });
  copyFileSync(legacy, target);
  return true;
}

/** One prompt of a claude session, as /rewind lists it. */
export type ClaudeTurn = {
  text: string;
  /** The assistant message just before the prompt: `--resume-session-at` it to drop this turn and the ones after. */
  cutAfter: string | null;
};

type SessionEntry = {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: unknown };
};

/** What claude records as the user's message for its own bookkeeping: slash command echoes and their output. */
const COMMAND_ECHO = /^<(command-name|command-message|local-command-)/;

function promptText(entry: SessionEntry): string | null {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) return null;
  const content = entry.message?.content;
  if (typeof content === 'string') return COMMAND_ECHO.test(content.trimStart()) ? null : content;
  if (!Array.isArray(content)) return null;
  const blocks = content as Array<{ type?: string; text?: unknown }>;
  // A tool result comes back as a user message too; it is not a prompt.
  if (blocks.some((block) => block.type === 'tool_result')) return null;
  const text = blocks.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text as string).join('\n');
  return text && !COMMAND_ECHO.test(text.trimStart()) ? text : null;
}

/**
 * The prompts of a claude session, oldest first, along the branch the session continues from (the
 * last entry's chain). Stops at a compaction: nothing before it can be resumed from. Null when the
 * session file is not there.
 */
export function listClaudeTurns(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): ClaudeTurn[] | null {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const path = join(claudeProjectDir(cwd, env), `${sessionId}.jsonl`);
  if (!existsSync(path)) return null;
  const byUuid = new Map<string, SessionEntry>();
  let last: SessionEntry | undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let entry: SessionEntry;
    try {
      entry = JSON.parse(line) as SessionEntry;
    } catch {
      continue; // a line claude was still writing
    }
    if (!entry.uuid || entry.isSidechain) continue;
    byUuid.set(entry.uuid, entry);
    last = entry;
  }
  const chain: SessionEntry[] = [];
  const seen = new Set<string>();
  for (let entry = last; entry?.uuid && !seen.has(entry.uuid); entry = entry.parentUuid ? byUuid.get(entry.parentUuid) : undefined) {
    seen.add(entry.uuid);
    chain.push(entry);
  }
  chain.reverse();
  const turns: ClaudeTurn[] = [];
  let lastAssistant: string | null = null;
  for (const entry of chain) {
    if (entry.type === 'assistant') lastAssistant = entry.uuid ?? null;
    const text = promptText(entry);
    if (text !== null) turns.push({ text, cutAfter: lastAssistant });
  }
  return turns;
}
