import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import type { AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { restartRequestPath } from '../../packages/core/src/paths.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { IdleRestartWatcher, readRestartStatus, writeRestartRequest, type RestartHold } from '../../apps/wb-bot/src/service-restart.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mkRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'wb-restart-queue-'));
  roots.push(root);
  return root;
}

/** Agent whose runs last until the test ends them. */
function holdingRegistry(agentId = 'claude-code') {
  const prompts: string[] = [];
  const finish: Array<() => void> = [];
  const registry: AgentRegistry = {
    register() {},
    lookup(id: string) {
      if (id !== agentId) return null;
      return {
        id: agentId,
        displayName: 'Claude Code',
        async isAvailable() { return true; },
        async getCapabilities() { return new ClaudeCodeAgent().getCapabilities(); },
        run(req: RunRequest): AgentRun {
          prompts.push(req.prompt);
          let end!: () => void;
          const done = new Promise<void>((resolve) => { end = resolve; });
          finish.push(end);
          return {
            events: { async *[Symbol.asyncIterator]() { await done; yield { type: 'done' } as const; } },
            async stop() { end(); },
            async waitForExit() { return true; },
          };
        },
      };
    },
    list() { return []; },
    async isAvailable() { return true; },
  };
  return { registry, prompts, finish };
}

function setup(root: string, store: BindingStore, agentId?: string) {
  const agent = holdingRegistry(agentId);
  const updates: Array<{ messageId: string; text: string }> = [];
  let seq = 0;
  const handler = new EventHandler(agent.registry, store, {
    async replyCard(_messageId) { return `reply-${++seq}-${Math.random().toString(36).slice(2, 6)}`; },
    async updateCard(messageId, card) { updates.push({ messageId, text: JSON.stringify(card) }); },
    async replyText() { return 'text-1'; },
  }, root);
  return { handler, updates, ...agent };
}

const message = (id: string, text: string) => ({ eventId: `evt-${id}`, userOpenId: 'u1', threadId: 't1', messageId: id, text });

describe('queued messages survive a restart', () => {
  it('a message queued when the bot shuts down runs after it comes back', async () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const before = setup(root, store);
      const first = before.handler.handleMessage(message('m1', 'first'));
      await vi.waitFor(() => expect(before.finish).toHaveLength(1));
      await before.handler.handleMessage(message('m2', 'second'));
      expect(store.listFollowUps('default')).toHaveLength(1);

      // What main.ts does on SIGTERM.
      before.handler.beginDraining();
      await before.handler.stopAllSessions(500, 'shutdown');
      await first;
      await new Promise((resolve) => setImmediate(resolve));
      expect(before.prompts).toEqual(['first']);
      expect(store.listFollowUps('default')).toHaveLength(1);
      expect(JSON.stringify(before.updates)).not.toContain('已随上一条一起停止');
      before.handler.dispose();

      const after = setup(root, store);
      await after.handler.restoreFollowUps();
      await vi.waitFor(() => expect(after.prompts).toEqual(['second']));
      expect(store.listFollowUps('default')).toHaveLength(0);
      await after.handler.stopAllSessions(500);
      after.handler.dispose();
    } finally {
      store.close();
    }
  });

  it('drops a message that waited more than a day, or whose agent is gone, and says so on its notice', async () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const payload = (agentId: string, notice: string) => JSON.stringify({ event: message(notice, 'old'), agentId, cwd: root, isAgentOverride: false, noticeMessageId: `notice-${notice}` });
      store.addFollowUp('default', 'u1:t1:claude-code', 'a', payload('claude-code', 'a'));
      store.addFollowUp('default', 'u1:t1:gone', 'b', payload('gone', 'b'));
      const t = setup(root, store);
      await t.handler.restoreFollowUps(Date.now() + 25 * 60 * 60 * 1000);
      expect(t.prompts).toEqual([]);
      expect(store.listFollowUps('default')).toHaveLength(0);
      expect(t.updates.map((u) => u.messageId).sort()).toEqual(['notice-a', 'notice-b']);
      expect(t.updates[0]!.text).toContain('没处理到');
      t.handler.dispose();
    } finally {
      store.close();
    }
  });

  it('stopping the run removes its queued messages from the store too', async () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const t = setup(root, store);
      const first = t.handler.handleMessage(message('m1', 'first'));
      await vi.waitFor(() => expect(t.finish).toHaveLength(1));
      await t.handler.handleMessage(message('m2', 'second'));
      await t.handler.handleMessage(message('m3', 'third'));
      expect(await t.handler.handleMessageRecalled('m3')).toBe(true);
      expect(store.listFollowUps('default')).toHaveLength(1);
      await t.handler.handleMessage(message('m4', '/stop'));
      await first;
      expect(store.listFollowUps('default')).toHaveLength(0);
      t.handler.dispose();
    } finally {
      store.close();
    }
  });
});

describe('holding messages for a restart', () => {
  it('queues new messages instead of running them, and runs them when the restart is called off', async () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const t = setup(root, store);
      t.handler.holdForRestart(true);
      await t.handler.handleMessage(message('m1', 'later'));
      expect(t.prompts).toEqual([]);
      expect(t.handler.activeRunCount()).toBe(0);
      expect(store.listFollowUps('default')).toHaveLength(1);

      t.handler.holdForRestart(false);
      await vi.waitFor(() => expect(t.prompts).toEqual(['later']));
      await t.handler.stopAllSessions(500);
      t.handler.dispose();
    } finally {
      store.close();
    }
  });

  it('lets the running run finish but does not start what queued behind it', async () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const t = setup(root, store);
      const first = t.handler.handleMessage(message('m1', 'first'));
      await vi.waitFor(() => expect(t.finish).toHaveLength(1));
      await t.handler.handleMessage(message('m2', 'second'));
      t.handler.holdForRestart(true);
      expect(t.handler.activeRunCount()).toBe(1);

      t.finish[0]!();
      await first;
      await vi.waitFor(() => expect(JSON.stringify(t.updates)).toContain('马上要重启'));
      expect(t.prompts).toEqual(['first']);
      expect(t.handler.activeRunCount()).toBe(0);
      expect(store.listFollowUps('default')).toHaveLength(1);
      t.handler.dispose();
    } finally {
      store.close();
    }
  });
});

describe('IdleRestartWatcher', () => {
  function watcher(root: string, runs: { count: number }, now: { at: number }) {
    const held: boolean[] = [];
    const bot: RestartHold = { holdForRestart: (on) => { held.push(on); }, activeRunCount: () => runs.count };
    let restarted = 0;
    const w = new IdleRestartWatcher({ dataDir: root, botId: 'b1', bot, onRestart: () => { restarted++; }, now: () => now.at });
    return { w, held, restarted: () => restarted };
  }

  it('waits for the runs, then restarts once and removes the request', () => {
    const root = mkRoot();
    const runs = { count: 2 };
    const now = { at: 1000 };
    const t = watcher(root, runs, now);
    t.w.tick();
    expect(t.held).toEqual([]);

    writeRestartRequest(root, 'b1', { id: 'r1', requestedAt: 1000, deadline: 60_000 });
    t.w.tick();
    expect(t.held).toEqual([true]);
    expect(readRestartStatus(root, 'b1')).toMatchObject({ id: 'r1', state: 'waiting', activeRuns: 2 });

    runs.count = 0;
    t.w.tick();
    expect(t.restarted()).toBe(1);
    expect(readRestartStatus(root, 'b1')).toMatchObject({ id: 'r1', state: 'restarting' });
    expect(existsSync(restartRequestPath(root, 'b1'))).toBe(false);
  });

  it('gives up at the deadline and lets the held messages run', () => {
    const root = mkRoot();
    const runs = { count: 1 };
    const now = { at: 1000 };
    const t = watcher(root, runs, now);
    writeRestartRequest(root, 'b1', { id: 'r1', requestedAt: 1000, deadline: 5000 });
    t.w.tick();
    now.at = 6000;
    t.w.tick();
    expect(t.held).toEqual([true, false]);
    expect(t.restarted()).toBe(0);
    expect(readRestartStatus(root, 'b1')).toMatchObject({ state: 'timeout', activeRuns: 1 });
    expect(existsSync(restartRequestPath(root, 'b1'))).toBe(false);
  });

  it('is called off when the request is deleted', () => {
    const root = mkRoot();
    const t = watcher(root, { count: 1 }, { at: 1000 });
    writeRestartRequest(root, 'b1', { id: 'r1', requestedAt: 1000, deadline: 60_000 });
    t.w.tick();
    rmSync(restartRequestPath(root, 'b1'));
    t.w.tick();
    expect(t.held).toEqual([true, false]);
    expect(readRestartStatus(root, 'b1')).toMatchObject({ state: 'cancelled' });
  });

  it('removes a request left by an earlier process when it starts', () => {
    const root = mkRoot();
    const t = watcher(root, { count: 0 }, { at: 1000 });
    writeRestartRequest(root, 'b1', { id: 'old', requestedAt: 1, deadline: 60_000 });
    t.w.start(60_000);
    t.w.stop();
    expect(existsSync(restartRequestPath(root, 'b1'))).toBe(false);
  });
});
