import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../packages/core/src/agent/types.js';
import { CODEX_APPROVAL_GATE_STATUS, startCodexAppServerBridge, type CodexAppServerBridgeOptions } from '../../packages/core/src/agent/codex-app-server-bridge.js';
import { commandExists } from '../../apps/wb-bot/src/agent-registry.js';

// Runs the real `codex app-server` against a local stand-in for the OpenAI Responses API, so no
// account or network is needed: the stand-in answers with a text, a shell call or a
// request_user_input call depending on the prompt. Opt in with WB_E2E_CODEX_APP_SERVER=1 (codex
// app-server is experimental and its protocol moves between releases; checked with 0.142.5).
const enabled = process.env['WB_E2E_CODEX_APP_SERVER'] === '1' && commandExists('codex');

type Sse = Record<string, unknown>;

function startResponsesStandIn(): Promise<{ port: number; requests: Array<Record<string, unknown>>; close: () => void }> {
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { input?: Array<Record<string, unknown>>; tools?: Array<{ name?: string }> };
      requests.push(parsed as Record<string, unknown>);
      const input = parsed.input ?? [];
      const last = input.at(-1) ?? {};
      const userText = [...input].reverse().find((item) => item['role'] === 'user');
      const text = ((userText?.['content'] as Array<{ text?: string }> | undefined) ?? []).map((part) => part.text ?? '').join(' ');
      const id = `resp_${requests.length}`;
      const message = (value: string): Sse[] => [
        { type: 'response.output_item.added', item: { type: 'message', role: 'assistant', id: 'msg_1', content: [] } },
        { type: 'response.output_text.delta', delta: value, item_id: 'msg_1', output_index: 0, content_index: 0 },
        { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: value }] } },
      ];
      const call = (name: string, args: unknown, callId: string): Sse[] => [{ type: 'response.output_item.done', item: { type: 'function_call', name, arguments: JSON.stringify(args), call_id: callId } }];
      let events: Sse[];
      if (last['type'] === 'function_call_output') events = message(`tool said: ${String(last['output']).slice(0, 200)}`);
      else if (/ASK/.test(text)) events = call('request_user_input', { questions: [{ id: 'color', header: 'Color', question: 'Which color?', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] }] }, 'call_ask');
      else if (/ESCALATE/.test(text)) events = call('exec_command', { cmd: 'touch escalated.txt', sandbox_permissions: 'require_escalated', justification: 'test' }, 'call_run');
      else events = message('plain answer');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const all = [{ type: 'response.created', response: { id } }, ...events, { type: 'response.completed', response: { id, usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15 } } }];
      for (const event of all) res.write(`event: ${event['type']}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, requests, close: () => server.close() })));
}

let root = '';
let standIn: Awaited<ReturnType<typeof startResponsesStandIn>> | undefined;

beforeEach(async () => {
  if (!enabled) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-codex-as-e2e-')));
  mkdirSync(join(root, 'ws'));
  mkdirSync(join(root, 'home'));
  execFileSync('git', ['init', '-q'], { cwd: join(root, 'ws') });
  standIn = await startResponsesStandIn();
  writeFileSync(join(root, 'home', 'config.toml'), [
    'model = "mock-model"', 'model_provider = "mock"', 'suppress_unstable_features_warning = true', '',
    '[model_providers.mock]', 'name = "mock"', `base_url = "http://127.0.0.1:${standIn.port}/v1"`, 'wire_api = "responses"', 'request_max_retries = 0', 'stream_max_retries = 0', '',
  ].join('\n'));
  // The PreToolUse gate: logs every call codex hands it, allows them all.
  writeFileSync(join(root, 'gate.sh'), `#!/bin/sh\ncat >> "${root}/gate.log"\necho >> "${root}/gate.log"\n`);
  chmodSync(join(root, 'gate.sh'), 0o755);
});

afterEach(() => {
  standIn?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function run(prompt: string, options: Partial<CodexAppServerBridgeOptions> = {}): Promise<{ code: number; events: AgentEvent[] }> {
  const events: AgentEvent[] = [];
  const gate = join(root, 'gate.sh');
  const bridge = startCodexAppServerBridge({
    command: 'codex',
    args: [
      'app-server',
      '-c', 'features.hooks=true',
      '-c', `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${JSON.stringify(gate)},timeout=60,statusMessage="${CODEX_APPROVAL_GATE_STATUS}"}]}]`,
      '-c', 'features.default_mode_request_user_input=true',
    ],
    cwd: join(root, 'ws'),
    prompt,
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], CODEX_HOME: join(root, 'home') },
    emit: (event) => events.push(event),
    ...options,
  });
  return { code: await bridge.done, events };
}

describe.skipIf(!enabled)('codex app-server bridge with the real codex', () => {
  it('answers, resumes the thread, runs the gate and answers questions', async () => {
    const first = await run('hello', { consentLevel: 'auto' });
    expect(first.code).toBe(0);
    expect(first.events).toContainEqual({ type: 'text', delta: 'plain answer' });
    const done = first.events.at(-1);
    expect(done).toMatchObject({ type: 'done', continuationToken: expect.any(String) });
    const token = (done as { continuationToken: string }).continuationToken;

    // Resumed in a workspace-write sandbox; the escalation codex asks for comes after the gate
    // passed the call, so it is accepted without asking the approval hook again.
    let asked = 0;
    const escalated = await run('ESCALATE please', { continuationToken: token, consentLevel: 'normal', approve: async () => { asked++; return true; } });
    expect(escalated.code).toBe(0);
    expect(escalated.events[0]).toMatchObject({ type: 'system', continuationToken: token });
    expect(escalated.events).toContainEqual(expect.objectContaining({ type: 'tool_use', name: 'shell', input: { command: 'touch escalated.txt' } }));
    expect(asked).toBe(0);
    expect(readFileSync(join(root, 'gate.log'), 'utf8')).toContain('"tool_name":"Bash"');
    expect(existsSync(join(root, 'ws', 'escalated.txt'))).toBe(true);

    const asking = await run('ASK me', { consentLevel: 'auto', ask: async () => ({ 'Which color?': 'Blue' }) });
    expect(asking.code).toBe(0);
    expect(asking.events).toContainEqual({ type: 'tool_result', id: 'call_ask', output: 'Which color? → Blue', isError: false });
    const answered = standIn!.requests.at(-1)!['input'] as Array<Record<string, unknown>>;
    expect(String(answered.at(-1)!['output'])).toContain('"answers":["Blue"]');
  }, 120_000);
});
