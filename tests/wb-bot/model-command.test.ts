import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { buildAgentArgs, EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';

let dir = '';
let store: BindingStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-model-'));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function recordingAgent(requests: RunRequest[], id = 'claude-code'): AgentAdapter {
  return {
    id,
    displayName: id,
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

function registryOf(...agents: AgentAdapter[]): AgentRegistry {
  return {
    register() {},
    lookup(id: string) { return agents.find((agent) => agent.id === id) ?? null; },
    list() { return agents; },
    async isAvailable(id: string) { return agents.some((agent) => agent.id === id) ? true : null; },
  };
}

const ctx = (extra: Record<string, unknown> = {}) => ({
  userOpenId: 'u1', threadId: 't1', registry: registryOf(recordingAgent([]), recordingAgent([], 'codex')), store, botId: 'default', ...extra,
});

describe('/model and /effort', () => {
  it('sets, shows and clears the model of one conversation', async () => {
    await expect(runCommand('/model', ctx({ configuredModel: 'opus' }))).resolves.toContain('配置默认 (opus)');
    await expect(runCommand('/model sonnet', ctx())).resolves.toContain('已切到模型 sonnet');
    expect(store.getThreadBinding('default', 'u1', 't1')?.model).toBe('sonnet');
    expect(store.getThreadBinding('default', 'u1', 't2')).toBeNull();
    await expect(runCommand('/now', ctx())).resolves.toContain('模型: sonnet (/model)');
    await expect(runCommand('/model default', ctx())).resolves.toContain('已回到配置默认');
    expect(store.getThreadBinding('default', 'u1', 't1')?.model).toBeUndefined();
  });

  it('rejects odd model names and unknown effort levels', async () => {
    await expect(runCommand('/model "rm -rf"', ctx())).resolves.toContain('Usage: /model');
    await expect(runCommand('/model a b', ctx())).resolves.toContain('Usage: /model');
    await expect(runCommand('/effort turbo', ctx())).resolves.toContain('Usage: /effort');
    await expect(runCommand('/effort high', ctx())).resolves.toContain('已切到 effort high');
    expect(store.getThreadBinding('default', 'u1', 't1')?.effort).toBe('high');
  });

  it('keeps /effort to claude-code and both to owners', async () => {
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    await expect(runCommand('/effort high', ctx())).resolves.toBe('/effort 只对 claude-code 生效');
    await expect(runCommand('/model gpt-5.4', ctx())).resolves.toContain('已切到模型 gpt-5.4');
    await expect(runCommand('/model opus', ctx({ isOwner: false }))).resolves.toBe('这个命令只有机器人的主人能用');
  });

  it('lets /effort set codex\'s effort when codex runs over app-server', async () => {
    const saved = process.env['WB_CODEX_TRANSPORT'];
    process.env['WB_CODEX_TRANSPORT'] = 'app-server';
    try {
      store.setCurrentAgent('default', 'u1', 't1', 'codex');
      await expect(runCommand('/effort', ctx())).resolves.toContain('/effort none|minimal|low|medium|high|xhigh');
      await expect(runCommand('/effort max', ctx())).resolves.toBe('Usage: /effort none|minimal|low|medium|high|xhigh|default');
      await expect(runCommand('/effort minimal', ctx())).resolves.toContain('已切到 effort minimal');
      expect(store.getThreadBinding('default', 'u1', 't1')?.effort).toBe('minimal');
      await expect(runCommand('/effort default', ctx())).resolves.toBe('已回到 codex 默认的 effort');
      // claude keeps its own levels.
      store.setCurrentAgent('default', 'u1', 't2', 'claude-code');
      await expect(runCommand('/effort max', ctx({ threadId: 't2' }))).resolves.toContain('已切到 effort max');
      await expect(runCommand('/effort minimal', ctx({ threadId: 't2' }))).resolves.toContain('Usage: /effort low|medium|high|xhigh|max');
    } finally {
      if (saved === undefined) delete process.env['WB_CODEX_TRANSPORT'];
      else process.env['WB_CODEX_TRANSPORT'] = saved;
    }
  });

  it('puts the model and effort on the claude command line, after any configured --model', () => {
    const args = buildAgentArgs('claude-code', 'hi', '/w', undefined, 'auto', 'sonnet', [], { effort: 'high' });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'sonnet']);
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(buildAgentArgs('claude-code', 'hi', '/w')).not.toContain('--effort');
  });

  it('runs the conversation with its model', async () => {
    const requests: RunRequest[] = [];
    const handler = new EventHandler(registryOf(recordingAgent(requests)), store, {
      async replyCard() { return 'reply-1'; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
    }, dir, 'auto');
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/model haiku' });
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'hi' });
      await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't2', messageId: 'm3', text: 'hi' });
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests.map((req) => req.model)).toEqual(['haiku', undefined]);
    } finally {
      handler.dispose();
    }
  });
});

describe('claude slash commands', () => {
  async function send(text: string, agents: AgentAdapter[] = []) {
    const requests: RunRequest[] = [];
    const cards: string[] = [];
    const handler = new EventHandler(registryOf(recordingAgent(requests), ...agents), store, {
      async replyCard(_id: string, card: Record<string, unknown>) { cards.push(JSON.stringify(card)); return 'reply-1'; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
    }, dir, 'auto');
    try {
      await handler.handleMessage({ eventId: `e-${text}`, userOpenId: 'u1', threadId: 't1', messageId: 'm1', text });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      handler.dispose();
    }
    return { prompts: requests.map((req) => req.prompt), cards };
  }

  it('hands a slash command weaverbird does not know to claude as written', async () => {
    expect((await send('/compact keep the plan')).prompts).toEqual(['/compact keep the plan']);
    expect((await send("/review don't skip tests")).prompts).toEqual(["/review don't skip tests"]);
  });

  it('sends //name to the agent as /name, even when weaverbird has /name', async () => {
    const result = await send('//help');
    expect(result.prompts).toEqual(['/help']);
    expect(result.cards.join('')).not.toContain('[核心]');
  });

  it('still answers unknown commands itself when the conversation is not on claude', async () => {
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    const result = await send('/compact', [recordingAgent([], 'codex')]);
    expect(result.prompts).toEqual([]);
    expect(result.cards.join('')).toContain('未知命令 /compact');
  });
});
