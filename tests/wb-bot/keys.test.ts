import { describe, expect, it } from 'vitest';
import { RESIDENT_KEY_ACTION, keypadKey, renderKeypadCard, screenBottom } from '../../apps/wb-bot/src/commands/keys.js';

describe('/keys card', () => {
  it('presses only the keys it offers', () => {
    expect(keypadKey('enter:17')).toEqual({ label: 'Enter', tmux: 'Enter' });
    expect(keypadKey('esc:17')?.tmux).toBe('Escape');
    expect(keypadKey('3:17')?.tmux).toBe('3');
    expect(keypadKey('refresh:17')?.tmux).toBeNull();
    for (const value of ['C-c:17', 'enter', 'enter:', 'constructor:1', 'kill-server:1', '', undefined]) expect(keypadKey(value)).toBeNull();
  });

  it('shows the bottom of the screen without blank lines or a fence of its own', () => {
    const screen = ['top', '', ...Array.from({ length: 30 }, (_, index) => `line ${index}   `), '```', ''].join('\n');
    const bottom = screenBottom(screen);
    expect(bottom.split('\n')).toHaveLength(24);
    expect(bottom).not.toContain('top');
    expect(bottom).not.toContain('```');
    expect(bottom.split('\n')[0]).toBe('line 7');
    expect(screenBottom(`${'─'.repeat(160)}\n Do you want to proceed?`)).toBe(`${'─'.repeat(30)}\n Do you want to proceed?`);
  });

  it('carries the stamp of its rendering in every button', () => {
    const compact = JSON.stringify(renderKeypadCard('Do you want to proceed?\n❯ 1. Yes', 42, '↓'));
    expect(compact).toContain('Do you want to proceed?');
    expect(compact).toContain('刚按了 ↓');
    const compactValues = [...compact.matchAll(/"requestId":"([^"]+)"/g)].map((match) => match[1]);
    expect(compactValues).toHaveLength(7);
    expect(compactValues.every((value) => value!.endsWith(':42'))).toBe(true);
    expect(compactValues).toContain('expand:42');
    expect(compact.match(new RegExp(`"action":"${RESIDENT_KEY_ACTION}"`, 'g'))).toHaveLength(7);

    const full = JSON.stringify(renderKeypadCard('Do you want to proceed?\n❯ 1. Yes', 42, '↓', null, { forceFull: true }));
    const fullValues = [...full.matchAll(/"requestId":"([^"]+)"/g)].map((match) => match[1]);
    expect(fullValues).toHaveLength(14);
    expect(fullValues.every((value) => value!.endsWith(':42'))).toBe(true);
    expect(full.match(new RegExp(`"action":"${RESIDENT_KEY_ACTION}"`, 'g'))).toHaveLength(14);
    expect(JSON.stringify(renderKeypadCard('', 1))).toContain('画面是空的');
  });

  it('says where a key goes when claude shows no dialog', () => {
    const note = '按键会落进它的输入框';
    expect(JSON.stringify(renderKeypadCard('❯ ', 1, undefined, false))).toContain(note);
    expect(JSON.stringify(renderKeypadCard('❯ 1. Yes', 1, undefined, true))).not.toContain(note);
    // Not known (an older claude): no claim either way.
    expect(JSON.stringify(renderKeypadCard('❯ ', 1, undefined, null))).not.toContain(note);
    expect(JSON.stringify(renderKeypadCard('❯ ', 1))).not.toContain(note);
  });
});
