import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../packages/core/src/agent/types.js';
import { nodeEntryCommand } from '../../packages/core/src/agent/acp-bridge-main.js';
import {
  codexAnswersOf,
  codexPolicyFor,
  startCodexAppServerBridge,
  unwrapShellCommand,
  CODEX_APPROVAL_GATE_STATUS,
  type CodexAppServerBridgeOptions,
} from '../../packages/core/src/agent/codex-app-server-bridge.js';
import {
  approvalHookAsk,
  codexAppServerBridgeArgs,
  codexAppServerMainPath,
  parseCodexAppServerArgs,
} from '../../packages/core/src/agent/codex-app-server-main.js';

const FIXTURE = resolve('tests/fixtures/codex-app-server-fake.ts');
/** `node --import tsx tests/fixtures/codex-app-server-fake.ts` */
const fakeServer = nodeEntryCommand(FIXTURE);

let dir = '';
let logPath = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-codex-as-')));
  logPath = join(dir, 'server.log');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Received = { method: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

function received(): Received[] {
  return existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Received) : [];
}

const methods = () => received().map((entry) => entry.method);

async function runBridge(scenario: Record<string, unknown>, options: Partial<CodexAppServerBridgeOptions> = {}): Promise<{ code: number; events: AgentEvent[] }> {
  const events: AgentEvent[] = [];
  const run = startCodexAppServerBridge({
    command: fakeServer.command,
    args: fakeServer.args,
    cwd: dir,
    prompt: 'hello',
    env: { ...process.env, FAKE_CODEX: JSON.stringify(scenario), FAKE_CODEX_LOG: logPath },
    emit: (event) => events.push(event),
    ...options,
  });
  return { code: await run.done, events };
}

const commandItem = (id: string, command: string, extra: Record<string, unknown> = {}) => ({
  type: 'commandExecution', id, command, cwd: '/w', processId: null, source: 'agent', status: 'inProgress',
  commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, ...extra,
});

// The recorded shape of a turn that runs one command and answers (codex-cli 0.142.5).
const TURN_WITH_COMMAND = [
  { notify: 'item/started', params: { item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hello', text_elements: [] }] } } },
  { notify: 'item/reasoning/summaryTextDelta', params: { itemId: 'r1', delta: 'Looking at files', summaryIndex: 0 } },
  { notify: 'item/started', params: { item: commandItem('call_ls', "/bin/zsh -lc 'ls -a'") } },
  { notify: 'item/completed', params: { item: commandItem('call_ls', "/bin/zsh -lc 'ls -a'", { status: 'completed', aggregatedOutput: 'a.txt\n', exitCode: 0 }) } },
  { notify: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 10, outputTokens: 5 }, last: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 }, modelContextWindow: 258400 } } },
  { notify: 'item/started', params: { item: { type: 'agentMessage', id: 'msg_1', text: '', phase: null, memoryCitation: null } } },
  { notify: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'There is ' } },
  { notify: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: 'a.txt' } },
  { notify: 'item/completed', params: { item: { type: 'agentMessage', id: 'msg_1', text: 'There is a.txt', phase: null, memoryCitation: null } } },
  { notify: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 30, outputTokens: 12 }, last: { totalTokens: 27, inputTokens: 20, cachedInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 0 }, modelContextWindow: 258400 } } },
];

describe('codex app-server bridge', () => {
  it('starts a thread, streams the turn and ends with the thread id as token', async () => {
    const { code, events } = await runBridge({ steps: TURN_WITH_COMMAND, replayUsage: true }, {
      consentLevel: 'auto', model: 'gpt-5.4', effort: 'high', images: ['/tmp/shot.png'],
    });
    expect(code).toBe(0);
    expect(events).toEqual([
      { type: 'system', continuationToken: 'thr-new', cwd: dir, model: 'gpt-fake' },
      { type: 'thinking', delta: 'Looking at files' },
      { type: 'tool_use', id: 'call_ls', name: 'shell', input: { command: 'ls -a' } },
      { type: 'tool_result', id: 'call_ls', output: 'a.txt\n', isError: false },
      { type: 'text', delta: 'There is ' },
      { type: 'text', delta: 'a.txt' },
      // Summed over this turn's requests; the replayed usage of the earlier turn is left out.
      { type: 'usage', inputTokens: 30, outputTokens: 12 },
      { type: 'done', continuationToken: 'thr-new' },
    ]);
    const log = received();
    expect(log.map((entry) => entry.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
    expect(log[0]!.params).toMatchObject({ clientInfo: { name: 'weaverbird' }, capabilities: { experimentalApi: true } });
    expect(log[2]!.params).toEqual({ cwd: dir, approvalPolicy: 'never', sandbox: 'danger-full-access', model: 'gpt-5.4' });
    expect(log[3]!.params).toEqual({
      threadId: 'thr-new',
      input: [{ type: 'text', text: 'hello', text_elements: [] }, { type: 'localImage', path: '/tmp/shot.png' }],
      model: 'gpt-5.4',
      effort: 'high',
    });
  });

  it('resumes the thread of the continuation token', async () => {
    const { events } = await runBridge({}, { continuationToken: 'thr-old', consentLevel: 'plan-only' });
    expect(events[0]).toEqual({ type: 'system', continuationToken: 'thr-old', cwd: dir, model: 'gpt-fake' });
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'thr-old' });
    expect(methods()).toEqual(['initialize', 'initialized', 'thread/resume', 'turn/start']);
    expect(received()[2]!.params).toEqual({ cwd: dir, approvalPolicy: 'never', sandbox: 'read-only', threadId: 'thr-old', excludeTurns: true });
  });

  it('starts a new thread when the old one cannot be resumed', async () => {
    const { events } = await runBridge({}, { continuationToken: 'gone' });
    expect(events).toContainEqual({ type: 'thinking', delta: '(上次的会话接不上了, 这一轮从新会话开始)\n' });
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'thr-new' });
    expect(methods()).toEqual(['initialize', 'initialized', 'thread/resume', 'thread/start', 'turn/start']);
  });

  it('runs the configured hooks without hook trust only when there is an approval hook', async () => {
    await runBridge({}, { approve: async () => true });
    expect(received()[2]!.params).toEqual({ cwd: dir, config: { bypass_hook_trust: true } });
  });

  it('asks the approval hook about commands, and accepts or declines', async () => {
    const steps = [
      { notify: 'item/started', params: { item: commandItem('c1', "/bin/zsh -lc 'git push origin main'") } },
      { request: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: "/bin/zsh -lc 'git push origin main'", cwd: '/repo', reason: 'needs network' } },
    ];
    const asked: unknown[] = [];
    const deny = await runBridge({ steps }, { consentLevel: 'normal', approve: async ({ signal, ...request }) => { expect(signal).toBeInstanceOf(AbortSignal); asked.push(request); return false; } });
    expect(asked).toEqual([{ toolName: 'Bash', toolInput: { command: 'git push origin main' }, cwd: '/repo' }]);
    expect(received().find((entry) => entry.method === 'response:item/commandExecution/requestApproval')?.result).toEqual({ decision: 'decline' });
    expect(deny.events).toContainEqual({ type: 'tool_use', id: 'c1', name: 'shell', input: { command: 'git push origin main' } });

    rmSync(logPath);
    await runBridge({ steps }, { consentLevel: 'normal', approve: async () => true });
    expect(received().find((entry) => entry.method === 'response:item/commandExecution/requestApproval')?.result).toEqual({ decision: 'accept' });
  });

  it('accepts without asking again when the PreToolUse approval gate already let the call through', async () => {
    const gateRun = (status: string) => ({ id: 'pre-tool-use:3:/<session-flags>/config.toml:c1', eventName: 'preToolUse', source: 'sessionFlags', statusMessage: CODEX_APPROVAL_GATE_STATUS, status });
    const steps = [
      { notify: 'hook/started', params: { run: gateRun('running') } },
      { notify: 'hook/completed', params: { run: gateRun('completed') } },
      { request: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: 'touch x' } },
    ];
    let asked = 0;
    await runBridge({ steps }, { consentLevel: 'normal', approve: async () => { asked++; return false; } });
    expect(asked).toBe(0);
    expect(received().find((entry) => entry.method === 'response:item/commandExecution/requestApproval')?.result).toEqual({ decision: 'accept' });
  });

  it('declines approval requests in plan-only and when there is no hook to ask', async () => {
    const steps = [{ request: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: 'touch x' } }];
    await runBridge({ steps }, { consentLevel: 'plan-only', approve: async () => true });
    expect(received().find((entry) => entry.method.startsWith('response:'))?.result).toEqual({ decision: 'decline' });
    rmSync(logPath);
    await runBridge({ steps }, { consentLevel: 'normal' });
    expect(received().find((entry) => entry.method.startsWith('response:'))?.result).toEqual({ decision: 'decline' });
  });

  it('asks about each file of a file change, by the paths from item/started', async () => {
    const change = { type: 'fileChange', id: 'p1', status: 'inProgress', changes: [{ path: '/w/.env', kind: { type: 'update', move_path: null }, diff: '' }, { path: '/w/new.ts', kind: { type: 'add' }, diff: '' }] };
    const steps = [
      { notify: 'item/started', params: { item: change } },
      { request: 'item/fileChange/requestApproval', params: { itemId: 'p1', reason: 'outside the workspace' } },
      { notify: 'item/completed', params: { item: { ...change, status: 'declined' } } },
    ];
    const asked: unknown[] = [];
    const { events } = await runBridge({ steps }, { consentLevel: 'normal', approve: async ({ signal: _signal, ...request }) => { asked.push(request); return request.toolName !== 'Edit'; } });
    // The first file is refused, so the second is not asked about.
    expect(asked).toEqual([{ toolName: 'Edit', toolInput: { file_path: '/w/.env' }, cwd: dir }]);
    expect(received().find((entry) => entry.method === 'response:item/fileChange/requestApproval')?.result).toEqual({ decision: 'decline' });
    expect(events).toContainEqual({ type: 'tool_use', id: 'p1', name: 'apply_patch', input: { path: '/w/.env, /w/new.ts', changes: [{ path: '/w/.env', kind: 'update' }, { path: '/w/new.ts', kind: 'add' }] } });
    expect(events).toContainEqual({ type: 'tool_result', id: 'p1', output: 'update /w/.env\nadd /w/new.ts', isError: true });
  });

  it('puts request_user_input questions to the user and maps the answers back to question ids', async () => {
    const questions = [
      { id: 'color', header: 'Color', question: 'Which color?', isOther: true, isSecret: false, options: [{ label: 'Red (Recommended)', description: 'warm' }, { label: 'Blue', description: 'cool' }] },
      { id: 'name', header: 'Name', question: 'What name?', isOther: true, isSecret: false, options: null },
    ];
    const steps = [{ request: 'item/tool/requestUserInput', params: { itemId: 'call_ask', questions, autoResolutionMs: null } }];
    const asked: unknown[] = [];
    const { events } = await runBridge({ steps }, {
      ask: async ({ signal: _signal, ...request }) => { asked.push(request); return { 'Which color?': 'Blue', 'What name?': 'weaver, bird' }; },
    });
    expect(asked).toEqual([{
      cwd: dir,
      questions: [
        { question: 'Which color?', header: 'Color', options: [{ label: 'Red (Recommended)', description: 'warm' }, { label: 'Blue', description: 'cool' }], multiSelect: false },
        { question: 'What name?', header: 'Name', options: [], multiSelect: false },
      ],
    }]);
    expect(received().find((entry) => entry.method === 'response:item/tool/requestUserInput')?.result).toEqual({
      answers: { color: { answers: ['Blue'] }, name: { answers: ['weaver, bird'] } },
    });
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'call_ask', name: 'AskUserQuestion' }));
    expect(events).toContainEqual({ type: 'tool_result', id: 'call_ask', output: 'Which color? → Blue\nWhat name? → weaver, bird', isError: false });

    rmSync(logPath);
    const unanswered = await runBridge({ steps }, { ask: async () => null });
    expect(received().find((entry) => entry.method === 'response:item/tool/requestUserInput')?.result).toEqual({ answers: {} });
    expect(unanswered.events).toContainEqual({ type: 'tool_result', id: 'call_ask', output: '没有收到回答', isError: true });
  });

  it('answers server requests it does not offer with method-not-found, and declines elicitations', async () => {
    await runBridge({ steps: [{ request: 'item/tool/call', params: { tool: 'x' } }, { request: 'mcpServer/elicitation/request', params: {} }] });
    expect(received().find((entry) => entry.method === 'response:item/tool/call')?.error).toMatchObject({ code: -32601 });
    expect(received().find((entry) => entry.method === 'response:mcpServer/elicitation/request')?.result).toEqual({ action: 'decline', content: null });
  });

  it('reports a failed turn as an error with a code from codexErrorInfo', async () => {
    const { code, events } = await runBridge({ status: 'failed', error: { message: 'Quota exceeded', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null } });
    expect(code).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'error', message: 'Quota exceeded', code: 'rate_limit', recoverable: true });
  });

  it('reports an app-server that dies mid-turn with the last line of its stderr', async () => {
    const { code, events } = await runBridge({ crash: true });
    expect(code).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'crashed', message: expect.stringMatching(/: Error: fake app-server fell over$/) });
  });

  it('interrupts the turn on cancel, without a terminal event', async () => {
    const events: AgentEvent[] = [];
    const run = startCodexAppServerBridge({
      command: fakeServer.command,
      args: fakeServer.args,
      cwd: dir,
      prompt: 'wait',
      env: { ...process.env, FAKE_CODEX: JSON.stringify({ hang: true, steps: [{ notify: 'item/started', params: { item: commandItem('c1', 'sleep 30') } }] }), FAKE_CODEX_LOG: logPath },
      emit: (event) => {
        events.push(event);
        if (event.type === 'tool_use') run.cancel();
      },
    });
    expect(await run.done).toBe(130);
    expect(received().find((entry) => entry.method === 'turn/interrupt')?.params).toEqual({ threadId: 'thr-new', turnId: 'turn-1' });
    expect(events.some((event) => event.type === 'done' || event.type === 'error')).toBe(false);
  });
});

describe('codex app-server bridge helpers', () => {
  it('maps consent levels to sandbox and approval policy', () => {
    expect(codexPolicyFor('plan-only')).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(codexPolicyFor('normal')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(codexPolicyFor('relaxed')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(codexPolicyFor('auto')).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(codexPolicyFor(undefined)).toEqual({});
  });

  it('unwraps the login shell codex puts around commands', () => {
    expect(unwrapShellCommand("/bin/zsh -lc 'git push origin main'")).toBe('git push origin main');
    expect(unwrapShellCommand("bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(unwrapShellCommand('ls -la')).toBe('ls -la');
  });

  it('keeps answers whole and drops unanswered questions', () => {
    expect(codexAnswersOf([{ id: 'a', question: 'A?' }, { id: 'b', question: 'B?' }], { 'A?': 'x, y', 'B?': ' ' })).toEqual({ answers: { a: { answers: ['x, y'] } } });
    expect(codexAnswersOf([{ id: 'a', question: 'A?' }], null)).toEqual({ answers: {} });
  });
});

describe('codex-app-server-main', () => {
  it('parses flags before -- and the codex command after it, and builds them back', () => {
    const argv = ['--token', 't1', '--consent', 'normal', '--model', 'gpt-5.4', '--effort', 'low', '--image', '/a.png', '--image', '/b.png', '--approval-hook', '/h.sh', '--', 'codex', 'app-server', '-c', 'x=1'];
    const parsed = parseCodexAppServerArgs(argv);
    expect(parsed).toEqual({ command: 'codex', args: ['app-server', '-c', 'x=1'], token: 't1', consent: 'normal', model: 'gpt-5.4', effort: 'low', images: ['/a.png', '/b.png'], approvalHook: '/h.sh' });
    expect(codexAppServerBridgeArgs({ ...parsed, codex: [parsed.command, ...parsed.args] })).toEqual(argv);
    expect(() => parseCodexAppServerArgs(['codex'])).toThrow('usage');
    expect(() => parseCodexAppServerArgs(['--bogus', 'x', '--', 'codex'])).toThrow('unknown flag --bogus');
  });

  it('runs as a process: prompt on stdin, events on stdout', async () => {
    const node = nodeEntryCommand(codexAppServerMainPath());
    const child = spawn(node.command, [...node.args, '--', fakeServer.command, ...fakeServer.args], {
      cwd: dir,
      env: { ...process.env, FAKE_CODEX: JSON.stringify({ steps: [{ notify: 'item/agentMessage/delta', params: { itemId: 'm', delta: 'hi' } }] }), FAKE_CODEX_LOG: logPath },
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stdin.end('from stdin\n');
    const code = await new Promise<number | null>((done) => child.once('close', done));
    expect(code).toBe(0);
    const events = stdout.trim().split('\n').map((line) => JSON.parse(line) as AgentEvent);
    expect(events).toContainEqual({ type: 'text', delta: 'hi' });
    expect(events.at(-1)).toEqual({ type: 'done', continuationToken: 'thr-new' });
    expect((received().find((entry) => entry.method === 'turn/start')?.params?.['input'] as Array<{ text?: string }>)[0]!.text).toBe('from stdin');
  });

  it('on SIGTERM interrupts the turn and exits within the runner grace period', async () => {
    const node = nodeEntryCommand(codexAppServerMainPath());
    const child = spawn(node.command, [...node.args, '--', fakeServer.command, ...fakeServer.args], {
      cwd: dir,
      env: { ...process.env, FAKE_CODEX: JSON.stringify({ hang: true, steps: [{ notify: 'item/started', params: { item: commandItem('c1', 'sleep 30') } }] }), FAKE_CODEX_LOG: logPath },
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stdin.end('wait\n');
    const closed = new Promise<number | null>((done) => child.once('close', done));
    const deadline = Date.now() + 20_000;
    while (!stdout.includes('tool_use') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const killedAt = Date.now();
    child.kill('SIGTERM');
    const code = await closed;
    expect(Date.now() - killedAt).toBeLessThan(500);
    expect([130, 143]).toContain(code);
    expect(methods()).toContain('turn/interrupt');
    expect(stdout).not.toMatch(/"type":"(done|error)"/);
  });

  it('hands questions to the approval hook as AskUserQuestion and reads the answers it returns', async () => {
    const hook = join(dir, 'ask-hook.sh');
    writeFileSync(hook, `#!/bin/sh\ncat > "${dir}/payload.json"\necho '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"questions":[],"answers":{"Which color?":"Blue"}}}}'\n`);
    chmodSync(hook, 0o755);
    const questions = [{ question: 'Which color?', options: [{ label: 'Blue' }], multiSelect: false as const }];
    await expect(approvalHookAsk(hook)({ questions, cwd: dir })).resolves.toEqual({ 'Which color?': 'Blue' });
    expect(JSON.parse(readFileSync(join(dir, 'payload.json'), 'utf8'))).toEqual({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'AskUserQuestion', tool_input: { questions } });

    const deny = join(dir, 'deny-hook.sh');
    writeFileSync(deny, `#!/bin/sh\ncat > /dev/null\necho '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"expired"}}'\n`);
    chmodSync(deny, 0o755);
    await expect(approvalHookAsk(deny)({ questions, cwd: dir })).resolves.toBeNull();
    await expect(approvalHookAsk(join(dir, 'missing.sh'))({ questions, cwd: dir })).resolves.toBeNull();
  });
});
