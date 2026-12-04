import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { CodexAgent } from '../../packages/core/src/agent/codex.js';
import { nodeEntryCommand } from '../../packages/core/src/agent/acp-bridge-main.js';
import { CODEX_APPROVAL_GATE_STATUS } from '../../packages/core/src/agent/codex-app-server-bridge.js';
import { codexAppServerMainPath } from '../../packages/core/src/agent/codex-app-server-main.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { prepareApprovalHookFiles } from '../../apps/wb-bot/src/approval-gate/hook-files.js';
import { codexUsesAppServer } from '../../apps/wb-bot/src/config/codex-transport.js';

const roots: string[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  // The approval-gate codex home mirrors CODEX_HOME; keep it away from the real ~/.codex.
  process.env['CODEX_HOME'] = tempDir('wb-codex-home-');
  delete process.env['WB_CODEX_TRANSPORT'];
  delete process.env['WB_CODEX_COMMAND'];
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

type Invocation = { command: string; args: string[]; env: Record<string, string | undefined>; stdinInput?: string; codexModel?: string };

const WB_RUNNER_MAIN = fileURLToPath(new URL('../../packages/core/src/runner/wb-runner-main.ts', import.meta.url));

/** codex need not be installed: the runs here go to the fake app-server. */
class InstalledCodexAgent extends CodexAgent {
  override async isAvailable(): Promise<boolean> { return true; }
}

function makeHandler(dataDir: string, consent?: string) {
  const agent = new InstalledCodexAgent();
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const cards: string[] = [];
  const handler = new EventHandler(new DefaultAgentRegistry([{ agent, command: 'codex' }]), store, {
    async replyCard(_id, card) { cards.push(JSON.stringify(card)); return `card-${cards.length}`; },
    async updateCard(_id, card) { cards.push(JSON.stringify(card)); },
    async replyText() { return 'text-1'; },
  }, dataDir, consent, { dataDir, wbRunnerMainPath: WB_RUNNER_MAIN, botId: 'default' });
  return { agent, store, handler, cards };
}

function invocation(options: { consent?: string; model?: string; effort?: string; images?: string[] } = {}): Invocation {
  const dataDir = tempDir('wb-codex-as-inv-');
  const { agent, store, handler } = makeHandler(dataDir);
  try {
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    if (options.model) store.setThreadOption('default', 'u1', 't1', 'model', options.model);
    if (options.effort) store.setThreadOption('default', 'u1', 't1', 'effort', options.effort);
    const event = { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hi', ...(options.images ? { images: options.images } : {}) };
    return (handler as unknown as { agentInvocation(...args: unknown[]): Invocation }).agentInvocation(agent, event, dataDir, 'thr-9', options.consent);
  } finally {
    handler.dispose();
    store.close();
  }
}

describe('WB_CODEX_TRANSPORT', () => {
  it('is off unless set to app-server', () => {
    expect(codexUsesAppServer({})).toBe(false);
    expect(codexUsesAppServer({ WB_CODEX_TRANSPORT: 'exec' })).toBe(false);
    expect(codexUsesAppServer({ WB_CODEX_TRANSPORT: ' App-Server ' })).toBe(true);
  });

  it('keeps codex exec when unset', () => {
    const { command, args, stdinInput } = invocation({ consent: 'auto' });
    expect(command).toBe('codex');
    expect(args[0]).toBe('exec');
    expect(args).toContain('--ignore-user-config');
    expect(args.join(' ')).not.toContain('app-server');
    expect(stdinInput).toBe('hi\n');
  });

  it('runs codex behind the app-server bridge when set to app-server', () => {
    process.env['WB_CODEX_TRANSPORT'] = 'app-server';
    process.env['WB_CODEX_COMMAND'] = 'codex-w -c model=gpt-5.3-codex --model gpt-5.4';
    const { command, args, env, stdinInput, codexModel } = invocation({ consent: 'normal', effort: 'high', images: ['/tmp/a.png'] });
    const bridge = nodeEntryCommand(codexAppServerMainPath());
    expect(command).toBe(bridge.command);
    expect(args.slice(0, bridge.args.length)).toEqual(bridge.args);
    const rest = args.slice(bridge.args.length);
    const separator = rest.indexOf('--');
    expect(rest.slice(0, separator)).toEqual([
      '--token', 'thr-9', '--consent', 'normal', '--model', 'gpt-5.4', '--effort', 'high', '--image', '/tmp/a.png',
      '--approval-hook', expect.stringMatching(/approval-gate-hook\.sh$/),
    ]);
    // `--model` moves to the bridge; other words of WB_CODEX_COMMAND stay in front of the subcommand.
    expect(rest.slice(separator + 1, separator + 5)).toEqual(['codex-w', '-c', 'model=gpt-5.3-codex', 'app-server']);
    const overrides = rest.slice(separator + 5);
    expect(overrides).toContain('features.default_mode_request_user_input=true');
    expect(overrides).not.toContain('--ignore-user-config');
    expect(overrides).not.toContain('--dangerously-bypass-hook-trust');
    expect(env['CODEX_HOME']).toMatch(/codex-home$/);
    expect(stdinInput).toBe('hi\n');
    expect(codexModel).toBe('gpt-5.4');
  });

  it('passes the /model override and drops efforts codex does not take', () => {
    process.env['WB_CODEX_TRANSPORT'] = 'app-server';
    const { args } = invocation({ model: 'o4', effort: 'max', consent: 'plan-only' });
    expect(args).toContain('o4');
    expect(args).not.toContain('--effort');
    expect(args.slice(args.indexOf('--consent'), args.indexOf('--consent') + 2)).toEqual(['--consent', 'plan-only']);
  });
});

describe('codex app-server hook overrides', () => {
  it('carry the approval gate with the status the bridge recognises, and request_user_input', () => {
    const dataDir = tempDir('wb-codex-as-hooks-');
    const files = prepareApprovalHookFiles({ dataDir, hookScriptPath: join(dataDir, 'hook-main.js') });
    expect(files.codexAppServerArgs).toEqual([
      '-c', 'features.hooks=true',
      '-c', `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${JSON.stringify(files.wrapperScriptPath)},timeout=3605,statusMessage="${CODEX_APPROVAL_GATE_STATUS}"}]}]`,
      '-c', 'features.default_mode_request_user_input=true',
    ]);
    expect(files.codexRuntimeArgs).not.toContain('features.default_mode_request_user_input=true');
  });
});

const FAKE_SERVER = fileURLToPath(new URL('../fixtures/codex-app-server-fake.ts', import.meta.url));

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('codex over app-server through wb-runner', () => {
  it('streams into the card, resumes the thread next time and honours /mode plan', async () => {
    const dataDir = tempDir('wb-codex-as-run-');
    const node = nodeEntryCommand(FAKE_SERVER);
    process.env['WB_CODEX_TRANSPORT'] = 'app-server';
    process.env['WB_CODEX_COMMAND'] = [node.command, ...node.args].join(' ');
    const { store, handler, cards } = makeHandler(dataDir);
    store.setCurrentAgent('default', 'u1', 't1', 'codex');
    // The fake app-server logs into CODEX_HOME, the one env var of its own that reaches it.
    const logPath = join(dataDir, 'approval-gate', 'codex-home', 'fake-app-server.log');
    const requests = () => existsSync(logPath)
      ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> })
      : [];
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hello' });
      await waitFor(() => store.getContinuation('default', 'u1', 't1', 'codex') === 'thr-new' && cards.some((card) => card.includes('echo: hello')));
      expect(requests().map((r) => r.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
      expect(requests()[2]!.params).toMatchObject({ config: { bypass_hook_trust: true } });

      store.setConsentLevel('default', 'u1', 't1', 'plan-only');
      await waitFor(() => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size);
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'again' });
      await waitFor(() => cards.some((card) => card.includes('echo: again')));
      const resume = requests().find((r) => r.method === 'thread/resume');
      expect(resume?.params).toMatchObject({ threadId: 'thr-new', sandbox: 'read-only', approvalPolicy: 'never' });
      expect(cards.filter((card) => card.includes('echo: again')).at(-1)).toContain('接着上次的对话');
    } finally {
      handler.dispose();
      store.close();
    }
  }, 40_000);
});
