import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAgentIcons } from '../../apps/wb-bot/src/feishu/agent-icons.js';

let dir = '';
const logger = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-icons-'));
  logger.info.mockReset();
  logger.warn.mockReset();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function load(upload: (content: Buffer) => Promise<string>, appId = 'cli_a') {
  return loadAgentIcons({ dir: join(dir, 'icons'), agentIds: ['claude-code', 'codex', 'mira-cli'], appId, dataDir: dir, upload, logger });
}

describe('loadAgentIcons', () => {
  it('returns nothing when the icon dir does not exist', async () => {
    const upload = vi.fn();
    await expect(load(upload)).resolves.toEqual({});
    expect(upload).not.toHaveBeenCalled();
  });

  it('uploads each logo once per app and file content', async () => {
    const icons = join(dir, 'icons');
    mkdirSync(icons);
    writeFileSync(join(icons, 'claude-code.png'), 'claude-png');
    writeFileSync(join(icons, 'codex.webp'), 'codex-webp');
    writeFileSync(join(icons, 'mira-cli.svg'), '<svg/>');
    let n = 0;
    const upload = vi.fn(async () => `img_${++n}`);

    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_2' });
    // A restart reuses the cached keys.
    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_2' });
    expect(upload).toHaveBeenCalledTimes(2);

    // A changed logo, or another app, uploads again.
    writeFileSync(join(icons, 'codex.webp'), 'codex-webp-v2');
    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_3' });
    await expect(load(upload, 'cli_b')).resolves.toEqual({ 'claude-code': 'img_4', codex: 'img_5' });
    expect(Object.keys(JSON.parse(readFileSync(join(dir, 'agent-icons.json'), 'utf8')))).toHaveLength(5);
  });

  it('keeps the emoji for a logo that fails to upload or is too large', async () => {
    const icons = join(dir, 'icons');
    mkdirSync(icons);
    writeFileSync(join(icons, 'claude-code.png'), 'claude-png');
    writeFileSync(join(icons, 'codex.png'), Buffer.alloc(1024 * 1024 + 1));
    const upload = vi.fn(async () => { throw new Error('code 234011'); });

    await expect(load(upload)).resolves.toEqual({});
    expect(upload).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
