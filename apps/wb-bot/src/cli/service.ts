import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveDataDir } from '../../../../packages/core/src/paths.js';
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
}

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

export async function runService(action: ServiceAction, spec: ServiceSpec, deps: ServiceDeps, opts: { dryRun?: boolean } = {}): Promise<number> {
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

export async function runServiceCommand(action: ServiceAction, botId: string, configDir: string, opts: { dryRun?: boolean }): Promise<number> {
  const entryPath = siblingEntry(import.meta.url, '../main');
  let env: NodeJS.ProcessEnv = process.env;
  if (action === 'install') {
    if (entryPath.endsWith('.ts')) {
      console.error('wb-bot service 只支持编译后的版本 (npm 安装或 npm run build 之后的 dist/); 源码运行请用 deploy/launchd 模板.');
      return 1;
    }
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
  }, opts);
}
