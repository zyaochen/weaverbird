import type { Migration } from './001-add-run-id-agent-id.js';

/** Per-thread model and effort set with /model and /effort; NULL means the configured default. */
export const migration012: Migration = {
  version: 12,
  description: 'add model and effort to thread_binding for /model and /effort',
  up(db) {
    db.exec('ALTER TABLE thread_binding ADD COLUMN model TEXT');
    db.exec('ALTER TABLE thread_binding ADD COLUMN effort TEXT');
  },
};
