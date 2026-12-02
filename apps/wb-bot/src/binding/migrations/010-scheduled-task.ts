import type { Migration } from './001-add-run-id-agent-id.js';

/**
 * /cron tasks. Each task runs in its own binding scope `cron:<id>` (thread_binding /
 * agent_continuation rows keyed by that thread id), so it keeps its own session.
 * last_fired_minute (local YYYYMMDDHHmm) makes a fire at-most-once per minute across restarts.
 */
export const migration010: Migration = {
  version: 10,
  description: 'add scheduled_task table for /cron',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_task (
        bot_id TEXT NOT NULL,
        id INTEGER NOT NULL,
        owner_open_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT,
        schedule TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_fired_minute TEXT,
        last_fired_at INTEGER,
        last_status TEXT,
        PRIMARY KEY (bot_id, id)
      )
    `);
  },
};
