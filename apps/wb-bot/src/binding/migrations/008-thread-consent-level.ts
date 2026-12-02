import type { Migration } from './001-add-run-id-agent-id.js';

/** Per-thread claude consent override set with /mode; NULL means the bot's configured level. */
export const migration008: Migration = {
  version: 8,
  description: 'add consent_level to thread_binding for the /mode command',
  up(db) {
    db.exec('ALTER TABLE thread_binding ADD COLUMN consent_level TEXT');
  },
};
