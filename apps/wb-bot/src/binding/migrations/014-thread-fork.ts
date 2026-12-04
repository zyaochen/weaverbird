import type { Migration } from './001-add-run-id-agent-id.js';

/**
 * fork_at: the next claude run branches off the session (/fork, /rewind) — 'tip' for the whole
 * session, or the id of the message to cut after. idle_compact_minutes: /idlecompact.
 */
export const migration014: Migration = {
  version: 14,
  description: 'add fork_at and idle_compact_minutes to thread_binding for /fork, /rewind and /idlecompact',
  up(db) {
    db.exec('ALTER TABLE thread_binding ADD COLUMN fork_at TEXT');
    db.exec('ALTER TABLE thread_binding ADD COLUMN idle_compact_minutes INTEGER');
  },
};
