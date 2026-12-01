import type { Migration } from './001-add-run-id-agent-id.js';

/** 结束卡按钮 (继续 / 重试 / 新会话 / 发送产物) 需要的上下文; 落库后 bot 重启旧卡也能点. */
export const migration007: Migration = {
  version: 7,
  description: 'add run_card table so run card buttons survive a restart',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_card (
        bot_id TEXT NOT NULL,
        reply_message_id TEXT NOT NULL,
        origin_json TEXT NOT NULL,
        input_json TEXT,
        artifacts_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, reply_message_id)
      )
    `);
  },
};
