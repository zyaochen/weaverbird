import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BindingStore, scheduledTaskThreadId } from '../../apps/wb-bot/src/binding/store.js';

let dir = '';
let store: BindingStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-cron-store-'));
  store = new BindingStore(join(dir, 'wb-bot.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const task = (owner = 'u1') => ({ ownerOpenId: owner, chatId: 'oc_1', chatType: 'p2p', schedule: '0 9 * * *', prompt: 'daily report' });

describe('scheduled tasks in the binding store', () => {
  it('numbers tasks per bot and lists them by owner', () => {
    expect(store.createScheduledTask('bot-a', task()).id).toBe(1);
    expect(store.createScheduledTask('bot-a', task('u2')).id).toBe(2);
    expect(store.createScheduledTask('bot-b', task()).id).toBe(1);
    const created = store.getScheduledTask('bot-a', 1)!;
    expect(created).toMatchObject({ ownerOpenId: 'u1', chatId: 'oc_1', chatType: 'p2p', schedule: '0 9 * * *', prompt: 'daily report', enabled: true, lastFiredAt: null, lastStatus: null });
    expect(store.listScheduledTasks('bot-a').map((t) => t.id)).toEqual([1, 2]);
    expect(store.listScheduledTasks('bot-a', 'u2').map((t) => t.id)).toEqual([2]);
  });

  it('pauses, resumes and deletes', () => {
    store.createScheduledTask('default', task());
    expect(store.setScheduledTaskEnabled('default', 1, false)).toBe(true);
    expect(store.getScheduledTask('default', 1)?.enabled).toBe(false);
    expect(store.setScheduledTaskEnabled('default', 9, false)).toBe(false);
    expect(store.deleteScheduledTask('default', 1)).toBe(true);
    expect(store.getScheduledTask('default', 1)).toBeNull();
    expect(store.deleteScheduledTask('default', 1)).toBe(false);
  });

  it('claims a fire at most once per minute', () => {
    store.createScheduledTask('default', task());
    expect(store.claimScheduledFire('default', 1, '202612020900')).toBe(true);
    expect(store.claimScheduledFire('default', 1, '202612020900')).toBe(false);
    expect(store.claimScheduledFire('default', 1, '202612020901')).toBe(true);
    store.setScheduledTaskStatus('default', 1, 'skipped_busy');
    const fired = store.getScheduledTask('default', 1)!;
    expect(fired.lastStatus).toBe('skipped_busy');
    expect(fired.lastFiredAt).toBeGreaterThan(0);
  });

  it('keeps the cron scope separate from chat scopes and clears it', () => {
    const scope = scheduledTaskThreadId(3);
    store.setCurrentAgent('default', 'u1', scope, 'codex');
    store.upsertContinuation('default', 'u1', scope, 'codex', 'tok');
    store.upsertThreadAlias('default', 'u1', 'root:om_header', scope);
    expect(store.getThreadBinding('default', 'u1', 'root:om_header')?.agentId).toBe('codex');
    // A cron scope never falls back to a chat-level binding.
    store.setCurrentAgent('default', 'u1', 'chat:cron:5', 'claude-code');
    expect(store.getThreadBinding('default', 'u1', scheduledTaskThreadId(5))).toBeNull();
    expect(store.getThreadAliasTarget('default', 'u1', 'root:om_header')).toBe(scope);

    store.clearThreadScope('default', 'u1', scope);
    expect(store.getThreadBinding('default', 'u1', scope)).toBeNull();
    expect(store.getContinuation('default', 'u1', scope, 'codex')).toBeNull();
    expect(store.getThreadAliasTarget('default', 'u1', 'root:om_header')).toBeNull();
  });
});
