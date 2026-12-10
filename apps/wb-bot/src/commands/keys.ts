import { buttonRow, callbackButton } from '../feishu/card-renderer.js';

/**
 * /keys: a card with the keys that answer what claude shows in its terminal (a picker, a panel, a
 * confirmation no card came up for), next to the bottom of that screen. Each press is one key in
 * claude's pane, as if pressed at the computer. Ctrl+C is left out: pressed twice it quits claude.
 */

export const RESIDENT_KEY_ACTION = 'resident_key';

/** The name a button carries, and the tmux key it presses; null only reads the screen again. */
const KEYS: Record<string, { label: string; tmux: string | null }> = {
  '1': { label: '1', tmux: '1' },
  '2': { label: '2', tmux: '2' },
  '3': { label: '3', tmux: '3' },
  '4': { label: '4', tmux: '4' },
  '5': { label: '5', tmux: '5' },
  up: { label: '↑', tmux: 'Up' },
  down: { label: '↓', tmux: 'Down' },
  left: { label: '←', tmux: 'Left' },
  right: { label: '→', tmux: 'Right' },
  enter: { label: 'Enter', tmux: 'Enter' },
  esc: { label: 'Esc', tmux: 'Escape' },
  tab: { label: 'Tab', tmux: 'Tab' },
  space: { label: '空格', tmux: 'Space' },
  refresh: { label: '刷新画面', tmux: null },
};

const ROWS = [['1', '2', '3', '4', '5'], ['up', 'down', 'left', 'right'], ['enter', 'esc', 'tab', 'space'], ['refresh']];
const SCREEN_LINES = 24;

export type KeypadKey = { label: string; tmux: string | null };

/** What a button's value stands for: `<name>:<stamp of the card it was on>`. Null for anything else. */
export function keypadKey(requestId: string | undefined): KeypadKey | null {
  const name = /^([a-z0-9]+):\d+$/.exec(requestId ?? '')?.[1];
  return name && Object.hasOwn(KEYS, name) ? KEYS[name]! : null;
}

/** The bottom of a screen for a code block on a card: no blank lines, rules cut to a width a phone shows on one line. */
export function screenBottom(screen: string, lines = SCREEN_LINES): string {
  return screen.split('\n')
    .map((line) => line.trimEnd().replace(/([─━═])\1{30,}/g, (rule) => rule.slice(0, 30)))
    .filter(Boolean)
    .slice(-lines)
    .join('\n')
    .replaceAll('```', "'''");
}

/**
 * `stamp` goes into every button, so that two presses of one key on two renderings of the card
 * are two callbacks to tell apart, and one callback delivered twice is one key. `onDialog` false:
 * claude shows nothing a key would answer, and the card says where a key goes then.
 */
export function renderKeypadCard(screen: string, stamp: number, pressed?: string, onDialog: boolean | null = null): Record<string, unknown> {
  const bottom = screenBottom(screen);
  const idle = onDialog === false ? ' claude 现在没有弹确认框或选择框: 按键会落进它的输入框, 下一条消息发出前会清掉。' : '';
  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: bottom ? `\`\`\`\n${bottom}\n\`\`\`` : '(画面是空的)' },
    ...ROWS.map((row) => buttonRow(row.map((name) => callbackButton(KEYS[name]!.label, { action: RESIDENT_KEY_ACTION, requestId: `${name}:${stamp}` })))),
    { tag: 'markdown', content: `${pressed ? `刚按了 ${pressed}。` : ''}每按一下就是在 claude 的终端里按一个键, 画面是按键后的样子; 只有发 /keys 的人能按。${idle}`, text_size: 'notation' },
  ];
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: 'claude 终端按键' } },
    header: { title: { tag: 'plain_text', content: '⌨️ claude 的终端' }, template: 'blue' },
    body: { elements },
  };
}
