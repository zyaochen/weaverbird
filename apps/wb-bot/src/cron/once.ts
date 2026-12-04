/**
 * The time of a one-shot task (`/cron once <when>`), in the bot machine's local time zone like
 * the cron expressions: `10m` / `2h` / `1d` from now, `HH:MM` (today, or tomorrow once it has
 * passed), or `YYYY-MM-DD HH:MM` (also with a `T`).
 */

/** How far ahead a one-shot task may be set. */
export const ONCE_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

export type OnceTime = { runAt: Date; consumed: number } | { error: string };

const RELATIVE = /^(\d{1,6})(m|min|h|d)$/i;
const CLOCK = /^(\d{1,2}):(\d{2})$/;
const DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DATE_TIME = /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{2})$/;

const UNIT_MS: Record<string, number> = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 };

/** A local date-time, or null when a field is out of range (2026-02-30, 25:00). */
function localTime(year: number, month: number, day: number, hour: number, minute: number): Date | null {
  if (hour > 23 || minute > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  const same = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    && date.getHours() === hour && date.getMinutes() === minute;
  return same ? date : null;
}

function checked(runAt: Date, consumed: number, now: Date): OnceTime {
  if (runAt.getTime() <= now.getTime()) return { error: '这个时间已经过去了' };
  if (runAt.getTime() - now.getTime() > ONCE_MAX_AHEAD_MS) return { error: '最多设到一年以后' };
  return { runAt, consumed };
}

/**
 * Reads the time at the start of `tokens`. Returns the time and how many tokens it took, an error
 * when the tokens look like a time but are not a valid one, or null when they are not a time.
 */
export function parseOnceTime(tokens: readonly string[], now: Date): OnceTime | null {
  const first = tokens[0] ?? '';
  const relative = first.match(RELATIVE);
  if (relative) {
    const amount = Number(relative[1]);
    if (amount <= 0) return { error: '时间要大于 0' };
    return checked(new Date(now.getTime() + amount * UNIT_MS[relative[2]!.toLowerCase()]!), 1, now);
  }
  const clock = first.match(CLOCK);
  if (clock) {
    const today = localTime(now.getFullYear(), now.getMonth() + 1, now.getDate(), Number(clock[1]), Number(clock[2]));
    if (!today) return { error: `没有 ${first} 这个时刻` };
    if (today.getTime() > now.getTime()) return checked(today, 1, now);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return checked(tomorrow, 1, now);
  }
  const dateTime = first.match(DATE_TIME);
  const date = dateTime ? null : first.match(DATE);
  const clockAfterDate = date ? (tokens[1] ?? '').match(CLOCK) : null;
  if (date && !clockAfterDate) return { error: '日期后面要跟 HH:MM, 例: 2026-12-05 09:30' };
  const fields = dateTime ?? (date && clockAfterDate ? [first, date[1], date[2], date[3], clockAfterDate[1], clockAfterDate[2]] : null);
  if (!fields) return null;
  const at = localTime(Number(fields[1]), Number(fields[2]), Number(fields[3]), Number(fields[4]), Number(fields[5]));
  if (!at) return { error: '没有这个日期或时刻' };
  return checked(at, dateTime ? 1 : 2, now);
}
