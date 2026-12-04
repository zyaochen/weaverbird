import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { CRON_REQUESTS_PER_RUN, takeCronRequests, writeCronRequest } from '../../apps/wb-bot/src/agent-cron/requests.js';
import { BindingStore, scheduledTaskThreadId } from '../../apps/wb-bot/src/binding/store.js';
import { runCronCommand } from '../../apps/wb-bot/src/cli/cron.js';
import { parseArgs, USAGE } from '../../apps/wb-bot/src/cli/parse-args.js';
import { agentSendNote, EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { createInitialState } from '../../apps/wb-bot/src/feishu/stream-state.js';

let dir = '';

beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-agent-cron-'))); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Wednesday 2026-12-02 08:30 local. */
const NOW = new Date(2026, 11, 2, 8, 30);

function cli(argv: string[], env: NodeJS.ProcessEnv = { WB_DATA_DIR: dir, WB_RUN_ID: 'run-1' }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCronCommand(argv, env, { out: (line) => out.push(line), err: (line) => err.push(line), now: () => NOW });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('wb-bot cron', () => {
  it('is parsed as its own command, words untouched', () => {
    expect(parseArgs(['cron', 'add', '--help', '--bot', 'x'])).toEqual({ command: 'cron', cronArgs: ['add', '--help', '--bot', 'x'] });
    expect(USAGE).toContain('wb-bot cron add|once|list|remove');
  });

  it('only works inside a run', () => {
    const result = cli(['add', '@daily', 'x'], {});
    expect(result.code).toBe(2);
    expect(result.err).toContain('只能在 weaverbird 起的任务里用');
    expect(cli(['list'], { WB_DATA_DIR: dir }).code).toBe(2);
  });

  it('queues add, once and remove for the bot', () => {
    expect(cli(['add', '0 9 * * 1-5', 'summarise the commits']).code).toBe(0);
    expect(cli(['once', '--if', 'test -f /tmp/done', '2h', 'check', 'the', 'deploy']).out).toContain('已提交');
    expect(cli(['once', '2026-12-05', '09:30', '--if=true', 'later']).code).toBe(0);
    expect(cli(['remove', '3']).code).toBe(0);
    expect(takeCronRequests(dir, 'run-1')).toEqual([
      { op: 'add', spec: { schedule: '0 9 * * 1-5', prompt: 'summarise the commits' } },
      { op: 'add', spec: { runAt: new Date(2026, 11, 2, 10, 30).getTime(), prompt: 'check the deploy', condition: 'test -f /tmp/done' } },
      { op: 'add', spec: { runAt: new Date(2026, 11, 5, 9, 30).getTime(), prompt: 'later', condition: 'true' } },
      { op: 'remove', id: 3 },
    ]);
    expect(takeCronRequests(dir, 'run-1')).toEqual([]);
  });

  it.each([
    [['add', '61 9 * * *', 'x'], 'minute: 61'],
    [['add', '@daily', '/status'], '不能是 / 命令'],
    [['once', 'tomorrow', 'x'], 'Usage'],
    [['once', '2026-12-01 09:00', 'x'], '已经过去'],
    [['add', '--if', 'a', '--if', 'b', '@daily', 'x'], '只能写一个'],
    [['add', '--if'], '后面要跟一条命令'],
    [['remove', 'abc'], 'Usage'],
    [['frobnicate'], 'Usage'],
  ])('refuses %j before queueing', (argv, message) => {
    const result = cli(argv);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(takeCronRequests(dir, 'run-1')).toEqual([]);
  });

  it('lists the run owner\'s tasks straight from the database', () => {
    const store = new BindingStore(join(dir, 'wb-bot.db'));
    try {
      store.createScheduledTask('default', { ownerOpenId: 'ou_owner', chatId: 'oc_1', chatType: 'p2p', schedule: '@daily', prompt: 'mine', condition: 'true' });
      store.createScheduledTask('default', { ownerOpenId: 'ou_other', chatId: 'oc_1', chatType: 'p2p', schedule: '@daily', prompt: 'theirs' });
      const env = { WB_DATA_DIR: dir, WB_RUN_ID: 'run-1', WB_APPROVAL_BOT_ID: 'default', WB_APPROVAL_USER_OPEN_ID: 'ou_owner' };
      const result = cli(['list'], env);
      expect(result.code).toBe(0);
      expect(result.out).toBe('#1 · @daily · 下次 12-03 00:00\n   mine\n   --if true');
      expect(cli(['list'], { ...env, WB_APPROVAL_USER_OPEN_ID: 'ou_nobody' }).out).toBe('还没有定时任务.');
      expect(cli(['list'], { ...env, WB_DATA_DIR: join(dir, 'elsewhere') }).code).toBe(1);
    } finally {
      store.close();
    }
  });

  it('tells an owner\'s claude about it in the same note as wb-bot send', () => {
    const note = agentSendNote('wb-bot');
    expect(note).toContain('wb-bot send "文字"');
    expect(note).toContain("wb-bot cron add '<5 段 cron>'");
    expect(note).toContain('wb-bot cron once <10m|2h|HH:MM>');
  });
});

describe('EventHandler applies wb-bot cron requests', () => {
  function harness(owners?: string) {
    if (owners) vi.stubEnv('WB_OWNER_OPEN_IDS', owners);
    const texts: Array<{ id: string; text: string }> = [];
    const store = new BindingStore(join(dir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent() }]), store, {
      async replyCard() { return 'card-1'; },
      async updateCard() {},
      async replyText(id: string, text: string) { texts.push({ id, text }); return 'text-1'; },
    }, '/tmp', undefined, { dataDir: dir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    const internals = handler as unknown as {
      sweepAgentCrons(): Promise<void>;
      cleanupSession(session: unknown, userOpenId: string, threadId: string): void;
      activeSessions: Map<string, unknown>;
    };
    return { handler, store, internals, texts };
  }

  function session(runId: string, user = 'ou_owner', extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      scopeKey: `${user}:chat:oc_1:claude-code`, threadId: 'chat:oc_1', homeGroupId: 'oc_1', sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId,
      pipeline: { force: async () => {}, flush: async () => {} },
      state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code',
      chatId: 'oc_1', chatType: 'group', ...extra,
    };
  }

  it('creates the task for the run\'s owner and conversation, and says so there', async () => {
    const h = harness('ou_owner');
    try {
      const proj = join(dir, 'proj');
      mkdirSync(proj);
      h.store.setConsentLevel('default', 'ou_owner', 'chat:oc_1', 'plan-only');
      h.internals.activeSessions.set('ou_owner:chat:oc_1:claude-code', session('run-1', 'ou_owner', { cwd: proj }));
      writeCronRequest(dir, 'run-1', { op: 'add', spec: { schedule: '0 9 * * *', prompt: 'morning report', condition: 'test -f ready' } });
      writeCronRequest(dir, 'run-1', { op: 'add', spec: { runAt: Date.now() + 3_600_000, prompt: 'check back' } });
      await h.internals.sweepAgentCrons();

      expect(h.store.getScheduledTask('default', 1)).toMatchObject({
        ownerOpenId: 'ou_owner', chatId: 'oc_1', chatType: 'group', schedule: '0 9 * * *', prompt: 'morning report', condition: 'test -f ready', runAt: null,
      });
      expect(h.store.getScheduledTask('default', 2)).toMatchObject({ ownerOpenId: 'ou_owner', chatId: 'oc_1', schedule: '@once', prompt: 'check back' });
      expect(h.store.getThreadBinding('default', 'ou_owner', scheduledTaskThreadId(1))).toMatchObject({ agentId: 'claude-code', cwd: proj, consentLevel: 'plan-only' });
      expect(h.texts).toHaveLength(2);
      expect(h.texts[0]).toMatchObject({ id: 'm1', text: expect.stringContaining('⏰ agent 建了定时任务 #1: 0 9 * * * · 下次') });
      expect(h.texts[0]!.text).toContain('   morning report\n   --if test -f ready\n/cron list 查看 · /cron rm 1 删除');
      expect(h.texts[1]!.text).toContain('⏰ agent 建了定时任务 #2: 一次性 · ');

      writeCronRequest(dir, 'run-1', { op: 'remove', id: 1 });
      writeCronRequest(dir, 'run-1', { op: 'remove', id: 9 });
      writeCronRequest(dir, 'run-1', { op: 'add', spec: { schedule: '@daily', prompt: '/status' } });
      await h.internals.sweepAgentCrons();
      expect(h.store.getScheduledTask('default', 1)).toBeNull();
      expect(h.texts.slice(2).map((t) => t.text.split('\n')[0])).toEqual([
        'agent 删除了定时任务 #1',
        'agent 想删除定时任务 #9, 但你没有这个编号的任务',
        'agent 想建定时任务, 但没建成: 定时任务的内容是发给 agent 的话, 不能是 / 命令',
      ]);
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });

  it('does nothing for a guest\'s run', async () => {
    const h = harness('ou_owner');
    try {
      h.internals.activeSessions.set('ou_guest:chat:oc_1:claude-code', session('run-2', 'ou_guest'));
      writeCronRequest(dir, 'run-2', { op: 'add', spec: { schedule: '@daily', prompt: 'x' } });
      await h.internals.sweepAgentCrons();
      expect(h.store.listScheduledTasks('default')).toEqual([]);
      expect(h.texts).toEqual([]);
      expect(takeCronRequests(dir, 'run-2')).toEqual([]);
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });

  it('caps the requests per run and drops the spool when the run ends', async () => {
    const h = harness();
    try {
      const s = session('run-3', 'ou_owner');
      h.internals.activeSessions.set('ou_owner:chat:oc_1:claude-code', s);
      for (let i = 0; i < CRON_REQUESTS_PER_RUN + 3; i += 1) writeCronRequest(dir, 'run-3', { op: 'remove', id: 100 + i });
      await h.internals.sweepAgentCrons();
      expect(h.texts).toHaveLength(CRON_REQUESTS_PER_RUN);

      writeCronRequest(dir, 'run-3', { op: 'add', spec: { schedule: '@daily', prompt: 'over the cap' } });
      await h.internals.sweepAgentCrons();
      expect(h.store.listScheduledTasks('default')).toEqual([]);

      // What the agent queued right before the run ended is still applied, then the spool goes.
      const next = session('run-5', 'ou_owner');
      h.internals.activeSessions.set('ou_owner:chat:oc_1:claude-code', next);
      writeCronRequest(dir, 'run-5', { op: 'add', spec: { schedule: '@daily', prompt: 'last words' } });
      h.internals.cleanupSession(next, 'ou_owner', 'chat:oc_1');
      await vi.waitFor(() => expect(h.store.listScheduledTasks('default').map((t) => t.prompt)).toEqual(['last words']));
      await vi.waitFor(() => expect(existsSync(join(dir, 'agent-cron', 'run-5'))).toBe(false));
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });

  it('does not guess the conversation of a run picked up after a restart', async () => {
    const h = harness();
    try {
      h.internals.activeSessions.set('ou_owner:root:om_1:claude-code', session('run-4', 'ou_owner', {
        scopeKey: 'ou_owner:root:om_1:claude-code', threadId: 'root:om_1', homeGroupId: null, chatId: undefined, chatType: undefined,
      }));
      writeCronRequest(dir, 'run-4', { op: 'add', spec: { schedule: '@daily', prompt: 'x' } });
      await h.internals.sweepAgentCrons();
      expect(h.store.listScheduledTasks('default')).toEqual([]);
      expect(h.texts[0]?.text).toContain('重启后接上的');
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });
});
