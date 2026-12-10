import { describe, expect, it } from 'vitest';
import { BOT_COMMANDS, nearBotCommand } from '../../apps/wb-bot/src/commands/near-miss.js';

describe('a slash command that is nearly one of the bot\'s', () => {
  it('names the command one edit away', () => {
    expect(nearBotCommand('/adop')).toBe('/adopt');
    expect(nearBotCommand('/adoptt')).toBe('/adopt');
    expect(nearBotCommand('/adpot')).toBe('/adopt');
    expect(nearBotCommand('/adipt now')).toBe('/adopt');
    expect(nearBotCommand('  /kyes')).toBe('/keys');
    expect(nearBotCommand('/Adopt')).toBe('/adopt');
    expect(nearBotCommand('/stop-al')).toBe('/stop-all');
  });

  it('says nothing of the bot\'s own commands, of claude\'s, or of anything further off', () => {
    for (const command of BOT_COMMANDS) expect(nearBotCommand(command)).toBeNull();
    for (const text of ['/stats', '/compact', '/reload-plugins', '/ad', '/adopted', '/tmp/notes.md', 'adop', 'see /adop', '', '/']) expect(nearBotCommand(text)).toBeNull();
  });
});
