import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore, scheduledTaskThreadId, type ScheduledTask } from '../../apps/wb-bot/src/binding/store.js';
import { SCHEDULED_TASK_LIMIT } from '../../apps/wb-bot/src/commands/cron.js';
import { runCommand, type CommandContext } from '../../apps/wb-bot/src/commands/router.js';
import { CronScheduler } from '../../apps/wb-bot/src/cron/scheduler.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';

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

describe('CronScheduler', () => {
  function scheduler(now: () => Date, overrides: { busy?: boolean; allowed?: boolean; fire?: (task: ScheduledTask) => Promise<void> } = {}) {
    const fired: number[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const instance = new CronScheduler({
      store,
      botId: 'default',
      isBusy: () => overrides.busy ?? false,
      isAllowed: () => overrides.allowed ?? true,
      fire: overrides.fire ?? (async (task) => { fired.push(task.id); }),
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
  });

});
