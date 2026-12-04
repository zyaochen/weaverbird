import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { restartRequestPath, restartStatusPath } from '../../../packages/core/src/paths.js';

/**
 * Restart once idle. `wb-bot service restart` writes a request file; the bot holds new messages
 * (they queue and run after the restart), and once no run is left it exits so that launchd /
 * systemd starts it again. It answers through a status file. Deleting the request, or the
 * deadline passing, calls it off and the held messages run.
 */
export type RestartRequest = { id: string; requestedAt: number; deadline: number };

export type RestartState = 'waiting' | 'restarting' | 'timeout' | 'cancelled';

export type RestartStatus = { id: string; state: RestartState; activeRuns: number; at: number };

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

export function parseRestartRequest(value: unknown): RestartRequest | null {
  if (!value || typeof value !== 'object') return null;
  const { id, requestedAt, deadline } = value as Partial<RestartRequest>;
  if (typeof id !== 'string' || typeof requestedAt !== 'number' || typeof deadline !== 'number') return null;
  return { id, requestedAt, deadline };
}

export function parseRestartStatus(value: unknown): RestartStatus | null {
  if (!value || typeof value !== 'object') return null;
  const { id, state, activeRuns, at } = value as Partial<RestartStatus>;
  if (typeof id !== 'string' || typeof activeRuns !== 'number' || typeof at !== 'number') return null;
  if (state !== 'waiting' && state !== 'restarting' && state !== 'timeout' && state !== 'cancelled') return null;
  return { id, state, activeRuns, at };
}

export function readRestartRequest(dataDir: string, botId: string): RestartRequest | null {
  return parseRestartRequest(readJson(restartRequestPath(dataDir, botId)));
}

export function writeRestartRequest(dataDir: string, botId: string, request: RestartRequest): void {
  writeJson(restartRequestPath(dataDir, botId), request);
}

/**
 * Asks the bot to restart once idle without following it (`wb-bot service restart` follows it).
 * Used where nobody can wait: the bot asking itself after /upgrade now, or a CLI run inside a bot run.
 */
export function requestIdleRestart(dataDir: string, botId: string, timeoutMs: number, now: number = Date.now()): RestartRequest {
  const request: RestartRequest = { id: randomUUID(), requestedAt: now, deadline: now + timeoutMs };
  writeRestartRequest(dataDir, botId, request);
  return request;
}

export function removeRestartRequest(dataDir: string, botId: string): void {
  rmSync(restartRequestPath(dataDir, botId), { force: true });
}

export function readRestartStatus(dataDir: string, botId: string): RestartStatus | null {
  return parseRestartStatus(readJson(restartStatusPath(dataDir, botId)));
}

export function writeRestartStatus(dataDir: string, botId: string, status: RestartStatus): void {
  writeJson(restartStatusPath(dataDir, botId), status);
}

/** What the watcher needs from the bot. */
export interface RestartHold {
  /** On: new messages queue instead of starting. Off: they and what queued meanwhile start. */
  holdForRestart(on: boolean): void;
  /** Runs going or starting; the bot restarts when this is 0. */
  activeRunCount(): number;
}

const WATCH_INTERVAL_MS = 2_000;

/** Bot side: polls the request file and restarts the bot once it is idle. */
export class IdleRestartWatcher {
  private current: RestartRequest | null = null;
  private lastStatus = '';
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: {
    dataDir: string;
    botId: string;
    bot: RestartHold;
    onRestart: () => void;
    now?: () => number;
  }) {}

  /** A request left by an earlier process is not for this one. */
  start(intervalMs = WATCH_INTERVAL_MS): void {
    removeRestartRequest(this.opts.dataDir, this.opts.botId);
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): void {
    const { dataDir, botId, bot } = this.opts;
    const request = readRestartRequest(dataDir, botId);
    if (!request || (this.current && request.id !== this.current.id)) {
      if (this.current) this.end('cancelled');
      if (!request) return;
    }
    if (!this.current) {
      this.current = request;
      bot.holdForRestart(true);
    }
    if ((this.opts.now ?? Date.now)() > request.deadline) {
      this.end('timeout');
      removeRestartRequest(dataDir, botId);
      return;
    }
    const activeRuns = bot.activeRunCount();
    if (activeRuns > 0) {
      this.report('waiting', activeRuns);
      return;
    }
    this.report('restarting', 0);
    removeRestartRequest(dataDir, botId);
    this.stop();
    this.opts.onRestart();
  }

  private end(state: 'timeout' | 'cancelled'): void {
    this.report(state, this.opts.bot.activeRunCount());
    this.current = null;
    this.lastStatus = '';
    this.opts.bot.holdForRestart(false);
  }

  private report(state: RestartState, activeRuns: number): void {
    if (!this.current) return;
    const key = `${this.current.id}:${state}:${activeRuns}`;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    writeRestartStatus(this.opts.dataDir, this.opts.botId, { id: this.current.id, state, activeRuns, at: (this.opts.now ?? Date.now)() });
  }
}
