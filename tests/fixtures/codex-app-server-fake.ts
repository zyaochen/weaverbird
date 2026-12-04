/**
 * A scripted stand-in for `codex app-server`, replaying message shapes recorded from codex-cli
 * 0.142.5 (thread/start, turn/start, item and usage notifications, approval and
 * request_user_input requests). Behaviour comes from the FAKE_CODEX env var (JSON); without
 * steps it answers `echo: <prompt>`. Every message it receives is appended as a JSON line to
 * FAKE_CODEX_LOG (or, when only CODEX_HOME reaches it, `$CODEX_HOME/fake-app-server.log`),
 * responses to its own requests as `{ "method": "response:<method>", ... }`. Its argv is ignored.
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

type Step =
  | { notify: string; params?: Record<string, unknown> }
  | { request: string; params?: Record<string, unknown> };

type Scenario = {
  steps?: Step[];
  /** turn/completed status when the steps are done (default completed). */
  status?: string;
  error?: Record<string, unknown>;
  /** Never complete the turn on its own; only turn/interrupt ends it. */
  hang?: boolean;
  /** Send token usage of an earlier turn before answering turn/start, as a resumed thread does. */
  replayUsage?: boolean;
  /** Exit right after answering turn/start, mid-turn. */
  crash?: boolean;
};

const scenario = JSON.parse(process.env['FAKE_CODEX'] ?? '{}') as Scenario;
const logPath = process.env['FAKE_CODEX_LOG'] ?? (process.env['CODEX_HOME'] ? `${process.env['CODEX_HOME']}/fake-app-server.log` : undefined);
const record = (entry: Record<string, unknown>) => {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

const send = (message: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(message)}\n`);
let nextRequestId = 0;
const waiting = new Map<number, { method: string; resolve: () => void }>();
let threadId = 'thr-new';
const turnId = 'turn-1';
let turnDone = false;

const usage = (turn: string, input: number, output: number) => ({
  threadId, turnId: turn,
  tokenUsage: {
    total: { totalTokens: 999, inputTokens: 900, cachedInputTokens: 0, outputTokens: 99, reasoningOutputTokens: 0 },
    last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
    modelContextWindow: 258400,
  },
});

function completeTurn(status: string, error: Record<string, unknown> | null = null): void {
  if (turnDone) return;
  turnDone = true;
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, items: [], itemsView: 'notLoaded', status, error, startedAt: 1, completedAt: 2, durationMs: 1 } } });
}

async function runSteps(prompt: string): Promise<void> {
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null } } });
  const steps = scenario.steps ?? [{ notify: 'item/agentMessage/delta', params: { itemId: 'msg_1', delta: `echo: ${prompt}` } }];
  for (const step of steps) {
    if (turnDone) return;
    if ('notify' in step) {
      send({ method: step.notify, params: { threadId, turnId, ...step.params } });
      continue;
    }
    const id = nextRequestId++;
    await new Promise<void>((resolve) => {
      waiting.set(id, { method: step.request, resolve });
      send({ method: step.request, id, params: { threadId, turnId, ...step.params } });
    });
  }
  if (!scenario.hang) completeTurn(scenario.status ?? 'completed', scenario.error ?? null);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
  if (message.method === undefined) {
    const waiter = message.id === undefined ? undefined : waiting.get(message.id);
    record({ method: `response:${waiter?.method ?? '?'}`, ...(message.error ? { error: message.error } : { result: message.result }) });
    if (waiter && message.id !== undefined) {
      waiting.delete(message.id);
      waiter.resolve();
    }
    return;
  }
  record({ method: message.method, params: message.params, jsonrpc: (message as { jsonrpc?: string }).jsonrpc });
  const reply = (result: unknown) => send({ id: message.id, result });
  switch (message.method) {
    case 'initialize':
      reply({ userAgent: 'fake/0.142.5', codexHome: '/tmp/fake', platformFamily: 'unix', platformOs: 'macos' });
      return;
    case 'initialized':
      return;
    case 'thread/start':
      reply({ thread: { id: threadId, turns: [] }, model: 'gpt-fake', approvalPolicy: message.params?.['approvalPolicy'] ?? 'on-request' });
      return;
    case 'thread/resume': {
      const requested = String(message.params?.['threadId']);
      if (requested === 'gone') {
        send({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${requested}` } });
        return;
      }
      threadId = requested;
      reply({ thread: { id: threadId, turns: [] }, model: 'gpt-fake' });
      return;
    }
    case 'turn/start':
      if (scenario.replayUsage) send({ method: 'thread/tokenUsage/updated', params: usage('turn-old', 500, 50) });
      reply({ turn: { id: turnId, items: [], status: 'inProgress', error: null } });
      if (scenario.crash) {
        process.stderr.write('Error: fake app-server fell over\n');
        process.exit(3);
      }
      void runSteps(String((message.params?.['input'] as Array<{ text?: string }> | undefined)?.[0]?.text ?? ''));
      return;
    case 'turn/interrupt':
      reply({});
      completeTurn('interrupted');
      return;
    default:
      send({ id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
  }
});

process.stdin.on('end', () => process.exit(0));
