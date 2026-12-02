import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { CodexAgent } from '../../packages/core/src/agent/codex.js';
import { BindingStore, SAVED_SESSION_LIMIT } from '../../apps/wb-bot/src/binding/store.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { archiveCurrentSession } from '../../apps/wb-bot/src/commands/sessions.js';

let dir = '';
let store: BindingStore;
const registry = new DefaultAgentRegistry([
  { agent: new ClaudeCodeAgent(), command: 'claude' },
  { agent: new CodexAgent(), command: 'codex' },
]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-sessions-'));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let busy = false;
function ctx() {
  return {
    userOpenId: 'u1',
    threadId: 't1',
    registry,
    store,
    botId: 'default',
    activeSessionsForThread: () => (busy ? [{ agentId: 'claude-code' }] : []),
  };
}

const token = () => store.getContinuation('default', 'u1', 't1', 'claude-code');

describe('named sessions', () => {
  beforeEach(() => { busy = false; });

  it('/new archives the current session under its name and /switch brings it back', async () => {
    const projA = join(realpathSync(dir), 'proj-a');
    const projB = join(realpathSync(dir), 'proj-b');
    mkdirSync(projA);
    mkdirSync(projB);
    store.setCurrentCwd('default', 'u1', 't1', projA);
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-a');
    await expect(runCommand('/new 重构', ctx())).resolves.toMatch(/^已开新会话「重构」; 之前的会话存为「\d\d-\d\d \d\d:\d\d」/);
    expect(token()).toBeNull();
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-b');
    store.setCurrentCwd('default', 'u1', 't1', projB);

    const list = await runCommand('/sessions', ctx());
    expect(list).toContain('▶ 当前: 重构 · claude-code · 有上下文');
    expect(list).toMatch(new RegExp(`1\\. \\d\\d-\\d\\d \\d\\d:\\d\\d · claude-code · ${projA}`));

    await expect(runCommand('/switch 1', ctx())).resolves.toContain('刚才的会话存为「重构」');
    expect(token()).toBe('tok-a');
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(projA);

    await expect(runCommand('/switch 重构', ctx())).resolves.toContain(`已切到「重构」 · claude-code · ${projB}`);
    expect(token()).toBe('tok-b');
    expect(store.getThreadBinding('default', 'u1', 't1')?.sessionName).toBe('重构');
  });

  it('restores the agent the session belongs to', async () => {
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    store.upsertContinuation('default', 'u1', 't1', 'codex', 'tok-codex');
    await runCommand('/new', ctx());
    store.setCurrentAgent('default', 'u1', 't1', 'claude-code');
    await runCommand('/switch 1', ctx());
    expect(store.getThreadBinding('default', 'u1', 't1')?.agentId).toBe('codex');
    expect(store.getContinuation('default', 'u1', 't1', 'codex')).toBe('tok-codex');
  });

  it('refuses while a run is active, and rejects bad or duplicate names', async () => {
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-a');
    busy = true;
    await expect(runCommand('/new', ctx())).resolves.toContain('还有任务在跑');
    expect(token()).toBe('tok-a');
    busy = false;
    await expect(runCommand('/new 42', ctx())).resolves.toContain('不能是纯数字');
    await runCommand('/new 甲', ctx());
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-b');
    await runCommand('/new', ctx());
    await expect(runCommand('/new 甲', ctx())).resolves.toContain('已经有叫「甲」的会话');
    await expect(runCommand('/switch nope', ctx())).resolves.toContain('没有找到会话「nope」');
  });

  it('says so when there is nothing to archive, and deletes with /sessions rm', async () => {
    await expect(runCommand('/new', ctx())).resolves.toBe('已开新会话 (之前没有上下文, 没有存档)');
    await expect(runCommand('/sessions', ctx())).resolves.toContain('没有存档的会话');
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-a');
    await runCommand('/new x', ctx());
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'tok-b');
    await runCommand('/new', ctx());
    await expect(runCommand('/sessions rm x', ctx())).resolves.toBe('已删除会话「x」');
    await expect(runCommand('/sessions rm x', ctx())).resolves.toBe('没有找到会话「x」');
  });

  it('warns instead of switching into a cwd that is no longer usable', async () => {
    store.saveSession('default', 'u1', 't1', { name: 'old', agentId: 'claude-code', continuationToken: 'tok-old', cwd: join(dir, 'gone'), savedAt: 1 });
    await expect(runCommand('/switch old', ctx())).resolves.toContain('现在不能用');
    expect(token()).toBe('tok-old');
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBeNull();
  });

  it('keeps names unique and the list bounded', () => {
    const scope = { store, botId: 'default', userOpenId: 'u1', threadId: 't1' };
    const at = Date.parse('2026-12-01T08:00:00');
    for (let i = 0; i < SAVED_SESSION_LIMIT + 3; i += 1) {
      store.upsertContinuation('default', 'u1', 't1', 'claude-code', `tok-${i}`);
      archiveCurrentSession(scope, 'claude-code', at + i);
    }
    const saved = store.listSavedSessions('default', 'u1', 't1');
    expect(saved).toHaveLength(SAVED_SESSION_LIMIT);
    expect(new Set(saved.map((session) => session.name)).size).toBe(SAVED_SESSION_LIMIT);
    expect(saved[0]!.continuationToken).toBe(`tok-${SAVED_SESSION_LIMIT + 2}`);
  });
});
