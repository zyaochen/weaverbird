import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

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
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5_000 });
  const top = result.status === 0 ? result.stdout.trim() : '';
  const path = top || cwd;
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** WB_CWD_LOCK=off lets runs of different conversations write in the same place at once. */
export function cwdLockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['WB_CWD_LOCK'] !== 'off';
}
