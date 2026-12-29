import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findClaudeUnder, transcriptPath, type ClaudeProcessState } from './claude-files.js';
import {
  listResidentRecords,
  residentPaneTarget,
  readResidentRecord,
  removeResidentRecord,
  residentRecordPath,
  writeResidentRecord,
  type ResidentRecord,
} from './registry.js';
import { shellQuote, type Tmux } from './tmux.js';

/** The pane of a session, matched exactly (no prefix matching of session names). */
export function paneTarget(name: string): string {
  return residentPaneTarget({ name });
}

/** Env that changes what claude does; part of the launch hash next to the command line. */
const LAUNCH_ENV_KEYS = ['ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'];

export function launchHash(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const relevant = LAUNCH_ENV_KEYS.map((key) => [key, env[key] ?? null]);
  return createHash('sha256').update(JSON.stringify({ command, cwd, relevant })).digest('hex').slice(0, 16);
}

export type StartupDialog = 'trust' | 'bypass';
const DIALOG_RETRY_MS = 3000;
const MAX_BYPASS_CONFIRM_ATTEMPTS = 3;
/** tmux before 3.7 cannot tell when the input box is up; claude idle this long stands in for it. */
const READY_SETTLE_MS = 2000;

/** Whether the launch command itself asked Claude Code for Bypass Permissions mode. */
export function commandRequestsBypass(command: readonly string[]): boolean {
  for (let i = 0; i < command.length; i++) {
    const arg = command[i];
    if (arg === '--dangerously-skip-permissions' || arg === '--allow-dangerously-skip-permissions') return true;
    if (arg === '--permission-mode=bypassPermissions') return true;
    if (arg === '--permission-mode' && command[i + 1] === 'bypassPermissions') return true;
  }
  return false;
}

/**
 * Screens claude shows before it takes input. The trust prompt and the bypass-permissions warning
 * are what a `claude -p` run never shows; the bot answers them the way that run behaves.
 */
export function detectStartupDialog(screen: string): StartupDialog | null {
  if (/Bypass Permissions mode/i.test(screen) && /Yes, I accept/i.test(screen)) return 'bypass';
  if (/trust the files in this folder|Is this a project you created or one you trust|Yes, I trust this folder|Yes, proceed/i.test(screen)) return 'trust';
  return null;
}

export type SetupPage = 'theme' | 'login' | 'api-key' | 'security-notes';
/** A setup page still up after this long is not one claude passes on its own. */
const SETUP_PAGE_MS = 2000;

/**
 * Pages of claude's first run and of its login, which a person goes through once in a terminal.
 * The bot does not answer them: which account to log in with is not its choice to make.
 */
export function detectSetupPage(screen: string): SetupPage | null {
  if (/Select login method:|Browser didn't open\? Use the url below to sign in|Paste code here if prompted/.test(screen)) return 'login';
  if (/Do you want to use this API key\?/.test(screen)) return 'api-key';
  if (/Choose the text style that looks best with your terminal/.test(screen)) return 'theme';
  if (/^\s*Security notes:/m.test(screen)) return 'security-notes';
  return null;
}

export function setupPageMessage(page: SetupPage): string {
  return `claude stopped at a setup page (${page})`;
}

export type ResidentClock = { now(): number; sleep(ms: number): Promise<void> };

export const realClock: ResidentClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type EnsureOptions = {
  tmux: Tmux;
  dir: string;
  key: string;
  name: string;
  cwd: string;
  /** claude and its flags, without the session flags. */
  command: readonly string[];
  /** Env claude starts with. */
  env: Record<string, string>;
  /** The session to continue; none starts a new one. */
  token?: string;
  /** Continue a copy of the session: `tip`, or the message to cut after. */
  fork?: string;
  /** Most claudes kept running; the least recently used idle one is stopped to make room. */
  max?: number;
  clock?: ResidentClock;
  log?: (line: string) => void;
  /** Reads claude's state file under a pane; injected by tests. */
  findClaude?: (panePid: number) => ClaudeProcessState | null;
  startupTimeoutMs?: number;
};

export type EnsureResult = { record: ResidentRecord; state: ClaudeProcessState; started: boolean };

export class ResidentStartError extends Error {
  constructor(message: string, readonly screen: string) {
    super(message);
  }
}

function sessionArgs(options: Pick<EnsureOptions, 'token' | 'fork'>): { args: string[]; newId: string | null } {
  if (!options.token) {
    const newId = randomUUID();
    return { args: ['--session-id', newId], newId };
  }
  const args = ['--resume', options.token];
  if (options.fork) {
    args.push('--fork-session');
    if (options.fork !== 'tip') args.push('--resume-session-at', options.fork);
  }
  return { args, newId: null };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Writes the script a new pane runs: it deletes itself, exports the env and execs claude. tmux
 * takes at most about 16 KB per command, which a full env and claude's arguments (a system
 * prompt among them) can pass; the script keeps both out of the tmux command. Mode 600: the env
 * holds credentials.
 */
export function writeLaunchScript(path: string, command: readonly string[], env: Record<string, string>): string {
  mkdirSync(dirname(path), { recursive: true });
  // A file left by a failed start keeps its old mode; write a new one.
  rmSync(path, { force: true });
  const exports = Object.entries(env).filter(([key]) => ENV_NAME.test(key)).map(([key, value]) => `export ${key}=${shellQuote(value)}`);
  writeFileSync(path, ['rm -f "$0"', ...exports, `exec ${command.map(shellQuote).join(' ')}`, ''].join('\n'), { mode: 0o600 });
  return path;
}

/** Stops the least recently used claudes with no turn running until there is room for one more. */
async function makeRoom(options: EnsureOptions): Promise<void> {
  const max = options.max ?? 0;
  if (max <= 0) return;
  const live = new Set(await options.tmux.listSessions());
  const others = listResidentRecords(options.dir)
    .filter((record) => record.key !== options.key && live.has(record.name))
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  let count = others.length;
  for (const record of others) {
    if (count < max) break;
    if (record.turn && !record.turn.endedAt) continue;
    options.log?.(`stopping idle claude ${record.name} to stay within ${max}`);
    await options.tmux.killSession(record.name);
    removeResidentRecord(options.dir, record.key);
    count -= 1;
  }
}

/**
 * The conversation's claude, running and waiting for input: the one already running when it was
 * started the same way on the same session, otherwise a new one (`--resume` keeps the context).
 */
export async function ensureResidentSession(options: EnsureOptions): Promise<EnsureResult> {
  const { tmux, dir, key, name } = options;
  const clock = options.clock ?? realClock;
  const findClaude = options.findClaude ?? ((pid: number) => findClaudeUnder(pid));
  const hash = launchHash(options.command, options.cwd, options.env);
  const target = paneTarget(name);
  const existing = readResidentRecord(residentRecordPath(dir, key));
  if (existing && await tmux.hasSession(name)) {
    const pane = await tmux.paneInfo(target);
    const state = pane && !pane.dead ? findClaude(pane.pid) : null;
    const same = existing.launchHash === hash && !options.fork && Boolean(options.token) && state?.sessionId === options.token;
    if (state && same) {
      const record = { ...existing, sessionId: state.sessionId, claudePid: state.pid, lastUsedAt: clock.now() };
      writeResidentRecord(dir, record);
      return { record, state, started: false };
    }
    options.log?.(`restarting claude ${name}: ${!state ? 'not running' : existing.launchHash !== hash ? 'started differently' : 'other session'}`);
  }
  await tmux.killSession(name);
  // claude prints this and exits before tmux shows it; say it the way the bot recognises.
  if (options.token && !existsSync(transcriptPath(options.cwd, options.token))) {
    throw new ResidentStartError(`No conversation found with session ID: ${options.token}`, '');
  }
  await makeRoom(options);

  const { args } = sessionArgs(options);
  const script = writeLaunchScript(join(dir, `${key}.launch.sh`), [...options.command, ...args], options.env);
  try {
    await tmux.newSession({ name, cwd: options.cwd, command: ['/bin/sh', script] });
  } catch (error) {
    // Nothing ran the script, so nothing deleted it.
    rmSync(script, { force: true });
    throw error;
  }
  const startedAt = clock.now();
  const timeout = options.startupTimeoutMs ?? 60_000;
  const allowBypassConfirm = commandRequestsBypass(options.command);
  let answered = null as { dialog: StartupDialog; at: number } | null;
  let bypassAttempts = 0;
  let idleSince: number | null = null;
  let setupSince: number | null = null;
  while (true) {
    const pane = await tmux.paneInfo(target);
    // A dead pane's last output is in the scrollback.
    const screen = await tmux.capture(target, pane?.dead ? { history: 100 } : {}).catch(() => '');
    if (!pane || pane.dead) {
      throw new ResidentStartError(`claude exited while starting${pane?.deadStatus !== null && pane?.deadStatus !== undefined ? ` (exit ${pane.deadStatus})` : ''}`, screen);
    }
    const dialog = detectStartupDialog(screen);
    if (dialog) {
      setupSince = null;
      if (dialog === 'bypass' && !allowBypassConfirm) {
        await tmux.killSession(name);
        throw new ResidentStartError('claude asked for Bypass Permissions confirmation, which this launch did not request', screen);
      }
      // Answer again if the same prompt is still up after a while.
      if (answered?.dialog !== dialog || clock.now() - answered.at > DIALOG_RETRY_MS) {
        if (dialog === 'bypass') {
          if (bypassAttempts >= MAX_BYPASS_CONFIRM_ATTEMPTS) {
            await tmux.killSession(name);
            throw new ResidentStartError(`claude stayed on Bypass Permissions confirmation after ${MAX_BYPASS_CONFIRM_ATTEMPTS} attempts`, screen);
          }
          bypassAttempts += 1;
          options.log?.(`answering claude startup prompt: ${dialog} (attempt ${bypassAttempts}/${MAX_BYPASS_CONFIRM_ATTEMPTS})`);
          await tmux.sendKeys(target, 'Down', 'Enter');
        } else {
          options.log?.(`answering claude startup prompt: ${dialog}`);
          await tmux.sendKeys(target, 'Enter');
        }
        answered = { dialog, at: clock.now() };
      }
    } else {
      const state = findClaude(pane.pid);
      // No state file yet: claude is not past its setup, so the text is a page of it and not a
      // conversation that quotes one.
      const setup = state ? null : detectSetupPage(screen);
      setupSince = setup ? setupSince ?? clock.now() : null;
      if (setup && clock.now() - setupSince! >= SETUP_PAGE_MS) {
        await tmux.killSession(name);
        throw new ResidentStartError(setupPageMessage(setup), screen);
      }
      // The state file is written before the input box is up; bracketed paste comes on with it.
      const paste = state && state.status !== 'busy' ? await tmux.bracketedPaste(target) : false;
      if (paste === null) idleSince ??= clock.now();
      else idleSince = null;
      if (state && (paste === true || (paste === null && clock.now() - idleSince! >= READY_SETTLE_MS))) {
        const record: ResidentRecord = {
          key,
          name,
          cwd: options.cwd,
          launchHash: hash,
          sessionId: state.sessionId,
          claudePid: state.pid,
          createdAt: startedAt,
          lastUsedAt: clock.now(),
          turn: null,
        };
        writeResidentRecord(dir, record);
        return { record, state, started: true };
      }
    }
    if (clock.now() - startedAt > timeout) {
      throw new ResidentStartError(`claude did not get ready within ${Math.round(timeout / 1000)}s`, screen);
    }
    await clock.sleep(300);
  }
}

/**
 * The claude of an adopted pane, ready to type into; null when the pane or its claude is gone
 * (the caller then runs the session in a claude of its own). Never starts or stops anything.
 */
export async function attachAdoptedPane(options: {
  tmux: Tmux;
  dir: string;
  record: ResidentRecord;
  clock?: ResidentClock;
  findClaude?: (panePid: number) => ClaudeProcessState | null;
}): Promise<{ record: ResidentRecord; state: ClaudeProcessState } | null> {
  const { tmux, dir, record } = options;
  if (!record.adopted) return null;
  const findClaude = options.findClaude ?? ((pid: number) => findClaudeUnder(pid));
  const pane = await tmux.paneInfo(record.adopted.pane);
  const state = pane && !pane.dead ? findClaude(pane.pid) : null;
  if (!state) return null;
  const next = { ...record, sessionId: state.sessionId, claudePid: state.pid, cwd: state.cwd, lastUsedAt: (options.clock ?? realClock).now() };
  writeResidentRecord(dir, next);
  return { record: next, state };
}
