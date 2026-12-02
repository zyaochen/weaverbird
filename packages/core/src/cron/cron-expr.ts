/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week), evaluated in the
 * machine's local time. Supports `*`, lists, ranges, steps, month and weekday names, `7` as
 * Sunday and the @hourly / @daily / @weekly / @monthly / @yearly aliases. As in Vixie cron,
 * when both day fields are restricted a time matches if either one does.
 */

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronParseError';
  }
}

export interface CronSchedule {
  /** The expression as written by the user (aliases kept). */
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** False when the field starts with `*`; drives the day-of-month / day-of-week OR rule. */
  readonly daysRestricted: boolean;
  readonly weekdaysRestricted: boolean;
}

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: string[];
  /** Value the first name maps to (months start at 1, weekdays at 0). */
  nameBase?: number;
}

const FIELDS: FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 },
  // 7 is accepted as Sunday and folded to 0 below.
  { name: 'day-of-week', min: 0, max: 7, names: WEEKDAY_NAMES, nameBase: 0 },
];

function parseValue(token: string, spec: FieldSpec): number {
  const named = spec.names?.indexOf(token.toLowerCase()) ?? -1;
  if (named >= 0) return named + (spec.nameBase ?? 0);
  if (!/^\d+$/.test(token)) throw new CronParseError(`${spec.name}: "${token}" is not a number`);
  const value = Number(token);
  if (value < spec.min || value > spec.max) {
    throw new CronParseError(`${spec.name}: ${value} is outside ${spec.min}-${spec.max}`);
  }
  return value;
}

function parseField(field: string, spec: FieldSpec): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    if (part === '') throw new CronParseError(`${spec.name}: empty list item in "${field}"`);
    const [rangePart, stepPart, ...rest] = part.split('/');
    if (rest.length > 0 || rangePart === undefined) throw new CronParseError(`${spec.name}: bad step in "${part}"`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) === 0) {
        throw new CronParseError(`${spec.name}: step "${stepPart}" must be a positive number`);
      }
      step = Number(stepPart);
    }
    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = spec.min;
      end = spec.max;
    } else if (rangePart.includes('-')) {
      const [from, to, ...extra] = rangePart.split('-');
      if (extra.length > 0 || !from || !to) throw new CronParseError(`${spec.name}: bad range "${rangePart}"`);
      start = parseValue(from, spec);
      end = parseValue(to, spec);
      if (start > end) throw new CronParseError(`${spec.name}: range "${rangePart}" runs backwards`);
    } else {
      start = parseValue(rangePart, spec);
      // `a/n` means every n starting at a, as in Vixie cron.
      end = stepPart === undefined ? start : spec.max;
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: string): CronSchedule {
  const source = expression.trim().replace(/\s+/g, ' ');
  const expanded = source.startsWith('@') ? ALIASES[source.toLowerCase()] : source;
  if (expanded === undefined) {
    throw new CronParseError(`unknown alias "${source}" (use ${Object.keys(ALIASES).join(', ')})`);
  }
  const fields = expanded.split(' ');
  if (fields.length !== 5) {
    throw new CronParseError(`expected 5 fields (minute hour day month weekday), got ${fields.length}`);
  }
  const [minutes, hours, days, months, weekdays] = fields.map((field, i) => parseField(field, FIELDS[i]!));
  if (weekdays!.delete(7)) weekdays!.add(0);
  return {
    source,
    minutes: minutes!,
    hours: hours!,
    days: days!,
    months: months!,
    weekdays: weekdays!,
    daysRestricted: !fields[2]!.startsWith('*'),
    weekdaysRestricted: !fields[4]!.startsWith('*'),
  };
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
  if (!schedule.months.has(date.getMonth() + 1)) return false;
  const dom = schedule.days.has(date.getDate());
  const dow = schedule.weekdays.has(date.getDay());
  if (schedule.daysRestricted && schedule.weekdaysRestricted) return dom || dow;
  return dom && dow;
}

/** True when `date` (to the minute) is a fire time. */
export function cronMatches(schedule: CronSchedule, date: Date): boolean {
  return dayMatches(schedule, date)
    && schedule.hours.has(date.getHours())
    && schedule.minutes.has(date.getMinutes());
}

const SEARCH_DAYS = 366 * 5;

/**
 * The first fire time strictly after `after`, or null when there is none within five years
 * (for example `0 0 30 2 *`).
 */
export function nextCronFire(schedule: CronSchedule, after: Date): Date | null {
  const cursor = new Date(after.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = new Date(cursor.getTime());
  limit.setDate(limit.getDate() + SEARCH_DAYS);
  while (cursor < limit) {
    if (!dayMatches(schedule, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!schedule.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (schedule.minutes.has(cursor.getMinutes())) return cursor;
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

/** `YYYYMMDDHHmm` in local time; identifies the minute a task last fired. */
export function cronMinuteKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
}
