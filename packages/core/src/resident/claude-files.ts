import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Where an interactive claude keeps its state. None of this is a documented interface; it is
 * what Claude Code 2.1 writes:
 * - `<config>/sessions/<pid>.json`: one per running interactive claude, with the session id it is
 *   on now (it changes on /clear), its cwd (real path) and `status`: `busy` while a turn runs,
 *   `idle` or `shell` when it reads prompts, `waiting` while a dialog is up, with `waitingFor`
 *   saying which (`permission prompt`, `dialog open`, `input needed`, …).
 * - `<config>/projects/<cwd with non-alphanumerics as '-'>/<session id>.jsonl`: the transcript.
 */

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude');
}

export function claudeProjectDirFor(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeConfigDir(env), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** claude records the real path of the directory it runs in (`/private/tmp/x` for `/tmp/x` on macOS). */
export function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

export function transcriptPath(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeProjectDirFor(realCwd(cwd), env), `${sessionId}.jsonl`);
}

export type ClaudeProcessState = {
  pid: number;
  sessionId: string;
  cwd: string;
  /** `busy`, `idle`, `shell` (idle, with a background shell running), `waiting` (a dialog is up); absent on older versions. */
  status?: string;
  /** With `waiting`: what the dialog is. */
  waitingFor?: string;
  updatedAt?: number;
  /** The claude that wrote the file, e.g. `2.1.162`. */
  version?: string;
};

export function readClaudeProcessState(pid: number, env: NodeJS.ProcessEnv = process.env): ClaudeProcessState | null {
  const path = join(claudeConfigDir(env), 'sessions', `${pid}.json`);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (typeof raw['sessionId'] !== 'string' || typeof raw['cwd'] !== 'string') return null;
    return {
      pid,
      sessionId: raw['sessionId'],
      cwd: raw['cwd'],
      ...(typeof raw['status'] === 'string' ? { status: raw['status'] } : {}),
      ...(typeof raw['waitingFor'] === 'string' ? { waitingFor: raw['waitingFor'] } : {}),
      ...(typeof raw['updatedAt'] === 'number' ? { updatedAt: raw['updatedAt'] } : {}),
      ...(typeof raw['version'] === 'string' && raw['version'] ? { version: raw['version'] } : {}),
    };
  } catch {
    // being rewritten
    return null;
  }
}

/** Every running interactive claude that has a state file. */
export function listClaudeProcessStates(env: NodeJS.ProcessEnv = process.env): ClaudeProcessState[] {
  const dir = join(claudeConfigDir(env), 'sessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => /^(\d+)\.json$/.exec(name))
    .flatMap((match) => (match ? [readClaudeProcessState(Number(match[1]), env)] : []))
    .filter((state): state is ClaudeProcessState => state !== null);
}

export type ProcessTable = Map<number, number[]>;

/** ppid → child pids, from `ps`. */
export function readProcessTable(): ProcessTable {
  const table: ProcessTable = new Map();
  let out = '';
  try {
    out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  } catch {
    return table;
  }
  for (const line of out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || ppid === undefined || Number.isNaN(ppid)) continue;
    table.set(ppid, [...(table.get(ppid) ?? []), pid]);
  }
  return table;
}

/**
 * The claude under a pane: the pane's own process when the launcher execs claude, otherwise the
 * first descendant with a state file.
 */
export function findClaudeUnder(rootPid: number, env: NodeJS.ProcessEnv = process.env, table?: ProcessTable): ClaudeProcessState | null {
  const own = readClaudeProcessState(rootPid, env);
  if (own) return own;
  const children = table ?? readProcessTable();
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const state = readClaudeProcessState(pid, env);
    if (state) return state;
    queue.push(...(children.get(pid) ?? []));
  }
  return null;
}
