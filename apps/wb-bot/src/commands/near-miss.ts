/**
 * A slash command the bot does not know goes to claude as typed, and a typo of one of the bot's
 * own commands goes with it. This names the command that was probably meant.
 */

/** The slash commands the bot answers itself. */
export const BOT_COMMANDS: readonly string[] = [
  '/use', '/list-agents', '/agents', '/agent', '/now', '/whoami', '/reset-context', '/mode', '/model', '/effort',
  '/new', '/sessions', '/switch', '/fork', '/rewind', '/btw', '/idlecompact', '/adopt', '/detach', '/keys', '/send-now', '/cron',
  '/quote', '/summary', '/stop', '/stop-all', '/follow', '/cwd', '/cwd-add', '/cwd-list', '/cwd-rm', '/worktree',
  '/status', '/resident', '/logs', '/health', '/tasks', '/queue-metrics', '/list-bots', '/upgrade', '/require-mention', '/wb', '/help',
];

/** Commands of claude's own that are one edit away from a bot command. */
const CLAUDE_COMMANDS = new Set(['/stats']);

/** One character added, dropped or changed, or two neighbours swapped. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same += 1;
  const restA = a.slice(same);
  const restB = b.slice(same);
  if (a.length > b.length) return restA.slice(1) === restB;
  if (a.length < b.length) return restA === restB.slice(1);
  return restA.slice(1) === restB.slice(1) || (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
}

/** The bot command a message's first word is a typo of (`/adop` → `/adopt`); null when it is none, or a command itself. */
export function nearBotCommand(text: string): string | null {
  const typed = /^\/[^\s/]\S*/.exec(text.trimStart())?.[0];
  if (!typed || BOT_COMMANDS.includes(typed) || CLAUDE_COMMANDS.has(typed)) return null;
  const lower = typed.toLowerCase();
  return BOT_COMMANDS.find((command) => command === lower || oneEditApart(lower, command)) ?? null;
}
