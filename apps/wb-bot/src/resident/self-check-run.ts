import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { splitCommand } from '../agent-registry.js';
import { probeResident, residentProbeResult } from '../cli/doctor.js';
import type { SelfCheckResult } from './self-check.js';

/**
 * The self-check as the bot runs it: the claude of WB_CLAUDE_COMMAND, in the bot's own environment,
 * on a tmux server of the check's own. `abort` stops the check's claude, and each run first stops
 * what a bot that died mid-check left behind.
 */
export function botResidentProbe(opts: { dataDir: string; botId: string; tmuxBin: string; env?: NodeJS.ProcessEnv }): {
  probe: () => Promise<SelfCheckResult>;
  abort: () => void;
} {
  const socket = `wbcheck-${opts.botId}`;
  const abort = (): void => {
    try {
      execFileSync(opts.tmuxBin, ['-L', socket, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // no such server: nothing was running
    }
  };
  const probe = async (): Promise<SelfCheckResult> => {
    abort();
    const { head, prepend } = splitCommand(((opts.env ?? process.env)['WB_CLAUDE_COMMAND'] ?? '').trim() || 'claude');
    const result = await probeResident({ command: [head, ...prepend], tmux: opts.tmuxBin, cwd: join(opts.dataDir, 'doctor-probe'), extraEnv: {} }, socket);
    const { status, detail, notes } = residentProbeResult(result);
    return { status, detail, ...(notes ? { notes } : {}), ...(result.start.ok && result.start.version ? { version: result.start.version } : {}) };
  };
  return { probe, abort };
}
