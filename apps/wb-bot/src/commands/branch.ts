import { listClaudeTurns } from '../feishu/claude-session-files.js';
import { formatTime, uniqueName, validateName } from './sessions.js';
import type { CommandContext } from './router.js';

const BUSY = '这个对话还有任务在跑, 等它结束或 /stop 之后再用';
const REWIND_LIST_MAX = 10;
const PREVIEW_CHARS = 40;
export const IDLE_COMPACT_MIN = 5;
export const IDLE_COMPACT_MAX = 24 * 60;

function isBusy(ctx: CommandContext): boolean {
  return (ctx.activeSessionsForThread?.(ctx.userOpenId, ctx.threadId).length ?? 0) > 0;
}

function onClaude(ctx: CommandContext): boolean {
  return (ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId)?.agentId ?? 'claude-code') === 'claude-code';
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return [...flat].length > PREVIEW_CHARS ? `${[...flat].slice(0, PREVIEW_CHARS).join('')}…` : flat;
}

/**
 * Saves the current session under `<name> (<why>)` so /switch can go back to it; a fork leaves
 * the original session file as it is. Returns the saved name.
 */
function keepOriginal(ctx: CommandContext, token: string, why: string): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const nowMs = (ctx.now?.() ?? new Date()).getTime();
  const taken = new Set(ctx.store.listSavedSessions(ctx.botId, ctx.userOpenId, ctx.threadId).map((session) => session.name));
  const name = uniqueName(`${binding?.sessionName ?? formatTime(nowMs)} (${why})`, taken);
  ctx.store.saveSession(ctx.botId, ctx.userOpenId, ctx.threadId, { name, agentId: 'claude-code', continuationToken: token, cwd: binding?.cwd ?? null, savedAt: nowMs });
  return name;
}

/**
 * /fork [名字]: the conversation goes on in a copy of its claude session from the next message;
 * the original is saved and /switch goes back to it.
 */
export function handleFork(args: string[], ctx: CommandContext): string {
  if (!onClaude(ctx)) return '/fork 只对 claude-code 生效';
  const token = ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, 'claude-code');
  if (!token) return '当前会话还没有上下文, 没有可分叉的; 直接发消息就是新会话';
  const name = args.join(' ').trim();
  if (name) {
    const invalid = validateName(name);
    if (invalid) return invalid;
    if (ctx.store.listSavedSessions(ctx.botId, ctx.userOpenId, ctx.threadId).some((session) => session.name === name)) {
      return `已经有叫「${name}」的会话, 换个名字`;
    }
  }
  if (isBusy(ctx)) return BUSY;
  const saved = keepOriginal(ctx, token, '分叉前');
  ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'forkAt', 'tip');
  if (name) ctx.store.setSessionName(ctx.botId, ctx.userOpenId, ctx.threadId, name);
  return [
    `已分叉${name ? `, 新分支叫「${name}」` : ''}: 下一条消息起在一份副本上继续, 上下文和现在一样.`,
    `原会话存为「${saved}」, /switch ${saved} 可以回去.`,
  ].join('\n');
}

/**
 * /rewind [N]: the next message continues the session as it was before its last N prompts (a
 * fork cut at that point); the session as it is now is saved. Without N, lists the recent prompts.
 */
export function handleRewind(args: string[], ctx: CommandContext): string {
  if (!onClaude(ctx)) return '/rewind 只对 claude-code 生效';
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const token = ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, 'claude-code');
  if (!token) return '当前会话还没有上下文, 没有可回退的';
  const cwd = binding?.cwd ?? ctx.defaultCwd;
  const turns = cwd ? listClaudeTurns(cwd, token) : null;
  if (!turns) return '找不到这个会话在本机的记录, 没法回退';
  if (turns.length === 0) return '这个会话 (或者上次压缩之后) 还没有可回退的对话';
  const arg = args[0] ?? '';
  if (!arg) {
    const recent = turns.slice(-REWIND_LIST_MAX).reverse();
    return [
      '最近的消息 (1 是最新的一条):',
      ...recent.map((turn, index) => `${index + 1}. ${preview(turn.text)}`),
      '',
      '/rewind N: 从第 N 条起都不要了, 回到它之前接着聊; 回退前的会话会存档.',
      ...(binding?.forkAt ? ['(上一次 /fork 或 /rewind 还没生效, 新的会取代它)'] : []),
    ].join('\n');
  }
  if (!/^\d+$/.test(arg) || args.length > 1) return 'Usage: /rewind [N], 先发 /rewind 看列表';
  const count = Number(arg);
  if (count < 1 || count > turns.length) return `只能回退 1 到 ${turns.length} 条`;
  const target = turns[turns.length - count]!;
  if (!target.cutAfter) return '这样就回到会话开头了, 用 /new 开新会话就行';
  if (isBusy(ctx)) return BUSY;
  // A second /rewind before the next message still cuts the same session; keep one saved copy of it.
  const saved = binding?.forkAt ? null : keepOriginal(ctx, token, '回退前');
  ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'forkAt', target.cutAfter);
  return [
    `下一条消息起, 会话回到这条之前: 「${preview(target.text)}」 (去掉最近 ${count} 条).`,
    ...(saved ? [`回退前的会话存为「${saved}」, /switch ${saved} 可以回去.`] : []),
    '只回退对话, 文件改动不会撤销.',
  ].join('\n');
}

/** /idlecompact [分钟|off]: compact the claude session once the conversation has been idle that long. */
export function handleIdleCompact(args: string[], ctx: CommandContext): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const arg = (args[0] ?? '').toLowerCase();
  if (!arg) {
    return [
      binding?.idleCompactMinutes ? `这个对话空闲 ${binding.idleCompactMinutes} 分钟后自动压缩上下文 (/compact)` : '这个对话没开空闲自动压缩',
      `开启: /idlecompact <分钟, ${IDLE_COMPACT_MIN}-${IDLE_COMPACT_MAX}> · 关闭: /idlecompact off`,
    ].join('\n');
  }
  if (!onClaude(ctx)) return '/idlecompact 只对 claude-code 生效';
  if (arg === 'off') {
    ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'idleCompactMinutes', null);
    return '已关闭空闲自动压缩';
  }
  const minutes = /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
  if (!(minutes >= IDLE_COMPACT_MIN && minutes <= IDLE_COMPACT_MAX) || args.length > 1) {
    return `Usage: /idlecompact <分钟, ${IDLE_COMPACT_MIN}-${IDLE_COMPACT_MAX}> | off`;
  }
  ctx.store.setThreadOption(ctx.botId, ctx.userOpenId, ctx.threadId, 'idleCompactMinutes', minutes);
  return [
    `已开启: 每次任务结束后, 这个对话空闲 ${minutes} 分钟就自动压缩一次上下文 (/compact).`,
    '压缩时不发卡片; bot 重启会丢掉还没到点的那一次.',
  ].join('\n');
}
