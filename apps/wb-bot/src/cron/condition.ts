import { spawn } from 'node:child_process';

/** `--if` commands longer than this are refused when the task is added. */
export const CONDITION_MAX_CHARS = 1000;
export const CONDITION_TIMEOUT_MS = 60_000;
/** Output kept for the log; the rest is dropped as it arrives. */
const OUTPUT_KEEP_CHARS = 2000;

export type ConditionResult = {
  /** Exited 0 within the timeout. */
  passed: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** The first stdout + stderr, for the log. */
  output: string;
  /** The command could not be started (cwd gone, /bin/sh missing). */
  error?: string;
};

export type ConditionOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/**
 * Runs a task's `--if` command with `/bin/sh -c` in the task's directory. The command is the
 * owner's own, set with /cron; it runs in its own process group so a timeout also stops what it
 * started. Never rejects.
 */
export function runCondition(command: string, options: ConditionOptions): Promise<ConditionResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: Omit<ConditionResult, 'output' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, timedOut, output: output.trim() });
    };
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const keep = (chunk: Buffer) => {
      if (output.length < OUTPUT_KEEP_CHARS) output += chunk.toString('utf8').slice(0, OUTPUT_KEEP_CHARS - output.length);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        // ESRCH: the group is already gone. Otherwise at least stop the shell.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    }, options.timeoutMs ?? CONDITION_TIMEOUT_MS);
    timer.unref?.();
    child.on('error', (error) => finish({ passed: false, exitCode: null, signal: null, error: error.message }));
    // `exit`, not `close`: something the command left running in the background may keep the pipes open.
    child.on('exit', (code, signal) => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ passed: code === 0 && !timedOut, exitCode: code, signal });
    });
  });
}
