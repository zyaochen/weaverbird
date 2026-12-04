import { CronParseError, nextCronFire, parseCron } from '../../../../packages/core/src/cron/cron-expr.js';
import { isFinishedOnce, ONCE_SCHEDULE, scheduledTaskThreadId, type BindingStore, type ScheduledTask } from '../binding/store.js';
import { CONDITION_MAX_CHARS } from '../cron/condition.js';
import { ONCE_MAX_AHEAD_MS, parseOnceTime } from '../cron/once.js';
import type { CommandContext } from './router.js';

/** Tasks one person may keep; a task fires a whole agent run, so keep the number modest. */
export const SCHEDULED_TASK_LIMIT = 20;
export const SCHEDULED_PROMPT_MAX = 2000;

const USAGE = [
  '用法:',
  '/cron add <时间> <要让 agent 做的事> — 时间是 5 段 cron (分 时 日 月 周) 或 @hourly / @daily / @weekly / @monthly',
  '  例: /cron add 0 9 * * 1-5 总结昨天 main 分支的提交',
  '/cron once <时间> <要让 agent 做的事> — 只跑一次: 10m / 2h / 1d 之后, HH:MM (今天, 已过就是明天), 或 YYYY-MM-DD HH:MM',
  '  例: /cron once 18:00 看一下今天的发布有没有报错',
  "时间前面加 --if '<命令>': 每次先在任务目录里跑这条命令, 退出码是 0 才让 agent 做, 否则这次跳过",
  "  例: /cron add --if 'test -s /tmp/new-alerts' */30 * * * * 看看新告警",
  '/cron list — 列出你的定时任务',
  '/cron run <编号> — 立刻跑一次 (不检查 --if)',
  '/cron pause <编号> · /cron resume <编号> · /cron rm <编号>',
].join('\n');

const LAST_STATUS_LABEL: Record<NonNullable<ScheduledTask['lastStatus']>, string> = {
  started: '已运行',
  skipped_busy: '上一轮没跑完, 跳过',
  skipped_condition: '--if 条件不满足, 跳过',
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

/** `0 9 * * *`, or `一次性 · 12-04 18:00` for a one-shot task. */
export function scheduleLabel(task: Pick<ScheduledTask, 'schedule' | 'runAt'>): string {
  return task.runAt === null ? task.schedule : `一次性 · ${formatTime(task.runAt)}`;
}

/** "下次 12-03 09:00", or why there is no next time; null for a one-shot task still to come. */
function describeNext(task: ScheduledTask, now: Date): string | null {
  if (isFinishedOnce(task)) return '已结束';
  if (!task.enabled) return '⏸ 已暂停';
  if (task.runAt !== null) return null;
  try {
    const next = nextCronFire(parseCron(task.schedule), now);
    return next ? `下次 ${formatTime(next)}` : '五年内不会触发';
  } catch {
    return '时间表达式无效';
  }
}

/** The lines /cron list (and `wb-bot cron list`) shows for a task. */
export function describeTask(task: ScheduledTask, now: Date, extraMeta: readonly string[] = []): string[] {
  const next = describeNext(task, now);
  const meta = [
    `#${task.id}`,
    scheduleLabel(task),
    ...(next ? [next] : []),
    ...(task.lastFiredAt ? [`上次 ${formatTime(task.lastFiredAt)}${task.lastStatus ? ` ${LAST_STATUS_LABEL[task.lastStatus]}` : ''}`] : []),
    ...extraMeta,
  ];
  return [
    meta.join(' · '),
    `   ${firstLine(task.prompt)}`,
    ...(task.condition ? [`   --if ${firstLine(task.condition, 80)}`] : []),
  ];
}

/** Tasks that count against SCHEDULED_TASK_LIMIT: a finished one-shot task is on its way out. */
export function countedTasks(store: Pick<BindingStore, 'listScheduledTasks'>, botId: string, ownerOpenId: string): number {
  return store.listScheduledTasks(botId, ownerOpenId).filter((task) => !isFinishedOnce(task)).length;
}

type IfOption = { condition?: string; rest: string } | { error: string };

/** Feishu may turn typed quotes into curly ones. */
const CLOSING_QUOTES: Record<string, string> = { "'": "'’", '"': '"”', '‘': '’', '“': '”' };

/** A leading `--if '<command>'` (also `--if=...`, curly quotes, or one unquoted word). */
export function takeIfOption(text: string): IfOption {
  const trimmed = text.trimStart();
  const flag = trimmed.match(/^--if(?:\s+|=)/);
  if (!flag) return { rest: text };
  const after = trimmed.slice(flag[0].length);
  const closers = CLOSING_QUOTES[after[0] ?? ''];
  let condition: string;
  let rest: string;
  if (closers) {
    let end = -1;
    for (let i = 1; i < after.length; i += 1) {
      if (closers.includes(after[i]!)) { end = i; break; }
    }
    if (end === -1) return { error: '--if 的命令少了结尾的引号' };
    condition = after.slice(1, end);
    rest = after.slice(end + 1);
  } else {
    condition = after.match(/^\S+/)?.[0] ?? '';
    rest = after.slice(condition.length);
  }
  if (!condition.trim()) return { error: '--if 后面要跟一条命令' };
  return { condition: condition.trim(), rest };
}

export type TaskSpec = { prompt: string; condition?: string } & ({ schedule: string } | { runAt: number });

function dropTokens(text: string, count: number): string {
  let remaining = text.trim();
  for (let i = 0; i < count; i += 1) remaining = remaining.replace(/^\S+\s*/, '');
  return remaining;
}

/**
 * `[--if '<cmd>'] <time> [--if '<cmd>'] <prompt>`, for a cron task or (`once`) a one-shot task.
 * `condition` is an `--if` already taken from elsewhere (the CLI's argv). Returns the task, the
 * reply saying what is wrong, or null when the text is not of that shape (show the usage).
 */
export function parseTaskSpec(text: string, once: boolean, now: Date, condition?: string): TaskSpec | string | null {
  const lead = takeIfOption(text);
  if ('error' in lead) return `❌ ${lead.error}`;
  if (lead.condition && condition) return '❌ --if 只能写一个';
  let when: { schedule: string } | { runAt: number };
  let rest: string;
  if (once) {
    const time = parseOnceTime(lead.rest.trim().split(/\s+/), now);
    if (!time) return null;
    if ('error' in time) return `❌ 时间写得不对: ${time.error}`;
    when = { runAt: time.runAt.getTime() };
    rest = dropTokens(lead.rest, time.consumed);
  } else {
    const tokens = lead.rest.trim().split(/\s+/);
    const scheduleTokens = tokens[0]?.startsWith('@') ? 1 : 5;
    if (tokens.length < scheduleTokens) return null;
    when = { schedule: tokens.slice(0, scheduleTokens).join(' ') };
    rest = dropTokens(lead.rest, scheduleTokens);
  }
  const after = takeIfOption(rest);
  if ('error' in after) return `❌ ${after.error}`;
  if (after.condition && (lead.condition || condition)) return '❌ --if 只能写一个';
  const prompt = after.rest.trim();
  if (!prompt) return null;
  const ifCommand = lead.condition ?? condition ?? after.condition;
  return { ...when, prompt, ...(ifCommand ? { condition: ifCommand } : {}) };
}

export type NewTaskInput = {
  spec: TaskSpec;
  ownerOpenId: string;
  chatId: string;
  chatType: string | null;
  /** Agent, cwd and /mode the task's own session starts from; null: the bot's defaults. */
  seed: { agentId: string; cwd: string | null; consentLevel?: string } | null;
};

/** The task's first fire time, or the reply saying what is wrong with it. Needs no store. */
export function checkTaskSpec(spec: TaskSpec, now: Date): { next: Date; schedule: string } | string {
  let next: Date | null;
  let schedule = ONCE_SCHEDULE;
  if ('schedule' in spec) {
    try {
      const parsed = parseCron(spec.schedule);
      next = nextCronFire(parsed, now);
      schedule = parsed.source;
    } catch (error) {
      if (error instanceof CronParseError) return `❌ 时间写得不对: ${error.message}`;
      throw error;
    }
    if (!next) return `❌ ${spec.schedule} 在五年内都不会触发, 换个时间`;
  } else {
    if (!Number.isFinite(spec.runAt) || spec.runAt - now.getTime() > ONCE_MAX_AHEAD_MS) return '❌ 时间写得不对: 最多设到一年以后';
    next = new Date(spec.runAt);
  }
  if (spec.prompt.startsWith('/')) return '❌ 定时任务的内容是发给 agent 的话, 不能是 / 命令';
  if (spec.prompt.length > SCHEDULED_PROMPT_MAX) return `❌ 内容太长 (${spec.prompt.length} 字), 最多 ${SCHEDULED_PROMPT_MAX} 字`;
  if (spec.condition && spec.condition.length > CONDITION_MAX_CHARS) return `❌ --if 的命令太长, 最多 ${CONDITION_MAX_CHARS} 字`;
  return { next, schedule };
}

/** Checks and stores a task; returns it with its first fire time, or the reply saying what is wrong. */
export function createTask(store: BindingStore, botId: string, input: NewTaskInput, now: Date): { task: ScheduledTask; next: Date } | string {
  const { spec } = input;
  const checked = checkTaskSpec(spec, now);
  if (typeof checked === 'string') return checked;
  const { next, schedule } = checked;
  if (countedTasks(store, botId, input.ownerOpenId) >= SCHEDULED_TASK_LIMIT) {
    return `❌ 已经有 ${SCHEDULED_TASK_LIMIT} 个定时任务了, 先 /cron rm 删掉不用的`;
  }

  const task = store.createScheduledTask(botId, {
    ownerOpenId: input.ownerOpenId,
    chatId: input.chatId,
    chatType: input.chatType,
    schedule,
    prompt: spec.prompt,
    ...('runAt' in spec ? { runAt: spec.runAt } : {}),
    ...(spec.condition ? { condition: spec.condition } : {}),
  });
  if (input.seed) {
    const scope = scheduledTaskThreadId(task.id);
    store.upsertThreadBinding(botId, { userOpenId: input.ownerOpenId, threadId: scope, agentId: input.seed.agentId, cwd: input.seed.cwd });
    if (input.seed.consentLevel) store.setConsentLevel(botId, input.ownerOpenId, scope, input.seed.consentLevel);
  }
  return { task, next };
}

/** `#3: 0 9 * * * · 下次 12-03 09:00`, or `#3: 一次性 · 12-04 18:00`. */
export function addedLine(task: ScheduledTask, next: Date): string {
  return task.runAt === null ? `#${task.id}: ${task.schedule} · 下次 ${formatTime(next)}` : `#${task.id}: ${scheduleLabel(task)}`;
}

function addTask(rest: string, once: boolean, ctx: CommandContext, now: Date): string {
  if (!ctx.chatId) return '⚠️ 定时任务要在飞书对话里添加, 结果会发回这个对话';
  const spec = parseTaskSpec(rest, once, now);
  if (spec === null) return USAGE;
  if (typeof spec === 'string') return `${spec}\n\n${USAGE}`;
  // The task gets its own session, starting from this conversation's agent, cwd and /mode.
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const created = createTask(ctx.store, ctx.botId, {
    spec,
    ownerOpenId: ctx.userOpenId,
    chatId: ctx.chatId,
    chatType: ctx.chatType ?? null,
    seed: binding ? { agentId: binding.agentId, cwd: binding.cwd, ...(binding.consentLevel ? { consentLevel: binding.consentLevel } : {}) } : null,
  }, now);
  if (typeof created === 'string') return created.startsWith('❌ 时间写得不对') ? `${created}\n\n${USAGE}` : created;
  const { task, next } = created;
  const agent = binding?.agentId ?? '默认 agent';
  const where = binding?.cwd ? ` · ${binding.cwd}` : '';
  return [
    `✅ 已添加${task.runAt === null ? '定时' : '一次性'}任务 ${addedLine(task, next)}`,
    `${agent}${where} · ${task.runAt === null ? '每次接着这个任务自己的会话' : '在这个任务自己的会话里跑'}, 不影响这里的对话`,
    ...(task.condition ? [`运行前先在任务目录里跑 ${firstLine(task.condition, 80)}, 退出码是 0 才运行, 否则这次跳过`] : []),
    `/cron run ${task.id} 立刻试跑 · /cron rm ${task.id} 删除`,
  ].join('\n');
}

function listTasks(ctx: CommandContext, now: Date): string {
  const tasks = ctx.store.listScheduledTasks(ctx.botId, ctx.userOpenId);
  if (tasks.length === 0) return `还没有定时任务.\n\n${USAGE}`;
  const lines = [`你的定时任务 (${countedTasks(ctx.store, ctx.botId, ctx.userOpenId)}/${SCHEDULED_TASK_LIMIT}), 时间按 bot 所在机器的时区:`];
  for (const task of tasks) {
    const agent = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, scheduledTaskThreadId(task.id))?.agentId;
    lines.push(...describeTask(task, now, [
      ...(agent ? [agent] : []),
      ...(ctx.chatId && task.chatId !== ctx.chatId ? ['在别的对话'] : []),
    ]));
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

/** Removes a task and its session. */
export function removeTask(store: BindingStore, botId: string, task: ScheduledTask): void {
  store.deleteScheduledTask(botId, task.id);
  store.clearThreadScope(botId, task.ownerOpenId, scheduledTaskThreadId(task.id));
}

export async function handleCron(rest: string, ctx: CommandContext): Promise<string> {
  const now = ctx.now?.() ?? new Date();
  const [sub = 'list', ...args] = rest.trim().split(/\s+/).filter(Boolean);
  if (sub === 'add' || sub === 'once') return addTask(rest.trim().slice(sub.length), sub === 'once', ctx, now);
  if (sub === 'list' || sub === 'ls') return listTasks(ctx, now);
  if (!['rm', 'pause', 'resume', 'run'].includes(sub)) return USAGE;

  const task = ownTask(args[0], ctx);
  if (typeof task === 'string') return task;
  if (sub === 'rm') {
    removeTask(ctx.store, ctx.botId, task);
    return `已删除定时任务 #${task.id} 和它的会话`;
  }
  if ((sub === 'pause' || sub === 'resume') && isFinishedOnce(task)) {
    return `#${task.id} 是一次性任务, 已经到过点了; /cron run ${task.id} 再跑一次, /cron rm ${task.id} 删除`;
  }
  if (sub === 'pause') {
    ctx.store.setScheduledTaskEnabled(ctx.botId, task.id, false);
    return `已暂停 #${task.id}, /cron resume ${task.id} 恢复`;
  }
  if (sub === 'resume') {
    ctx.store.setScheduledTaskEnabled(ctx.botId, task.id, true);
    const next = describeNext({ ...task, enabled: true }, now);
    const overdue = task.runAt !== null && task.runAt <= now.getTime() ? ', 时间已过, 马上运行' : '';
    return `已恢复 #${task.id} · ${next ?? `${scheduleLabel(task)}${overdue}`}`;
  }
  if (!ctx.runScheduledTask) return '⚠️ /cron run 在这里不可用';
  return ctx.runScheduledTask(task);
}
