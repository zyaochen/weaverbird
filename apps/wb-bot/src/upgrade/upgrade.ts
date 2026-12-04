import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFICIAL_REGISTRY, PACKAGE_NAME, compareVersions, isValidVersion, runningVersion } from './version.js';

const REGISTRY_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** How much of npm's output to keep for an error message. */
const OUTPUT_TAIL_CHARS = 2_000;

export type InstallLocation = {
  /** Where this code runs from, symlinks resolved. */
  path: string;
  /** `npm root -g`, symlinks resolved; null when npm could not be asked. */
  globalRoot: string | null;
  /** True when this is the package `npm i -g` put under the global root. */
  global: boolean;
};

export type InstallResult = { ok: boolean; output: string };

export interface UpgradeDeps {
  currentVersion: () => string;
  /**
   * The published version that `spec` (a dist-tag such as `latest`, or an exact version) names on
   * the official registry; null when there is no such version. Throws when the registry cannot be reached.
   */
  resolveVersion: (spec: string) => Promise<string | null>;
  installLocation: () => Promise<InstallLocation>;
  /** `npm i -g @zyaochen/weaverbird@<version>` from the official registry. */
  install: (version: string) => Promise<InstallResult>;
}

export type UpgradePlan = {
  current: string;
  /** The version asked for (latest unless --version), as published. */
  target: string;
  /** none: already there (or running something newer than latest); downgrade only with an explicit version. */
  action: 'none' | 'upgrade' | 'downgrade';
  location: InstallLocation;
};

export type PlanError = { error: string };

export function npmInstallArgs(version: string): string[] {
  return ['i', '-g', `${PACKAGE_NAME}@${version}`, `--registry=${OFFICIAL_REGISTRY}`];
}

/** Works out what upgrading would do; does not install anything. */
export async function planUpgrade(deps: UpgradeDeps, requested?: string): Promise<UpgradePlan | PlanError> {
  if (requested !== undefined && !isValidVersion(requested)) return { error: `版本号不对: ${requested} (要写成 0.3.0 这样)` };
  const current = deps.currentVersion();
  let target: string | null;
  try {
    target = await deps.resolveVersion(requested ?? 'latest');
  } catch (error) {
    return { error: `查不到 npm 上的版本 (${OFFICIAL_REGISTRY}): ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!target) return { error: requested ? `npm 上没有 ${PACKAGE_NAME}@${requested}` : `npm 上没有 ${PACKAGE_NAME}` };
  const location = await deps.installLocation();
  if (!isValidVersion(current)) return { current, target, action: 'upgrade', location };
  const order = compareVersions(target, current);
  const action = order > 0 ? 'upgrade' : order < 0 && requested !== undefined ? 'downgrade' : 'none';
  return { current, target, action, location };
}

/** What to do instead when this copy was not installed with `npm i -g`. */
export function notGlobalHint(location: InstallLocation): string {
  const where = location.globalRoot ? `不在 npm 全局目录 ${location.globalRoot} 下` : '找不到 npm';
  return [
    `这份 wb-bot 不是 npm 全局安装的 (${location.path}, ${where}), 不能自动升级.`,
    '源码运行的: 在仓库里 git pull && npm ci && npm run build, 然后 wb-bot service restart.',
    `要换成 npm 安装: npm i -g ${PACKAGE_NAME} --registry=${OFFICIAL_REGISTRY}`,
  ].join('\n');
}

export function isUpgradePlan(value: UpgradePlan | PlanError): value is UpgradePlan {
  return !('error' in value);
}

type ExecOutput = { ok: boolean; stdout: string; stderr: string; message: string };

function execFileOutput(command: string, args: string[], timeoutMs: number): Promise<ExecOutput> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout, stderr, message: error ? error.message : '' });
    });
  });
}

function failureText(out: ExecOutput): string {
  const lines = (out.stderr || out.message).trim().split('\n').filter((line) => !/complete log of this run/.test(line));
  return lines.slice(0, 3).join(' ');
}

/** `npm view` (not fetch) so npm's own proxy settings apply; the registry is always the official one. */
export async function npmResolveVersion(spec: string): Promise<string | null> {
  const out = await execFileOutput('npm', ['view', `${PACKAGE_NAME}@${spec}`, 'version', '--json', `--registry=${OFFICIAL_REGISTRY}`], REGISTRY_TIMEOUT_MS);
  if (!out.ok) {
    if (/\bE404\b/.test(out.stdout + out.stderr)) return null;
    throw new Error(failureText(out));
  }
  if (!out.stdout.trim()) return null;
  const parsed: unknown = JSON.parse(out.stdout);
  // A spec matching several versions prints an array; take the highest.
  const versions = (Array.isArray(parsed) ? parsed : [parsed]).filter((v): v is string => typeof v === 'string' && isValidVersion(v));
  if (versions.length === 0) return null;
  return versions.sort(compareVersions)[versions.length - 1]!;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether `path` lies in the package directory `npm i -g` creates under `globalRoot`. */
export function isUnderGlobalRoot(path: string, globalRoot: string): boolean {
  return path.startsWith(join(globalRoot, PACKAGE_NAME) + sep);
}

export async function npmInstallLocation(fromUrl: string = import.meta.url): Promise<InstallLocation> {
  const path = realpathOr(fileURLToPath(fromUrl));
  const out = await execFileOutput('npm', ['root', '-g'], REGISTRY_TIMEOUT_MS);
  // npm missing or broken: treated as not installed globally.
  const globalRoot = out.ok && out.stdout.trim() ? realpathOr(out.stdout.trim()) : null;
  return { path, globalRoot, global: globalRoot !== null && isUnderGlobalRoot(path, globalRoot) };
}

/**
 * Runs `npm i -g`. With `inherit` npm prints its progress to this terminal; otherwise the output is
 * collected and the tail returned, for a chat reply.
 */
export function npmInstall(version: string, opts: { inherit?: boolean } = {}): Promise<InstallResult> {
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL_CHARS);
    };
    const child = spawn('npm', npmInstallArgs(version), { stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGTERM'), INSTALL_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, output: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.trim() || (signal ? `npm 被 ${signal} 结束` : `npm 退出码 ${code}`) });
    });
  });
}

export function defaultUpgradeDeps(opts: { inherit?: boolean } = {}): UpgradeDeps {
  return {
    currentVersion: () => runningVersion(),
    resolveVersion: npmResolveVersion,
    installLocation: () => npmInstallLocation(),
    install: (version) => npmInstall(version, opts),
  };
}

/**
 * Whether something starts the bot again after it exits: a launchd job (XPC_SERVICE_NAME is the
 * job label), a systemd unit (INVOCATION_ID), or the wb-bot-multi supervisor (WB_SUPERVISED).
 */
export function runsUnderServiceManager(env: NodeJS.ProcessEnv): boolean {
  const xpc = env['XPC_SERVICE_NAME'];
  if (xpc && xpc !== '0' && !xpc.startsWith('application.')) return true;
  return Boolean(env['INVOCATION_ID']) || env['WB_SUPERVISED'] === '1';
}
