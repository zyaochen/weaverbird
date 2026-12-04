import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { BindingStore, readScheduledTasks, scheduledTaskThreadId } from '../../apps/wb-bot/src/binding/store.js';
import { migration010 } from '../../apps/wb-bot/src/binding/migrations/010-scheduled-task.js';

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

  it('keeps the one-shot time and the --if command, and reads them read-only', () => {
    store.createScheduledTask('default', { ...task(), schedule: '@once', runAt: 1_800_000_000_000, condition: 'test -f x' });
    store.createScheduledTask('default', task('u2'));
    expect(store.getScheduledTask('default', 1)).toMatchObject({ schedule: '@once', runAt: 1_800_000_000_000, condition: 'test -f x' });
    expect(store.getScheduledTask('default', 2)).toMatchObject({ runAt: null, condition: null });
    expect(readScheduledTasks(join(dir, 'wb-bot.db'), 'default', 'u1')).toEqual([store.getScheduledTask('default', 1)]);
    expect(() => readScheduledTasks(join(dir, 'missing.db'), 'default', 'u1')).toThrow();
  });

  it('migration 015 keeps the tasks from before as cron tasks', () => {
    const path = join(dir, 'old.db');
    const db = new BetterSqlite3(path);
    migration010.up(db);
    db.exec(`INSERT INTO scheduled_task (bot_id, id, owner_open_id, chat_id, chat_type, schedule, prompt, enabled, created_at)
             VALUES ('default', 1, 'u1', 'oc_1', 'p2p', '@daily', 'old', 1, 1)`);
    db.pragma('user_version = 14');
    db.close();
    const migrated = new BindingStore(path);
    try {
      expect(migrated.migrationResult).toMatchObject({ success: true, fromVersion: 14 });
      expect(migrated.getScheduledTask('default', 1)).toMatchObject({ schedule: '@daily', prompt: 'old', runAt: null, condition: null });
    } finally {
      migrated.close();
    }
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
