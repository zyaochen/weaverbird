import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import type { AgentRegistry, AgentRun, RunRequest } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { CWD_WAIT_SKIP_ACTION } from '../../apps/wb-bot/src/feishu/card-renderer.js';
import { cwdLockEnabled, cwdLockKey } from '../../apps/wb-bot/src/feishu/cwd-lock.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mkRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-cwd-lock-')));
  roots.push(root);
  return root;
}

function setup(cwd: string) {
  const root = mkRoot();
  const store = new BindingStore(join(root, 'wb-bot.db'));
  const prompts: string[] = [];
  const finish: Array<() => void> = [];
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
  const replies = new Map<string, Array<{ id: string; text: string }>>();
  const updates: Array<{ messageId: string; text: string }> = [];
  let seq = 0;
  const handler = new EventHandler(registry, store, {
    async replyCard(messageId, card) {
      const id = `reply-${++seq}`;
      replies.set(messageId, [...(replies.get(messageId) ?? []), { id, text: JSON.stringify(card) }]);
      return id;
    },
    async updateCard(messageId, card) { updates.push({ messageId, text: JSON.stringify(card) }); },
    async replyText() { return 'text-1'; },
  }, cwd);
  return {
    handler, prompts, finish, replies, updates,
    send: (user: string, thread: string, id: string, text: string) => handler.handleMessage({ eventId: `evt-${id}`, userOpenId: user, threadId: thread, messageId: id, text }),
    close() { handler.dispose(); store.close(); },
  };
}

describe('cwdLockKey', () => {
  it('is the repo root inside git and the directory itself outside', () => {
    const root = mkRoot();
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(cwdLockKey(join(repo, 'sub'))).toBe(repo);
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(cwdLockKey(plain)).toBe(plain);
    // A worktree or submodule has a `.git` file, not a directory.
    const worktree = join(root, 'worktree');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    expect(cwdLockKey(join(worktree, 'src'))).toBe(worktree);
  });

  it('is on unless WB_CWD_LOCK=off', () => {
    expect(cwdLockEnabled({})).toBe(true);
    expect(cwdLockEnabled({ WB_CWD_LOCK: 'off' })).toBe(false);
  });
});

describe('runs of different conversations in one repo', () => {
  it('the second waits for the first, and starts when it ends', async () => {
    const t = setup(mkRoot());
    try {
      const first = t.send('u1', 't1', 'm1', 'edit a');
      await vi.waitFor(() => expect(t.finish).toHaveLength(1));
      await t.send('u2', 't2', 'm2', 'edit b');
      expect(t.prompts).toEqual(['edit a']);
      expect(t.replies.get('m2')?.[0]?.text).toContain('另一个对话正在');
      expect(t.replies.get('m2')?.[0]?.text).toContain(CWD_WAIT_SKIP_ACTION);

      t.finish[0]!();
      await first;
      await vi.waitFor(() => expect(t.prompts).toEqual(['edit a', 'edit b']));
      t.finish[1]!();
      await vi.waitFor(() => expect(t.handler.activeRunCount()).toBe(0));
    } finally {
      t.close();
    }
  });

  it('a plan-mode conversation neither waits nor blocks', async () => {
    const t = setup(mkRoot());
    try {
      await t.send('u2', 't2', 'mode', '/mode plan');
      const first = t.send('u1', 't1', 'm1', 'edit a');
      await vi.waitFor(() => expect(t.finish).toHaveLength(1));
      const second = t.send('u2', 't2', 'm2', 'look around');
      await vi.waitFor(() => expect(t.prompts).toHaveLength(2));
      t.finish.forEach((end) => end());
      await Promise.all([first, second]);
      await vi.waitFor(() => expect(t.handler.activeRunCount()).toBe(0));
    } finally {
      t.close();
    }
  });

  it('「不等了, 直接跑」 starts the waiting message now, for its sender only', async () => {
    const t = setup(mkRoot());
    try {
      const first = t.send('u1', 't1', 'm1', 'edit a');
      await vi.waitFor(() => expect(t.finish).toHaveLength(1));
      await t.send('u2', 't2', 'm2', 'edit b');
      const notice = t.replies.get('m2')![0]!.id;

      const denied = await t.handler.handleCardAction({ eventId: 'c1', userOpenId: 'u1', threadId: 't2', messageId: notice, action: CWD_WAIT_SKIP_ACTION });
      expect(JSON.stringify(denied)).toContain('只有发这条消息的人能点');
      const skipped = await t.handler.handleCardAction({ eventId: 'c2', userOpenId: 'u2', threadId: 't2', messageId: notice, action: CWD_WAIT_SKIP_ACTION });
      expect(JSON.stringify(skipped)).toContain('马上开始');
      await vi.waitFor(() => expect(t.prompts).toEqual(['edit a', 'edit b']));
      t.finish.forEach((end) => end());
      await first;
      await vi.waitFor(() => expect(t.handler.activeRunCount()).toBe(0));
    } finally {
      t.close();
    }
  });
});
