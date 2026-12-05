/**
 * Turns `tmux capture-pane -e` output into HTML: SGR colours and attributes become styled spans,
 * every other escape sequence is dropped. That output has no cursor movement, so the screen is
 * the text line by line.
 */

export const DEFAULT_FG = '#d4d4d4';
export const DEFAULT_BG = '#1e1e1e';

const BASE16 = [
  '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
];

type Style = {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strike?: boolean;
};

function hex(value: number): string {
  return Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');
}

function color256(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
  if (n < 16) return BASE16[n];
  if (n < 232) {
    const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    const i = n - 16;
    return `#${hex(level(Math.floor(i / 36)))}${hex(level(Math.floor(i / 6) % 6))}${hex(level(i % 6))}`;
  }
  const gray = 8 + (n - 232) * 10;
  return `#${hex(gray)}${hex(gray)}${hex(gray)}`;
}

/** An extended colour (`38;5;n`, `38;2;r;g;b`, or the colon forms) starting at params[i]; returns it and how many params it used. */
function extendedColor(params: string[], i: number): { color: string | undefined; used: number } {
  const head = params[i]!;
  if (head.includes(':')) {
    const parts = head.split(':').map((part) => Number(part || 0));
    if (parts[1] === 5) return { color: color256(parts[2]!), used: 1 };
    if (parts[1] === 2) {
      const [r, g, b] = parts.slice(-3);
      return { color: `#${hex(r!)}${hex(g!)}${hex(b!)}`, used: 1 };
    }
    return { color: undefined, used: 1 };
  }
  const mode = Number(params[i + 1]);
  if (mode === 5) return { color: color256(Number(params[i + 2])), used: 3 };
  if (mode === 2) return { color: `#${hex(Number(params[i + 2]))}${hex(Number(params[i + 3]))}${hex(Number(params[i + 4]))}`, used: 5 };
  return { color: undefined, used: 1 };
}

function applySgr(style: Style, raw: string): Style {
  const params = raw === '' ? ['0'] : raw.split(';');
  let next: Style = { ...style };
  for (let i = 0; i < params.length; i++) {
    const param = params[i]!;
    const code = Number(param.split(':')[0] || 0);
    if (code === 38 || code === 48) {
      const { color, used } = extendedColor(params, i);
      if (code === 38) next.fg = color;
      else next.bg = color;
      i += used - 1;
      continue;
    }
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = param !== '4:0';
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) { next.bold = false; next.dim = false; }
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.fg = BASE16[code - 30];
    else if (code === 39) delete next.fg;
    else if (code >= 40 && code <= 47) next.bg = BASE16[code - 40];
    else if (code === 49) delete next.bg;
    else if (code >= 90 && code <= 97) next.fg = BASE16[code - 90 + 8];
    else if (code >= 100 && code <= 107) next.bg = BASE16[code - 100 + 8];
  }
  return next;
}

function css(style: Style): string {
  let fg = style.fg;
  let bg = style.bg;
  if (style.inverse) [fg, bg] = [bg ?? DEFAULT_BG, fg ?? DEFAULT_FG];
  const rules: string[] = [];
  if (fg) rules.push(`color:${fg}`);
  if (bg) rules.push(`background:${bg}`);
  if (style.bold) rules.push('font-weight:bold');
  if (style.dim) rules.push('opacity:.6');
  if (style.italic) rules.push('font-style:italic');
  const lines = [style.underline ? 'underline' : '', style.strike ? 'line-through' : ''].filter(Boolean);
  if (lines.length > 0) rules.push(`text-decoration:${lines.join(' ')}`);
  return rules.join(';');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// CSI (SGR or other), OSC (ended by BEL or ST), or any other two-byte escape.
const ESCAPE = /\x1b\[([0-9;:?<=>]*)([ -/]*[@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

export function ansiToHtml(input: string): string {
  let style: Style = {};
  let out = '';
  let open = false;
  let last = 0;
  const emit = (text: string) => {
    // Control characters other than newline and tab have no place on the page.
    const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    if (!clean) return;
    const rules = css(style);
    if (rules && !open) {
      out += `<span style="${rules}">`;
      open = true;
    }
    out += escapeHtml(clean);
  };
  for (const match of input.matchAll(ESCAPE)) {
    emit(input.slice(last, match.index));
    last = match.index + match[0].length;
    if (match[2] !== 'm' || match[1]?.match(/[?<=>]/)) continue;
    const next = applySgr(style, match[1] ?? '');
    if (css(next) !== css(style) && open) {
      out += '</span>';
      open = false;
    }
    style = next;
  }
  emit(input.slice(last));
  if (open) out += '</span>';
  return out;
}
