import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A thin layer over the tmux CLI. Each bot keeps its claude sessions on its own server
 * (`tmux -L <socket>`), so they never mix with the user's own tmux sessions.
 */

export type TmuxResult = { code: number; stdout: string; stderr: string };
export type TmuxRunner = (args: readonly string[], input?: string) => Promise<TmuxResult>;

export function tmuxBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env['WB_TMUX_BIN']?.trim() || 'tmux';
}

/** Runs `tmux [-L socket] [-f config] <args>`; never rejects. */
/** `socket` is a server name (`-L`), `socketPath` a socket file (`-S`); neither is the default server. */
export function tmuxRunner(options: { socket?: string; socketPath?: string; config?: string; bin?: string } = {}): TmuxRunner {
  const prefix = [
    ...(options.socketPath ? ['-S', options.socketPath] : options.socket ? ['-L', options.socket] : []),
    ...(options.config ? ['-f', options.config] : []),
  ];
  const bin = options.bin ?? tmuxBinary();
  return (args, input) => new Promise((resolve) => {
    const child = execFile(bin, [...prefix, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 127) : 0;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? (error ? error.message : '') });
    });
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** `tmux -V`, or null when tmux is not installed. */
export async function tmuxVersion(bin = tmuxBinary()): Promise<string | null> {
  const result = await tmuxRunner({ bin })(['-V']);
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Server options for the bot's sessions; read when the server starts. */
const SERVER_CONFIG = [
  'set -g history-limit 50000',
  'set -g remain-on-exit on',
  'set -g status off',
  // window-size manual is set on each session instead: in the config it makes tmux 3.4 exit.
  'set -g default-size 200x50',
  'set -sg escape-time 10',
].join('\n');

export function writeTmuxConfig(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${SERVER_CONFIG}\n`);
  return path;
}

export type NewSessionOptions = {
  name: string;
  cwd: string;
  /** Run directly (argv), not through a shell. */
  command: readonly string[];
  env?: Record<string, string>;
  width?: number;
  height?: number;
};

export class TmuxError extends Error {}

/** Control characters other than newline and tab; ESC would let a message end a bracketed paste. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export class Tmux {
  constructor(private readonly run: TmuxRunner) {}

  private async ok(args: readonly string[], input?: string): Promise<string> {
    const result = await this.run(args, input);
    if (result.code !== 0) throw new TmuxError(`tmux ${args[0]} failed: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
    return result.stdout;
  }

  async hasSession(name: string): Promise<boolean> {
    return (await this.run(['has-session', '-t', `=${name}`])).code === 0;
  }

  async listSessions(): Promise<string[]> {
    const result = await this.run(['list-sessions', '-F', '#{session_name}']);
    // No server running yet reads as no sessions.
    if (result.code !== 0) return [];
    return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  }

  async newSession(options: NewSessionOptions): Promise<void> {
    if (!existsSync(options.cwd)) throw new TmuxError(`cwd does not exist: ${options.cwd}`);
    const env = Object.entries(options.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    await this.ok([
      'new-session', '-d', '-s', options.name,
      '-x', String(options.width ?? 200), '-y', String(options.height ?? 50),
      '-c', options.cwd,
      ...env,
      '--',
      ...options.command,
    ]);
    // Someone attaching to look does not resize claude's screen.
    await this.run(['set-option', '-t', `=${options.name}`, 'window-size', 'manual']);
  }

  async killSession(name: string): Promise<void> {
    await this.run(['kill-session', '-t', `=${name}`]);
  }

  /** The pane's process id (0 once it has exited) and whether it has exited (kept by remain-on-exit). */
  /** The server's socket file, so another process can reach the same server; null when none runs. */
  async socketPath(): Promise<string | null> {
    const result = await this.run(['display-message', '-p', '#{socket_path}']);
    return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  }

  /** Every live pane of the server, with where it is (`session:window.pane`). */
  async listPanes(): Promise<Array<{ pane: string; pid: number; where: string }>> {
    const result = await this.run(['list-panes', '-a', '-F', '#{pane_id}|#{pane_pid}|#{pane_dead}|#{session_name}:#{window_index}.#{pane_index}']);
    if (result.code !== 0) return [];
    return result.stdout.split('\n').flatMap((line) => {
      const [pane = '', pid = '', dead = '', ...where] = line.split('|');
      return pane.startsWith('%') && dead !== '1' && Number(pid) > 0 ? [{ pane, pid: Number(pid), where: where.join('|') }] : [];
    });
  }

  async paneInfo(target: string): Promise<{ pid: number; dead: boolean; deadStatus: number | null } | null> {
    const result = await this.run(['display-message', '-p', '-t', target, '#{pane_pid}|#{pane_dead}|#{pane_dead_status}']);
    if (result.code !== 0) return null;
    const [pid = '', dead = '', status = ''] = result.stdout.replace(/\n$/, '').split('|');
    const parsedPid = Number(pid) || 0;
    const isDead = dead === '1';
    if (!isDead && parsedPid <= 0) return null;
    return { pid: parsedPid, dead: isDead, deadStatus: status === '' ? null : Number(status) };
  }

  /**
   * The pane's text: the visible screen, or with `history` that many lines of scrollback too;
   * `asShown` keeps long lines wrapped the way the screen shows them.
   */
  async capture(target: string, options: { escapes?: boolean; history?: number; asShown?: boolean } = {}): Promise<string> {
    return this.ok([
      'capture-pane', '-p', ...(options.asShown ? [] : ['-J']), '-t', target,
      ...(options.escapes ? ['-e'] : []),
      ...(options.history ? ['-S', `-${options.history}`] : []),
    ]);
  }

  /**
   * Pastes text into the pane as one bracketed paste, so newlines, `;` and `@` arrive as typed
   * text instead of keys. Line ends stay line feeds (`-r`): claude takes a line feed as a line
   * break and not as Enter, in its input box and on a dialog alike, so a paste that goes out
   * without brackets (tmux before 3.7 cannot tell whether claude asked for them) is still one
   * prompt. Nothing is pasted into a pane whose process has exited.
   */
  async paste(target: string, text: string): Promise<void> {
    const clean = text.replace(/\r\n?/g, '\n').replace(CONTROL, '');
    const buffer = `wb-${process.pid}-${Date.now()}`;
    await this.ok(['load-buffer', '-b', buffer, '-'], clean);
    await this.ok(['if-shell', '-F', '-t', target, '#{pane_dead}', '', `paste-buffer -p -r -d -b ${buffer} -t ${target}`]);
    // Left over when the pane was dead.
    await this.run(['delete-buffer', '-b', buffer]);
  }

  /** Sends tmux key names (`Enter`, `Escape`, `C-c`, `Down`). */
  async sendKeys(target: string, ...keys: string[]): Promise<void> {
    await this.ok(['send-keys', '-t', target, ...keys]);
  }

  /** Appends the pane's output to a file (`cat >> file`); null stops it. */
  async pipePane(target: string, file: string | null): Promise<void> {
    if (file === null) {
      await this.ok(['pipe-pane', '-t', target]);
      return;
    }
    await this.ok(['pipe-pane', '-O', '-t', target, `cat >> ${shellQuote(file)}`]);
  }

  /** The program in the pane has turned bracketed paste on: it is reading its input box. */
  /**
   * Whether the pane's program has bracketed paste on, which claude turns on with its input box.
   * null when tmux cannot tell: the format came in tmux 3.7, and older ones print nothing for it.
   */
  async bracketedPaste(target: string): Promise<boolean | null> {
    const result = await this.run(['display-message', '-p', '-t', target, '#{bracket_paste_flag}']);
    if (result.code !== 0) return false;
    const flag = result.stdout.trim();
    return flag === '' ? null : flag === '1';
  }

  async paneSize(target: string): Promise<{ width: number; height: number } | null> {
    const result = await this.run(['display-message', '-p', '-t', target, '#{pane_width} #{pane_height}']);
    if (result.code !== 0) return null;
    const [width, height] = result.stdout.trim().split(' ').map(Number);
    return width && height ? { width, height } : null;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
