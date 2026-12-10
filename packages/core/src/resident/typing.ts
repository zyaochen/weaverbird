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

const RULE = /^[─━]{10,}/;
/** `  /name    description`, or `  /clear (reset)    description` when an alias was typed. */
const MENU_ENTRY = /^\s{1,4}(\/\S+)(?: \(([^)]+)\))?(?:\s{2,}\S.*)?$/;

/**
 * The commands claude lists above its input box for the slash command typed there, best match
 * first: Enter runs the first one, whatever was typed (`/clea` runs /clear). A command listed
 * under the alias that was typed counts as what was typed. Empty when claude says none match;
 * null when the screen shows no such list for `typed` (yet).
 */
export function slashMenu(screen: string, typed: string): string[] | null {
  const lines = screen.split('\n').map((line) => line.trimEnd());
  let input = -1;
  for (let index = lines.length - 1; index >= 0 && input < 0; index--) {
    if (lines[index]!.startsWith('❯') && lines[index]!.slice(1).trim() === typed) input = index;
  }
  if (input < 2 || !RULE.test(lines[input - 1]!)) return null;
  // "No commands match" stands a blank line above the rule, the list of commands right on it.
  if (lines[input - 2] === '' && /^\s*No commands match/.test(lines[input - 3] ?? '')) return [];
  const names: string[] = [];
  for (let index = input - 2; index >= 0 && lines[index] !== ''; index--) {
    if (/^\s*No commands match/.test(lines[index]!)) return [];
    const entry = MENU_ENTRY.exec(lines[index]!);
    if (entry) names.unshift(entry[2]?.split(',').some((alias) => `/${alias.trim()}` === typed) ? typed : entry[1]!);
  }
  return names.length > 0 ? names : null;
}

/** `/name` and nothing else: what claude completes from its list. With arguments, or for a path, it shows no list. */
export function bareSlashCommand(text: string): string | null {
  const trimmed = text.trim();
  return /^\/[^\s/]+$/.test(trimmed) ? trimmed : null;
}

/** The list comes up a moment after the paste; without one, the command goes out as typed. */
const MENU_POLLS = 8;
const MENU_POLL_MS = 120;
const CLEAR_SETTLE_MS = 300;

export type TypeOutcome =
  | { typed: true }
  | { typed: false; reason: InputBlock; pasted: boolean }
  /** claude has no such command; `offered`: what it would run instead, best match first. */
  | { typed: false; reason: 'no-command'; pasted: boolean; offered: string[] };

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
 * Pastes a prompt and presses Enter, unless claude is on a dialog, or the prompt is a slash
 * command claude would complete to another one. `pasted` tells whether the text may still sit in
 * the input box.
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
  const command = bareSlashCommand(text);
  if (command) {
    let menu: string[] | null = null;
    for (let poll = 0; poll < MENU_POLLS && menu === null; poll++) {
      if (poll > 0) await sleep(MENU_POLL_MS);
      menu = slashMenu(await tmux.capture(target).catch(() => ''), command);
    }
    if (menu !== null && menu[0] !== command) {
      // Taken out of the input box again; backspaces, since Ctrl+C or Esc would stop a running turn.
      await tmux.sendKeys(target, ...Array.from({ length: [...command].length }, () => 'BSpace'));
      await sleep(CLEAR_SETTLE_MS);
      const box = (await tmux.capture(target).catch(() => '')).split('\n').filter((line) => line.startsWith('❯')).at(-1);
      return { typed: false, reason: 'no-command', pasted: box === undefined || box.slice(1).trim() !== '', offered: menu };
    }
  }
  await tmux.sendKeys(target, 'Enter');
  return { typed: true };
}
