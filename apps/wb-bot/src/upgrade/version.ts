import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_NAME = '@zyaochen/weaverbird';
/** Mirrors lag behind npmjs.org, so version checks and installs always name it. */
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org';

type ParsedVersion = { core: [number, number, number]; pre: string[] };

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(raw.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

export function isValidVersion(raw: string): boolean {
  return parseVersion(raw) !== null;
}

function comparePreId(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semver precedence: -1 when a < b, 0 when equal, 1 when a > b. A pre-release sorts before its
 * release (0.3.0-beta.1 < 0.3.0); build metadata is ignored. Throws on a string that is not x.y.z.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`not a version: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i]! < pb.core[i]! ? -1 : 1;
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) {
    if (pa.pre.length === pb.pre.length) return 0;
    return pa.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const c = comparePreId(pa.pre[i]!, pb.pre[i]!);
    if (c !== 0) return c < 0 ? -1 : 1;
  }
  return 0;
}

const versionCache = new Map<string, string>();

/**
 * The version of the package this code belongs to: the nearest package.json named
 * @zyaochen/weaverbird above this file (the npm package root, or the repo root in a checkout).
 * Read once: after `npm i -g` the file on disk is the new version, the code running is not.
 */
export function runningVersion(fromUrl: string = import.meta.url): string {
  const cached = versionCache.get(fromUrl);
  if (cached) return cached;
  const version = readPackageVersion(fromUrl);
  versionCache.set(fromUrl, version);
  return version;
}

function readPackageVersion(fromUrl: string): string {
  let dir = dirname(fileURLToPath(fromUrl));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === PACKAGE_NAME && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // No package.json here, or not ours: keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return 'unknown';
    dir = parent;
  }
}
