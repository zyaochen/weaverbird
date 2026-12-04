import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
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
