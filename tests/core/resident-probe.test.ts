import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROBE_PROMPT, probeResidentClaude } from '../../packages/core/src/resident/probe.js';

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const FAKE = resolve('tests/fixtures/fake-claude-tui.mjs');
let root = '';
let config = '';
let socket = '';
let savedConfigDir: string | undefined;
let counter = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-probe-'));
  config = join(root, 'claude');
  mkdirSync(join(root, 'resident'), { recursive: true });
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = config;
  socket = `wbprobe-${process.pid}-${counter++}`;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

const probe = (extraEnv: Record<string, string> = {}, turnTimeoutMs?: number) => probeResidentClaude({
  socket,
  dir: join(root, 'resident'),
  cwd: join(root, 'work'),
  command: [process.execPath, FAKE],
  env: { PATH: process.env['PATH'] ?? '', CLAUDE_CONFIG_DIR: config, HOME: root, ...extraEnv },
  startupTimeoutMs: 15_000,
  ...(turnTimeoutMs ? { turnTimeoutMs } : {}),
});

const serverRuns = () => {
  try {
    execFileSync('tmux', ['-L', socket, 'list-sessions'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const socketFile = () => join(process.env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.() ?? 0}`, socket);
const transcripts = () => {
  const projects = join(config, 'projects');
  return existsSync(projects) ? readdirSync(projects).flatMap((dir) => readdirSync(join(projects, dir))) : [];
};

describe.skipIf(!hasTmux())('probeResidentClaude', () => {
  it('runs one turn and reports what the transcript held, leaving nothing behind', async () => {
    const result = await probe();
    expect(result.start).toMatchObject({ ok: true, status: 'idle' });
    expect(result.turn).toMatchObject({
      result: 'done',
      reply: `echo: ${PROBE_PROMPT}`,
      records: { prompt: true, assistant: true, turnDuration: true },
      contextTokens: 10,
    });
    expect(serverRuns()).toBe(false);
    expect(existsSync(socketFile())).toBe(false);
    expect(transcripts()).toEqual([]);
  }, 30_000);

  it('reports the version claude wrote to its state file', async () => {
    expect((await probe()).start).not.toHaveProperty('version');
    expect((await probe({ FAKE_CLAUDE_VERSION: '9.8.7' })).start).toMatchObject({ ok: true, version: '9.8.7' });
  }, 60_000);

  it('names the setup page claude stopped at', async () => {
    const result = await probe({ FAKE_LOGIN_PAGE: '1' });
    expect(result.start).toMatchObject({ ok: false, message: 'claude stopped at a setup page (login)' });
    expect(result.start.ok === false && result.start.screen).toContain('Select login method');
    expect(result.turn).toBeUndefined();
    expect(serverRuns()).toBe(false);
    expect(existsSync(socketFile())).toBe(false);
  }, 30_000);

  it('gives up on a turn that does not end', async () => {
    const result = await probe({ FAKE_DELAY_MS: '20000' }, 1500);
    expect(result.turn).toMatchObject({ result: 'timeout', reply: '', records: { prompt: true, assistant: false, turnDuration: false } });
    expect(serverRuns()).toBe(false);
  }, 30_000);
});
