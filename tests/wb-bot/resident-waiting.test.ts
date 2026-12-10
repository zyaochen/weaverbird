import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readResidentRecord, residentRecordPath, writeResidentRecord } from '../../packages/core/src/resident/registry.js';
import { ResidentClaudes } from '../../apps/wb-bot/src/resident/manager.js';

let root = '';
const saved = process.env['CLAUDE_CONFIG_DIR'];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-waiting-'));
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude');
  mkdirSync(join(root, 'claude', 'sessions'), { recursive: true });
});

afterEach(() => {
  if (saved === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = saved;
  rmSync(root, { recursive: true, force: true });
});

function claudeState(pid: number, state: Record<string, unknown>): void {
  writeFileSync(join(root, 'claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 's1', cwd: '/repo', ...state }));
}

describe('what a resident claude waits on', () => {
  it('is the dialog of the run going on, and nothing for another run or one that is over', () => {
    const resident = new ResidentClaudes(join(root, 'data'), 'default', 'tmux');
    const key = resident.keyFor('u1', 't1', 'default');
    const record = { key, name: 'wb-x', cwd: '/repo', launchHash: 'h', sessionId: 's1', claudePid: 4242, createdAt: 1, lastUsedAt: 1 };
    const turn = { runId: 'run-1', replyMessageId: 'om_card', sourceMessageId: 'om_msg', startedAt: 1 };
    writeResidentRecord(resident.paths.dir, { ...record, turn });

    claudeState(4242, { status: 'busy' });
    expect(resident.waitingFor(key, 'run-1')).toBeNull();

    claudeState(4242, { status: 'waiting', waitingFor: 'permission prompt' });
    expect(resident.waitingFor(key, 'run-1')).toBe('permission prompt');
    expect(resident.waitingFor(key, 'run-2')).toBeNull();

    claudeState(4242, { status: 'waiting' });
    expect(resident.waitingFor(key, 'run-1')).toBe('dialog open');

    writeResidentRecord(resident.paths.dir, { ...record, turn: { ...turn, endedAt: 2 } });
    expect(resident.waitingFor(key, 'run-1')).toBeNull();
  });
});

describe('the claude versions a bot runs', () => {
  it('are those of the claudes it started, not of one it took over', () => {
    const resident = new ResidentClaudes(join(root, 'data'), 'default', 'tmux');
    const base = { cwd: '/repo', launchHash: 'h', sessionId: 's1', createdAt: 1, lastUsedAt: 1, turn: null };
    writeResidentRecord(resident.paths.dir, { ...base, key: 'a', name: 'wb-a', claudePid: 4301 });
    writeResidentRecord(resident.paths.dir, { ...base, key: 'b', name: 'wb-b', claudePid: 4302 });
    writeResidentRecord(resident.paths.dir, { ...base, key: 'c', name: 'wb-c', claudePid: 4303 });
    writeResidentRecord(resident.paths.dir, { ...base, key: 'd', name: 'wb-d', claudePid: 4304, adopted: { socket: 'default', pane: '%1' } });
    writeResidentRecord(resident.paths.dir, { ...base, key: 'e', name: 'wb-e', claudePid: null });
    claudeState(4301, { status: 'idle', version: '2.1.162' });
    claudeState(4302, { status: 'busy', version: '2.1.162' });
    claudeState(4303, { status: 'idle' });
    claudeState(4304, { status: 'idle', version: '2.0.9' });
    expect(resident.claudeVersions()).toEqual(['2.1.162']);

    claudeState(4303, { status: 'idle', version: '2.2.0' });
    expect(resident.claudeVersions().sort()).toEqual(['2.1.162', '2.2.0']);
  });
});

describe('a key pressed in a resident claude', () => {
  /** A tmux that has every session and logs what it is asked to do. */
  function loggingTmux(): { bin: string; calls: () => string[] } {
    const log = join(root, 'tmux.log');
    const bin = join(root, 'tmux');
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`);
    chmodSync(bin, 0o755);
    return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
  }

  function setup() {
    const tmux = loggingTmux();
    const resident = new ResidentClaudes(join(root, 'data'), 'default', tmux.bin);
    const key = resident.keyFor('u1', 't1', 'default');
    writeResidentRecord(resident.paths.dir, { key, name: 'wb-x', cwd: '/repo', launchHash: 'h', sessionId: 's1', claudePid: 4242, createdAt: 1, lastUsedAt: 1, turn: null });
    const dirty = () => readResidentRecord(residentRecordPath(resident.paths.dir, key))?.dirty ?? false;
    return { resident, key, dirty, calls: tmux.calls };
  }

  it('answers a dialog and leaves nothing behind', async () => {
    const { resident, key, dirty, calls } = setup();
    claudeState(4242, { status: 'waiting', waitingFor: 'permission prompt' });
    expect(resident.onDialog(key)).toBe(true);
    expect(await resident.pressKey(key, '1')).toBe(true);
    expect(calls().some((call) => / send-keys .* 1$/.test(call))).toBe(true);
    expect(dirty()).toBe(false);
  });

  it('lands in the input box when no dialog is up, which the next turn then clears', async () => {
    for (const status of ['idle', 'busy']) {
      const { resident, key, dirty } = setup();
      claudeState(4242, { status });
      expect(resident.onDialog(key)).toBe(false);
      expect(await resident.pressKey(key, '1')).toBe(true);
      expect(dirty()).toBe(true);
    }
  });

  it('is taken for one in the input box when claude does not say what it is on', async () => {
    const { resident, key, dirty } = setup();
    claudeState(4242, {});
    expect(resident.onDialog(key)).toBeNull();
    expect(resident.onDialog('no-such-conversation')).toBeNull();
    await resident.pressKey(key, 'Up');
    expect(dirty()).toBe(true);
  });

  it('keeps a message from being typed into the running turn after it', async () => {
    const { resident, key, calls } = setup();
    claudeState(4242, { status: 'busy' });
    await resident.pressKey(key, '1');
    const before = calls().length;
    await expect(resident.typeAhead(key, 'second message')).rejects.toThrow(/leftover/);
    // Nothing pasted, no key sent: only the look whether claude is running.
    expect(calls().slice(before).every((call) => call.includes(' has-session '))).toBe(true);
  });
});
