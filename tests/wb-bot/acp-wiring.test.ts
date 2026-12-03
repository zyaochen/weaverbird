import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgent, ACP_PASSTHROUGH_KEYS } from '../../packages/core/src/agent/acp-agent.js';
import { nodeEntryCommand } from '../../packages/core/src/agent/acp-bridge-main.js';
import { createBotAgentRegistry } from '../../apps/wb-bot/src/agent-registry.js';
import { readEnv } from '../../apps/wb-bot/src/config/env.js';
import { runDoctorChecks, type DoctorDeps } from '../../apps/wb-bot/src/cli/doctor.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { acpPassthroughKeys } from '../../apps/wb-bot/src/security/env-whitelist.js';

const roots: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const LARK = { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'secret' };

describe('WB_ACP_AGENTS', () => {
  it('is parsed by readEnv and registered next to the built-in agents', () => {
    const env = readEnv({ ...LARK, WB_ACP_AGENTS: 'gemini=gemini --acp; open-code=/opt/bin/opencode acp' });
    expect(env.acpAgents).toEqual([
      { id: 'gemini', command: 'gemini', args: ['--acp'] },
      { id: 'open-code', command: '/opt/bin/opencode', args: ['acp'] },
    ]);
    const registry = createBotAgentRegistry({ dataDir: tempDir('wb-acp-reg-'), claudeCommand: 'claude', codexCommand: 'codex', acpAgents: env.acpAgents });
    expect(registry.list().map((agent) => agent.id)).toEqual(['claude-code', 'codex', 'gemini', 'open-code']);
    expect(registry.lookup('open-code')).toBeInstanceOf(AcpAgent);
    expect(registry.lookup('open-code')?.displayName).toBe('Open Code');
  });

  it('stops the bot on a bad entry instead of dropping it', () => {
    expect(() => readEnv({ ...LARK, WB_ACP_AGENTS: 'codex=codex-acp' })).toThrow(/built-in agent id/);
    expect(() => readEnv({ ...LARK, WB_ACP_AGENTS: 'gemini' })).toThrow(/id=command/);
  });

  it('passes provider keys plus WB_ACP_ENV names, never bot secrets', () => {
    expect(acpPassthroughKeys(ACP_PASSTHROUGH_KEYS, 'OPENROUTER_API_KEY, WB_ALLOWED_OPEN_IDS LARK_APP_SECRET FEISHU_X GEMINI_API_KEY'))
      .toEqual([...ACP_PASSTHROUGH_KEYS, 'OPENROUTER_API_KEY']);
    expect(acpPassthroughKeys(ACP_PASSTHROUGH_KEYS, undefined)).toEqual([...ACP_PASSTHROUGH_KEYS]);
  });
});

describe('doctor', () => {
  it('checks each ACP agent command and reports a bad WB_ACP_AGENTS', async () => {
    const configDir = tempDir('wb-acp-doctor-');
    const deps: DoctorDeps = {
      nodeVersion: 'v22.12.0',
      configDir,
      dataDir: join(configDir, 'data'),
      commandExists: (command) => command !== 'opencode',
      fetchBotIdentity: async () => ({ openId: 'ou_bot', appName: 'Bear' }),
      fetchGrantedScopes: async () => [],
      openSqlite: () => {},
    };
    const write = (acp: string) => writeFileSync(join(configDir, '.env.default'), `BOT_ID=default\nLARK_APP_ID=cli_1\nLARK_APP_SECRET=s\nWB_DEFAULT_CWD=${configDir}\nWB_ACP_AGENTS=${acp}\n`);

    write('"gemini=gemini --acp; opencode=opencode acp"');
    const results = await runDoctorChecks('default', deps);
    expect(results.find((r) => r.name === 'agent gemini (ACP)')).toMatchObject({ status: 'ok', detail: '`gemini --acp` 可用' });
    expect(results.find((r) => r.name === 'agent opencode (ACP)')).toMatchObject({ status: 'warn', detail: '`opencode` 不在 PATH 上' });

    write('Gemini=gemini');
    expect((await runDoctorChecks('default', deps)).find((r) => r.name === 'ACP agent')).toMatchObject({ status: 'error' });
  });
});

const FAKE_AGENT = fileURLToPath(new URL('../fixtures/acp-fake-agent.ts', import.meta.url));
const WB_RUNNER_MAIN = fileURLToPath(new URL('../../packages/core/src/runner/wb-runner-main.ts', import.meta.url));

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('an ACP agent run through wb-runner', () => {
  it('streams into the card, keeps the session for the next message and honours /mode plan', async () => {
    const dataDir = tempDir('wb-acp-run-');
    const logPath = join(dataDir, 'fake-acp.log');
    // The agent env is an allowlist: the fake agent's settings reach it only through WB_ACP_ENV.
    process.env['FAKE_ACP'] = JSON.stringify({ resume: true, modes: true });
    process.env['FAKE_ACP_LOG'] = logPath;
    process.env['WB_ACP_ENV'] = 'FAKE_ACP,FAKE_ACP_LOG';
    const node = nodeEntryCommand(FAKE_AGENT);
    const agent = new AcpAgent({ id: 'fake', command: node.command, args: node.args });
    const registry = createBotAgentRegistry({ dataDir, claudeCommand: 'claude', codexCommand: 'codex', acpAgents: [] });
    registry.register(agent);
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const cards: string[] = [];
    const handler = new EventHandler(registry, store, {
      async replyCard(_id, card) { cards.push(JSON.stringify(card)); return `card-${cards.length}`; },
      async updateCard(_id, card) { cards.push(JSON.stringify(card)); },
      async replyText() { return 'text-1'; },
    }, dataDir, undefined, { dataDir, wbRunnerMainPath: WB_RUNNER_MAIN, botId: 'default' });
    store.setCurrentAgent('default', 'u1', 't1', 'fake');
    const requests = () => existsSync(logPath)
      ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      : [];

    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hello' });
      await waitFor(() => store.getContinuation('default', 'u1', 't1', 'fake') === 'sess-1' && cards.some((card) => card.includes('echo: hello')));
      expect(requests().map((r) => r.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
      // The footer says whether this turn continued a session: the first did not, even though it ended with one.
      expect(cards.filter((card) => card.includes('echo: hello')).at(-1)).toContain('新对话');

      store.setConsentLevel('default', 'u1', 't1', 'plan-only');
      await waitFor(() => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size);
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'again' });
      await waitFor(() => cards.some((card) => card.includes('echo: again')));
      expect(requests().slice(3).map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/set_mode', 'session/prompt']);
      expect(cards.filter((card) => card.includes('echo: again')).at(-1)).toContain('接着上次的对话');
      expect(requests()[4]!.params).toMatchObject({ sessionId: 'sess-1', cwd: realpathSync(dataDir) });
      expect(requests()[5]!.params).toMatchObject({ sessionId: 'sess-1', modeId: 'plan' });

      // A harmless command asked for in another thread goes through the real approval hook and is allowed.
      process.env['FAKE_ACP'] = JSON.stringify({ permission: { kind: 'execute', title: 'List files', rawInput: { command: 'ls' } } });
      store.setCurrentAgent('default', 'u1', 't2', 'fake');
      await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't2', messageId: 'm3', text: 'list' });
      await waitFor(() => cards.some((card) => card.includes('echo: list')));
      expect(cards.some((card) => card.includes('permission: yes'))).toBe(true);
    } finally {
      handler.dispose();
      store.close();
    }
  }, 40_000);
});
