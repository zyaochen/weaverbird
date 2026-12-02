import { describe, expect, it } from 'vitest';
import {
  CronParseError,
  cronMatches,
  cronMinuteKey,
  nextCronFire,
  parseCron,
} from '../../packages/core/src/cron/cron-expr.js';

/** Local-time date; month is 1-based to keep the cases readable. */
function at(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute);
}

describe('parseCron', () => {
  it('expands lists, ranges and steps', () => {
    const schedule = parseCron('0,15-17,*/20 9-17/4 * * *');
    expect([...schedule.minutes].sort((a, b) => a - b)).toEqual([0, 15, 16, 17, 20, 40]);
    expect([...schedule.hours]).toEqual([9, 13, 17]);
  });

  it('reads `a/n` as every n from a', () => {
    expect([...parseCron('50/5 * * * *').minutes]).toEqual([50, 55]);
  });

  it('accepts month and weekday names in any case, and 7 as Sunday', () => {
    const schedule = parseCron('0 9 * JAN-mar Mon-Fri');
    expect([...schedule.months]).toEqual([1, 2, 3]);
    expect([...schedule.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 5-7').weekdays].sort()).toEqual([0, 5, 6]);
  });

  it('expands aliases and keeps the source', () => {
    const schedule = parseCron('@daily');
    expect(schedule.source).toBe('@daily');
    expect([...schedule.minutes]).toEqual([0]);
    expect([...schedule.hours]).toEqual([0]);
    expect(cronMatches(parseCron('@weekly'), at(2026, 12, 6))).toBe(true);
  });

  it.each([
    ['* * * *', /5 fields/],
    ['60 * * * *', /minute: 60 is outside 0-59/],
    ['* 24 * * *', /hour/],
    ['* * 0 * *', /day-of-month/],
    ['*/0 * * * *', /step/],
    ['5-1 * * * *', /backwards/],
    ['1,,2 * * * *', /empty list item/],
    ['@reboot', /unknown alias/],
    ['x * * * *', /not a number/],
  ])('rejects %s', (expression, message) => {
    expect(() => parseCron(expression)).toThrow(CronParseError);
    expect(() => parseCron(expression)).toThrow(message);
  });
});

describe('cronMatches', () => {
  it('ANDs the day fields when either is a star', () => {
    const weekdaysAt9 = parseCron('0 9 * * 1-5');
    expect(cronMatches(weekdaysAt9, at(2026, 12, 2, 9))).toBe(true); // Wednesday
    expect(cronMatches(weekdaysAt9, at(2026, 12, 5, 9))).toBe(false); // Saturday
    expect(cronMatches(weekdaysAt9, at(2026, 12, 2, 9, 1))).toBe(false);
  });

  it('ORs the day fields when both are restricted', () => {
    const firstOrMonday = parseCron('0 0 1 * mon');
    expect(cronMatches(firstOrMonday, at(2026, 12, 1))).toBe(true); // Tuesday the 1st
    expect(cronMatches(firstOrMonday, at(2026, 12, 7))).toBe(true); // Monday
    expect(cronMatches(firstOrMonday, at(2026, 12, 8))).toBe(false);
  });
});

describe('nextCronFire', () => {
  it('finds the next minute strictly after the given time', () => {
    const every5 = parseCron('*/5 * * * *');
    expect(nextCronFire(every5, at(2026, 12, 2, 10, 0))).toEqual(at(2026, 12, 2, 10, 5));
    expect(nextCronFire(every5, new Date(at(2026, 12, 2, 10, 3).getTime() + 30_000))).toEqual(at(2026, 12, 2, 10, 5));
  });

  it('crosses days, months and years', () => {
    expect(nextCronFire(parseCron('30 8 * * *'), at(2026, 12, 2, 9))).toEqual(at(2026, 12, 3, 8, 30));
    expect(nextCronFire(parseCron('@monthly'), at(2026, 12, 2))).toEqual(at(2027, 1, 1));
    expect(nextCronFire(parseCron('0 0 29 2 *'), at(2026, 12, 2))).toEqual(at(2028, 2, 29));
  });

  it('returns null for a date that never exists', () => {
    expect(nextCronFire(parseCron('0 0 30 2 *'), at(2026, 12, 2))).toBeNull();
  });
});

describe('cronMinuteKey', () => {
  it('is the local minute, zero-padded', () => {
    expect(cronMinuteKey(at(2026, 1, 2, 3, 4))).toBe('202601020304');
  });
});
