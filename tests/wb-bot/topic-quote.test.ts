import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler, type FeishuClient, type MessageEvent } from '../../apps/wb-bot/src/feishu/event-handler.js';
import {
  historyFromListedMessages,
  parseTopicQuote,
  renderTopicQuote,
  type HistoryMessage,
} from '../../apps/wb-bot/src/feishu/topic-history.js';

let dir = '';
let store: BindingStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-quote-'));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('parseTopicQuote', () => {
  it('reads the count and the instruction', () => {
    expect(parseTopicQuote('/quote')).toEqual({ count: 20, instruction: '请基于以上内容回答/继续.' });
    expect(parseTopicQuote('/quote 5')).toEqual({ count: 5, instruction: '请基于以上内容回答/继续.' });
    expect(parseTopicQuote('/quote 5 这个方案的风险是什么')).toEqual({ count: 5, instruction: '这个方案的风险是什么' });
    expect(parseTopicQuote('/quote 2024 年的数据呢')).toEqual({ count: 50, instruction: '年的数据呢' });
    expect(parseTopicQuote('/quote 风险是什么\n逐条列')).toEqual({ count: 20, instruction: '风险是什么\n逐条列' });
    expect(parseTopicQuote('/quote 0')?.count).toBe(1);
  });

  it('makes /summary a /quote of 50 with the summary instruction', () => {
    expect(parseTopicQuote('/summary')).toEqual({ count: 50, instruction: '总结以上讨论: 结论, 分歧, 待办.' });
    expect(parseTopicQuote('/summary 用英文')).toEqual({ count: 50, instruction: '总结以上讨论: 结论, 分歧, 待办.\n用英文' });
  });

  it('leaves other commands alone', () => {
    expect(parseTopicQuote('/quotes')).toBeNull();
    expect(parseTopicQuote('/summarize')).toBeNull();
    expect(parseTopicQuote('quote 5')).toBeNull();
  });
});

describe('topic history text', () => {
  it('renders messages oldest first with time, sender and indented continuation lines', () => {
    const at = new Date(2026, 11, 4, 9, 5).getTime();
    const text = renderTopicQuote([
      { messageId: 'm1', sender: '张三', text: '线上 5xx 涨了', createTime: at },
      { messageId: 'm2', sender: '李四', text: '回滚了\n看下日志' },
    ], '总结', true);
    expect(text).toBe('以下是这个话题最近 2 条消息:\n[12-04 09:05] 张三: 线上 5xx 涨了\n李四: 回滚了\n  看下日志\n\n总结');
    expect(renderTopicQuote([{ messageId: 'm1', sender: 'a', text: 'x'.repeat(2500) }], 'go', false))
      .toMatch(/^以下是这个会话最近 1 条消息:\na: x{2000}…\(已截断\)\n\ngo$/);
  });

  it('parses listed items, names senders, and drops deleted, system and empty messages', async () => {
    const batchResolveNames = vi.fn(async () => {});
    const messages = await historyFromListedMessages([
      { message_id: 'm3', msg_type: 'interactive', create_time: '1700000002000', sender: { id: 'cli_bot', id_type: 'app_id', sender_type: 'app' }, body: { content: JSON.stringify({ title: '完成', elements: [[{ tag: 'text', text: '已回滚' }]] }) } },
      { message_id: 'm2', msg_type: 'text', deleted: true, sender: { id: 'ou_a', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'oops' }) } },
      { message_id: 'm1b', msg_type: 'system', sender: { id: 'ou_a', sender_type: 'user' }, body: { content: '{}' } },
      { message_id: 'm1a', msg_type: 'text', sender: { id: 'ou_b', sender_type: 'user' }, body: { content: JSON.stringify({ text: '  ' }) } },
      { message_id: 'm1', msg_type: 'text', create_time: '1700000000000', sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' }, body: { content: JSON.stringify({ text: '5xx 涨了' }) } },
    ], {
      botOpenId: 'ou_bot',
      botAppId: 'cli_bot',
      botName: '小助手',
      userNames: { resolveUserName: (id) => (id === 'ou_a' ? '张三' : undefined), batchResolveNames },
    });
    expect(batchResolveNames).toHaveBeenCalledWith(['ou_b', 'ou_a']);
    expect(messages).toEqual<HistoryMessage[]>([
      { messageId: 'm3', sender: '小助手', text: '完成\n已回滚', createTime: 1700000002000 },
      { messageId: 'm1', sender: '张三', text: '5xx 涨了', createTime: 1700000000000 },
    ]);
  });
});

function recordingAgent(requests: RunRequest[]): AgentAdapter {
  return {
    id: 'claude-code',
    displayName: 'claude-code',
    async isAvailable() { return true; },
    async getCapabilities() { return {} as never; },
    run(req: RunRequest): AgentRun {
      requests.push(req);
      return {
        events: { async *[Symbol.asyncIterator]() { yield { type: 'done' as const }; } },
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
    async isAvailable() { return true; },
  };
}

describe('/quote and /summary in EventHandler', () => {
  const history: HistoryMessage[] = [
    { messageId: 'om_quote', sender: '我', text: '/quote' },
    { messageId: 'om_2', sender: '李四', text: '我先回滚' },
    { messageId: 'om_1', sender: '张三', text: '线上 5xx 涨了' },
  ];

  async function send(text: string, client: Partial<FeishuClient>, event: Partial<MessageEvent> = {}) {
    const requests: RunRequest[] = [];
    const cards: string[] = [];
    const handler = new EventHandler(registryOf(recordingAgent(requests)), store, {
      async replyCard(_id: string, card: Record<string, unknown>) { cards.push(JSON.stringify(card)); return 'reply-1'; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
      ...client,
    }, dir, 'auto');
    try {
      await handler.handleMessage({
        eventId: `e-${text}`, userOpenId: 'ou_owner', threadId: 'root:om_root', messageId: 'om_quote', text,
        chatId: 'oc_1', larkThreadId: 'omt_1', ...event,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      handler.dispose();
    }
    return { prompts: requests.map((req) => req.prompt), cards: cards.join('\n') };
  }

  it('runs the agent on the topic\'s messages, oldest first, without the /quote message itself', async () => {
    const listThreadMessages = vi.fn(async () => history);
    const result = await send('/quote 2 谁在处理', { listThreadMessages });
    expect(listThreadMessages).toHaveBeenCalledWith({ threadId: 'omt_1' }, 3);
    expect(result.prompts).toEqual(['以下是这个话题最近 2 条消息:\n张三: 线上 5xx 涨了\n李四: 我先回滚\n\n谁在处理']);
  });

  it('reads the whole conversation outside a topic, and leaves out merged messages', async () => {
    const listThreadMessages = vi.fn(async () => history);
    const result = await send('/quote', { listThreadMessages }, { larkThreadId: undefined, mergedMessageIds: ['om_2'] });
    expect(listThreadMessages).toHaveBeenCalledWith({ chatId: 'oc_1' }, 22);
    expect(result.prompts).toEqual(['以下是这个会话最近 1 条消息:\n张三: 线上 5xx 涨了\n\n请基于以上内容回答/继续.']);
  });

  it('/summary reads 50 messages and asks for a summary', async () => {
    const listThreadMessages = vi.fn(async () => history);
    const result = await send('/summary', { listThreadMessages });
    expect(listThreadMessages).toHaveBeenCalledWith({ threadId: 'omt_1' }, 51);
    expect(result.prompts[0]).toMatch(/最近 2 条消息:[\s\S]*\n\n总结以上讨论: 结论, 分歧, 待办\.$/);
  });

  it('keeps the read-only prefix for guests', async () => {
    vi.stubEnv('WB_OWNER_OPEN_IDS', 'ou_owner');
    const result = await send('/summary', { listThreadMessages: async () => history }, { userOpenId: 'ou_guest' });
    expect(result.prompts[0]).toMatch(/^\[只读访客\][\s\S]*以下是这个话题最近 2 条消息/);
  });

  it('says why and runs nothing when the messages cannot be read', async () => {
    const failed = await send('/quote', { listThreadMessages: async () => { throw new Error('飞书返回 230027: Lack of necessary permissions'); } });
    expect(failed.prompts).toEqual([]);
    expect(failed.cards).toContain('读取最近的消息失败: 飞书返回 230027');

    const unsupported = await send('/summary', {});
    expect(unsupported.prompts).toEqual([]);
    expect(unsupported.cards).toContain('/quote 和 /summary 用不了');

    const empty = await send('/quote', { listThreadMessages: async () => [history[0]!] });
    expect(empty.prompts).toEqual([]);
    expect(empty.cards).toContain('还没有可以引用的消息');
  });

  it('lists the commands in /help', async () => {
    const result = await send('/help', {});
    expect(result.cards).toContain('/quote [N] [要求]');
    expect(result.cards).toContain('/summary [要求]');
  });
});
