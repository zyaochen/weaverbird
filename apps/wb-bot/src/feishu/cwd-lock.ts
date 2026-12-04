import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CACHE_MS = 10_000;
const cache = new Map<string, { key: string; at: number }>();

/**
 * What two runs that may write files must not share: the git work tree the directory is in, or the
 * directory itself outside git. Two runs in different subdirectories of one repo still share its
 * index and branch, so they count as the same place.
 */
export function cwdLockKey(cwd: string, now = Date.now()): string {
  const cached = cache.get(cwd);
  if (cached && now - cached.at < CACHE_MS) return cached.key;
  const key = resolveLockKey(cwd);
  cache.set(cwd, { key, at: now });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return key;
}

function resolveLockKey(cwd: string): string {
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    return cwd;
  }
  // Walk up to the nearest `.git` (a directory, or a file in worktrees and submodules) without
  // spawning git: this runs before every run starts and must not block the event loop.
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (dirname(at) === at) return dir;
  }
}

/** WB_CWD_LOCK=off lets runs of different conversations write in the same place at once. */
export function cwdLockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['WB_CWD_LOCK'] !== 'off';
}
