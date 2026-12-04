import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveDataDir, restartRequestPath, restartStatusPath } from '../../../../packages/core/src/paths.js';
import { parseRestartStatus, type RestartRequest } from '../service-restart.js';
import { siblingEntry } from '../boot/entry-path.js';
import { loadBotEnvFromFile } from '../config/bot-env.js';
import { botEnvPath } from '../config/config-paths.js';
import type { ServiceAction } from './parse-args.js';


/** What the service runs; everything else (ANTHROPIC_*, proxies, …) is deliberately left out. */
export interface ServiceSpec {
  botId: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  env: Record<string, string>;
  stdoutPath: string;
  stderrPath: string;
}

export interface CommandResult { status: number | null; stdout: string; stderr: string }

export interface ServiceDeps {
  platform: NodeJS.Platform;
  uid: number;
  home: string;
  run: (command: string, args: string[]) => CommandResult;
  writeFile: (path: string, content: string) => void;
  removeFile: (path: string) => void;
  fileExists: (path: string) => boolean;
  sleep: (ms: number) => Promise<void>;
  print: (line: string) => void;
  readFile: (path: string) => string | null;
  now: () => number;
  newId: () => string;
}

export interface ServiceOptions {
  dryRun?: boolean;
  /** restart: right away, stopping the runs. */
  now?: boolean;
  /** restart: how long to wait for the runs. */
  timeoutMs?: number;
  /** restart: the bot's data dir, where the request goes. */
  dataDir?: string;
}

const DEFAULT_RESTART_TIMEOUT_MS = 30 * 60 * 1000;
const RESTART_POLL_MS = 1_000;
/** A bot that has not answered by then predates restart requests (or is stuck). */
const RESTART_ACK_MS = 15_000;
const SERVICE_START_WAIT_MS = 60_000;

/** Env passed through from the shell that runs `wb-bot service install`. */
const PASSTHROUGH_ENV = ['PATH', 'WB_CONFIG_DIR', 'WB_DATA_DIR', 'LANG'] as const;

export function launchdLabel(botId: string): string {
  return `com.weaverbird.wb-bot.${botId}`;
}

export function systemdUnitName(botId: string): string {
  return `wb-bot-${botId}.service`;
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
  const args = [spec.nodePath, spec.entryPath, '--bot', spec.botId].map((arg) => `      <string>${xml(arg)}</string>`);
  const env = Object.entries(spec.env).map(([key, value]) => `      <key>${xml(key)}</key>\n      <string>${xml(value)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(launchdLabel(spec.botId))}</string>
    <key>ProgramArguments</key>
    <array>
${args.join('\n')}
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(spec.workingDirectory)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${env.join('\n')}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>${xml(spec.stdoutPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(spec.stderrPath)}</string>
  </dict>
</plist>
`;
}

function systemdQuote(value: string): string {
  return /[\s"\\]/.test(value) ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : value;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  const exec = [spec.nodePath, spec.entryPath, '--bot', spec.botId].map(systemdQuote).join(' ');
  const env = Object.entries(spec.env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`);
  return `[Unit]
Description=Weaverbird wb-bot (${spec.botId})
After=network-online.target

[Service]
ExecStart=${exec}
WorkingDirectory=${systemdQuote(spec.workingDirectory)}
${env.join('\n')}
Restart=always
RestartSec=30
StandardOutput=${spec.stdoutPath === '/dev/null' ? 'null' : `append:${spec.stdoutPath}`}
StandardError=append:${spec.stderrPath}

[Install]
WantedBy=default.target
`;
}

/** Bots with a service installed by `wb-bot service install`, read from the service file names. */
export function installedServiceBots(platform: NodeJS.Platform, home: string, listDir: (dir: string) => string[]): string[] {
  const [dir, pattern] = platform === 'darwin'
    ? [join(home, 'Library', 'LaunchAgents'), /^com\.weaverbird\.wb-bot\.(.+)\.plist$/]
    : [join(home, '.config', 'systemd', 'user'), /^wb-bot-(.+)\.service$/];
  let names: string[];
  try {
    names = listDir(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const botId = pattern.exec(name)?.[1];
    return botId ? [botId] : [];
  }).sort();
}

function servicePath(deps: ServiceDeps, botId: string): string {
  return deps.platform === 'darwin'
    ? join(deps.home, 'Library', 'LaunchAgents', `${launchdLabel(botId)}.plist`)
    : join(deps.home, '.config', 'systemd', 'user', systemdUnitName(botId));
}

function mustRun(deps: ServiceDeps, command: string, args: string[]): CommandResult {
  const result = deps.run(command, args);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

async function launchdInstall(deps: ServiceDeps, path: string, botId: string): Promise<void> {
  const target = `gui/${deps.uid}/${launchdLabel(botId)}`;
  if (deps.run('launchctl', ['print', target]).status === 0) {
    deps.run('launchctl', ['bootout', target]);
    // bootstrap right after bootout races the teardown and can leave the job unloaded.
    for (let i = 0; i < 20 && deps.run('launchctl', ['print', target]).status === 0; i++) await deps.sleep(500);
  }
  mustRun(deps, 'launchctl', ['bootstrap', `gui/${deps.uid}`, path]);
}

function launchdStatus(deps: ServiceDeps, botId: string): string {
  const result = deps.run('launchctl', ['print', `gui/${deps.uid}/${launchdLabel(botId)}`]);
  if (result.status !== 0) return '没有加载';
  const state = /^\s*state = (.+)$/m.exec(result.stdout)?.[1]?.trim() ?? 'unknown';
  const pid = /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1];
  return pid ? `${state}, pid ${pid}` : state;
}

function systemdStatus(deps: ServiceDeps, botId: string): string {
  const result = deps.run('systemctl', ['--user', 'is-active', systemdUnitName(botId)]);
  return result.stdout.trim() || '没有加载';
}

/** pid of the running bot, or null when it is not running. */
function servicePid(deps: ServiceDeps, botId: string): number | null {
  if (deps.platform === 'darwin') {
    const result = deps.run('launchctl', ['print', `gui/${deps.uid}/${launchdLabel(botId)}`]);
    const pid = result.status === 0 ? /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1] : undefined;
    return pid ? Number(pid) : null;
  }
  const result = deps.run('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', systemdUnitName(botId)]);
  const pid = Number(result.stdout.trim());
  return result.status === 0 && pid > 0 ? pid : null;
}

/** Starts the service if it is not running; does nothing to a running one. */
function startService(deps: ServiceDeps, botId: string): void {
  if (deps.platform === 'darwin') deps.run('launchctl', ['kickstart', `gui/${deps.uid}/${launchdLabel(botId)}`]);
  else deps.run('systemctl', ['--user', 'start', systemdUnitName(botId)]);
}

async function waitForNewPid(deps: ServiceDeps, botId: string, oldPid: number | null): Promise<number | null> {
  for (let waited = 0; waited <= SERVICE_START_WAIT_MS; waited += RESTART_POLL_MS) {
    const pid = servicePid(deps, botId);
    if (pid !== null && pid !== oldPid) return pid;
    await deps.sleep(RESTART_POLL_MS);
  }
  return null;
}

function minutes(ms: number): string {
  return `${Math.round(ms / 60_000 * 10) / 10} 分钟`;
}

/**
 * Asks the running bot to restart once its runs are over (see service-restart.ts) and follows it
 * until the new process is up. New messages queue meanwhile and run after the restart.
 */
async function restartWhenIdle(deps: ServiceDeps, botId: string, dataDir: string, timeoutMs: number): Promise<number> {
  const oldPid = servicePid(deps, botId);
  if (oldPid === null) {
    deps.print('服务没在运行, 直接启动.');
    startService(deps, botId);
    const pid = await waitForNewPid(deps, botId, null);
    deps.print(pid ? `已启动, pid ${pid}` : '没起来, 用 wb-bot service status 和日志看看.');
    return pid ? 0 : 1;
  }
  const requestPath = restartRequestPath(dataDir, botId);
  const request: RestartRequest = { id: deps.newId(), requestedAt: deps.now(), deadline: deps.now() + timeoutMs };
  deps.writeFile(requestPath, JSON.stringify(request));
  deps.print(`已请求 bot (pid ${oldPid}) 等在跑的任务都结束后重启, 最多等 ${minutes(timeoutMs)}. 期间的新消息先排队, 重启后处理. Ctrl-C 取消.`);
  let answered = false;
  let lastLine = '';
  const say = (line: string): void => {
    if (line !== lastLine) deps.print(line);
    lastLine = line;
  };
  for (;;) {
    await deps.sleep(RESTART_POLL_MS);
    const pid = servicePid(deps, botId);
    if (pid !== oldPid) {
      if (pid === null) startService(deps, botId);
      const newPid = await waitForNewPid(deps, botId, oldPid);
      deps.print(newPid ? `已重启, pid ${newPid}` : '旧进程退出了, 新进程没起来, 用 wb-bot service status 和日志看看.');
      return newPid ? 0 : 1;
    }
    const raw = deps.readFile(restartStatusPath(dataDir, botId));
    let status = null;
    try {
      status = raw ? parseRestartStatus(JSON.parse(raw)) : null;
    } catch {
      // Half-written: read it again on the next poll.
    }
    if (status?.id === request.id) {
      answered = true;
      if (status.state === 'waiting') say(`还有 ${status.activeRuns} 个任务在跑, 等它们结束…`);
      if (status.state === 'restarting') say('任务都结束了, 正在重启…');
      if (status.state === 'timeout') {
        deps.print(`等了 ${minutes(timeoutMs)} 还有 ${status.activeRuns} 个任务在跑, 没有重启, 排队的消息已经放行. 要立即重启加 --now (会停掉在跑的任务).`);
        return 1;
      }
      if (status.state === 'cancelled') {
        deps.print('重启请求被取消了.');
        return 1;
      }
    }
    const waited = deps.now() - request.requestedAt;
    if (!answered && waited > RESTART_ACK_MS) {
      deps.removeFile(requestPath);
      deps.print('bot 没有响应重启请求: 0.3.0 之前的版本不支持等任务结束再重启. 要立即重启加 --now (会停掉在跑的任务).');
      return 1;
    }
    if (waited > timeoutMs + RESTART_ACK_MS) {
      deps.removeFile(requestPath);
      deps.print(`等了 ${minutes(waited)} bot 还没重启, 已撤回请求. 用 wb-bot service status 和日志看看.`);
      return 1;
    }
  }
}

export async function runService(action: ServiceAction, spec: ServiceSpec, deps: ServiceDeps, opts: ServiceOptions = {}): Promise<number> {
  if (deps.platform !== 'darwin' && deps.platform !== 'linux') {
    deps.print(`不支持的平台 ${deps.platform}: 只支持 macOS (launchd) 和 Linux (systemd --user).`);
    return 1;
  }
  const darwin = deps.platform === 'darwin';
  const path = servicePath(deps, spec.botId);
  try {
    if (action === 'status') {
      deps.print(`${path}: ${deps.fileExists(path) ? '已安装' : '未安装'}`);
      deps.print(`状态: ${darwin ? launchdStatus(deps, spec.botId) : systemdStatus(deps, spec.botId)}`);
      deps.print(`日志: ${spec.stderrPath} (启动错误), bot 日志在 /logs 或数据目录的 logs/${spec.botId}/`);
      return 0;
    }
    if (action === 'restart') {
      if (!deps.fileExists(path)) {
        deps.print(`服务没有安装 (${path}), 先运行 wb-bot service install --bot ${spec.botId}.`);
        return 1;
      }
      const timeoutMs = opts.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
      if (opts.dryRun) {
        deps.print(opts.now ? '会立即重启服务, 在跑的任务会被停掉' : `会请求 bot 等在跑的任务都结束后重启, 最多等 ${minutes(timeoutMs)}`);
        return 0;
      }
      if (opts.now) {
        if (darwin) mustRun(deps, 'launchctl', ['kickstart', '-k', `gui/${deps.uid}/${launchdLabel(spec.botId)}`]);
        else mustRun(deps, 'systemctl', ['--user', 'restart', systemdUnitName(spec.botId)]);
        deps.print(`已重启. 状态: ${darwin ? launchdStatus(deps, spec.botId) : systemdStatus(deps, spec.botId)}`);
        return 0;
      }
      return await restartWhenIdle(deps, spec.botId, opts.dataDir ?? resolveDataDir(), timeoutMs);
    }
    if (action === 'uninstall') {
      if (opts.dryRun) {
        deps.print(`会停止服务并删除 ${path}`);
        return 0;
      }
      if (darwin) deps.run('launchctl', ['bootout', `gui/${deps.uid}/${launchdLabel(spec.botId)}`]);
      else deps.run('systemctl', ['--user', 'disable', '--now', systemdUnitName(spec.botId)]);
      if (deps.fileExists(path)) deps.removeFile(path);
      if (!darwin) deps.run('systemctl', ['--user', 'daemon-reload']);
      deps.print(`已停止并删除 ${path}`);
      return 0;
    }

    const content = darwin ? renderLaunchdPlist(spec) : renderSystemdUnit(spec);
    if (opts.dryRun) {
      deps.print(`# ${path}\n${content}`);
      return 0;
    }
    deps.writeFile(path, content);
    if (darwin) {
      await launchdInstall(deps, path, spec.botId);
    } else {
      mustRun(deps, 'systemctl', ['--user', 'daemon-reload']);
      mustRun(deps, 'systemctl', ['--user', 'enable', '--now', systemdUnitName(spec.botId)]);
    }
    deps.print(`已安装 ${path}, 开机登录后自动启动, 退出后自动拉起.`);
    deps.print(`状态: ${darwin ? launchdStatus(deps, spec.botId) : systemdStatus(deps, spec.botId)}`);
    deps.print('如果终端里还开着 wb-bot --bot ' + spec.botId + ', 把它关掉, 否则两个进程会分着收消息.');
    if (!darwin) deps.print(`想在没登录时也运行: loginctl enable-linger ${process.env['USER'] ?? '$USER'}`);
    deps.print(`以后改了配置文件或 PATH 后重新运行 wb-bot service install --bot ${spec.botId}.`);
    return 0;
  } catch (error) {
    deps.print(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export function buildServiceSpec(botId: string, env: NodeJS.ProcessEnv, entryPath: string, home: string): ServiceSpec {
  const dataDir = resolveDataDir({ dataDir: env['WB_DATA_DIR'] || undefined });
  const logDir = join(dataDir, 'logs', botId);
  const passthrough: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = env[key];
    if (value) passthrough[key] = value;
  }
  return {
    botId,
    nodePath: process.execPath,
    entryPath,
    workingDirectory: home,
    env: passthrough,
    stdoutPath: '/dev/null',
    stderrPath: join(logDir, 'service.err.log'),
  };
}

/** The data dir a bot runs with: WB_DATA_DIR from its config file, else the shell's or the default. Throws without a config file. */
export function botDataDir(botId: string, configDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const config = loadBotEnvFromFile(botEnvPath(configDir, botId));
  return resolveDataDir({ dataDir: config.extraEnv['WB_DATA_DIR'] || env['WB_DATA_DIR'] || undefined });
}

export async function runServiceCommand(action: ServiceAction, botId: string, configDir: string, opts: Omit<ServiceOptions, 'dataDir'>): Promise<number> {
  const entryPath = siblingEntry(import.meta.url, '../main');
  let env: NodeJS.ProcessEnv = process.env;
  if (action === 'install' && entryPath.endsWith('.ts')) {
    console.error('wb-bot service 只支持编译后的版本 (npm 安装或 npm run build 之后的 dist/); 源码运行请用 deploy/launchd 模板.');
    return 1;
  }
  if (action === 'install' || action === 'restart') {
    try {
      const config = loadBotEnvFromFile(botEnvPath(configDir, botId));
      if (config.extraEnv['WB_DATA_DIR']) env = { ...env, WB_DATA_DIR: config.extraEnv['WB_DATA_DIR'] };
    } catch (error) {
      console.error(`${error instanceof Error ? error.message : String(error)}\n先运行 wb-bot init --bot ${botId}.`);
      return 1;
    }
  }
  const home = homedir();
  const spec = buildServiceSpec(botId, env, entryPath, home);
  const dataDir = resolveDataDir({ dataDir: env['WB_DATA_DIR'] || undefined });
  if (action === 'restart' && !opts.now && !opts.dryRun) {
    // Ctrl-C calls the restart off: the bot sees the request gone and runs what it held.
    process.once('SIGINT', () => {
      rmSync(restartRequestPath(dataDir, botId), { force: true });
      console.log('\n已取消重启请求.');
      process.exit(130);
    });
  }
  return runService(action, spec, {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    home,
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      if (result.error) return { status: null, stdout: '', stderr: result.error.message };
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    writeFile: (path, content) => {
      mkdirSync(join(path, '..'), { recursive: true });
      mkdirSync(join(spec.stderrPath, '..'), { recursive: true });
      writeFileSync(path, content, { mode: 0o644 });
    },
    removeFile: (path) => rmSync(path, { force: true }),
    fileExists: existsSync,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    print: (line) => console.log(line),
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    newId: () => randomUUID(),
  }, { ...opts, dataDir });
}
