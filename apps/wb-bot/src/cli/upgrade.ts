import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { requestIdleRestart } from '../service-restart.js';
import { defaultUpgradeDeps, isUpgradePlan, notGlobalHint, npmInstallArgs, planUpgrade, type UpgradeDeps } from '../upgrade/upgrade.js';
import { CHANGELOG_URL } from '../upgrade/update-notice.js';
import { botDataDir, installedServiceBots, runServiceCommand } from './service.js';

export interface UpgradeOptions {
  /** Only report. */
  check?: boolean;
  /** Install without asking. */
  yes?: boolean;
  /** Install this version instead of the latest. */
  version?: string;
  /** Restart only this bot's service (default: every installed wb-bot service). */
  botId?: string;
  /** How long each restart waits for the running tasks. */
  timeoutMs?: number;
}

export interface UpgradeCliDeps extends UpgradeDeps {
  print: (line: string) => void;
  /** stdin and stdout are a terminal, so a y/N question can be answered. */
  isTTY: boolean;
  confirm: (question: string) => Promise<boolean>;
  /** After the install: restarts the bots once idle; returns the exit code. */
  restart: () => Promise<number>;
}

const DEFAULT_RESTART_TIMEOUT_MS = 30 * 60 * 1000;

/** `wb-bot upgrade`: returns the exit code. */
export async function runUpgrade(opts: UpgradeOptions, deps: UpgradeCliDeps): Promise<number> {
  const plan = await planUpgrade(deps, opts.version);
  if (!isUpgradePlan(plan)) {
    deps.print(plan.error);
    return 1;
  }
  deps.print(`当前版本 ${plan.current} · npm 上${opts.version ? '的' : '最新'} ${plan.target}`);
  if (plan.action === 'none') {
    deps.print(opts.version ? `已经是 ${plan.target}.` : '已经是最新版本.');
    return 0;
  }
  if (!plan.location.global) {
    deps.print(notGlobalHint(plan.location));
    return opts.check ? 0 : 1;
  }
  if (opts.check) {
    deps.print(`有新版本, 运行 wb-bot upgrade 更新. 更新说明: ${CHANGELOG_URL}`);
    return 0;
  }
  deps.print(`会${plan.action === 'downgrade' ? '降级' : '升级'}到 ${plan.target}:`);
  deps.print(`  1. npm ${npmInstallArgs(plan.target).join(' ')}`);
  deps.print(opts.botId
    ? `  2. 等 bot ${opts.botId} 在跑的任务都结束后重启它的服务`
    : '  2. 等在跑的任务都结束后重启 wb-bot 服务 (wb-bot service restart)');
  if (!opts.yes) {
    if (!deps.isTTY) {
      deps.print('不在终端里运行, 没法确认: 加 --yes 再运行一次.');
      return 1;
    }
    if (!await deps.confirm('继续? [y/N] ')) {
      deps.print('已取消.');
      return 1;
    }
  }
  const result = await deps.install(plan.target);
  if (!result.ok) {
    deps.print(`安装失败, 还是 ${plan.current}${result.output ? `:\n${result.output}` : '.'}`);
    return 1;
  }
  deps.print(`已安装 ${plan.target}.`);
  return deps.restart();
}

/**
 * Restarts the bots once idle (service.ts follows each until the new process is up). Inside a bot's
 * own run that would wait for this very run, so there it only leaves the requests.
 */
async function restartAfterUpgrade(opts: UpgradeOptions, configDir: string, print: (line: string) => void): Promise<number> {
  const bots = opts.botId ? [opts.botId] : installedServiceBots(process.platform, homedir(), (dir) => readdirSync(dir));
  if (bots.length === 0) {
    print('没有找到 wb-bot service install 装的服务. 在终端里运行着的 wb-bot 要重启才会用上新版本.');
    return 0;
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
  const insideRun = Boolean(process.env['WB_RUN_ID']);
  let code = 0;
  for (const botId of bots) {
    if (insideRun) {
      try {
        requestIdleRestart(botDataDir(botId, configDir), botId, timeoutMs);
        print(`已请求 bot ${botId} 在任务都结束后重启 (这条命令在 bot 的任务里运行, 不等它重启).`);
      } catch (error) {
        print(`bot ${botId}: ${error instanceof Error ? error.message : String(error)}`);
        code = 1;
      }
      continue;
    }
    print(`\n重启 bot ${botId}:`);
    code = Math.max(code, await runServiceCommand('restart', botId, configDir, { timeoutMs }));
    // service.ts registers a Ctrl-C handler per restart; the next bot registers its own.
    process.removeAllListeners('SIGINT');
  }
  return code;
}

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export async function runUpgradeCommand(opts: UpgradeOptions, configDir: string): Promise<number> {
  const print = (line: string): void => console.log(line);
  return runUpgrade(opts, {
    ...defaultUpgradeDeps({ inherit: true }),
    print,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: askYesNo,
    restart: () => restartAfterUpgrade(opts, configDir, print),
  });
}
