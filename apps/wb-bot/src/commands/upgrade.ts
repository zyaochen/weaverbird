import { isUpgradePlan, notGlobalHint, planUpgrade, type UpgradeDeps } from '../upgrade/upgrade.js';
import { CHANGELOG_URL } from '../upgrade/update-notice.js';
import type { CommandContext } from './router.js';

/** How long the bot waits for running tasks before it gives up restarting after /upgrade now. */
export const UPGRADE_RESTART_TIMEOUT_MS = 30 * 60_000;

export interface ChatUpgradeDeps extends UpgradeDeps {
  /** Whether launchd / systemd / wb-bot-multi starts the bot again after it exits. */
  supervised: () => boolean;
  /** Asks this bot to restart once its runs are over (service-restart.ts). */
  requestRestart: () => void;
}

export type ChatUpgradeContext = {
  deps: ChatUpgradeDeps;
  /** Posts an interim reply (the install takes a minute or two). */
  progress?: (text: string) => Promise<void>;
};

let installing = false;

function outputTail(output: string): string {
  return output.split('\n').slice(-8).join('\n');
}

/**
 * /upgrade: current vs latest version. /upgrade now: `npm i -g` the latest from the official
 * registry, then restart the bot once its runs are over, as `wb-bot service restart` does.
 */
export async function handleUpgrade(args: string[], ctx: CommandContext): Promise<string> {
  const upgrade = ctx.upgrade;
  if (!upgrade) return '⚠️ /upgrade 不可用';
  const sub = args[0] ?? '';
  if (args.length > 1 || (sub && sub !== 'now')) return 'Usage: /upgrade [now]';
  const plan = await planUpgrade(upgrade.deps);
  if (!isUpgradePlan(plan)) return `❌ ${plan.error}`;
  const head = `当前版本 ${plan.current} · npm 上最新 ${plan.target}`;
  if (plan.action === 'none') return `${head}\n已经是最新版本`;
  if (!plan.location.global) return `${head}\n${notGlobalHint(plan.location)}`;
  if (!sub) {
    return [
      head,
      `更新说明: ${CHANGELOG_URL}`,
      '发 /upgrade now 升级: 装好后等在跑的任务都结束再重启 bot, 期间的新消息排队, 重启后处理.',
    ].join('\n');
  }
  if (installing) return '已经在升级了, 等它装完';
  installing = true;
  try {
    await upgrade.progress?.(`⏳ 正在安装 ${plan.target} (npm i -g, 一般一两分钟)…`);
    const result = await upgrade.deps.install(plan.target);
    if (!result.ok) return `❌ 安装 ${plan.target} 失败, 还在用 ${plan.current}\n${outputTail(result.output)}`;
    if (!upgrade.deps.supervised()) {
      return `✅ 已安装 ${plan.target}\n这个 bot 不是作为服务运行的 (wb-bot service install), 不会自己重启: 重启它才会用上新版本.`;
    }
    upgrade.deps.requestRestart();
    return [
      `✅ 已安装 ${plan.target}`,
      `等在跑的任务都结束后重启 (最多等 ${UPGRADE_RESTART_TIMEOUT_MS / 60_000} 分钟), 期间的新消息排队, 重启后处理.`,
      '到时还有任务在跑就不重启, 之后可以在电脑上运行 wb-bot service restart.',
    ].join('\n');
  } finally {
    installing = false;
  }
}
