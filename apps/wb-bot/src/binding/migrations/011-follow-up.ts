import type { Migration } from './001-add-run-id-agent-id.js';

/**
 * Messages queued behind a running turn of the same scope. They used to live only in memory, so a
 * restart lost them; now they are kept here until they start, are dropped, or are recalled.
 * payload is the JSON of the queued message event plus agent id, cwd and the queue notice card id.
 */
export const migration011: Migration = {
  version: 11,
  description: 'add follow_up table for queued messages',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS follow_up (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_follow_up_bot ON follow_up (bot_id, id)');
  },
};
