import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAgentAvatar } from '../../apps/wb-bot/src/feishu/agent-avatars.js';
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

function load(upload: (content: Buffer) => Promise<string>, appId = 'cli_a', agentIds = ['claude-code', 'codex']) {
  return loadAgentIcons({ dir: join(dir, 'icons'), agentIds, appId, dataDir: dir, upload, logger });
}

describe('loadAgentIcons', () => {
  it('draws a built-in avatar per known agent as a valid PNG', () => {
    const claude = defaultAgentAvatar('claude-code')!;
    expect(claude.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(claude.readUInt32BE(16)).toBe(144);
    expect(claude.readUInt32BE(20)).toBe(144);
    expect(defaultAgentAvatar('codex')).not.toEqual(claude);
    // Other agents (ACP) get one of a few extra plumages, the same one every time.
    expect(defaultAgentAvatar('gemini')).toEqual(defaultAgentAvatar('gemini'));
    expect(defaultAgentAvatar('gemini')).not.toEqual(claude);
    expect(new Set(['gemini', 'opencode', 'goose', 'qwen', 'kimi'].map((id) => defaultAgentAvatar(id).toString('base64'))).size).toBeGreaterThan(1);
  });

  it('uploads the built-in avatars when there is no icon dir', async () => {
    const uploaded: Buffer[] = [];
    const upload = vi.fn(async (content: Buffer) => { uploaded.push(content); return `img_${uploaded.length}`; });
    await expect(load(upload, 'cli_a', ['claude-code', 'codex', 'gemini'])).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_2', gemini: 'img_3' });
    expect(uploaded).toEqual([defaultAgentAvatar('claude-code'), defaultAgentAvatar('codex'), defaultAgentAvatar('gemini')]);
  });

  it('prefers a logo in the icon dir and uploads each image once per app and content', async () => {
    const icons = join(dir, 'icons');
    mkdirSync(icons);
    writeFileSync(join(icons, 'claude-code.png'), 'claude-png');
    // Not a format the upload takes: codex falls back to its built-in avatar.
    writeFileSync(join(icons, 'codex.svg'), '<svg/>');
    const uploaded: Buffer[] = [];
    const upload = vi.fn(async (content: Buffer) => { uploaded.push(content); return `img_${uploaded.length}`; });

    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_2' });
    expect(String(uploaded[0])).toBe('claude-png');
    expect(uploaded[1]).toEqual(defaultAgentAvatar('codex'));
    // A restart reuses the cached keys.
    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_2' });
    expect(upload).toHaveBeenCalledTimes(2);
    let n = 2;
    upload.mockImplementation(async () => `img_${++n}`);

    // A new or changed logo, or another app, uploads again.
    writeFileSync(join(icons, 'codex.webp'), 'codex-webp');
    await expect(load(upload)).resolves.toEqual({ 'claude-code': 'img_1', codex: 'img_3' });
    await expect(load(upload, 'cli_b')).resolves.toEqual({ 'claude-code': 'img_4', codex: 'img_5' });
    expect(Object.keys(JSON.parse(readFileSync(join(dir, 'agent-icons.json'), 'utf8')))).toHaveLength(5);
  });

  it('keeps the emoji when the upload fails or the logo is too large', async () => {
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
