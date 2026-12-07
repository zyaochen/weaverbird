import type { ClaudeProcessState } from './claude-files.js';
import type { Tmux } from './tmux.js';

/**
 * Typing a prompt into claude's terminal. A prompt is a paste followed by Enter, and Enter is
 * also how a dialog is answered: while claude shows a permission prompt, the paste is ignored and
 * the Enter picks "Yes". So nothing is typed while claude waits on a dialog, and Enter is held
 * back when one comes up during the paste.
 */

/** Paste settle time: claude collapses a long paste into a placeholder before it takes Enter. */
export function pasteSettleMs(text: string): number {
  return Math.min(1500, 150 + Math.floor(text.length / 200));
}

/** claude shows a dialog of its own (a permission prompt, a picker, a question) instead of reading prompts. */
export function waitingOnDialog(state: ClaudeProcessState | null): boolean {
  return state?.status === 'waiting';
}

const MENU_LINE = /^[\s│|]*(❯\s*)?(\d)\.\s+\S/;

/**
 * A selection menu on the screen: options 1 and 2 on lines close to each other, the cursor on one
 * of the options. Only consulted when claude's state file has no status to go by.
 */
export function dialogOnScreen(screen: string): boolean {
  const lines = screen.split('\n').slice(-40);
  for (let index = 0; index < lines.length - 1; index++) {
    const first = MENU_LINE.exec(lines[index]!);
    if (!first || first[2] !== '1') continue;
    const options = lines.slice(index + 1, index + 21).map((line) => MENU_LINE.exec(line));
    const second = options.slice(0, 5).some((match) => match?.[2] === '2');
    if (second && [first, ...options].some((match) => match?.[1])) return true;
  }
  return false;
}

export type InputBlock = 'not-reading' | 'dialog';

/** Why a prompt cannot be typed now; null when claude takes one. */
export async function inputBlocked(tmux: Tmux, target: string, state: ClaudeProcessState | null): Promise<InputBlock | null> {
  if (waitingOnDialog(state)) return 'dialog';
  // Without bracketed paste the newlines of a prompt would go in as Enter presses. null: tmux too old to tell.
  if (await tmux.bracketedPaste(target) === false) return 'not-reading';
  if (state?.status === undefined && dialogOnScreen(await tmux.capture(target).catch(() => ''))) return 'dialog';
  return null;
}

export type TypeOutcome = { typed: true } | { typed: false; reason: InputBlock; pasted: boolean };

export type TypeOptions = {
  tmux: Tmux;
  target: string;
  text: string;
  readState: () => ClaudeProcessState | null;
  sleep?: (ms: number) => Promise<void>;
  /** Called once claude is found ready, right before the paste. */
  beforePaste?: () => void;
};

/**
 * Pastes a prompt and presses Enter, unless claude is on a dialog. `pasted` tells whether the
 * text went out before a dialog came up: it may then sit in the input box.
 */
export async function typeIntoClaude(options: TypeOptions): Promise<TypeOutcome> {
  const { tmux, target, text, readState } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const blocked = await inputBlocked(tmux, target, readState());
  if (blocked) return { typed: false, reason: blocked, pasted: false };
  options.beforePaste?.();
  // Enter after a backslash is a line break to claude, not a submit.
  await tmux.paste(target, text.endsWith('\\') ? `${text} ` : text);
  await sleep(pasteSettleMs(text));
  if (waitingOnDialog(readState())) return { typed: false, reason: 'dialog', pasted: true };
  await tmux.sendKeys(target, 'Enter');
  return { typed: true };
}
