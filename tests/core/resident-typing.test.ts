import { describe, expect, it } from 'vitest';
import type { ClaudeProcessState } from '../../packages/core/src/resident/claude-files.js';
import { Tmux, type TmuxRunner } from '../../packages/core/src/resident/tmux.js';
import { bareSlashCommand, dialogOnScreen, inputBlocked, pasteSettleMs, slashMenu, typeIntoClaude } from '../../packages/core/src/resident/typing.js';

/**
 * A tmux that records what is sent to the pane; `flag` is bracket_paste_flag, `screen` what
 * capture-pane prints, `screens` what it prints from one capture to the next (the last one stays).
 */
function fakeTmux(options: { flag?: string; screen?: string; screens?: string[] } = {}) {
  const sent: string[] = [];
  const pasted: Array<{ text: string; command: string }> = [];
  const screens = [...(options.screens ?? [])];
  const counts = { captures: 0 };
  let buffer = '';
  const runner: TmuxRunner = async (args, input) => {
    if (args[0] === 'display-message') return { code: 0, stdout: `${options.flag ?? '1'}\n`, stderr: '' };
    if (args[0] === 'capture-pane') {
      counts.captures += 1;
      const screen = screens.length > 1 ? screens.shift() : screens[0];
      return { code: 0, stdout: screen ?? options.screen ?? '❯ \n', stderr: '' };
    }
    if (args[0] === 'load-buffer') buffer = input ?? '';
    if (args[0] === 'if-shell') {
      sent.push('paste');
      pasted.push({ text: buffer, command: args.at(-1) ?? '' });
    }
    if (args[0] === 'send-keys') sent.push(...args.slice(3));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { tmux: new Tmux(runner), sent, pasted, counts };
}

const state = (status?: string, waitingFor?: string): ClaudeProcessState => ({ pid: 1, sessionId: 's', cwd: '/w', ...(status ? { status } : {}), ...(waitingFor ? { waitingFor } : {}) });
const noSleep = async () => {};
const PERMISSION = ['Bash command', '  rm -rf build', 'Do you want to proceed?', '❯ 1. Yes', "  2. Yes, and don't ask again", '  3. No'].join('\n');

const RULE = '─'.repeat(60);
/** claude's screen with `typed` in the input box and its list of commands above it. */
const listed = (typed: string, entries: string[]) => ['⏺ an earlier answer', '', ...entries, RULE, `❯ ${typed}`, RULE, '  ? for shortcuts'].join('\n');
const EMPTY_BOX = ['⏺ an earlier answer', '', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n');
const RELOAD = '  /reload-plugins                 Activate pending plugin changes in the current session';
const CLEAR = ['  /clear                          Start a new session with empty context; previous session stays', '                                  on disk (resume with /resume)'];
const COMPACT = '  /compact                        Clear conversation history but keep a summary in context';
const NOTES = ['  /tidy-notes                     Tidy the notes of a project: merge duplicates, drop what is', '                                  stale, keep /compact summaries apart'];

describe('the list of commands above the input box', () => {
  it('reads the commands in the order claude would run them', () => {
    expect(slashMenu(listed('/clea', [...CLEAR, ...NOTES]), '/clea')).toEqual(['/clear', '/tidy-notes']);
    expect(slashMenu(listed('/adop', [RELOAD, ...NOTES]), '/adop')).toEqual(['/reload-plugins', '/tidy-notes']);
    expect(slashMenu(listed('/compact', [COMPACT, ...NOTES]), '/compact')).toEqual(['/compact', '/tidy-notes']);
  });

  it('takes a command listed under the alias that was typed for what was typed', () => {
    const aliased = '  /clear (reset, new)             Start a new session with empty context';
    expect(slashMenu(listed('/reset', [aliased, ...NOTES]), '/reset')).toEqual(['/reset', '/tidy-notes']);
    expect(slashMenu(listed('/rese', [aliased]), '/rese')).toEqual(['/clear']);
  });

  it('is empty when claude says no command matches', () => {
    expect(slashMenu(listed('/zzqq', ['  No commands match "/zzqq"', '']), '/zzqq')).toEqual([]);
  });

  it('is null when there is no list for what was typed', () => {
    expect(slashMenu(EMPTY_BOX, '/adop')).toBeNull();
    expect(slashMenu(listed('/adop', []), '/adop')).toBeNull();
    // Still drawn for what the box held a moment ago.
    expect(slashMenu(listed('/ado', [RELOAD]), '/adop')).toBeNull();
    // Lines of an answer that look like entries are not a list: a blank line and no rule in between.
    expect(slashMenu(['  /adopt    takes over a session', '', RULE, '❯ /adop', RULE].join('\n'), '/adop')).toBeNull();
    expect(slashMenu(['  /adopt    takes over a session', '❯ /adop'].join('\n'), '/adop')).toBeNull();
    expect(slashMenu('', '/adop')).toBeNull();
  });

  it('knows a slash command that stands alone', () => {
    expect(bareSlashCommand('/adop')).toBe('/adop');
    expect(bareSlashCommand('  /plugin:skill\n')).toBe('/plugin:skill');
    for (const text of ['/compact keep the plan', '/tmp/notes.md', '//adop', '/', 'adop', 'see /adop']) expect(bareSlashCommand(text)).toBeNull();
  });
});

describe('typing a slash command into claude', () => {
  const type = (tmux: Tmux, text: string) => typeIntoClaude({ tmux, target: '%1', text, readState: () => state('idle'), sleep: noSleep });

  it('does not press Enter on a command claude would complete to another one, and takes it out again', async () => {
    const { tmux, sent } = fakeTmux({ screens: [listed('/adop', [RELOAD, ...NOTES]), EMPTY_BOX] });
    expect(await type(tmux, '/adop')).toEqual({ typed: false, reason: 'no-command', pasted: false, offered: ['/reload-plugins', '/tidy-notes'] });
    expect(sent).toEqual(['paste', 'BSpace', 'BSpace', 'BSpace', 'BSpace', 'BSpace']);
  });

  it('does not press Enter on a command claude does not have', async () => {
    const { tmux, sent } = fakeTmux({ screens: [listed('/zzqq', ['  No commands match "/zzqq"', '']), EMPTY_BOX] });
    expect(await type(tmux, '/zzqq')).toEqual({ typed: false, reason: 'no-command', pasted: false, offered: [] });
    expect(sent).not.toContain('Enter');
  });

  it('reports the command as left in the input box when the backspaces did not empty it', async () => {
    const { tmux } = fakeTmux({ screens: [listed('/adop', [RELOAD])] });
    expect(await type(tmux, '/adop')).toMatchObject({ typed: false, reason: 'no-command', pasted: true });
  });

  it('waits for the list to come up', async () => {
    const { tmux, sent } = fakeTmux({ screens: [EMPTY_BOX, listed('/ado', [COMPACT]), listed('/adop', [RELOAD]), EMPTY_BOX] });
    expect(await type(tmux, '/adop')).toMatchObject({ typed: false, reason: 'no-command', offered: ['/reload-plugins'] });
    expect(sent).not.toContain('Enter');
  });

  it('submits a command claude lists first, by its name or by an alias', async () => {
    const exact = fakeTmux({ screens: [listed('/compact', [COMPACT, ...NOTES])] });
    expect(await type(exact.tmux, '/compact')).toEqual({ typed: true });
    expect(exact.sent).toEqual(['paste', 'Enter']);
    const alias = fakeTmux({ screens: [listed('/reset', ['  /clear (reset)                  Start a new session with empty context'])] });
    expect(await type(alias.tmux, '/reset')).toEqual({ typed: true });
    expect(alias.sent).toEqual(['paste', 'Enter']);
  });

  it('submits as typed when no list can be read off the screen', async () => {
    const { tmux, sent, counts } = fakeTmux();
    expect(await type(tmux, '/compact')).toEqual({ typed: true });
    expect(sent).toEqual(['paste', 'Enter']);
    expect(counts.captures).toBe(8);
  });

  it('does not look for a list when the command has arguments or the prompt is no command', async () => {
    for (const text of ['/compact keep the plan', '/tmp/notes.md', 'hi']) {
      const { tmux, sent, counts } = fakeTmux({ screens: [listed('/compact', [RELOAD])] });
      expect(await type(tmux, text)).toEqual({ typed: true });
      expect(sent).toEqual(['paste', 'Enter']);
      expect(counts.captures).toBe(0);
    }
  });
});

describe('typing into claude', () => {
  it('pastes the prompt and presses Enter when claude reads prompts', async () => {
    const { tmux, sent } = fakeTmux();
    expect(await typeIntoClaude({ tmux, target: '%1', text: 'hi', readState: () => state('idle'), sleep: noSleep })).toEqual({ typed: true });
    expect(sent).toEqual(['paste', 'Enter']);
  });

  it('pastes line ends as line feeds, which claude never takes as Enter', async () => {
    const { tmux, pasted } = fakeTmux({ flag: '' });
    expect(await typeIntoClaude({ tmux, target: '%1', text: 'one\r\ntwo\rthree', readState: () => state('idle'), sleep: noSleep })).toEqual({ typed: true });
    expect(pasted).toHaveLength(1);
    expect(pasted[0]!.text).toBe('one\ntwo\nthree');
    expect(pasted[0]!.command).toMatch(/^paste-buffer -p -r /);
  });

  it('keeps Enter from landing right after a backslash, where it would be a line break', async () => {
    const { tmux, pasted, sent } = fakeTmux();
    await typeIntoClaude({ tmux, target: '%1', text: 'C:\\', readState: () => state('idle'), sleep: noSleep });
    expect(pasted[0]!.text).toBe('C:\\ ');
    expect(sent).toEqual(['paste', 'Enter']);
  });

  it('types nothing while claude is on a dialog: Enter would answer it', async () => {
    const { tmux, sent } = fakeTmux();
    let announced = false;
    const outcome = await typeIntoClaude({ tmux, target: '%1', text: 'hi', readState: () => state('waiting', 'permission prompt'), sleep: noSleep, beforePaste: () => { announced = true; } });
    expect(outcome).toEqual({ typed: false, reason: 'dialog', pasted: false });
    expect(sent).toEqual([]);
    expect(announced).toBe(false);
  });

  it('holds Enter back when a dialog comes up during the paste', async () => {
    const { tmux, sent } = fakeTmux();
    const states = [state('busy'), state('waiting', 'permission prompt')];
    const outcome = await typeIntoClaude({ tmux, target: '%1', text: 'hi', readState: () => states.shift() ?? state('waiting'), sleep: noSleep });
    expect(outcome).toEqual({ typed: false, reason: 'dialog', pasted: true });
    expect(sent).toEqual(['paste']);
  });

  it('types nothing when the input box is not up', async () => {
    const { tmux, sent } = fakeTmux({ flag: '0' });
    expect(await typeIntoClaude({ tmux, target: '%1', text: 'hi', readState: () => state('idle'), sleep: noSleep })).toEqual({ typed: false, reason: 'not-reading', pasted: false });
    expect(sent).toEqual([]);
  });

  it('goes by the screen when the state file has no status', async () => {
    const dialog = fakeTmux({ screen: PERMISSION });
    expect(await inputBlocked(dialog.tmux, '%1', state())).toBe('dialog');
    expect(await inputBlocked(dialog.tmux, '%1', null)).toBe('dialog');
    // With a status, the screen is not consulted: a numbered list in the input box is not a dialog.
    expect(await inputBlocked(dialog.tmux, '%1', state('idle'))).toBeNull();
    expect(await inputBlocked(fakeTmux().tmux, '%1', state())).toBeNull();
    // tmux before 3.7 prints nothing for the flag.
    expect(await inputBlocked(fakeTmux({ flag: '' }).tmux, '%1', state('idle'))).toBeNull();
  });

  it('recognises a selection menu', () => {
    expect(dialogOnScreen(PERMISSION)).toBe(true);
    expect(dialogOnScreen('│ Do you trust this?\n│   1. Yes\n│ ❯ 2. No')).toBe(true);
    expect(dialogOnScreen('  Select model\n    1.  Default (recommended)\n    2.  opus\n  ❯ 3.  sonnet ✔\n    4.  haiku\n  Esc to cancel')).toBe(true);
    expect(dialogOnScreen('1. first point\n\n\n\n\n\n2. far away\n❯ 3. typed')).toBe(false);
    expect(dialogOnScreen('1. first point\n2. second point\n❯ ')).toBe(false);
    expect(dialogOnScreen('❯ 1. only one option')).toBe(false);
    expect(dialogOnScreen('')).toBe(false);
  });

  it('gives a long paste longer to settle, up to a limit', () => {
    expect(pasteSettleMs('hi')).toBe(150);
    expect(pasteSettleMs('x'.repeat(20_000))).toBe(250);
    expect(pasteSettleMs('x'.repeat(1_000_000))).toBe(1500);
  });
});
