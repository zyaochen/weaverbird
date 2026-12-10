import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readResidentCheckState,
  residentSelfCheckEnabled,
  ResidentSelfCheck,
  selfCheckNoticeText,
  type SelfCheckResult,
} from '../../apps/wb-bot/src/resident/self-check.js';

const HOUR = 60 * 60_000;
const PASS: SelfCheckResult = { status: 'ok', detail: 'one turn in 5.1s' };
const FAIL: SelfCheckResult = { status: 'error', detail: 'the turn did not end', notes: ['transcript: no reply'] };

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'wb-selfcheck-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function setup(options: { results?: SelfCheckResult[]; recipients?: string[]; env?: NodeJS.ProcessEnv; sendFails?: () => boolean } = {}) {
  const results = [...(options.results ?? [PASS])];
  const calls = { probes: 0, sent: [] as Array<{ openId: string; text: string }>, warned: [] as string[], now: 1_000_000 };
  const check = new ResidentSelfCheck({
    dataDir,
    botId: 'default',
    env: options.env ?? {},
    probe: async () => {
      calls.probes += 1;
      const next = results.shift();
      if (!next) throw new Error('tmux went away');
      return next;
    },
    send: async (openId, text) => {
      if (options.sendFails?.()) throw new Error('feishu unreachable');
      calls.sent.push({ openId, text });
    },
    recipients: options.recipients ?? ['ou_owner'],
    log: { info: () => {}, warn: (_obj, msg) => { calls.warned.push(msg); } },
    now: () => calls.now,
  });
  return { check, calls, state: () => readResidentCheckState(dataDir, 'default') };
}

describe('residentSelfCheckEnabled', () => {
  it('is on unless switched off', () => {
    expect(residentSelfCheckEnabled({})).toBe(true);
    expect(residentSelfCheckEnabled({ WB_RESIDENT_SELFCHECK: '1' })).toBe(true);
    for (const value of ['0', 'off', 'false', 'No']) expect(residentSelfCheckEnabled({ WB_RESIDENT_SELFCHECK: value })).toBe(false);
  });
});

describe('the resident self-check on a claude version', () => {
  it('does nothing when switched off', async () => {
    const { check, calls, state } = setup({ env: { WB_RESIDENT_SELFCHECK: '0' } });
    expect(await check.observe('2.1.162')).toBe('disabled');
    expect(calls.probes).toBe(0);
    expect(state()).toBeNull();
  });

  it('runs once for a version, and a pass tells nobody', async () => {
    const { check, calls, state } = setup({ results: [{ ...PASS, version: '2.1.162' }] });
    expect(await check.observe('2.1.162')).toBe('passed');
    expect(await check.observe('2.1.162')).toBe('known');
    expect(calls.probes).toBe(1);
    expect(calls.sent).toEqual([]);
    expect(state()).toMatchObject({ version: '2.1.162', status: 'ok', detail: 'one turn in 5.1s', checkedAt: 1_000_000, seen: ['2.1.162'], told: true });
    expect(state()).not.toHaveProperty('previous');
  });

  it('remembers the result across a restart of the bot', async () => {
    await setup().check.observe('2.1.162');
    const { check, calls } = setup();
    expect(await check.observe('2.1.162')).toBe('known');
    expect(calls.probes).toBe(0);
  });

  it('runs again for a new version and tells the owners what did not hold', async () => {
    const { check, calls, state } = setup({ results: [{ ...PASS, version: '2.1.162' }, { ...FAIL, version: '2.2.0' }], recipients: ['ou_a', 'ou_b'] });
    await check.observe('2.1.162');
    expect(await check.observe('2.2.0')).toBe('told');
    expect(calls.sent.map((message) => message.openId)).toEqual(['ou_a', 'ou_b']);
    const text = calls.sent[0]!.text;
    expect(text).toContain('claude 2.2.0 的常驻自检没有通过 (之前是 2.1.162)');
    expect(text).toContain('the turn did not end');
    expect(text).toContain('transcript: no reply');
    expect(text).toContain('wb-bot doctor --bot default --resident');
    expect(text).toContain('WB_CLAUDE_BACKEND=print');
    expect(state()).toMatchObject({ version: '2.2.0', status: 'error', previous: '2.1.162', told: true, notes: ['transcript: no reply'] });
    expect(await check.observe('2.2.0')).toBe('known');
    expect(calls.sent).toHaveLength(2);
  });

  it('words a warning as a warning, without the way back to claude -p', () => {
    const text = selfCheckNoticeText('work', { version: '2.2.0', status: 'warn', detail: 'no turn_duration', notes: [] });
    expect(text).toContain('claude 2.2.0 的常驻自检有提醒');
    expect(text).not.toContain('之前是');
    expect(text).not.toContain('WB_CLAUDE_BACKEND=print');
    expect(text).toContain('wb-bot doctor --bot work --resident');
    expect(text).toContain('WB_RESIDENT_SELFCHECK=0');
  });

  it('checks the installed claude once while an older claude still runs', async () => {
    // The check always starts the claude installed now (2.2.0), whichever running claude set it off.
    const { check, calls, state } = setup({ results: [{ ...PASS, version: '2.2.0' }, { ...PASS, version: '2.2.0' }] });
    expect(await check.observe('2.2.0')).toBe('passed');
    expect(await check.observe('2.1.162')).toBe('passed');
    expect(state()).toMatchObject({ version: '2.2.0', seen: ['2.2.0', '2.1.162'] });
    expect(state()).not.toHaveProperty('previous');
    for (let round = 0; round < 3; round++) {
      expect(await check.observe('2.1.162')).toBe('known');
      expect(await check.observe('2.2.0')).toBe('known');
    }
    expect(calls.probes).toBe(2);
  });

  it('does not tell the owners twice of the same failure, and tries a failed check again later', async () => {
    const { check, calls, state } = setup({ results: [{ ...FAIL, version: '2.2.0' }, { ...FAIL, version: '2.2.0' }, { ...PASS, version: '2.2.0' }] });
    expect(await check.observe('2.2.0')).toBe('told');
    calls.now += 6 * HOUR - 1;
    expect(await check.observe('2.2.0')).toBe('known');
    calls.now += 1;
    expect(await check.observe('2.2.0')).toBe('told');
    expect(calls.probes).toBe(2);
    expect(calls.sent).toHaveLength(1);

    calls.now += 6 * HOUR;
    expect(await check.observe('2.2.0')).toBe('passed');
    expect(calls.sent).toHaveLength(2);
    expect(calls.sent[1]!.text).toBe('✅ claude 2.2.0 的常驻自检现在通过了: one turn in 5.1s');
    expect(state()).toMatchObject({ status: 'ok', told: true });
    calls.now += 24 * HOUR;
    expect(await check.observe('2.2.0')).toBe('known');
    expect(calls.probes).toBe(3);
  });

  it('keeps trying to deliver a notice that reached nobody, without checking again', async () => {
    let down = true;
    const { check, calls, state } = setup({ results: [{ ...FAIL, version: '2.2.0' }], sendFails: () => down });
    expect(await check.observe('2.2.0')).toBe('not-told');
    expect(state()).toMatchObject({ status: 'error', told: false });
    expect(calls.warned).toContain('resident self-check notice not delivered');
    expect(await check.observe('2.2.0')).toBe('known');
    calls.now += 30 * 60_000;
    expect(await check.observe('2.2.0')).toBe('not-told');
    down = false;
    expect(await check.observe('2.2.0')).toBe('known');
    calls.now += 30 * 60_000;
    expect(await check.observe('2.2.0')).toBe('told');
    expect(calls.sent).toHaveLength(1);
    expect(state()).toMatchObject({ told: true });
    expect(calls.probes).toBe(1);
  });

  it('keeps the result for wb-bot doctor when there is nobody to tell', async () => {
    const { check, calls, state } = setup({ results: [{ ...FAIL, version: '2.2.0' }], recipients: [] });
    expect(await check.observe('2.2.0')).toBe('told');
    expect(calls.sent).toEqual([]);
    expect(state()).toMatchObject({ status: 'error', told: true });
  });

  it('reports a check that could not run under the version that set it off', async () => {
    const { check, calls, state } = setup({ results: [] });
    expect(await check.observe('2.2.0')).toBe('told');
    expect(state()).toMatchObject({ version: '2.2.0', status: 'error', detail: 'tmux went away' });
    expect(calls.sent[0]!.text).toContain('tmux went away');
  });

  it('drops a check cut short by the bot shutting down, and starts none after it', async () => {
    let fail: (error: Error) => void = () => {};
    const calls = { probes: 0, aborts: 0, sent: 0 };
    const check = new ResidentSelfCheck({
      dataDir,
      botId: 'default',
      env: {},
      probe: () => {
        calls.probes += 1;
        return new Promise<SelfCheckResult>((_resolve, reject) => { fail = reject; });
      },
      abort: () => {
        calls.aborts += 1;
        fail(new Error('no server running'));
      },
      send: async () => { calls.sent += 1; },
      recipients: ['ou_owner'],
      log: { info: () => {}, warn: () => {} },
    });
    const running = check.observe('2.2.0');
    check.stop();
    expect(await running).toBe('stopped');
    expect(await check.observe('2.2.0')).toBe('stopped');
    expect(calls).toEqual({ probes: 1, aborts: 1, sent: 0 });
    expect(readResidentCheckState(dataDir, 'default')).toBeNull();
  });

  it('runs one check at a time', async () => {
    let release: (result: SelfCheckResult) => void = () => {};
    const calls = { probes: 0 };
    const check = new ResidentSelfCheck({
      dataDir,
      botId: 'default',
      env: {},
      probe: () => {
        calls.probes += 1;
        return new Promise<SelfCheckResult>((resolve) => { release = resolve; });
      },
      send: async () => {},
      recipients: [],
      log: { info: () => {}, warn: () => {} },
    });
    const first = check.observe('2.2.0');
    expect(await check.observe('2.2.0')).toBe('busy');
    expect(await check.observe('2.1.162')).toBe('busy');
    release(PASS);
    expect(await first).toBe('passed');
    expect(calls.probes).toBe(1);
  });
});
