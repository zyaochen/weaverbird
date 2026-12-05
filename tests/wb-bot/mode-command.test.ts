import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentAdapter, AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { resolveConsentLevel } from '../../apps/wb-bot/src/commands/mode.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';

let dir = '';
let store: BindingStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-mode-'));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function recordingAgent(requests: RunRequest[]): AgentAdapter {
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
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
    async isAvailable(id: string) { return id === agent.id ? true : null; },
  };
}

describe('resolveConsentLevel', () => {
  it('uses the override only when it is no looser than the configured level', () => {
    expect(resolveConsentLevel('auto', undefined)).toBe('auto');
    expect(resolveConsentLevel('auto', 'plan-only')).toBe('plan-only');
    expect(resolveConsentLevel('plan-only', 'auto')).toBe('plan-only');
    expect(resolveConsentLevel('relaxed', 'auto')).toBe('relaxed');
    expect(resolveConsentLevel(undefined, 'plan-only')).toBe('plan-only');
    expect(resolveConsentLevel(undefined, undefined)).toBeUndefined();
    expect(resolveConsentLevel('auto', 'bogus')).toBe('auto');
  });
});

describe('/mode', () => {
  const agent = recordingAgent([]);
  const ctx = (defaultConsentLevel?: string) => ({ userOpenId: 'u1', threadId: 't1', registry: registryOf(agent), store, botId: 'default', defaultConsentLevel });

  it('switches a thread to plan and back, and shows it in /now', async () => {
    await expect(runCommand('/mode', ctx('auto'))).resolves.toContain('当前模式: auto');
    await expect(runCommand('/mode plan', ctx('auto'))).resolves.toContain('已切到 plan');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBe('plan-only');
    await expect(runCommand('/now', ctx('auto'))).resolves.toContain('模式: plan-only (/mode)');
    await expect(runCommand('/mode', ctx('auto'))).resolves.toContain('当前模式: plan');
    await expect(runCommand('/mode default', ctx('auto'))).resolves.toContain('已回到配置默认: auto');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBeUndefined();
  });

  it('cannot loosen the configured level', async () => {
    await expect(runCommand('/mode auto', ctx('plan-only'))).resolves.toContain('只能收紧不能放宽');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBeUndefined();
    await expect(runCommand('/mode yolo', ctx('auto'))).resolves.toBe('Usage: /mode [plan|auto|default]');
  });

  it('offers ask and edits only when claude can ask on cards', async () => {
    await expect(runCommand('/mode ask', ctx('auto'))).resolves.toContain('WB_CLAUDE_BACKEND=print');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBeUndefined();
    const resident = { ...ctx('auto'), claudeAsksInChat: true };
    await expect(runCommand('/mode ask', resident)).resolves.toContain('弹卡问你');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBe('normal');
    await expect(runCommand('/mode edits', resident)).resolves.toContain('直接改文件');
    expect(store.getThreadBinding('default', 'u1', 't1')?.consentLevel).toBe('relaxed');
    await expect(runCommand('/mode', resident)).resolves.toContain('/mode ask');
    await expect(runCommand('/mode', ctx('auto'))).resolves.toContain('现在和 auto 一样');
  });

  it('runs claude in plan mode for that thread only, with a reminder on the card', async () => {
    const requests: RunRequest[] = [];
    const planAgent = recordingAgent(requests);
    const cards: Array<Record<string, unknown>> = [];
    const handler = new EventHandler(registryOf(planAgent), store, {
      async replyCard(_id: string, card: Record<string, unknown>) { cards.push(card); return 'reply-1'; },
      async updateCard(_id: string, card: Record<string, unknown>) { cards.push(card); },
      async replyText() { return 'msg-1'; },
    }, dir, 'auto');
    await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/mode plan' });
    await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'refactor it' });
    await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't2', messageId: 'm3', text: 'refactor it' });
    expect(requests.map((req) => req.consentLevel)).toEqual(['plan-only', 'auto']);
    expect(JSON.stringify(cards)).toContain('这个对话是 plan 模式');
  });
});
