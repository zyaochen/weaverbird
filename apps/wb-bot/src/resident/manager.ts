import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  appendAhead,
  listResidentRecords,
  readResidentRecord,
  removeResidentRecord,
  residentDir,
  residentKey,
  residentRecordPath,
  residentSessionName,
  residentSocket,
  writeResidentRecord,
  type ResidentRecord,
} from '../../../../packages/core/src/resident/registry.js';
import { paneTarget } from '../../../../packages/core/src/resident/session.js';
import { Tmux, tmuxBinary, tmuxRunner, writeTmuxConfig } from '../../../../packages/core/src/resident/tmux.js';
import { readClaudeProcessState } from '../../../../packages/core/src/resident/claude-files.js';

/**
 * WB_CLAUDE_BACKEND: `resident` (default) keeps each conversation's claude running in tmux and
 * types the messages into it; `print` runs `claude -p` per message as before. Without tmux the
 * bot falls back to `print`.
 */
export function claudeBackendSetting(env: NodeJS.ProcessEnv = process.env): 'resident' | 'print' {
  return (env['WB_CLAUDE_BACKEND'] ?? '').trim().toLowerCase() === 'print' ? 'print' : 'resident';
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Most claudes kept running at once (WB_RESIDENT_MAX, default 8). */
export function residentMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env['WB_RESIDENT_MAX'], 8);
}

/** Minutes a claude may sit idle before it is stopped (WB_RESIDENT_IDLE_MINUTES, default 120). */
export function residentIdleMinutes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env['WB_RESIDENT_IDLE_MINUTES'], 120);
}

/** The tmux binary as an absolute path when it can be found on PATH, so runs started by a service find it too. */
export function resolveTmux(env: NodeJS.ProcessEnv = process.env): string | null {
  const bin = tmuxBinary(env);
  const candidates = isAbsolute(bin) ? [bin] : (env['PATH'] ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['-V'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // not runnable
    }
  }
  return null;
}

export type ResidentPaths = { dir: string; socket: string; tmuxConfig: string; tmuxBin: string };

/** The bot side of resident claudes: where they are kept, and what the bot does to them between turns. */
export class ResidentClaudes {
  readonly paths: ResidentPaths;
  private readonly tmux: Tmux;

  constructor(dataDir: string, botId: string, tmuxBin: string) {
    const dir = residentDir(dataDir, botId);
    const tmuxConfig = writeTmuxConfig(join(dir, 'tmux.conf'));
    const socket = residentSocket(botId);
    this.paths = { dir, socket, tmuxConfig, tmuxBin };
    this.tmux = new Tmux(tmuxRunner({ socket, config: tmuxConfig, bin: tmuxBin }));
  }

  keyFor(userOpenId: string, threadId: string, botId: string): string {
    return residentKey(botId, userOpenId, threadId);
  }

  record(key: string): ResidentRecord | null {
    return readResidentRecord(residentRecordPath(this.paths.dir, key));
  }

  /** A turn of this conversation's claude is running now. */
  turnRunning(key: string): boolean {
    const turn = this.record(key)?.turn;
    return Boolean(turn && !turn.endedAt);
  }

  /**
   * Types a message into the running turn's claude, which takes it after its current step. The
   * bridge of that turn is told first, so the card stays open until claude has answered it.
   */
  async typeAhead(key: string, text: string): Promise<void> {
    const record = this.record(key);
    if (!record || !(await this.tmux.hasSession(record.name))) throw new Error('claude is not running');
    const target = paneTarget(record.name);
    if (!(await this.tmux.bracketedPaste(target))) throw new Error('claude is not reading input');
    appendAhead(this.paths.dir, key, text);
    await this.tmux.paste(target, text);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await this.tmux.sendKeys(target, 'Enter');
  }

  /**
   * Types a slash command into the conversation's claude when it is running and idle, with no
   * card (/idlecompact). False when there is no such claude.
   */
  async typeWhenIdle(key: string, text: string): Promise<boolean> {
    const record = this.record(key);
    if (!record || (record.turn && !record.turn.endedAt) || !record.claudePid) return false;
    if (!(await this.tmux.hasSession(record.name))) return false;
    const target = paneTarget(record.name);
    const state = readClaudeProcessState(record.claudePid);
    if (!state || state.status === 'busy' || !(await this.tmux.bracketedPaste(target))) return false;
    await this.tmux.paste(target, text);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await this.tmux.sendKeys(target, 'Enter');
    return true;
  }

  /**
   * Stops claudes idle longer than `idleMs`, and forgets records whose tmux session is gone. A
   * turn the bot is not running (its bridge died) is marked over.
   */
  async reap(idleMs: number, activeRunIds: ReadonlySet<string>, now = Date.now()): Promise<string[]> {
    const live = new Set(await this.tmux.listSessions());
    const stopped: string[] = [];
    for (const record of listResidentRecords(this.paths.dir)) {
      if (!live.has(record.name)) {
        removeResidentRecord(this.paths.dir, record.key);
        continue;
      }
      if (record.turn && !record.turn.endedAt && !activeRunIds.has(record.turn.runId)) {
        record.turn = { ...record.turn, endedAt: now };
        writeResidentRecord(this.paths.dir, record);
      }
      const running = record.turn && !record.turn.endedAt;
      if (running || now - record.lastUsedAt < idleMs) continue;
      await this.tmux.killSession(record.name);
      removeResidentRecord(this.paths.dir, record.key);
      stopped.push(record.name);
    }
    return stopped;
  }

  /** At startup: stops claudes on the bot's tmux server that no record knows about. */
  async reconcile(): Promise<string[]> {
    const known = new Set(listResidentRecords(this.paths.dir).map((record) => record.name));
    const orphans = (await this.tmux.listSessions()).filter((name) => name.startsWith('wb-') && !known.has(name));
    for (const name of orphans) await this.tmux.killSession(name);
    return orphans;
  }

  /** The conversation's screen as tmux shows it, with colours; null when its claude is not running. */
  async screen(key: string): Promise<{ text: string; width: number; height: number } | null> {
    const record = this.record(key);
    if (!record || !(await this.tmux.hasSession(record.name))) return null;
    const target = paneTarget(record.name);
    try {
      const [text, size] = await Promise.all([this.tmux.capture(target, { escapes: true, asShown: true }), this.tmux.paneSize(target)]);
      return { text, width: size?.width ?? 0, height: size?.height ?? 0 };
    } catch {
      return null;
    }
  }

  /** Stops the conversation's claude now (it restarts with --resume on the next message). */
  async stop(key: string): Promise<void> {
    await this.tmux.killSession(residentSessionName(key));
    removeResidentRecord(this.paths.dir, key);
  }
}
