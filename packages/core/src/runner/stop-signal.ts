import { readFileSync, writeFileSync } from 'node:fs';

/**
 * Why a run was asked to stop. The stop.signal file may also hold a bare timestamp
 * (older bots, /stop-all) or a reason this module does not know; both read as a user stop.
 */
export type StopReason = 'user' | 'shutdown';

const STOP_MESSAGES: Record<StopReason, string> = {
  user: 'stopped by user',
  shutdown: 'stopped because wb-bot shut down (restart, service reinstall or uninstall)',
};

export function writeStopSignal(path: string, reason: StopReason, now = Date.now()): void {
  writeFileSync(path, JSON.stringify({ issuedAt: new Date(now).toISOString(), reason }));
}

export function readStopReason(path: string): StopReason {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'user';
    throw error;
  }
  try {
    const reason = (JSON.parse(raw) as { reason?: unknown } | null)?.reason;
    return reason === 'shutdown' ? 'shutdown' : 'user';
  } catch (error) {
    if (error instanceof SyntaxError) return 'user';
    throw error;
  }
}

export function stopMessage(reason: StopReason): string {
  return STOP_MESSAGES[reason];
}
