import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readStopReason, stopMessage, writeStopSignal } from '../../packages/core/src/runner/stop-signal.js';

const roots: string[] = [];

function signalPath(): string {
  const root = mkdtempSync(join(tmpdir(), 'wb-stop-signal-'));
  roots.push(root);
  return join(root, 'stop.signal');
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('stop signal reasons', () => {
  it('round-trips the shutdown reason', () => {
    const path = signalPath();
    writeStopSignal(path, 'shutdown', Date.parse('2026-12-01T00:00:00Z'));
    expect(readStopReason(path)).toBe('shutdown');
    expect(stopMessage('shutdown')).toContain('wb-bot shut down');
  });

  it('reads bare timestamps, unknown reasons and non-JSON content as a user stop', () => {
    for (const content of ['1717293945123', JSON.stringify({ reason: 'test stop' }), 'not json']) {
      const path = signalPath();
      writeFileSync(path, content);
      expect(readStopReason(path)).toBe('user');
    }
    expect(stopMessage('user')).toBe('stopped by user');
  });

  it('treats a missing file as a user stop', () => {
    expect(readStopReason(signalPath())).toBe('user');
  });
});
