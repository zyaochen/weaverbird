import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore, scheduledTaskThreadId, type ScheduledTask } from '../../apps/wb-bot/src/binding/store.js';
import { SCHEDULED_TASK_LIMIT } from '../../apps/wb-bot/src/commands/cron.js';
import { runCommand, type CommandContext } from '../../apps/wb-bot/src/commands/router.js';
import { runCondition } from '../../apps/wb-bot/src/cron/condition.js';
import { parseOnceTime } from '../../apps/wb-bot/src/cron/once.js';
import { CronScheduler, FINISHED_ONCE_KEEP_MS } from '../../apps/wb-bot/src/cron/scheduler.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { GUEST_REFUSAL } from '../../apps/wb-bot/src/security/sender-allowlist.js';

let dir = '';
let store: BindingStore;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-cron-')));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Wednesday 2026-12-02 08:30 local. */
const NOW = new Date(2026, 11, 2, 8, 30);

function recordingAgent(requests: RunRequest[]): AgentAdapter {
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    async isAvailable() { return true; },
    async getCapabilities() { return {} as never; },
    run(req: RunRequest): AgentRun {
      requests.push(req);
      const token = `tok-${requests.length}`;
      return {
        events: { async *[Symbol.asyncIterator]() { yield { type: 'done' as const, continuationToken: token }; } },
        async stop() {},
        async waitForExit() { return true; },
      };
    },
  };
}

function registryOf(agent: AgentAdapter): AgentRegistry {
  return {
    register() {},
    lookup(id: string) { return id === agent.id ? agent : null; },
    list() { return [agent]; },
    async isAvailable(id: string) { return id === agent.id ? true : null; },
  };
}

const registry = registryOf(recordingAgent([]));

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return { userOpenId: 'u1', threadId: 'chat:oc_1', chatId: 'oc_1', chatType: 'p2p', registry, store, botId: 'default', now: () => NOW, ...overrides };
}

describe('/cron commands', () => {
  it('adds a task that starts from this conversation\'s agent, cwd and mode', async () => {
    const proj = join(dir, 'proj');
    mkdirSync(proj);
    store.setCurrentCwd('default', 'u1', 'chat:oc_1', proj);
    store.setConsentLevel('default', 'u1', 'chat:oc_1', 'plan-only');
    const reply = await runCommand("/cron add 0 9 * * 1-5 summarise yesterday's commits\nand list open PRs", ctx());
    expect(reply).toContain('✅ 已添加定时任务 #1: 0 9 * * 1-5 · 下次 12-02 09:00');
    expect(reply).toContain(`claude-code · ${proj}`);
    const task = store.getScheduledTask('default', 1)!;
    expect(task).toMatchObject({ ownerOpenId: 'u1', chatId: 'oc_1', chatType: 'p2p', schedule: '0 9 * * 1-5', prompt: "summarise yesterday's commits\nand list open PRs" });
    expect(store.getThreadBinding('default', 'u1', scheduledTaskThreadId(1))).toMatchObject({ agentId: 'claude-code', cwd: proj, consentLevel: 'plan-only' });
  });

  it('accepts aliases', async () => {
    await expect(runCommand('/cron add @daily check the backups', ctx())).resolves.toContain('#1: @daily · 下次 12-03 00:00');
  });

  it.each([
    ['/cron add 0 9 * *', /用法/],
    ['/cron add 61 9 * * * x', /时间写得不对: minute: 61/],
    ['/cron add 0 0 30 2 * x', /五年内都不会触发/],
    ['/cron add @daily /status', /不能是 \/ 命令/],
    [`/cron add @daily ${'x'.repeat(2001)}`, /内容太长/],
  ])('rejects %s', async (input, message) => {
    await expect(runCommand(input, ctx())).resolves.toMatch(message);
    expect(store.listScheduledTasks('default')).toHaveLength(0);
  });

  it('needs a chat to post to', async () => {
    await expect(runCommand('/cron add @daily x', ctx({ chatId: undefined }))).resolves.toContain('要在飞书对话里添加');
  });

  it('caps the number of tasks per person', async () => {
    for (let i = 0; i < SCHEDULED_TASK_LIMIT; i += 1) await runCommand('/cron add @daily x', ctx());
    await expect(runCommand('/cron add @daily x', ctx())).resolves.toContain(`已经有 ${SCHEDULED_TASK_LIMIT} 个定时任务`);
    await expect(runCommand('/cron add @daily x', ctx({ userOpenId: 'u2' }))).resolves.toContain('#21');
  });

  it('lists, pauses, resumes and removes only your own tasks', async () => {
    await runCommand('/cron add */30 * * * * ping the service', ctx());
    await runCommand('/cron add @weekly weekly report', ctx({ chatId: 'oc_2' }));
    await runCommand('/cron add @daily theirs', ctx({ userOpenId: 'u2' }));
    store.claimScheduledFire('default', 1, '202612020800');
    store.setScheduledTaskStatus('default', 1, 'skipped_busy');

    const list = await runCommand('/cron', ctx());
    expect(list).toContain('你的定时任务 (2/20)');
    expect(list).toMatch(/#1 · \*\/30 \* \* \* \* · 下次 12-02 09:00 · 上次 \d\d-\d\d \d\d:\d\d 上一轮没跑完, 跳过/);
    expect(list).toContain('#2 · @weekly · 下次 12-06 00:00 · 在别的对话');
    expect(list).toContain('   ping the service');
    expect(list).not.toContain('theirs');

    await expect(runCommand('/cron pause 1', ctx())).resolves.toContain('已暂停 #1');
    await expect(runCommand('/cron list', ctx())).resolves.toContain('#1 · */30 * * * * · ⏸ 已暂停');
    await expect(runCommand('/cron resume 1', ctx())).resolves.toBe('已恢复 #1 · 下次 12-02 09:00');
    await expect(runCommand('/cron rm 3', ctx())).resolves.toContain('没有编号 #3 的定时任务');

    store.upsertContinuation('default', 'u1', scheduledTaskThreadId(1), 'claude-code', 'tok');
    await expect(runCommand('/cron rm 1', ctx())).resolves.toBe('已删除定时任务 #1 和它的会话');
    expect(store.getScheduledTask('default', 1)).toBeNull();
    expect(store.getContinuation('default', 'u1', scheduledTaskThreadId(1), 'claude-code')).toBeNull();
  });

  it('/cron run hands the task to the runner', async () => {
    await runCommand('/cron add @daily x', ctx());
    const runScheduledTask = vi.fn(async (task: ScheduledTask) => `ran #${task.id}`);
    await expect(runCommand('/cron run 1', ctx({ runScheduledTask }))).resolves.toBe('ran #1');
    await expect(runCommand('/cron run 1', ctx())).resolves.toContain('不可用');
  });
});

describe('/cron once and --if', () => {
  it.each([
    ['10m', new Date(2026, 11, 2, 8, 40), 1],
    ['2h', new Date(2026, 11, 2, 10, 30), 1],
    ['1d', new Date(2026, 11, 3, 8, 30), 1],
    ['09:15', new Date(2026, 11, 2, 9, 15), 1],
    ['08:00', new Date(2026, 11, 3, 8, 0), 1],
    ['08:30', new Date(2026, 11, 3, 8, 30), 1],
    ['2026-12-05 09:30', new Date(2026, 11, 5, 9, 30), 2],
    ['2026-12-05T9:30', new Date(2026, 11, 5, 9, 30), 1],
  ])('reads %s in local time', (when, expected, consumed) => {
    expect(parseOnceTime([...when.split(' '), 'prompt'], NOW)).toEqual({ runAt: expected, consumed });
  });

  it.each([
    ['2026-12-01 09:00', '已经过去'],
    ['2026-02-30 09:00', '没有这个日期'],
    ['2026-12-05', '日期后面要跟 HH:MM'],
    ['25:00', '没有 25:00'],
    ['0m', '大于 0'],
    ['400d', '一年'],
  ])('refuses %s', (when, message) => {
    expect(parseOnceTime(when.split(' '), NOW)).toEqual({ error: expect.stringContaining(message) });
  });

  it('is not a time otherwise', () => {
    expect(parseOnceTime(['tomorrow', 'x'], NOW)).toBeNull();
    expect(parseOnceTime([], NOW)).toBeNull();
  });

  it('adds a one-shot task and lists it as such', async () => {
    const reply = await runCommand('/cron once 2h check the deploy\nand the logs', ctx());
    expect(reply).toContain('✅ 已添加一次性任务 #1: 一次性 · 12-02 10:30');
    expect(store.getScheduledTask('default', 1)).toMatchObject({ schedule: '@once', runAt: new Date(2026, 11, 2, 10, 30).getTime(), prompt: 'check the deploy\nand the logs', condition: null });
    await runCommand('/cron once 2026-12-05 09:30 later', ctx());
    const list = await runCommand('/cron list', ctx());
    expect(list).toContain('#1 · 一次性 · 12-02 10:30\n   check the deploy');
    expect(list).toContain('#2 · 一次性 · 12-05 09:30');
    await expect(runCommand('/cron pause 2', ctx())).resolves.toContain('已暂停 #2');
    await expect(runCommand('/cron list', ctx())).resolves.toContain('#2 · 一次性 · 12-05 09:30 · ⏸ 已暂停');
    await expect(runCommand('/cron resume 2', ctx())).resolves.toBe('已恢复 #2 · 一次性 · 12-05 09:30');
  });

  it.each([
    ['/cron once tomorrow x', /用法/],
    ['/cron once 2h', /用法/],
    ['/cron once 07:00:00 x', /用法/],
    ['/cron once 2026-12-01 09:00 x', /时间写得不对: 这个时间已经过去了/],
  ])('rejects %s', async (input, message) => {
    await expect(runCommand(input, ctx())).resolves.toMatch(message);
    expect(store.listScheduledTasks('default')).toHaveLength(0);
  });

  it('keeps an --if command, written before or after the time, with any quotes', async () => {
    const reply = await runCommand("/cron add --if 'test -n \"$(git status --porcelain)\"' @daily commit the changes", ctx());
    expect(reply).toContain('运行前先在任务目录里跑 test -n "$(git status --porcelain)", 退出码是 0 才运行');
    expect(store.getScheduledTask('default', 1)).toMatchObject({ schedule: '@daily', prompt: 'commit the changes', condition: 'test -n "$(git status --porcelain)"' });

    await runCommand('/cron once 10m --if “git diff --quiet” all clean?', ctx());
    expect(store.getScheduledTask('default', 2)).toMatchObject({ prompt: 'all clean?', condition: 'git diff --quiet' });
    await runCommand('/cron add 0 9 * * * --if=true daily', ctx());
    expect(store.getScheduledTask('default', 3)).toMatchObject({ schedule: '0 9 * * *', prompt: 'daily', condition: 'true' });
    await expect(runCommand('/cron list', ctx())).resolves.toContain('   --if git diff --quiet');
  });

  it.each([
    ["/cron add --if 'test -f x @daily x", /少了结尾的引号/],
    ["/cron add --if '' @daily x", /后面要跟一条命令/],
    ["/cron add --if a @daily --if b x", /--if 只能写一个/],
    [`/cron add --if '${'x'.repeat(1001)}' @daily x`, /命令太长/],
  ])('rejects the --if in %s', async (input, message) => {
    await expect(runCommand(input, ctx())).resolves.toMatch(message);
    expect(store.listScheduledTasks('default')).toHaveLength(0);
  });

  it('is for owners only, like the rest of /cron', async () => {
    await expect(runCommand('/cron once 2h x', ctx({ isOwner: false }))).resolves.toBe(GUEST_REFUSAL);
    await expect(runCommand("/cron add --if true @daily x", ctx({ isOwner: false }))).resolves.toBe(GUEST_REFUSAL);
    expect(store.listScheduledTasks('default')).toHaveLength(0);
  });

  it('runs an --if command with a timeout and keeps the start of its output', async () => {
    await expect(runCondition('echo ok; exit 0', { cwd: dir })).resolves.toMatchObject({ passed: true, exitCode: 0, output: 'ok' });
    await expect(runCondition('echo nope >&2; exit 4', { cwd: dir })).resolves.toMatchObject({ passed: false, exitCode: 4, output: 'nope' });
    const started = Date.now();
    const slow = await runCondition('sleep 5 & sleep 5; echo late', { cwd: dir, timeoutMs: 200 });
    // Not `output: ''`: on macOS the shell itself now and then outlives the group kill and prints
    // the rest (seen under load with /bin/sh, bash and dash alike); it still counts as failed.
    expect(slow).toMatchObject({ passed: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(3000);
    const huge = await runCondition('yes | head -c 100000', { cwd: dir });
    expect(huge.passed).toBe(true);
    expect(huge.output.length).toBeLessThanOrEqual(2000);
    await expect(runCondition('true', { cwd: join(dir, 'missing') })).resolves.toMatchObject({ passed: false, error: expect.any(String) });
  });
});

describe('CronScheduler', () => {
  function scheduler(now: () => Date, overrides: { busy?: boolean | (() => boolean); allowed?: boolean; fire?: (task: ScheduledTask) => Promise<void> } = {}) {
    const fired: number[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const busy = overrides.busy;
    const instance = new CronScheduler({
      store,
      botId: 'default',
      isBusy: () => (typeof busy === 'function' ? busy() : busy ?? false),
      isAllowed: () => overrides.allowed ?? true,
      fire: overrides.fire ?? (async (task) => { fired.push(task.id); }),
      conditionContext: () => ({ cwd: dir }),
      logger,
      now,
    });
    return { instance, fired, logger };
  }

  const add = (schedule: string) => store.createScheduledTask('default', { ownerOpenId: 'u1', chatId: 'oc_1', chatType: 'p2p', schedule, prompt: 'x' });

  it('fires a matching task once per minute, even across a restart', () => {
    add('30 8 * * *');
    add('31 8 * * *');
    const first = scheduler(() => new Date(2026, 11, 2, 8, 30, 5));
    expect(first.instance.tick()).toEqual([1]);
    expect(first.instance.tick()).toEqual([]);
    const restarted = scheduler(() => new Date(2026, 11, 2, 8, 30, 45));
    expect(restarted.instance.tick()).toEqual([]);
    expect(scheduler(() => new Date(2026, 11, 2, 8, 31)).instance.tick()).toEqual([2]);
    expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('started');
  });

  it('skips paused tasks and does not make up missed minutes', () => {
    add('30 8 * * *');
    store.setScheduledTaskEnabled('default', 1, false);
    expect(scheduler(() => NOW).instance.tick()).toEqual([]);
    store.setScheduledTaskEnabled('default', 1, true);
    expect(scheduler(() => new Date(2026, 11, 2, 8, 32)).instance.tick()).toEqual([]);
  });

  it('skips a fire while the previous run is going', () => {
    add('30 8 * * *');
    expect(scheduler(() => NOW, { busy: true }).instance.tick()).toEqual([]);
    expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('skipped_busy');
  });

  it('disables the tasks of an owner taken off WB_ALLOWED_OPEN_IDS', () => {
    add('30 8 * * *');
    expect(scheduler(() => NOW, { allowed: false }).instance.tick()).toEqual([]);
    expect(store.getScheduledTask('default', 1)).toMatchObject({ enabled: false, lastStatus: 'disabled_not_allowed' });
  });

  const addOnce = (runAt: Date, condition?: string) => store.createScheduledTask('default', {
    ownerOpenId: 'u1', chatId: 'oc_1', chatType: 'p2p', schedule: '@once', prompt: 'x', runAt: runAt.getTime(), ...(condition ? { condition } : {}),
  });

  it('fires a one-shot task once when its time comes, then keeps it as finished', async () => {
    addOnce(new Date(2026, 11, 2, 8, 40));
    expect(scheduler(() => NOW).instance.tick()).toEqual([]);
    const due = scheduler(() => new Date(2026, 11, 2, 8, 40, 10));
    expect(due.instance.tick()).toEqual([1]);
    expect(due.fired).toEqual([1]);
    // Neither the same minute, nor later, nor after a restart fires it again.
    expect(due.instance.tick()).toEqual([]);
    expect(scheduler(() => new Date(2026, 11, 2, 9, 0)).instance.tick()).toEqual([]);
    expect(store.getScheduledTask('default', 1)).toMatchObject({ enabled: false, lastStatus: 'started' });

    const list = await runCommand('/cron list', ctx());
    expect(list).toContain('#1 · 一次性 · 12-02 08:40 · 已结束 · 上次');
    expect(list).toContain('你的定时任务 (0/20)');
    await expect(runCommand('/cron resume 1', ctx())).resolves.toContain('是一次性任务, 已经到过点了');
  });

  it('removes a finished one-shot task and its session a week later', () => {
    addOnce(new Date(2026, 11, 2, 8, 40));
    store.upsertContinuation('default', 'u1', scheduledTaskThreadId(1), 'claude-code', 'tok');
    scheduler(() => new Date(2026, 11, 2, 8, 41)).instance.tick();
    scheduler(() => new Date(Date.now() + FINISHED_ONCE_KEEP_MS - 60_000)).instance.tick();
    expect(store.getScheduledTask('default', 1)).not.toBeNull();
    scheduler(() => new Date(Date.now() + FINISHED_ONCE_KEEP_MS + 60_000)).instance.tick();
    expect(store.getScheduledTask('default', 1)).toBeNull();
    expect(store.getContinuation('default', 'u1', scheduledTaskThreadId(1), 'claude-code')).toBeNull();
  });

  it('holds a due one-shot task while its session is busy instead of losing it', () => {
    addOnce(new Date(2026, 11, 2, 8, 30));
    let busy = true;
    const { instance, fired } = scheduler(() => NOW, { busy: () => busy });
    expect(instance.tick()).toEqual([]);
    expect(store.getScheduledTask('default', 1)).toMatchObject({ enabled: true, lastFiredAt: null });
    busy = false;
    expect(instance.tick()).toEqual([1]);
    expect(fired).toEqual([1]);
  });

  it('skips a fire whose --if command fails, and fires when it passes', async () => {
    store.createScheduledTask('default', { ownerOpenId: 'u1', chatId: 'oc_1', chatType: 'p2p', schedule: '30 8 * * *', prompt: 'x', condition: 'test -f ready.flag' });
    const first = scheduler(() => NOW);
    expect(first.instance.tick()).toEqual([1]);
    await vi.waitFor(() => expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('skipped_condition'));
    expect(first.fired).toEqual([]);
    expect(first.logger.info).toHaveBeenCalledWith(expect.objectContaining({ taskId: 1, exitCode: 1, cwd: dir }), expect.stringContaining('--if'));
    await expect(runCommand('/cron list', ctx())).resolves.toMatch(/上次 \d\d-\d\d \d\d:\d\d --if 条件不满足, 跳过/);

    // The command runs in the task's directory.
    writeFileSync(join(dir, 'ready.flag'), '');
    const second = scheduler(() => new Date(2026, 11, 3, 8, 30));
    expect(second.instance.tick()).toEqual([1]);
    await vi.waitFor(() => expect(second.fired).toEqual([1]));
    expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('started');
  });

  it('a one-shot task skipped by its --if is finished too', async () => {
    addOnce(new Date(2026, 11, 2, 8, 30), 'exit 3');
    const { instance, fired } = scheduler(() => NOW);
    instance.tick();
    await vi.waitFor(() => expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('skipped_condition'));
    expect(scheduler(() => new Date(2026, 11, 2, 8, 31)).instance.tick()).toEqual([]);
    expect(fired).toEqual([]);
  });

  it('records a fire that fails to start', async () => {
    add('30 8 * * *');
    const { instance, logger } = scheduler(() => NOW, { fire: async () => { throw new Error('chat not found'); } });
    instance.tick();
    await vi.waitFor(() => expect(store.getScheduledTask('default', 1)?.lastStatus).toBe('failed'));
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('EventHandler.runScheduledTask', () => {
  it('posts the prompt, runs it in the task scope, and replies under it continue that session', async () => {
    const proj = join(dir, 'proj');
    mkdirSync(proj);
    const requests: RunRequest[] = [];
    const agent = recordingAgent(requests);
    const posted: Array<{ chatId: string; text: string; chatType: string | null }> = [];
    const replies: string[] = [];
    const handler = new EventHandler(registryOf(agent), store, {
      async replyCard(id: string) { replies.push(id); return `card-${replies.length}`; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
      async postMessage(chatId: string, text: string, chatType: string | null) { posted.push({ chatId, text, chatType }); return `om_header_${posted.length}`; },
    }, dir, 'auto');

    store.setCurrentCwd('default', 'u1', 'chat:oc_1', proj);
    await runCommand('/cron add @daily check the backups', ctx());
    const task = store.getScheduledTask('default', 1)!;

    await handler.runScheduledTask(task);
    expect(posted).toEqual([{ chatId: 'oc_1', text: '⏰ 定时任务 #1 · @daily\ncheck the backups', chatType: 'p2p' }]);
    expect(replies).toEqual(['om_header_1']);
    expect(requests[0]).toMatchObject({ prompt: 'check the backups', cwd: proj });
    expect(requests[0]?.continuationToken).toBeUndefined();
    expect(store.getContinuation('default', 'u1', scheduledTaskThreadId(1), 'claude-code')).toBe('tok-1');
    // The conversation the task was added in keeps its own (empty) session.
    expect(store.getContinuation('default', 'u1', 'chat:oc_1', 'claude-code')).toBeNull();

    await handler.runScheduledTask(task);
    expect(requests[1]?.continuationToken).toBe('tok-1');

    // A reply to the task's message (its root) carries on the task's session.
    await handler.handleMessage({ eventId: 'e-reply', userOpenId: 'u1', threadId: 'root:om_header_2', rootId: 'om_header_2', chatId: 'oc_1', chatType: 'p2p', messageId: 'om_reply', text: 'and the logs?' });
    expect(requests[2]).toMatchObject({ prompt: 'and the logs?', continuationToken: 'tok-2', cwd: proj });

    await runCommand('/cron once 18:00 check the release', ctx());
    await handler.runScheduledTask(store.getScheduledTask('default', 2)!);
    expect(posted.at(-1)?.text).toBe('⏰ 定时任务 #2 · 一次性 · 12-02 18:00\ncheck the release');
    // The --if command runs where the task's runs do, without the bot's own secrets.
    vi.stubEnv('LARK_APP_SECRET', 'secret');
    try {
      expect(handler.scheduledTaskConditionContext({ id: 2, ownerOpenId: 'u1' })).toMatchObject({ cwd: proj });
      expect(handler.scheduledTaskConditionContext({ id: 2, ownerOpenId: 'u1' }).env['LARK_APP_SECRET']).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

});
