import { CODEX_EFFORT_LEVELS } from '../../../../packages/core/src/agent/codex-app-server-bridge.js';
import { codexUsesAppServer } from '../config/codex-transport.js';
import type { CommandContext } from './router.js';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,79}$/;

/** `claude --effort` levels (claude 2.1). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function currentAgentId(ctx: CommandContext): string {
  return ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId)?.agentId ?? 'claude-code';
}

/**
 * /model [name|default]: the model this conversation's runs use, for claude-code and codex.
 * Without a name it shows the current one; `default` goes back to the configured model.
 */
export function handleModel(args: string[], ctx: CommandContext): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const agentId = currentAgentId(ctx);
  const arg = args[0] ?? '';
  if (!arg) {
    return [
      `当前模型: ${binding?.model ?? `配置默认${ctx.configuredModel ? ` (${ctx.configuredModel})` : ''}`}`,
      '切换: /model <名字> · 恢复: /model default',
      'claude 可以写 opus · sonnet · haiku 或完整模型名; codex 写它认的模型名.',
      '只影响这个对话, 从下一条消息开始, 会话上下文保留.',
    ].join('\n');
  }
  if (agentId !== 'claude-code' && agentId !== 'codex') return `/model 只对 claude-code 和 codex 生效, 这个对话用的是 ${agentId}`;
  if (arg === 'default' || arg === 'reset') {
    ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'model', null);
    return '已回到配置默认的模型';
  }
  if (args.length > 1 || !MODEL_PATTERN.test(arg)) return 'Usage: /model <模型名> | default (模型名只含字母数字和 . _ : / - [ ])';
  ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'model', arg);
  return `已切到模型 ${arg}\n只影响这个对话, 从下一条消息开始; 恢复用 /model default.`;
}

/** /effort [level|default]: the reasoning effort for this conversation, for claude-code, and for codex behind app-server. */
export function handleEffort(args: string[], ctx: CommandContext): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const arg = (args[0] ?? '').toLowerCase();
  const agentId = currentAgentId(ctx);
  const codex = agentId === 'codex' && codexUsesAppServer();
  const levels: readonly string[] = codex ? CODEX_EFFORT_LEVELS : EFFORT_LEVELS;
  const defaultName = codex ? 'codex' : 'claude';
  if (!arg) {
    return [
      `当前 effort: ${binding?.effort ?? `${defaultName} 默认`}`,
      `切换: /effort ${levels.join('|')} · 恢复: /effort default`,
      codexUsesAppServer() ? '对 claude-code 和 codex 生效.' : '只对 claude-code 生效.',
    ].join('\n');
  }
  if (agentId !== 'claude-code' && !codex) {
    return codexUsesAppServer() ? '/effort 只对 claude-code 和 codex 生效' : '/effort 只对 claude-code 生效';
  }
  if (arg === 'default' || arg === 'reset') {
    ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'effort', null);
    return `已回到 ${defaultName} 默认的 effort`;
  }
  if (!levels.includes(arg)) return `Usage: /effort ${levels.join('|')}|default`;
  ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'effort', arg);
  return `已切到 effort ${arg}\n只影响这个对话, 从下一条消息开始; 恢复用 /effort default.`;
}
