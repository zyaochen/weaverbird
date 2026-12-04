import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { claudeProjectDir } from '../../apps/wb-bot/src/commands/adopt.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { listClaudeTurns } from '../../apps/wb-bot/src/feishu/claude-session-files.js';
import { buildAgentArgs, EventHandler, sideQuestionPrompt } from '../../apps/wb-bot/src/feishu/event-handler.js';

const SESSION = '5b0f3700-2f85-45f6-b692-fca6d5f2b0f2';
const savedConfigDir = process.env['CLAUDE_CONFIG_DIR'];

let dir = '';
let store: BindingStore;
let cwd = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-branch-'));
  process.env['CLAUDE_CONFIG_DIR'] = join(dir, 'claude');
  cwd = join(dir, 'repo');
  mkdirSync(cwd);
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir;
});

type Entry = Record<string, unknown>;

/** A session file shaped like the ones claude 2.1 writes. */
function writeSession(entries: Entry[]): void {
  mkdirSync(claudeProjectDir(cwd), { recursive: true });
  writeFileSync(join(claudeProjectDir(cwd), `${SESSION}.jsonl`), `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
}

const user = (uuid: string, parentUuid: string | null, content: unknown, extra: Entry = {}): Entry => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content }, ...extra });
const assistant = (uuid: string, parentUuid: string, text: string): Entry => ({ type: 'assistant', uuid, parentUuid, message: { id: `msg_${uuid}`, content: [{ type: 'text', text }] } });

function threeTurns(): Entry[] {
  return [
    { type: 'queue-operation' },
    user('u1', null, 'remember APPLE'),
    { type: 'attachment', uuid: 'att1', parentUuid: 'u1' },
    assistant('a1', 'att1', 'OK'),
    user('u2', 'a1', [{ type: 'text', text: 'now BANANA' }]),
    assistant('a2', 'u2', 'running ls'),
    user('t2', 'a2', [{ type: 'tool_result', tool_use_id: 'x', content: 'files' }]),
    { type: 'assistant', uuid: 'side', parentUuid: 'a2', isSidechain: true, message: { content: [] } },
    assistant('a2b', 't2', 'OK2'),
    user('u3', 'a2b', 'and CHERRY'),
    assistant('a3', 'u3', 'OK3'),
    { type: 'last-prompt' },
  ];
}

const ctx = (extra: Record<string, unknown> = {}) => ({
  userOpenId: 'u1', threadId: 't1', registry: new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent() }]), store, botId: 'default', ...extra,
});

function withSession(): void {
  store.setCurrentCwd('default', 'u1', 't1', cwd);
  store.upsertContinuation('default', 'u1', 't1', 'claude-code', SESSION);
}

describe('claude session turns', () => {
  it('lists the prompts of the branch the session goes on from, with where to cut before each', () => {
    writeSession(threeTurns());
    expect(listClaudeTurns(cwd, SESSION)).toEqual([
      { text: 'remember APPLE', cutAfter: null },
      { text: 'now BANANA', cutAfter: 'a1' },
      { text: 'and CHERRY', cutAfter: 'a2b' },
    ]);
    expect(listClaudeTurns(cwd, 'not-a-session')).toBeNull();
    expect(listClaudeTurns(join(dir, 'elsewhere'), SESSION)).toBeNull();
  });

  it('stops at a compaction and skips what claude writes for its own commands', () => {
    writeSession([
      ...threeTurns(),
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb', parentUuid: null, logicalParentUuid: 'a3' },
      user('sum', 'cb', 'This session is being continued...', { isCompactSummary: true }),
      user('cav', 'sum', '<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }),
      user('cmd', 'cav', '<command-name>/compact</command-name>'),
      user('out', 'cmd', '<local-command-stdout>Compacted</local-command-stdout>'),
      user('u4', 'out', 'after compact'),
      assistant('a4', 'u4', 'fine'),
    ]);
    expect(listClaudeTurns(cwd, SESSION)).toEqual([{ text: 'after compact', cutAfter: null }]);
  });
});

describe('/fork', () => {
  it('keeps the original session and forks the next run', async () => {
    withSession();
    store.setSessionName('default', 'u1', 't1', 'plan');
    const reply = await runCommand('/fork try-b', ctx());
    expect(reply).toContain('新分支叫「try-b」');
    expect(reply).toContain('/switch plan (分叉前)');
    expect(store.listSavedSessions('default', 'u1', 't1').map((s) => [s.name, s.continuationToken])).toEqual([['plan (分叉前)', SESSION]]);
    const binding = store.getThreadBinding('default', 'u1', 't1');
    expect(binding?.forkAt).toBe('tip');
    expect(binding?.sessionName).toBe('try-b');
    expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(SESSION);
    await expect(runCommand('/now', ctx())).resolves.toContain('在分叉上继续');
  });

  it('needs a claude session and an idle conversation', async () => {
    await expect(runCommand('/fork', ctx())).resolves.toContain('没有可分叉的');
    withSession();
    await expect(runCommand('/fork', ctx({ activeSessionsForThread: () => [{ agentId: 'claude-code' }] }))).resolves.toContain('还有任务在跑');
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    await expect(runCommand('/fork', ctx())).resolves.toBe('/fork 只对 claude-code 生效');
  });

  it('is done once a run reports another session, and dropped with the session', () => {
    withSession();
    store.setThreadOption('default', 'u1', 't1', 'forkAt', 'tip');
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', SESSION);
    expect(store.getThreadBinding('default', 'u1', 't1')?.forkAt).toBe('tip');
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'ccf87682-4989-4914-a6b3-69ac05936f8b');
    expect(store.getThreadBinding('default', 'u1', 't1')?.forkAt).toBeUndefined();
    store.setThreadOption('default', 'u1', 't1', 'forkAt', 'tip');
    store.clearContinuation('default', 'u1', 't1', 'claude-code');
    expect(store.getThreadBinding('default', 'u1', 't1')?.forkAt).toBeUndefined();
  });
});

describe('/rewind', () => {
  it('lists the recent prompts, newest first', async () => {
    withSession();
    writeSession(threeTurns());
    const reply = await runCommand('/rewind', ctx());
    expect(reply).toContain('1. and CHERRY');
    expect(reply).toContain('3. remember APPLE');
  });

  it('cuts the session before the Nth latest prompt and saves it as it was', async () => {
    withSession();
    writeSession(threeTurns());
    const reply = await runCommand('/rewind 2', ctx());
    expect(reply).toContain('「now BANANA」');
    expect(reply).toContain('去掉最近 2 条');
    expect(reply).toContain('文件改动不会撤销');
    expect(store.getThreadBinding('default', 'u1', 't1')?.forkAt).toBe('a1');
    await expect(runCommand('/rewind 1', ctx())).resolves.not.toContain('回退前的会话存为');
    expect(store.getThreadBinding('default', 'u1', 't1')?.forkAt).toBe('a2b');
    expect(store.listSavedSessions('default', 'u1', 't1')).toHaveLength(1);
  });

  it('sends the first prompt to /new and refuses what it cannot do', async () => {
    await expect(runCommand('/rewind', ctx())).resolves.toContain('没有可回退的');
    withSession();
    await expect(runCommand('/rewind', ctx())).resolves.toContain('找不到这个会话');
    writeSession(threeTurns());
    await expect(runCommand('/rewind 3', ctx())).resolves.toContain('/new');
    await expect(runCommand('/rewind 4', ctx())).resolves.toBe('只能回退 1 到 3 条');
    await expect(runCommand('/rewind two', ctx())).resolves.toContain('Usage: /rewind');
  });
});

describe('/idlecompact', () => {
  it('sets, shows and turns off the idle minutes, for owners', async () => {
    await expect(runCommand('/idlecompact 30', ctx())).resolves.toContain('空闲 30 分钟');
    expect(store.getThreadBinding('default', 'u1', 't1')?.idleCompactMinutes).toBe(30);
    await expect(runCommand('/idlecompact', ctx())).resolves.toContain('空闲 30 分钟后自动压缩');
    await expect(runCommand('/idlecompact 1', ctx())).resolves.toContain('Usage: /idlecompact');
    await expect(runCommand('/idlecompact off', ctx())).resolves.toBe('已关闭空闲自动压缩');
    expect(store.getThreadBinding('default', 'u1', 't1')?.idleCompactMinutes).toBeUndefined();
    await expect(runCommand('/idlecompact 30', ctx({ isOwner: false }))).resolves.toBe('这个命令只有机器人的主人能用');
  });
});

describe('claude command line for a fork', () => {
  it('forks the resumed session, cut after a message for /rewind', () => {
    const tip = buildAgentArgs('claude-code', 'hi', '/w', SESSION, 'auto', undefined, [], { fork: 'tip' });
    expect(tip.slice(tip.indexOf('--resume'), tip.indexOf('--resume') + 3)).toEqual(['--resume', SESSION, '--fork-session']);
    expect(tip).not.toContain('--resume-session-at');
    const cut = buildAgentArgs('claude-code', 'hi', '/w', SESSION, 'auto', undefined, [], { fork: 'a1' });
    expect(cut.slice(cut.indexOf('--fork-session'), cut.indexOf('--fork-session') + 3)).toEqual(['--fork-session', '--resume-session-at', 'a1']);
    expect(buildAgentArgs('claude-code', 'hi', '/w', undefined, 'auto', undefined, [], { fork: 'tip' })).not.toContain('--fork-session');
  });
});

type Invocation = { args: string[] };

function runnerHandler(registry: AgentRegistry = new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }])) {
  const cards: string[] = [];
  const handler = new EventHandler(registry, store, {
    async replyCard(_id: string, card: Record<string, unknown>) { cards.push(JSON.stringify(card)); return 'card-1'; },
    async updateCard() {},
    async replyText() { return 'text-1'; },
  }, dir, undefined, { dataDir: dir, wbRunnerMainPath: '/dev/null', botId: 'default' });
  const internals = handler as unknown as {
    agentInvocation(...args: unknown[]): Invocation;
    sideQuestions: Set<string>;
    startAgentRun(...args: unknown[]): Promise<void>;
  };
  return { handler, internals, cards };
}

describe('/btw', () => {
  it('runs read-only on a fork of the session, next to the conversation\'s own run', async () => {
    withSession();
    const { handler, internals } = runnerHandler();
    const started: Array<{ scopeKey: string; side: boolean }> = [];
    internals.startAgentRun = async (event: unknown, _agent: unknown, _cwd: unknown, scopeKey: unknown) => {
      started.push({ scopeKey: scopeKey as string, side: internals.sideQuestions.has((event as { messageId: string }).messageId) });
    };
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/btw which file holds the lock?' });
      expect(started).toEqual([{ scopeKey: 'u1:t1:claude-code:btw', side: true }]);
      const { args } = internals.agentInvocation(new ClaudeCodeAgent(), { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/btw which file holds the lock?' }, cwd, SESSION, 'plan-only');
      expect(args).toContain('--fork-session');
      expect(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'plan']);
      expect(args.at(-1)).toBe(sideQuestionPrompt('/btw which file holds the lock?'));
      expect(args.at(-1)).toMatch(/^\[顺便问一句.*\]\nwhich file holds the lock\?$/);
      expect(args.join(' ')).not.toContain(' send ');
    } finally {
      handler.dispose();
    }
  });

  it('uses a pending /fork or /rewind on the conversation\'s next run only', () => {
    withSession();
    store.setThreadOption('default', 'u1', 't1', 'forkAt', 'a1');
    const { handler, internals } = runnerHandler();
    try {
      const { args } = internals.agentInvocation(new ClaudeCodeAgent(), { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'go on' }, cwd, SESSION, 'auto');
      expect(args).toEqual(expect.arrayContaining(['--fork-session', '--resume-session-at', 'a1']));
      expect(args.at(-1)).toBe('go on');
    } finally {
      handler.dispose();
    }
  });

  it('says what it needs', async () => {
    const { handler, cards } = runnerHandler();
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/btw' });
      store.setCurrentAgent('default', 'u1', 't1', 'codex');
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: '/btw why?' });
      expect(cards.join('\n')).toContain('Usage: /btw');
      expect(cards.join('\n')).toContain('/btw 只对 claude-code 生效');
    } finally {
      handler.dispose();
    }
  });
});

describe('idle compaction', () => {
  function recordingAgent(requests: RunRequest[]): AgentAdapter {
    return {
      id: 'claude-code',
      displayName: 'Claude Code',
      async isAvailable() { return true; },
      async getCapabilities() { return {} as never; },
      run(req: RunRequest): AgentRun {
        requests.push(req);
        return {
          events: { async *[Symbol.asyncIterator]() { yield { type: 'done' as const, continuationToken: SESSION }; } },
          async stop() {},
          async waitForExit() { return true; },
        };
      },
    };
  }

  it('compacts the session once the conversation has been idle, unless a fork is pending', async () => {
    vi.useFakeTimers();
    const requests: RunRequest[] = [];
    const registry: AgentRegistry = {
      register() {},
      lookup: (id: string) => (id === 'claude-code' ? recordingAgent(requests) : null),
      list: () => [recordingAgent(requests)],
      async isAvailable() { return true; },
    };
    const handler = new EventHandler(registry, store, {
      async replyCard() { return 'card-1'; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
    }, cwd, 'auto');
    const internals = handler as unknown as { scheduleIdleCompact(userOpenId: string, threadId: string): void };
    try {
      withSession();
      store.setThreadOption('default', 'u1', 't1', 'idleCompactMinutes', 10);
      internals.scheduleIdleCompact('u1', 't1');
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(requests).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests.map((req) => [req.prompt, req.continuationToken])).toEqual([['/compact', SESSION]]);

      store.setThreadOption('default', 'u1', 't1', 'forkAt', 'tip');
      internals.scheduleIdleCompact('u1', 't1');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(requests).toHaveLength(1);
    } finally {
      handler.dispose();
      vi.useRealTimers();
    }
  });
});
