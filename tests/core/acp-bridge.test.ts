import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../packages/core/src/agent/types.js';
import { startAcpBridge, type AcpBridgeOptions } from '../../packages/core/src/agent/acp-bridge.js';
import { acpBridgeMainPath, nodeEntryCommand, parseAcpBridgeArgs, approvalHookCheck } from '../../packages/core/src/agent/acp-bridge-main.js';
import { AcpAgent, parseAcpAgents } from '../../packages/core/src/agent/acp-agent.js';

const FIXTURE = resolve('tests/fixtures/acp-fake-agent.ts');
/** `node --import tsx tests/fixtures/acp-fake-agent.ts` */
const fakeAgent = nodeEntryCommand(FIXTURE);

let dir = '';
let logPath = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-acp-')));
  logPath = join(dir, 'agent.log');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function received(): Array<{ method: string; params: Record<string, unknown> }> {
  return existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
}

async function runBridge(scenario: Record<string, unknown>, options: Partial<AcpBridgeOptions> = {}): Promise<{ code: number; events: AgentEvent[] }> {
  const events: AgentEvent[] = [];
  const run = startAcpBridge({
    command: fakeAgent.command,
    args: fakeAgent.args,
    cwd: dir,
    prompt: 'hello',
    env: { ...process.env, FAKE_ACP: JSON.stringify(scenario), FAKE_ACP_LOG: logPath },
    emit: (event) => events.push(event),
    ...options,
  });
  return { code: await run.done, events };
}

describe('ACP bridge against an SDK agent', () => {
  it('runs a prompt turn and maps the session updates', async () => {
    const { code, events } = await runBridge({});
    expect(code).toBe(0);
    expect(events).toEqual([
      { type: 'system', continuationToken: 'sess-1', cwd: dir },
      { type: 'thinking', delta: 'thinking it over' },
      { type: 'tool_use', id: 't1', name: 'Read notes.md', input: { path: 'notes.md' } },
      { type: 'tool_result', id: 't1', output: 'notes body', isError: false },
      { type: 'text', delta: 'echo: hello' },
      { type: 'usage', costUsd: 0.0123 },
      { type: 'done', continuationToken: 'sess-1' },
    ]);
    const init = received().find((entry) => entry.method === 'initialize')!;
    expect(init.params).toMatchObject({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    expect(received().find((entry) => entry.method === 'session/new')?.params).toEqual({ cwd: dir, mcpServers: [] });
  });

  it('loads the previous session without replaying its history', async () => {
    const { events } = await runBridge({ loadSession: true }, { continuationToken: 'sess-old' });
    expect(events[0]).toEqual({ type: 'system', continuationToken: 'sess-old', cwd: dir });
    expect(JSON.stringify(events)).not.toContain('old answer');
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'sess-old' });
    expect(received().map((entry) => entry.method)).toEqual(['initialize', 'session/load', 'session/prompt']);
  });

  it('prefers session/resume when the agent offers it', async () => {
    await runBridge({ loadSession: true, resume: true }, { continuationToken: 'sess-old' });
    expect(received().map((entry) => entry.method)).toEqual(['initialize', 'session/resume', 'session/prompt']);
  });

  it('starts a new session when the old one cannot be loaded or loading is not offered', async () => {
    const gone = await runBridge({ loadSession: true }, { continuationToken: 'gone' });
    expect(gone.events).toContainEqual({ type: 'thinking', delta: '(上次的会话接不上了, 这一轮从新会话开始)\n' });
    expect(gone.events.at(-1)).toEqual({ type: 'done', continuationToken: 'sess-1' });
    rmSync(logPath);
    await runBridge({}, { continuationToken: 'sess-old' });
    expect(received().map((entry) => entry.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
  });

  it('switches to the agent\'s plan mode and rejects writes in plan-only', async () => {
    const { events } = await runBridge(
      { modes: true, permission: { kind: 'edit', title: 'Edit a.ts', locations: [{ path: '/tmp/a.ts' }] } },
      { consentLevel: 'plan-only', approve: async () => true },
    );
    expect(received().find((entry) => entry.method === 'session/set_mode')?.params).toEqual({ sessionId: 'sess-1', modeId: 'plan' });
    expect(events).toContainEqual({ type: 'text', delta: 'permission: no\n' });
    expect(events).toContainEqual({ type: 'tool_result', id: 't2', output: '{"outcome":"no"}', isError: true });
  });

  it('switches an agent that starts in its own auto mode to its ask mode when there is an approval check', async () => {
    await runBridge({ modes: true, startMode: 'auto' }, { consentLevel: 'auto', approve: async () => true });
    expect(received().find((entry) => entry.method === 'session/set_mode')?.params).toEqual({ sessionId: 'sess-1', modeId: 'default' });
    rmSync(logPath);
    // Without an approval check there is nothing to ask, so the agent keeps its mode.
    await runBridge({ modes: true, startMode: 'auto' }, { consentLevel: 'auto' });
    expect(received().map((entry) => entry.method)).not.toContain('session/set_mode');
  });

  it('shows the plan when the agent asks to leave plan mode, and ends the turn normally', async () => {
    const { code, events } = await runBridge(
      { modes: true, stopReason: 'cancelled', permission: { kind: 'switch_mode', title: 'Approve Plan', content: '# Plan\n1. write a.ts' } },
      { consentLevel: 'plan-only' },
    );
    expect(events).toContainEqual({ type: 'text', delta: '# Plan\n1. write a.ts\n' });
    expect(events).toContainEqual({ type: 'text', delta: 'permission: no\n' });
    expect(code).toBe(0);
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'sess-1' });
  });

  it('allows reads in plan-only', async () => {
    const { events } = await runBridge({ permission: { kind: 'read', title: 'Read x' } }, { consentLevel: 'plan-only' });
    expect(events).toContainEqual({ type: 'text', delta: 'permission: yes\n' });
  });

  it('asks the approval check about commands and file changes', async () => {
    const asked: unknown[] = [];
    const deny = await runBridge(
      { permission: { kind: 'execute', title: '`git push origin main`', rawInput: { command: 'git push origin main' } } },
      { consentLevel: 'auto', approve: async ({ signal, ...request }) => { expect(signal).toBeInstanceOf(AbortSignal); asked.push(request); return false; } },
    );
    expect(asked).toEqual([{ toolName: 'Bash', toolInput: { command: 'git push origin main' }, cwd: dir }]);
    expect(deny.events).toContainEqual({ type: 'text', delta: 'permission: no\n' });

    asked.length = 0;
    const allow = await runBridge(
      { permission: { kind: 'edit', title: 'Write .env', locations: [{ path: `${dir}/.env` }] } },
      { consentLevel: 'auto', approve: async ({ signal: _signal, ...request }) => { asked.push(request); return true; } },
    );
    expect(asked).toEqual([{ toolName: 'Write', toolInput: { file_path: `${dir}/.env` }, cwd: dir }]);
    expect(allow.events).toContainEqual({ type: 'text', delta: 'permission: yes\n' });
    // The edit was announced without input; it shows up on the card when permission is asked.
    expect(allow.events).toContainEqual({ type: 'tool_use', id: 't2', name: 'Write .env', input: {} });
  });

  it('reports a stop reason other than end_turn as an error', async () => {
    const { code, events } = await runBridge({ stopReason: 'max_tokens' });
    expect(code).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'error', message: 'agent 的回答超出了 token 上限, 这一轮停了', recoverable: true });
  });

  it('says when the agent needs a login, without its unrelated stderr', async () => {
    const { code, events } = await runBridge({ authRequired: true });
    expect(code).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('agent 要求先登录') });
    expect(JSON.stringify(events.at(-1))).not.toContain('idle-compaction');
  });

  it('reports an agent command that does not exist', async () => {
    const events: AgentEvent[] = [];
    const run = startAcpBridge({ command: join(dir, 'no-such-agent'), args: [], cwd: dir, prompt: 'x', emit: (event) => events.push(event) });
    expect(await run.done).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('ENOENT') });
  });

  it('puts the last line of a crashing agent\'s stderr into the error', async () => {
    const agent = join(dir, 'broken-agent.sh');
    writeFileSync(agent, '#!/bin/sh\necho "starting" >&2\necho "Error: error loading config: bad model" >&2\nexit 1\n');
    chmodSync(agent, 0o755);
    const events: AgentEvent[] = [];
    const run = startAcpBridge({ command: agent, args: [], cwd: dir, prompt: 'x', emit: (event) => events.push(event) });
    expect(await run.done).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'crashed', message: expect.stringMatching(/: Error: error loading config: bad model$/) });
  });

  it('cancels the turn without a terminal event', async () => {
    const events: AgentEvent[] = [];
    const run = startAcpBridge({
      command: fakeAgent.command,
      args: fakeAgent.args,
      cwd: dir,
      prompt: 'wait',
      env: { ...process.env, FAKE_ACP: JSON.stringify({ hang: true }), FAKE_ACP_LOG: logPath },
      emit: (event) => {
        events.push(event);
        if (event.type === 'tool_result') run.cancel();
      },
    });
    expect(await run.done).toBe(130);
    expect(received().find((entry) => entry.method === 'session/cancel')?.params).toEqual({ sessionId: 'sess-1' });
    expect(events.some((event) => event.type === 'done' || event.type === 'error')).toBe(false);
  });
});

describe('acp-bridge-main', () => {
  it('parses flags before -- and the agent command after it', () => {
    expect(parseAcpBridgeArgs(['--token', 's1', '--consent', 'plan-only', '--approval-hook', '/h.sh', '--', 'gemini', '--acp']))
      .toEqual({ command: 'gemini', args: ['--acp'], token: 's1', consent: 'plan-only', approvalHook: '/h.sh' });
    expect(() => parseAcpBridgeArgs(['gemini'])).toThrow('usage');
    expect(() => parseAcpBridgeArgs(['--bogus', 'x', '--', 'gemini'])).toThrow('unknown flag --bogus');
  });

  it('runs as a process: prompt on stdin, events on stdout', async () => {
    const node = nodeEntryCommand(acpBridgeMainPath());
    const child = spawn(node.command, [...node.args, '--', fakeAgent.command, ...fakeAgent.args], {
      cwd: dir,
      env: { ...process.env, FAKE_ACP: '{}', FAKE_ACP_LOG: logPath },
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stdin.end('from stdin\n');
    const code = await new Promise<number | null>((done) => child.once('close', done));
    expect(code).toBe(0);
    const events = stdout.trim().split('\n').map((line) => JSON.parse(line) as AgentEvent);
    expect(events).toContainEqual({ type: 'text', delta: 'echo: from stdin' });
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'sess-1' });
  });

  it('turns the approval hook\'s answer into allow or reject', async () => {
    const hook = join(dir, 'hook.sh');
    writeFileSync(hook, `#!/bin/sh\ncat > "${dir}/payload.json"\nif grep -q push "${dir}/payload.json"; then echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}'; fi\n`);
    chmodSync(hook, 0o755);
    const check = approvalHookCheck(hook);
    await expect(check({ toolName: 'Bash', toolInput: { command: 'git push origin main' }, cwd: dir })).resolves.toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'payload.json'), 'utf8'))).toEqual({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
    await expect(check({ toolName: 'Bash', toolInput: { command: 'ls' }, cwd: dir })).resolves.toBe(true);
    await expect(approvalHookCheck(join(dir, 'missing.sh'))({ toolName: 'Bash', toolInput: {}, cwd: dir })).resolves.toBe(false);
  });

  it('kills a hook still waiting when the turn is cancelled', async () => {
    const hook = join(dir, 'slow-hook.sh');
    writeFileSync(hook, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(hook, 0o755);
    const controller = new AbortController();
    const started = Date.now();
    const answer = approvalHookCheck(hook)({ toolName: 'Bash', toolInput: { command: 'ls' }, cwd: dir, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await expect(answer).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('AcpAgent', () => {
  it('parses WB_ACP_AGENTS', () => {
    expect(parseAcpAgents(' gemini=gemini --acp ; open-code=opencode acp ')).toEqual([
      { id: 'gemini', command: 'gemini', args: ['--acp'] },
      { id: 'open-code', command: 'opencode', args: ['acp'] },
    ]);
    expect(parseAcpAgents(undefined)).toEqual([]);
    expect(() => parseAcpAgents('gemini')).toThrow('id=command');
    expect(() => parseAcpAgents('Gemini=gemini')).toThrow('lowercase');
    expect(() => parseAcpAgents('codex=codex-acp')).toThrow('built-in');
    expect(() => parseAcpAgents('a=x; a=y')).toThrow('listed twice');
  });

  it('runs a turn through the bridge (pipe path) and resumes with the token', async () => {
    const agent = new AcpAgent({ id: 'fake', command: fakeAgent.command, args: fakeAgent.args });
    expect(agent.displayName).toBe('Fake');
    await expect(agent.isAvailable()).resolves.toBe(true);
    process.env['FAKE_ACP'] = JSON.stringify({ loadSession: true });
    process.env['FAKE_ACP_LOG'] = logPath;
    try {
      const events: AgentEvent[] = [];
      for await (const event of agent.run({ prompt: 'hi', cwd: dir, continuationToken: 'sess-9' }).events) events.push(event);
      expect(events).toContainEqual({ type: 'text', delta: 'echo: hi' });
      expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'sess-9' });
      expect(received().map((entry) => entry.method)).toEqual(['initialize', 'session/load', 'session/prompt']);
    } finally {
      delete process.env['FAKE_ACP'];
      delete process.env['FAKE_ACP_LOG'];
    }
  });
});
