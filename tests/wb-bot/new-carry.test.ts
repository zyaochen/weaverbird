import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import type { AgentEvent, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { CARRY_SUMMARY_PROMPT, EventHandler, carrySeedPrompt } from '../../apps/wb-bot/src/feishu/event-handler.js';

let root: string;
let store: BindingStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-carry-'));
  store = new BindingStore(join(root, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** A claude-code stub: each run answers with the next scripted reply and hands back a new session token. */
function setup(replies: Array<AgentEvent[]>) {
  const requests: RunRequest[] = [];
  const registry: AgentRegistry = {
    register() {},
    lookup(id: string) {
      if (id !== 'claude-code') return null;
      return {
        id: 'claude-code',
        displayName: 'Claude Code',
        async isAvailable() { return true; },
        async getCapabilities() { return new ClaudeCodeAgent().getCapabilities(); },
        run(req: RunRequest): AgentRun {
          requests.push(req);
          const events = replies[requests.length - 1] ?? [{ type: 'done' }];
          return { events: { async *[Symbol.asyncIterator]() { yield* events; } }, async stop() {}, async waitForExit() { return true; } };
        },
      };
    },
    list() { return []; },
    async isAvailable() { return true; },
  };
  const cards: string[] = [];
  const texts: string[] = [];
  let seq = 0;
  const handler = new EventHandler(registry, store, {
    async replyCard(_id, card) { cards.push(JSON.stringify(card)); return `reply-${++seq}`; },
    async updateCard(_id, card) { cards.push(JSON.stringify(card)); },
    async replyText(_id, text) { texts.push(text); return `text-${++seq}`; },
  }, root, 'auto');
  return { handler, requests, cards, texts };
}

const message = (id: string, text: string) => ({ eventId: `e-${id}`, userOpenId: 'ou_a', threadId: 't1', messageId: id, text });
const continuation = () => store.getContinuation('default', 'ou_a', 't1', 'claude-code');

describe('/new --carry', () => {
  it('summarizes the old session, archives it, and seeds a fresh one with the summary', async () => {
    const t = setup([
      [{ type: 'text', delta: 'done the work' }, { type: 'done', continuationToken: 'old' }],
      [{ type: 'text', delta: '- 需求: 修登录\n- 下一步: 补测试' }, { type: 'done', continuationToken: 'old' }],
      [{ type: 'text', delta: '已记住' }, { type: 'done', continuationToken: 'new' }],
    ]);
    try {
      await t.handler.handleMessage(message('m1', 'fix login'));
      await vi.waitFor(() => expect(continuation()).toBe('old'));

      await t.handler.handleMessage(message('m2', '/new --carry 登录'));
      await vi.waitFor(() => expect(continuation()).toBe('new'));

      expect(t.requests[1]!.prompt).toContain(CARRY_SUMMARY_PROMPT.split('\n')[0]);
      expect(t.requests[1]!.continuationToken).toBe('old');
      expect(t.requests[2]!.continuationToken).toBeUndefined();
      expect(t.requests[2]!.prompt).toContain('- 下一步: 补测试');
      const saved = store.listSavedSessions('default', 'ou_a', 't1');
      expect(saved).toHaveLength(1);
      expect(saved[0]!.continuationToken).toBe('old');
      expect(store.getThreadBinding('default', 'ou_a', 't1')?.sessionName).toBe('登录');
      expect(t.cards.some((card) => card.includes(`/switch ${saved[0]!.name}`))).toBe(true);
    } finally {
      t.handler.dispose();
    }
  });

  it('keeps the old session when the summary turn fails', async () => {
    const t = setup([
      [{ type: 'text', delta: 'done the work' }, { type: 'done', continuationToken: 'old' }],
      [{ type: 'error', message: 'boom' }],
    ]);
    try {
      await t.handler.handleMessage(message('m1', 'fix login'));
      await vi.waitFor(() => expect(continuation()).toBe('old'));

      await t.handler.handleMessage(message('m2', '/new --carry'));
      await vi.waitFor(() => expect(t.texts.some((text) => text.includes('没有开新会话'))).toBe(true));
      expect(t.requests).toHaveLength(2);
      expect(continuation()).toBe('old');
      expect(store.listSavedSessions('default', 'ou_a', 't1')).toHaveLength(0);
    } finally {
      t.handler.dispose();
    }
  });

  it('says plain /new will do when there is nothing to carry, and checks the name first', async () => {
    const t = setup([]);
    try {
      await t.handler.handleMessage(message('m1', '/new --carry'));
      expect(t.cards.at(-1)).toContain('直接 /new');
      await t.handler.handleMessage(message('m2', '/new --carry 123'));
      expect(t.cards.at(-1)).toContain('纯数字');
      expect(t.requests).toHaveLength(0);
    } finally {
      t.handler.dispose();
    }
  });
});

describe('carrySeedPrompt', () => {
  it('caps a runaway summary', () => {
    const prompt = carrySeedPrompt('x'.repeat(20_000));
    expect(prompt.length).toBeLessThan(8_200);
    expect(prompt).toContain('已记住');
  });
});
