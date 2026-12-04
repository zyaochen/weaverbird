import type { Migration } from './001-add-run-id-agent-id.js';

/** The git worktree /worktree new made for a thread, and the directory to go back to; NULL means none. */
export const migration013: Migration = {
  version: 13,
  description: 'add worktree_path, worktree_branch and worktree_origin to thread_binding for /worktree',
  up(db) {
    db.exec('ALTER TABLE thread_binding ADD COLUMN worktree_path TEXT');
    db.exec('ALTER TABLE thread_binding ADD COLUMN worktree_branch TEXT');
    db.exec('ALTER TABLE thread_binding ADD COLUMN worktree_origin TEXT');
  },
};
