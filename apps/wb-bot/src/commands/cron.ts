import { CronParseError, nextCronFire, parseCron } from '../../../../packages/core/src/cron/cron-expr.js';
import { scheduledTaskThreadId, type ScheduledTask } from '../binding/store.js';
import type { CommandContext } from './router.js';

/** Tasks one person may keep; a task fires a whole agent run, so keep the number modest. */
export const SCHEDULED_TASK_LIMIT = 20;
export const SCHEDULED_PROMPT_MAX = 2000;

const USAGE = [
  '用法:',
  '/cron add <时间> <要让 agent 做的事> — 时间是 5 段 cron (分 时 日 月 周) 或 @hourly / @daily / @weekly / @monthly',
  '  例: /cron add 0 9 * * 1-5 总结昨天 main 分支的提交',
  '/cron list — 列出你的定时任务',
  '/cron run <编号> — 立刻跑一次',
  '/cron pause <编号> · /cron resume <编号> · /cron rm <编号>',
].join('\n');

const LAST_STATUS_LABEL: Record<NonNullable<ScheduledTask['lastStatus']>, string> = {
  started: '已运行',
  skipped_busy: '上一轮没跑完, 跳过',
  failed: '没能启动',
  disabled_not_allowed: '你已不在使用名单里, 已停用',
};

function formatTime(ms: number | Date): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function firstLine(text: string, max = 60): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** "下次 12-03 09:00", or why there is no next time. */
function describeNext(task: ScheduledTask, now: Date): string {
  if (!task.enabled) return '⏸ 已暂停';
  try {
    const next = nextCronFire(parseCron(task.schedule), now);
    return next ? `下次 ${formatTime(next)}` : '五年内不会触发';
  } catch {
    return '时间表达式无效';
  }
}

/** Splits `<expr> <prompt>`: an alias is one token, otherwise the first five tokens. */
function splitScheduleAndPrompt(rest: string): { schedule: string; prompt: string } | null {
  const tokens = rest.trim().split(/\s+/);
  const scheduleTokens = tokens[0]?.startsWith('@') ? 1 : 5;
  if (tokens.length <= scheduleTokens) return null;
  let remaining = rest.trim();
  for (let i = 0; i < scheduleTokens; i += 1) remaining = remaining.replace(/^\S+\s*/, '');
  return { schedule: tokens.slice(0, scheduleTokens).join(' '), prompt: remaining.trim() };
}

function addTask(rest: string, ctx: CommandContext, now: Date): string {
  if (!ctx.chatId) return '⚠️ 定时任务要在飞书对话里添加, 结果会发回这个对话';
  const parts = splitScheduleAndPrompt(rest);
  if (!parts) return USAGE;
  let next: Date | null;
  try {
    next = nextCronFire(parseCron(parts.schedule), now);
  } catch (error) {
    if (error instanceof CronParseError) return `❌ 时间写得不对: ${error.message}\n\n${USAGE}`;
    throw error;
  }
  if (!next) return `❌ ${parts.schedule} 在五年内都不会触发, 换个时间`;
  if (parts.prompt.startsWith('/')) return '❌ 定时任务的内容是发给 agent 的话, 不能是 / 命令';
  if (parts.prompt.length > SCHEDULED_PROMPT_MAX) return `❌ 内容太长 (${parts.prompt.length} 字), 最多 ${SCHEDULED_PROMPT_MAX} 字`;
  if (ctx.store.listScheduledTasks(ctx.botId, ctx.userOpenId).length >= SCHEDULED_TASK_LIMIT) {
    return `❌ 你已经有 ${SCHEDULED_TASK_LIMIT} 个定时任务了, 先 /cron rm 删掉不用的`;
  }

  const task = ctx.store.createScheduledTask(ctx.botId, {
    ownerOpenId: ctx.userOpenId,
    chatId: ctx.chatId,
    chatType: ctx.chatType ?? null,
    schedule: parseCron(parts.schedule).source,
    prompt: parts.prompt,
  });
  // The task gets its own session, starting from this conversation's agent, cwd and /mode.
  const scope = scheduledTaskThreadId(task.id);
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  if (binding) {
    ctx.store.upsertThreadBinding(ctx.botId, { userOpenId: ctx.userOpenId, threadId: scope, agentId: binding.agentId, cwd: binding.cwd });
    if (binding.consentLevel) ctx.store.setConsentLevel(ctx.botId, ctx.userOpenId, scope, binding.consentLevel);
  }
  const agent = binding?.agentId ?? '默认 agent';
  const where = binding?.cwd ? ` · ${binding.cwd}` : '';
  return [
    `✅ 已添加定时任务 #${task.id}: ${task.schedule} · 下次 ${formatTime(next)}`,
    `${agent}${where} · 每次接着这个任务自己的会话, 不影响这里的对话`,
    `/cron run ${task.id} 立刻试跑 · /cron rm ${task.id} 删除`,
  ].join('\n');
}

function listTasks(ctx: CommandContext, now: Date): string {
  const tasks = ctx.store.listScheduledTasks(ctx.botId, ctx.userOpenId);
  if (tasks.length === 0) return `还没有定时任务.\n\n${USAGE}`;
  const lines = [`你的定时任务 (${tasks.length}/${SCHEDULED_TASK_LIMIT}), 时间按 bot 所在机器的时区:`];
  for (const task of tasks) {
    const agent = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, scheduledTaskThreadId(task.id))?.agentId;
    const meta = [
      `#${task.id}`,
      task.schedule,
      describeNext(task, now),
      ...(task.lastFiredAt ? [`上次 ${formatTime(task.lastFiredAt)}${task.lastStatus ? ` ${LAST_STATUS_LABEL[task.lastStatus]}` : ''}`] : []),
      ...(agent ? [agent] : []),
      ...(ctx.chatId && task.chatId !== ctx.chatId ? ['在别的对话'] : []),
    ];
    lines.push(meta.join(' · '), `   ${firstLine(task.prompt)}`);
  }
  return lines.join('\n');
}

function ownTask(arg: string | undefined, ctx: CommandContext): ScheduledTask | string {
  const id = Number(arg);
  if (!arg || !Number.isInteger(id) || id <= 0) return USAGE;
  const task = ctx.store.getScheduledTask(ctx.botId, id);
  if (!task || task.ownerOpenId !== ctx.userOpenId) return `没有编号 #${arg} 的定时任务 (/cron list 查看)`;
  return task;
}

export async function handleCron(rest: string, ctx: CommandContext): Promise<string> {
  const now = ctx.now?.() ?? new Date();
  const [sub = 'list', ...args] = rest.trim().split(/\s+/).filter(Boolean);
  if (sub === 'add') return addTask(rest.trim().slice('add'.length), ctx, now);
  if (sub === 'list' || sub === 'ls') return listTasks(ctx, now);
  if (!['rm', 'pause', 'resume', 'run'].includes(sub)) return USAGE;

  const task = ownTask(args[0], ctx);
  if (typeof task === 'string') return task;
  if (sub === 'rm') {
    ctx.store.deleteScheduledTask(ctx.botId, task.id);
    ctx.store.clearThreadScope(ctx.botId, task.ownerOpenId, scheduledTaskThreadId(task.id));
    return `已删除定时任务 #${task.id} 和它的会话`;
  }
  if (sub === 'pause') {
    ctx.store.setScheduledTaskEnabled(ctx.botId, task.id, false);
    return `已暂停 #${task.id}, /cron resume ${task.id} 恢复`;
  }
  if (sub === 'resume') {
    ctx.store.setScheduledTaskEnabled(ctx.botId, task.id, true);
    return `已恢复 #${task.id} · ${describeNext({ ...task, enabled: true }, now)}`;
  }
  if (!ctx.runScheduledTask) return '⚠️ /cron run 在这里不可用';
  return ctx.runScheduledTask(task);
}
