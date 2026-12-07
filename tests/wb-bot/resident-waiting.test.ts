import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeResidentRecord } from '../../packages/core/src/resident/registry.js';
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
