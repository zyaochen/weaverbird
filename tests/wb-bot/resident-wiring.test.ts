import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { nodeEntryCommand } from '../../packages/core/src/agent/acp-bridge-main.js';
import { parseResidentTurnArgs, residentTurnMainPath } from '../../packages/core/src/resident/resident-turn-main.js';
import { residentSocket } from '../../packages/core/src/resident/registry.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { claudeBackendSetting, residentIdleMinutes, residentMax, type ResidentClaudes } from '../../apps/wb-bot/src/resident/manager.js';
import { readResidentCheckState } from '../../apps/wb-bot/src/resident/self-check.js';

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const roots: string[] = [];
const savedEnv = { ...process.env };
let botId = '';
let counter = 0;

beforeEach(() => {
  botId = `rt${process.pid}x${counter++}`;
  delete process.env['WB_CLAUDE_COMMAND'];
  delete process.env['ANTHROPIC_MODEL'];
});

afterEach(() => {
  try {
    execFileSync('tmux', ['-L', residentSocket(botId), 'kill-server'], { stdio: 'ignore' });
  } catch {
    // no server
  }
  // tmux leaves the socket file behind.
  rmSync(join(process.env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.() ?? 0}`, residentSocket(botId)), { force: true });
  rmSync(join(process.env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.() ?? 0}`, `wbcheck-${botId}`), { force: true });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

const WB_RUNNER_MAIN = fileURLToPath(new URL('../../packages/core/src/runner/wb-runner-main.ts', import.meta.url));
const FAKE_TUI = fileURLToPath(new URL('../fixtures/fake-claude-tui.mjs', import.meta.url));

class InstalledClaude extends ClaudeCodeAgent {
  override async isAvailable(): Promise<boolean> { return true; }
}

function makeHandler(dataDir: string) {
  const agent = new InstalledClaude();
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const cards: Array<{ id: string; card: string }> = [];
  let replies = 0;
  const handler = new EventHandler(new DefaultAgentRegistry([{ agent, command: 'claude' }]), store, {
    async replyCard(id, card) { replies += 1; cards.push({ id: `card-${replies}`, card: JSON.stringify(card) }); return `card-${replies}`; },
    async updateCard(id, card) { cards.push({ id, card: JSON.stringify(card) }); },
    async replyText() { return 'text-1'; },
  }, dataDir, 'auto', { dataDir, wbRunnerMainPath: WB_RUNNER_MAIN, botId });
  return { agent, store, handler, cards };
}

type Invocation = { command: string; args: string[]; stdinInput?: string; env: Record<string, string | undefined> };

describe('WB_CLAUDE_BACKEND', () => {
  it('keeps claude running unless set to print, and reads the limits', () => {
    expect(claudeBackendSetting({})).toBe('resident');
    expect(claudeBackendSetting({ WB_CLAUDE_BACKEND: ' Print ' })).toBe('print');
    expect(residentMax({})).toBe(8);
    expect(residentMax({ WB_RESIDENT_MAX: '3' })).toBe(3);
    expect(residentMax({ WB_RESIDENT_MAX: '0' })).toBe(8);
    expect(residentIdleMinutes({ WB_RESIDENT_IDLE_MINUTES: '15' })).toBe(15);
  });

  it('runs claude -p when set to print', () => {
    process.env['WB_CLAUDE_BACKEND'] = 'print';
    const dataDir = tempDir('wb-res-print-');
    const { agent, store, handler } = makeHandler(dataDir);
    try {
      const event = { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hi' };
      const inv = (handler as unknown as { agentInvocation(...args: unknown[]): Invocation }).agentInvocation(agent, event, dataDir, undefined, 'auto', { runId: 'r1', replyMessageId: 'card-1' });
      expect(inv.command).toBe('claude');
      expect(inv.args).toContain('--print');
    } finally {
      handler.dispose();
      store.close();
    }
  });
});

describe.skipIf(!hasTmux())('resident claude through the bot', () => {
  beforeEach(() => {
    process.env['WB_CLAUDE_BACKEND'] = 'resident';
  });

  it('starts the turn bridge with the claude command and the run it belongs to', () => {
    process.env['WB_CLAUDE_COMMAND'] = 'claude-w --model opus';
    const dataDir = tempDir('wb-res-inv-');
    const { agent, store, handler } = makeHandler(dataDir);
    try {
      store.setThreadOption(botId, 'u1', 't1', 'effort', 'high');
      const event = { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hi' };
      const inv = (handler as unknown as { agentInvocation(...args: unknown[]): Invocation }).agentInvocation(agent, event, dataDir, 'sess-1', 'auto', { runId: 'r1', replyMessageId: 'card-1' });
      const bridge = nodeEntryCommand(residentTurnMainPath());
      expect(inv.command).toBe(bridge.command);
      const parsed = parseResidentTurnArgs(inv.args.slice(bridge.args.length));
      expect(parsed).toMatchObject({ runId: 'r1', replyId: 'card-1', sourceId: 'm1', token: 'sess-1', socket: residentSocket(botId), max: 8, model: 'opus' });
      expect(parsed.command.slice(0, 3)).toEqual(['claude-w', '--model', 'opus']);
      expect(['--plugin-dir', '--settings']).toContain(parsed.command[3]);
      expect(parsed.command[4]).toMatch(/(?:claude-plugin|settings\.json)$/);
      expect(parsed.command).toEqual(expect.arrayContaining(['--effort', 'high', '--permission-mode', 'bypassPermissions']));
      expect(parsed.command).not.toContain('--print');
      expect(parsed.command).not.toContain('hi');
      expect(inv.stdinInput).toBe('hi\n');
      expect(inv.env['WB_TMUX_BIN']).toMatch(/tmux$/);
    } finally {
      handler.dispose();
      store.close();
    }
  });

  it('answers through the claude it keeps running, continues it, and types a message into a running turn', async () => {
    const dataDir = tempDir('wb-res-run-');
    const claudeDir = join(dataDir, 'claude-config');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    const { store, handler, cards } = makeHandler(dataDir);
    const text = () => cards.map((entry) => entry.card).join('\n');
    const idle = () => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size;
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hello' });
      await waitFor(() => text().includes('echo: hello') && idle());
      const token = store.getContinuation(botId, 'u1', 't1', 'claude-code');
      expect(token).toMatch(/^[0-9a-f-]{36}$/);

      // handleMessage returns when the run is over; the third message comes while the second runs.
      const second = handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'SLOW second' });
      await waitFor(() => !idle());
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't1', messageId: 'm3', text: 'typed ahead' });
      expect(text()).toContain('已送进正在跑的会话');
      await second;
      await waitFor(() => text().includes('echo: typed ahead') && idle());
      expect(text()).toContain('echo: SLOW second');
      expect(store.getContinuation(botId, 'u1', 't1', 'claude-code')).toBe(token);
      // One claude for the whole conversation.
      expect(readFileSync(join(claudeDir, 'launches.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      handler.dispose();
      store.close();
    }
  }, 60_000);

  it('checks the resident backend once against the version of the claude it runs', async () => {
    const dataDir = tempDir('wb-res-check-');
    const claudeDir = join(dataDir, 'claude-config');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'fake-version'), '9.8.7');
    const { store, handler, cards } = makeHandler(dataDir);
    const internals = handler as unknown as { residentClaudes: ResidentClaudes; checkClaudeVersions: (resident: ResidentClaudes) => void };
    const launches = () => readFileSync(join(claudeDir, 'launches.log'), 'utf8').trim().split('\n').length;
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hello' });
      await waitFor(() => cards.some((entry) => entry.card.includes('echo: hello')));
      expect(internals.residentClaudes.claudeVersions()).toEqual(['9.8.7']);
      expect(readResidentCheckState(dataDir, botId)).toBeNull();

      internals.checkClaudeVersions(internals.residentClaudes);
      await waitFor(() => readResidentCheckState(dataDir, botId) !== null, 30_000);
      expect(readResidentCheckState(dataDir, botId)).toMatchObject({ version: '9.8.7', status: 'ok', seen: ['9.8.7'], told: true });
      // The conversation's claude and the one the check started and stopped.
      expect(launches()).toBe(2);
      expect(() => execFileSync('tmux', ['-L', `wbcheck-${botId}`, 'list-sessions'], { stdio: 'ignore' })).toThrow();

      internals.checkClaudeVersions(internals.residentClaudes);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(launches()).toBe(2);
    } finally {
      handler.dispose();
      store.close();
    }
  }, 60_000);

  it('queues a message that comes while claude waits on a permission prompt, instead of typing it', async () => {
    const dataDir = tempDir('wb-res-ask-');
    const claudeDir = join(dataDir, 'claude-config');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    const { store, handler, cards } = makeHandler(dataDir);
    const text = () => cards.map((entry) => entry.card).join('\n');
    const idle = () => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size;
    const waiting = () => {
      const sessions = join(claudeDir, 'sessions');
      return existsSync(sessions) && readdirSync(sessions).some((name) => readFileSync(join(sessions, name), 'utf8').includes('"waiting"'));
    };
    try {
      // The prompt is approved from outside (as a card would) after 4s; Enter would approve it too.
      const first = handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'ASK 4000 delete it' });
      await waitFor(waiting);
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'while it asks' });
      expect(text()).not.toContain('已送进正在跑的会话');
      expect(existsSync(join(claudeDir, 'approvals.log'))).toBe(false);
      await first;
      await waitFor(() => text().includes('echo: while it asks') && idle());
      expect(text()).toContain('echo: ASK 4000 delete it');
      expect(readFileSync(join(claudeDir, 'approvals.log'), 'utf8')).toBe('hook\n');
    } finally {
      handler.dispose();
      store.close();
    }
  }, 60_000);
});

describe('/keys', () => {
  beforeEach(() => {
    process.env['WB_CLAUDE_BACKEND'] = 'resident';
  });

  it.skipIf(!hasTmux())('presses keys in the claude of the conversation for the one who asked, and for nobody else', async () => {
    const dataDir = tempDir('wb-res-keys-');
    const claudeDir = join(dataDir, 'claude-config');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    const { store, handler, cards } = makeHandler(dataDir);
    const text = () => cards.map((entry) => entry.card).join('\n');
    const idle = () => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size;
    const waiting = () => {
      const sessions = join(claudeDir, 'sessions');
      return existsSync(sessions) && readdirSync(sessions).some((name) => readFileSync(join(sessions, name), 'utf8').includes('"waiting"'));
    };
    const press = (userOpenId: string, messageId: string, requestId: string, eventId = '') =>
      handler.handleCardAction({ eventId, userOpenId, threadId: 't1', messageId, action: 'resident_key', requestId });
    try {
      await handler.handleMessage({ eventId: 'e0', userOpenId: 'u1', threadId: 't1', messageId: 'm0', text: '/keys' });
      expect(cards.at(-1)!.card).toContain('没有在跑的 claude 终端');

      // No hook answers this prompt: it stays up in the terminal.
      const run = handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'ASK delete it' });
      await waitFor(waiting);
      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: '/keys' });
      const keypad = cards.at(-1)!;
      expect(keypad.card).toContain('Do you want to proceed?');
      const enter = /"requestId":"(enter:\d+)"/.exec(keypad.card)?.[1];
      expect(enter).toBeDefined();

      expect(JSON.stringify(await press('u2', keypad.id, enter!))).toContain('只有发 /keys 的人能按');
      expect(JSON.stringify(await press('u1', 'some-other-card', enter!))).toContain('已经过期');
      expect(JSON.stringify(await press('u1', keypad.id, 'C-c:1'))).toContain('已经过期');
      expect(existsSync(join(claudeDir, 'approvals.log'))).toBe(false);

      const pressed = await press('u1', keypad.id, enter!);
      expect(JSON.stringify(pressed)).toContain('已按 Enter');
      expect(JSON.stringify(pressed)).toContain('刚按了 Enter');
      // The same callback again is not a second Enter.
      expect(JSON.stringify(await press('u1', keypad.id, enter!))).toContain('duplicate');
      await run;
      await waitFor(() => text().includes('echo: ASK delete it') && idle());
      expect(readFileSync(join(claudeDir, 'approvals.log'), 'utf8')).toBe('enter\n');
    } finally {
      handler.dispose();
      store.close();
    }
  }, 60_000);

  it.skipIf(!hasTmux())('clears a key pressed with no dialog up before the next message goes in, and runs no other command for a mistyped one', async () => {
    const dataDir = tempDir('wb-res-keys-idle-');
    const claudeDir = join(dataDir, 'claude-config');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    const { store, handler, cards } = makeHandler(dataDir);
    const text = () => cards.map((entry) => entry.card).join('\n');
    const idle = () => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size;
    const say = (id: string, message: string) => handler.handleMessage({ eventId: `e-${id}`, userOpenId: 'u1', threadId: 't1', messageId: `m-${id}`, text: message });
    try {
      await say('1', 'hello');
      await waitFor(() => text().includes('echo: hello') && idle());
      const token = store.getContinuation(botId, 'u1', 't1', 'claude-code');

      // claude sits at its input box: the key is typed into it.
      await say('2', '/keys');
      const keypad = cards.at(-1)!;
      expect(keypad.card).toContain('按键会落进它的输入框');
      const one = /"requestId":"(1:\d+)"/.exec(keypad.card)?.[1];
      expect(one).toBeDefined();
      expect(JSON.stringify(await handler.handleCardAction({ eventId: '', userOpenId: 'u1', threadId: 't1', messageId: keypad.id, action: 'resident_key', requestId: one! }))).toContain('已按 1');
      await say('3', 'after the key');
      await waitFor(() => text().includes('echo: after the key') && idle());
      expect(text()).not.toContain('echo: 1');

      // The fake, like claude, would run the first command of its list (/clear) on Enter.
      await say('4', '/adop');
      await waitFor(() => text().includes('claude 没有 /adop 这条命令') && idle());
      expect(text()).toContain('想发的如果是 /adopt, 请重发');
      await say('5', 'still the same session');
      await waitFor(() => text().includes('echo: still the same session') && idle());
      expect(store.getContinuation(botId, 'u1', 't1', 'claude-code')).toBe(token);
      expect(readFileSync(join(claudeDir, 'launches.log'), 'utf8').trim().split('\n')).toHaveLength(1);

      // A command claude runs itself answers with what it printed, not with an empty card.
      await say('6', '/reload-plugins');
      await waitFor(() => text().includes('Reloaded: 0 plugins') && idle());
    } finally {
      handler.dispose();
      store.close();
    }
  }, 90_000);

  it('is the owner\'s alone', async () => {
    const dataDir = tempDir('wb-res-keys-guest-');
    process.env['CLAUDE_CONFIG_DIR'] = join(dataDir, 'claude-config');
    process.env['WB_OWNER_OPEN_IDS'] = 'ou_owner';
    const { store, handler, cards } = makeHandler(dataDir);
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'ou_guest', threadId: 't1', messageId: 'm1', text: '/keys' });
      expect(cards.at(-1)!.card).toContain('这个命令只有机器人的主人能用');
    } finally {
      handler.dispose();
      store.close();
    }
  });
});

describe('/send-now', () => {
  beforeEach(() => {
    process.env['WB_CLAUDE_BACKEND'] = 'resident';
  });

  it('rejects guests and idle threads, and triggers Send Now via command or notice button only when safe', async () => {
    const dataDir = tempDir('wb-res-sendnow-');
    process.env['WB_OWNER_OPEN_IDS'] = 'ou_owner';
    const { store, handler, cards } = makeHandler(dataDir);
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'ou_guest', threadId: 't1', messageId: 'm1', text: '/send-now' });
      expect(cards.at(-1)!.card).toContain('这个命令只有机器人的主人能用');

      await handler.handleMessage({ eventId: 'e2', userOpenId: 'ou_owner', threadId: 't1', messageId: 'm2', text: '/send-now' });
      expect(cards.at(-1)!.card).toContain('没有正在跑的 claude 回合');

      let chordCount = 0;
      let dialogUp = true;
      (handler as unknown as { residentClaudes: unknown }).residentClaudes = {
        keyFor: () => 'k1',
        turnRunning: () => true,
        typeAhead: async () => undefined,
        sendNow: async () => {
          if (dialogUp) return 'dialog';
          chordCount += 1;
          return 'sent';
        },
      };

      // Dialog up: refuses to send the chord.
      await handler.handleMessage({ eventId: 'e3', userOpenId: 'ou_owner', threadId: 't1', messageId: 'm3', text: '/send-now' });
      expect(cards.at(-1)!.card).toContain('不能触发立即插入');
      expect(chordCount).toBe(0);

      // Safe running state: /send-now with inline payload sends chord.
      dialogUp = false;
      await handler.handleMessage({ eventId: 'e4', userOpenId: 'ou_owner', threadId: 't1', messageId: 'm4', text: '/send-now check logs' });
      expect(cards.at(-1)!.card).toContain('已送入并触发立即插入');
      expect(chordCount).toBe(1);

      // Card button enforces sender identity and updates the notice card on success.
      handler.sendNowCards.set('notice-1', { userOpenId: 'ou_owner', threadId: 't1' });
      const other = await handler.handleCardAction({ eventId: 'ca1', userOpenId: 'ou_other', threadId: 't1', messageId: 'notice-1', action: 'resident_send_now' });
      expect(JSON.stringify(other)).toContain('只有发这条消息的人能触发立即插入');
      expect(chordCount).toBe(1);

      const clicked = await handler.handleCardAction({ eventId: 'ca2', userOpenId: 'ou_owner', threadId: 't1', messageId: 'notice-1', action: 'resident_send_now' });
      expect(JSON.stringify(clicked)).toContain('已触发立即插入');
      expect(chordCount).toBe(2);
    } finally {
      handler.dispose();
      store.close();
    }
  });
});

async function waitFor(check: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
