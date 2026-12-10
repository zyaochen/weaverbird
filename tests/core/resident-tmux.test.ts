import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../packages/core/src/agent/types.js';
import { Tmux, tmuxRunner, writeTmuxConfig } from '../../packages/core/src/resident/tmux.js';
import { ensureResidentSession, writeLaunchScript } from '../../packages/core/src/resident/session.js';
import { readClaudeProcessState } from '../../packages/core/src/resident/claude-files.js';
import { typeIntoClaude } from '../../packages/core/src/resident/typing.js';
import { runResidentTurn } from '../../packages/core/src/resident/turn.js';
import { appendAhead, readResidentRecord, residentRecordPath, writeResidentRecord } from '../../packages/core/src/resident/registry.js';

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
let cwd = '';
let dir = '';
let socket = '';
let tmux: Tmux;
let savedConfigDir: string | undefined;
let counter = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-rtmux-'));
  config = join(root, 'claude');
  cwd = join(root, 'work');
  dir = join(root, 'resident');
  mkdirSync(cwd, { recursive: true });
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = config;
  socket = `wbtest-${process.pid}-${counter++}`;
  tmux = new Tmux(tmuxRunner({ socket, config: writeTmuxConfig(join(dir, 'tmux.conf')) }));
});

afterEach(() => {
  try {
    execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
  } catch {
    // no server
  }
  // tmux leaves the socket file behind.
  rmSync(join(process.env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

function launches(): string[][] {
  try {
    return readFileSync(join(config, 'launches.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

const env = (extra: Record<string, string> = {}) => ({ PATH: process.env['PATH'] ?? '', CLAUDE_CONFIG_DIR: config, HOME: root, ...extra });

async function turn(prompt: string, options: { token?: string; command?: string[]; extraEnv?: Record<string, string>; stopAfterMs?: number; key?: string; max?: number; beforeWait?: () => void } = {}) {
  const key = options.key ?? 'k1';
  const { record, state, started } = await ensureResidentSession({
    tmux,
    dir,
    key,
    name: `wb-${key}`,
    cwd,
    command: options.command ?? [process.execPath, FAKE],
    env: env(options.extraEnv),
    ...(options.token ? { token: options.token } : {}),
    ...(options.max ? { max: options.max } : {}),
    startupTimeoutMs: 15_000,
  });
  const events: AgentEvent[] = [];
  const stopped = options.stopAfterMs === undefined ? undefined : new Promise<void>((done) => setTimeout(done, options.stopAfterMs));
  const pending = runResidentTurn({
    tmux,
    dir,
    record,
    state,
    prompt,
    turn: { runId: `run-${prompt.length}`, replyMessageId: 'om_card', sourceMessageId: 'om_msg' },
    emit: (event) => events.push(event),
    ...(stopped ? { stopped } : {}),
  });
  options.beforeWait?.();
  const result = await pending;
  return { result, events, record: readResidentRecord(residentRecordPath(dir, key))!, started, state };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((done) => setTimeout(done, 50));
  }
}

const approvals = () => (existsSync(join(config, 'approvals.log')) ? readFileSync(join(config, 'approvals.log'), 'utf8') : '');
const transcriptOf = (sessionId: string) => join(config, 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);

const texts = (events: AgentEvent[]) => events.flatMap((event) => (event.type === 'text' ? [event.delta] : []));

describe.skipIf(!hasTmux())('resident claude in tmux (fake claude)', () => {
  it('starts claude, answers a multi-line prompt and keeps the same claude for the next turn', async () => {
    const first = await turn('line one; with @mention\nline two');
    expect(first.result).toBe('done');
    expect(first.started).toBe(true);
    expect(texts(first.events)).toEqual(['echo: line one; with @mention\nline two']);
    const system = first.events[0];
    expect(system).toMatchObject({ type: 'system', cwd: realpathSync(cwd) });
    const token = (system as { continuationToken: string }).continuationToken;
    expect(first.events.at(-1)).toEqual({ type: 'done', continuationToken: token });
    expect(first.events).toContainEqual({ type: 'usage', inputTokens: 10, outputTokens: 5, contextTokens: 10 });
    expect(first.record.turn).toMatchObject({ runId: expect.any(String), replyMessageId: 'om_card' });
    expect(first.record.turn?.endedAt).toBeGreaterThan(0);

    const second = await turn('again', { token });
    expect(second.started).toBe(false);
    expect(second.state.pid).toBe(first.state.pid);
    expect(texts(second.events)).toEqual(['echo: again']);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]).toEqual(['--session-id', token]);
  }, 30_000);

  it('restarts with --resume when the conversation is started differently', async () => {
    const first = await turn('hi');
    const token = first.record.sessionId!;
    const second = await turn('hi again', { token, command: [process.execPath, FAKE, '--model', 'other'] });
    expect(second.started).toBe(true);
    expect(second.state.pid).not.toBe(first.state.pid);
    expect(launches().at(-1)).toEqual(['--model', 'other', '--resume', token]);
    expect(texts(second.events)).toEqual(['echo: hi again']);
  }, 30_000);

  it('starts a new session when the conversation has no continuation (/new)', async () => {
    const first = await turn('hi');
    const second = await turn('fresh');
    expect(second.started).toBe(true);
    expect(second.record.sessionId).not.toBe(first.record.sessionId);
  }, 30_000);

  it('sends Esc on stop and leaves claude running; the next turn clears the input box', async () => {
    const first = await turn('SLOW essay', { stopAfterMs: 800 });
    expect(first.result).toBe('stopped');
    expect(first.record.dirty).toBe(true);
    const transcript = readFileSync(join(config, 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${first.record.sessionId}.jsonl`), 'utf8');
    await new Promise((done) => setTimeout(done, 300));
    expect(readFileSync(join(config, 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${first.record.sessionId}.jsonl`), 'utf8').length).toBeGreaterThanOrEqual(transcript.length);
    const second = await turn('after stop', { token: first.record.sessionId! });
    expect(second.started).toBe(false);
    expect(texts(second.events)).toEqual(['echo: after stop']);
    expect(second.record.dirty).toBe(false);
  }, 30_000);

  it('follows a prompt typed ahead into the running turn', async () => {
    const { result, events } = await turn('SLOW first', {
      beforeWait: () => {
        setTimeout(() => {
          appendAhead(dir, 'k1', 'second');
          void tmux.paste('=wb-k1:', 'second').then(() => tmux.sendKeys('=wb-k1:', 'Enter'));
        }, 1000);
      },
    });
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: SLOW first', 'echo: second']);
  }, 30_000);

  it('ends a turn without turn_duration once claude is back to waiting', async () => {
    const { result, events } = await turn('NODURATION /compact');
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: NODURATION /compact']);
  }, 30_000);

  it('maps a tool call and its result', async () => {
    const { events } = await turn('TOOL list');
    expect(events.filter((event) => event.type === 'tool_use' || event.type === 'tool_result').map((event) => event.type)).toEqual(['tool_use', 'tool_result']);
  }, 30_000);

  it('answers the trust prompt at startup', async () => {
    const { result, events } = await turn('trusted?', { extraEnv: { FAKE_TRUST_PROMPT: '1' } });
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: trusted?']);
  }, 30_000);

  it('reports claude exiting while it starts, with what it printed', async () => {
    const failure = turn('x', { command: ['/bin/sh', '-c', 'echo "bad flag"; sleep 0.5; exit 1'] });
    await expect(failure).rejects.toThrow(/claude exited while starting \(exit 1\)/);
    await expect(failure).rejects.toMatchObject({ screen: expect.stringContaining('bad flag') });
  }, 30_000);

  it('names the setup page claude stopped at instead of waiting out the start, and stops that claude', async () => {
    const started = Date.now();
    const failure = turn('x', { extraEnv: { FAKE_LOGIN_PAGE: '1' } });
    await expect(failure).rejects.toThrow('claude stopped at a setup page (login)');
    await expect(failure).rejects.toMatchObject({ screen: expect.stringContaining('Select login method:') });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await tmux.listSessions()).toEqual([]);
  }, 30_000);

  it('says the session is missing, the way claude does, without starting claude', async () => {
    await expect(turn('x', { token: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow('No conversation found with session ID: 00000000-0000-4000-8000-000000000000');
    expect(launches()).toEqual([]);
  }, 30_000);

  it('stops the least recently used idle claude to stay within the limit', async () => {
    await turn('a', { key: 'k1' });
    await turn('b', { key: 'k2' });
    await turn('c', { key: 'k3', max: 2 });
    const live = await tmux.listSessions();
    expect(live.sort()).toEqual(['wb-k2', 'wb-k3']);
    expect(readResidentRecord(residentRecordPath(dir, 'k1'))).toBeNull();
  }, 45_000);

  it('does not stop a claude whose turn is running to make room', async () => {
    await turn('a', { key: 'k1' });
    const record = readResidentRecord(residentRecordPath(dir, 'k1'))!;
    writeResidentRecord(dir, { ...record, turn: { runId: 'r', replyMessageId: 'm', sourceMessageId: 's', startedAt: 1 } });
    await turn('b', { key: 'k2', max: 1 });
    expect((await tmux.listSessions()).sort()).toEqual(['wb-k1', 'wb-k2']);
  }, 30_000);

  it('starts claude with an env and arguments larger than one tmux command takes, and leaves no script behind', async () => {
    const quoted = "it's \"quoted\" $HOME `x`\nline two";
    const big: Record<string, string> = { QUOTED: quoted, FAKE_LOG_ENV: 'QUOTED' };
    for (let i = 0; i < 400; i++) big[`WB_TEST_BIG_${i}`] = 'x'.repeat(100);
    const note = 'n'.repeat(20_000);
    const { result, events } = await turn('big env', { extraEnv: big, command: [process.execPath, FAKE, '--append-system-prompt', note] });
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: big env']);
    expect(launches().at(-1)).toContain(note);
    expect(readFileSync(join(config, 'env.log'), 'utf8')).toBe(`${JSON.stringify(quoted)}\n`);
    expect(existsSync(join(dir, 'k1.launch.sh'))).toBe(false);
  }, 30_000);

  it('does not type into a permission dialog: Enter would approve it', async () => {
    const first = await turn('hi');
    const target = '=wb-k1:';
    const readState = () => readClaudeProcessState(first.state.pid);
    // Someone at the terminal starts a turn that stops at a permission prompt.
    await tmux.paste(target, 'ASK delete it');
    await tmux.sendKeys(target, 'Enter');
    await waitFor(() => readState()?.status === 'waiting');
    expect(readState()?.waitingFor).toBe('permission prompt');
    expect(await tmux.bracketedPaste(target)).not.toBe(false);

    expect(await typeIntoClaude({ tmux, target, text: 'typed ahead', readState })).toEqual({ typed: false, reason: 'dialog', pasted: false });
    const second = await turn('are you there', { token: first.record.sessionId! });
    expect(second.result).toBe('error');
    expect(second.events.at(-1)).toMatchObject({ type: 'error', recoverable: true, message: expect.stringMatching(/正在等一个确认[\s\S]*Do you want to proceed/) });
    expect(readState()?.status).toBe('waiting');
    expect(approvals()).toBe('');
    expect(readFileSync(transcriptOf(first.record.sessionId!), 'utf8')).not.toContain('are you there');
  }, 30_000);

  it('keeps a pasted prompt in one piece when claude has turned bracketed paste off', async () => {
    const first = await turn('NOBRACKETS now');
    const target = '=wb-k1:';
    // tmux before 3.7 cannot tell; there the fake has had the time of the turn's end to do it.
    for (let tries = 0; tries < 100 && (await tmux.bracketedPaste(target)) === true; tries++) await new Promise((done) => setTimeout(done, 50));
    expect(await tmux.bracketedPaste(target)).not.toBe(true);
    await tmux.paste(target, 'one\ntwo; three\n\nfour');
    await tmux.sendKeys(target, 'Enter');
    await waitFor(() => readFileSync(transcriptOf(first.record.sessionId!), 'utf8').includes('echo: one'));
    const prompts = readFileSync(transcriptOf(first.record.sessionId!), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { type: string; message?: { content?: unknown } })
      .filter((entry) => entry.type === 'user')
      .map((entry) => entry.message?.content);
    expect(prompts).toEqual(['NOBRACKETS now', 'one\ntwo; three\n\nfour']);
  }, 30_000);

  it('submits a prompt that ends with a backslash', async () => {
    const { result, events } = await turn('path is C:\\');
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: path is C:\\ ']);
  }, 30_000);

  it('follows a turn through a permission prompt answered elsewhere', async () => {
    const { result, events } = await turn('ASK 1500 delete it');
    expect(result).toBe('done');
    expect(events.filter((event) => event.type === 'tool_use' || event.type === 'tool_result').map((event) => event.type)).toEqual(['tool_use', 'tool_result']);
    expect(texts(events)).toEqual(['echo: ASK 1500 delete it']);
    expect(approvals()).toBe('hook\n');
  }, 30_000);

  it('closes a panel its slash command opened, and shows what was on it', async () => {
    const { result, events, state } = await turn('/panel');
    expect(result).toBe('done');
    expect(texts(events).join('')).toMatch(/已经关掉[\s\S]*Status panel/);
    await waitFor(() => readClaudeProcessState(state.pid)?.status === 'idle');
    expect(approvals()).toBe('');
  }, 30_000);

  it('does not submit a slash command claude would complete to another one, and leaves the input box empty', async () => {
    const first = await turn('before');
    // The fake lists /clear first for /adop, as claude lists whatever it finds closest.
    const typo = await turn('/adop', { token: first.record.sessionId! });
    expect(typo.result).toBe('error');
    const error = typo.events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ recoverable: false });
    expect(error && 'message' in error ? error.message : '').toMatch(/claude 没有 \/adop 这条命令, 没有发出.*最前面的 \/clear/);
    expect(typo.record.dirty ?? false).toBe(false);
    // /clear did not run: the session is the one it was, and the next prompt goes in alone.
    expect(readClaudeProcessState(typo.state.pid)?.sessionId).toBe(first.record.sessionId);
    const after = await turn('after the typo', { token: first.record.sessionId! });
    expect(texts(after.events)).toEqual(['echo: after the typo']);
    expect(launches()).toHaveLength(1);
  }, 30_000);

  it('does not submit a slash command claude has none like', async () => {
    const { result, events } = await turn('/zzqq');
    expect(result).toBe('error');
    expect(events.find((event) => event.type === 'error')).toMatchObject({ message: 'claude 没有 /zzqq 这条命令, 没有发出' });
  }, 30_000);

  it('shows what a command claude runs itself printed', async () => {
    const { result, events } = await turn('/reload-plugins');
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['Reloaded: 0 plugins']);
  }, 30_000);

  it('reports the answer claude gives on its screen to an unknown command with arguments', async () => {
    const started = Date.now();
    const { result, events } = await turn('/nosuch with arguments');
    expect(result).toBe('error');
    expect(events.find((event) => event.type === 'error')).toMatchObject({ message: 'claude 没有这条命令, 它在终端里的答复: Unknown command: /nosuch', recoverable: false });
    // Not the 20s it waits for a prompt claude never takes.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('stops waiting for a prompt typed ahead that claude never takes', async () => {
    const { result, events, record } = await turn('SLOW first', {
      // Announced to the turn, never typed.
      beforeWait: () => void setTimeout(() => appendAhead(dir, 'k1', 'lost on the way'), 500),
    });
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: SLOW first', expect.stringContaining('中途发来的 1 条消息')]);
    expect(record.dirty).toBe(true);
  }, 40_000);

  it('leaves a background task report after the turn to whoever follows the transcript next', async () => {
    const { result, events, record } = await turn('NOTIFY start');
    expect(result).toBe('done');
    expect(texts(events)).toEqual(['echo: NOTIFY start']);
    const end = record.turn!.transcriptEnd!;
    const rest = readFileSync(end.path).subarray(end.offset).toString('utf8');
    expect(rest.startsWith('{')).toBe(true);
    expect(JSON.parse(rest.split('\n')[0]!)).toMatchObject({ type: 'user', message: { content: expect.stringContaining('<task-notification>') } });
  }, 30_000);

  it('types nothing when the turn is stopped before the prompt goes out', async () => {
    const first = await turn('hi');
    const second = await turn('never typed', { token: first.record.sessionId!, stopAfterMs: 0 });
    expect(second.result).toBe('stopped');
    await new Promise((done) => setTimeout(done, 500));
    expect(readFileSync(transcriptOf(first.record.sessionId!), 'utf8')).not.toContain('never typed');
    expect(readClaudeProcessState(first.state.pid)?.status).toBe('idle');
  }, 30_000);

  it('keeps the launch script private and removes it when claude cannot be started', async () => {
    const script = join(dir, 'k9.launch.sh');
    mkdirSync(dir, { recursive: true });
    writeFileSync(script, 'old', { mode: 0o644 });
    writeLaunchScript(script, ['claude'], { TOKEN: 'secret' });
    expect(statSync(script).mode & 0o777).toBe(0o600);
    rmSync(script);

    const gone = join(root, 'no-such-dir');
    await expect(ensureResidentSession({ tmux, dir, key: 'k9', name: 'wb-k9', cwd: gone, command: [process.execPath, FAKE], env: env({ TOKEN: 'secret' }) })).rejects.toThrow(/cwd does not exist/);
    expect(existsSync(script)).toBe(false);
  }, 30_000);

  it('pastes control characters as nothing', async () => {
    const esc = String.fromCharCode(27);
    const { events } = await turn(`a${esc}[201~b`);
    expect(texts(events)).toEqual(['echo: a[201~b']);
  }, 30_000);
});
