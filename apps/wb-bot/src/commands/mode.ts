import { codexUsesAppServer } from '../config/codex-transport.js';
import type { CommandContext } from './router.js';

type BotConsentLevel = 'plan-only' | 'normal' | 'relaxed' | 'auto';

// Most cautious first. /mode may only move a thread down from the configured level: the
// owner's WB_CLAUDE_CONSENT_LEVEL is a ceiling that a chat message cannot raise.
const CONSENT_RANK: Record<BotConsentLevel, number> = { 'plan-only': 0, normal: 1, relaxed: 2, auto: 3 };

const MODE_ALIASES: Record<string, BotConsentLevel> = { plan: 'plan-only', 'plan-only': 'plan-only', auto: 'auto' };

const MODE_LABEL: Record<BotConsentLevel, string> = {
  auto: 'auto · 直接读写文件和执行命令, 推 main / 动环境变量 / 升级依赖 / 删工作目录外的文件时弹审批卡',
  'plan-only': 'plan · 只出方案不动手',
  normal: 'normal',
  relaxed: 'relaxed',
};

function isConsentLevel(value: string | null | undefined): value is BotConsentLevel {
  return value !== null && value !== undefined && value in CONSENT_RANK;
}

/**
 * The claude consent level for a thread: its /mode override when that is no looser than the
 * configured level, otherwise the configured level. Undefined when neither is set, which keeps
 * the adapter's own default.
 */
export function resolveConsentLevel(configured: string | undefined, override: string | null | undefined): string | undefined {
  if (!isConsentLevel(override)) return configured;
  const ceiling = isConsentLevel(configured) ? configured : 'auto';
  return CONSENT_RANK[override] <= CONSENT_RANK[ceiling] ? override : configured;
}

function describe(level: string | undefined): string {
  return isConsentLevel(level) ? MODE_LABEL[level] : MODE_LABEL.auto;
}

export function handleMode(args: string[], ctx: CommandContext): string {
  const configured = ctx.defaultConsentLevel;
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const arg = (args[0] ?? '').toLowerCase();
  if (!arg) {
    const effective = resolveConsentLevel(configured, binding?.consentLevel);
    return [
      `当前模式: ${describe(effective)}`,
      binding?.consentLevel ? `(这个对话用 /mode 设过; 配置默认是 ${describe(configured)})` : '(配置默认)',
      '切换: /mode plan · /mode auto · /mode default 回到配置默认',
      codexUsesAppServer() ? '对 claude-code、ACP agent 和 codex 生效, 从下一条消息开始.' : '对 claude-code 和 ACP agent 生效, 从下一条消息开始.',
    ].join('\n');
  }
  if (arg === 'default' || arg === 'reset') {
    ctx.store.setConsentLevel(ctx.botId, ctx.userOpenId, ctx.threadId, null);
    return `已回到配置默认: ${describe(configured)}`;
  }
  const level = MODE_ALIASES[arg];
  if (!level) return 'Usage: /mode [plan|auto|default]';
  if (resolveConsentLevel(configured, level) !== level) {
    return `配置里是 ${configured}, 聊天里只能收紧不能放宽; 要放开请改 WB_CLAUDE_CONSENT_LEVEL 后重启 bot.`;
  }
  ctx.store.setConsentLevel(ctx.botId, ctx.userOpenId, ctx.threadId, level === configured ? null : level);
  return `已切到 ${describe(level)}\n只影响这个对话, 从下一条消息开始; 恢复用 /mode default.`;
}
