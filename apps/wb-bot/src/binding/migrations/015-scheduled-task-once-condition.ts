import type { Migration } from './001-add-run-id-agent-id.js';

/**
 * /cron once and --if. run_at (epoch ms) makes a task one-shot: it fires once at or after that
 * time, and its schedule column only holds a marker. condition is a shell command run before each
 * fire; the fire is skipped unless it exits 0. Both NULL for the tasks from before.
 */
export const migration015: Migration = {
  version: 15,
  description: 'add run_at and condition to scheduled_task for /cron once and --if',
  up(db) {
    db.exec('ALTER TABLE scheduled_task ADD COLUMN run_at INTEGER');
    db.exec('ALTER TABLE scheduled_task ADD COLUMN condition TEXT');
  },
};
