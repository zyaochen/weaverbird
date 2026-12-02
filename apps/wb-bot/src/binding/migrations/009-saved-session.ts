import type { Migration } from './001-add-run-id-agent-id.js';

/**
 * Named sessions: /new and the 新会话 button archive the current continuation here instead of
 * dropping it, /switch brings one back. thread_binding.session_name names the current one.
 */
export const migration009: Migration = {
  version: 9,
  description: 'add saved_session table and thread_binding.session_name for named sessions',
  up(db) {
    db.exec('ALTER TABLE thread_binding ADD COLUMN session_name TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS saved_session (
        bot_id TEXT NOT NULL,
        user_open_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        name TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        continuation_token TEXT NOT NULL,
        cwd TEXT,
        saved_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, user_open_id, thread_id, name)
      )
    `);
  },
};
