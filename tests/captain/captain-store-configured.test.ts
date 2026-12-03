import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captainStoreConfigured } from '../../packages/core/src/captain/index.js';
import { configFile } from '../../packages/core/src/paths.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wb-captain-cfg-'));
  roots.push(dir);
  return dir;
}

describe('captainStoreConfigured', () => {
  it('is false on a fresh data dir, so the default bot runs without Captain', () => {
    expect(captainStoreConfigured({ WB_DATA_DIR: dataDir() })).toBe(false);
  });

  it('is true once config/captain-store.json exists', () => {
    const dir = dataDir();
    const path = configFile(dir, 'captain-store');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{}');
    expect(captainStoreConfigured({ WB_DATA_DIR: dir })).toBe(true);
  });

  it('reads the legacy config.json: only a captain block counts, an unreadable file counts so loading reports it', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ audit: { enabled: false } }));
    expect(captainStoreConfigured({ WB_DATA_DIR: dir })).toBe(false);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ captain: { app_id: 'x' } }));
    expect(captainStoreConfigured({ WB_DATA_DIR: dir })).toBe(true);
    writeFileSync(join(dir, 'config.json'), '{not json');
    expect(captainStoreConfigured({ WB_DATA_DIR: dir })).toBe(true);
  });
});
