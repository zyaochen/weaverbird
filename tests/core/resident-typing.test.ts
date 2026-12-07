import { describe, expect, it } from 'vitest';
import type { ClaudeProcessState } from '../../packages/core/src/resident/claude-files.js';
import { Tmux, type TmuxRunner } from '../../packages/core/src/resident/tmux.js';
import { dialogOnScreen, inputBlocked, pasteSettleMs, typeIntoClaude } from '../../packages/core/src/resident/typing.js';

/** A tmux that records what is sent to the pane; `flag` is bracket_paste_flag, `screen` what capture-pane prints. */
function fakeTmux(options: { flag?: string; screen?: string } = {}) {
  const sent: string[] = [];
  const runner: TmuxRunner = async (args) => {
    if (args[0] === 'display-message') return { code: 0, stdout: `${options.flag ?? '1'}\n`, stderr: '' };
    if (args[0] === 'capture-pane') return { code: 0, stdout: options.screen ?? '❯ \n', stderr: '' };
    if (args[0] === 'if-shell') sent.push('paste');
    if (args[0] === 'send-keys') sent.push(...args.slice(3));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { tmux: new Tmux(runner), sent };
}

const state = (status?: string, waitingFor?: string): ClaudeProcessState => ({ pid: 1, sessionId: 's', cwd: '/w', ...(status ? { status } : {}), ...(waitingFor ? { waitingFor } : {}) });
const noSleep = async () => {};
const PERMISSION = ['Bash command', '  rm -rf build', 'Do you want to proceed?', '❯ 1. Yes', "  2. Yes, and don't ask again", '  3. No'].join('\n');

describe('typing into claude', () => {
  it('pastes the prompt and presses Enter when claude reads prompts', async () => {
    const { tmux, sent } = fakeTmux();
    expect(await typeIntoClaude({ tmux, target: '%1', text: 'hi', readState: () => state('idle'), sleep: noSleep })).toEqual({ typed: true });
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
