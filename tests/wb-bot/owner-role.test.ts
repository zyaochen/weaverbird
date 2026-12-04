import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { CodexAgent } from '../../packages/core/src/agent/codex.js';
import type { AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { EventHandler, buildAgentArgs, withoutLooseningFlags } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { GUEST_REFUSAL, ownersFromEnv } from '../../apps/wb-bot/src/security/sender-allowlist.js';

let root: string;
let store: BindingStore;
const previousOwners = process.env['WB_OWNER_OPEN_IDS'];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-owner-'));
  store = new BindingStore(join(root, 'wb-bot.db'));
  process.env['WB_OWNER_OPEN_IDS'] = 'ou_owner';
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
  if (previousOwners === undefined) delete process.env['WB_OWNER_OPEN_IDS'];
  else process.env['WB_OWNER_OPEN_IDS'] = previousOwners;
});

describe('ownersFromEnv', () => {
  it('treats everyone as an owner when unset, and only the listed ids when set', () => {
    expect(ownersFromEnv({}).restricted).toBe(false);
    expect(ownersFromEnv({}).isOwner('ou_anyone')).toBe(true);
    const owners = ownersFromEnv({ WB_OWNER_OPEN_IDS: 'ou_a, ou_b' });
    expect(owners.restricted).toBe(true);
    expect(owners.isOwner('ou_b')).toBe(true);
    expect(owners.isOwner('ou_c')).toBe(false);
    expect(() => ownersFromEnv({ WB_OWNER_OPEN_IDS: 'alice' })).toThrow(/WB_OWNER_OPEN_IDS/);
  });
});

describe('guest commands', () => {
  const ctx = (isOwner?: boolean) => ({
    userOpenId: 'ou_guest', threadId: 't1', registry: { register() {}, lookup: () => null, list: () => [], async isAvailable() { return true; } } as AgentRegistry,
    store, botId: 'default', ...(isOwner === undefined ? {} : { isOwner }),
  });

  it('refuses the commands that reach beyond the guest\'s own conversation', async () => {
    for (const command of ['/status', '/stop-all', '/wb history', '/cwd /tmp', '/cwd-add x /tmp', '/mode default', '/cron add @daily hi', '/logs']) {
      expect(await runCommand(command, ctx(false))).toBe(GUEST_REFUSAL);
    }
    expect(await runCommand('/whoami', ctx(false))).toContain('ou_guest');
    expect(await runCommand('/status', ctx())).not.toBe(GUEST_REFUSAL);
  });
});

describe('guest runs', () => {
  function setup() {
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
            return { events: { async *[Symbol.asyncIterator]() { yield { type: 'done' } as const; } }, async stop() {}, async waitForExit() { return true; } };
          },
        };
      },
      list() { return []; },
      async isAvailable() { return true; },
    };
    const cards: string[] = [];
    let seq = 0;
    const handler = new EventHandler(registry, store, {
      async replyCard(_id, card) { cards.push(JSON.stringify(card)); return `reply-${++seq}`; },
      async updateCard(_id, card) { cards.push(JSON.stringify(card)); },
      async replyText() { return 'text-1'; },
    }, root, 'auto');
    return { handler, requests, cards };
  }

  it('a guest\'s run only reads; the owner\'s is unchanged', async () => {
    const t = setup();
    try {
      await t.handler.handleMessage({ eventId: 'e1', userOpenId: 'ou_guest', threadId: 't1', messageId: 'm1', text: 'clean up the repo' });
      await t.handler.handleMessage({ eventId: 'e2', userOpenId: 'ou_owner', threadId: 't2', messageId: 'm2', text: 'clean up the repo' });
      await vi.waitFor(() => expect(t.requests).toHaveLength(2));
      expect(t.requests[0]!.consentLevel).toBe('plan-only');
      expect(t.requests[1]!.consentLevel).toBe('auto');
      // Nobody can approve leaving plan mode for a guest, so the agent is told not to ask.
      expect(t.requests[0]!.prompt).toMatch(/^\[只读访客\][^\n]*不要请求退出 plan 模式[\s\S]*clean up the repo$/);
      expect(t.requests[1]!.prompt).toBe('clean up the repo');
      expect(t.cards.some((card) => card.includes('只读不改'))).toBe(true);
    } finally {
      t.handler.dispose();
    }
  });

  it('a guest cannot /adopt the owner\'s terminal sessions', async () => {
    const t = setup();
    try {
      await t.handler.handleMessage({ eventId: 'e1', userOpenId: 'ou_guest', threadId: 't1', messageId: 'm1', text: '/adopt all' });
      expect(t.cards.at(-1)).toContain(GUEST_REFUSAL);
      expect(t.requests).toHaveLength(0);
    } finally {
      t.handler.dispose();
    }
  });
});

describe('read-only runs of codex and claude', () => {
  it('codex runs in its read-only sandbox, fresh or resumed', () => {
    expect(buildAgentArgs('codex', 'x', '/w', undefined, 'plan-only')).toEqual(['exec', '-c', 'sandbox_mode="read-only"', '--json', '--skip-git-repo-check', '-']);
    expect(buildAgentArgs('codex', 'x', '/w', 'tok', 'plan-only')).toEqual(['exec', 'resume', '-c', 'sandbox_mode="read-only"', '--json', '--skip-git-repo-check', 'tok', '-']);
    expect(buildAgentArgs('codex', 'x', '/w', undefined, undefined)).not.toContain('-c');
    const spec = (new CodexAgent() as unknown as { buildProcessSpec(req: RunRequest): { args: string[] } }).buildProcessSpec({ prompt: 'x', cwd: '/w', consentLevel: 'plan-only' } as RunRequest);
    expect(spec.args).toContain('sandbox_mode="read-only"');
  });

  it('drops the flags in the configured command that would undo it', () => {
    expect(withoutLooseningFlags(['run', 'cta', '--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions', '--model', 'opus'])).toEqual(['run', 'cta', '--model', 'opus']);
    expect(withoutLooseningFlags(['--sandbox=danger-full-access', '-s', 'workspace-write', '--dangerously-bypass-approvals-and-sandbox', '--yolo'])).toEqual([]);
  });
});
