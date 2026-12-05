import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { SideTurnCollector } from '../../packages/core/src/resident/side-turns.js';
import { residentDir, residentKey, residentSocket, writeResidentRecord } from '../../packages/core/src/resident/registry.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { ApprovalRequestStore } from '../../apps/wb-bot/src/approval-gate/store.js';
import { claudeHookEntryPath, hookCommand, installedHookEvents, runHooksCommand, withHooks, withoutHooks } from '../../apps/wb-bot/src/cli/hooks.js';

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

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const turnDuration = { type: 'system', subtype: 'turn_duration' };

describe('SideTurnCollector', () => {
  it('collects a turn typed in the terminal once it is over', () => {
    const collector = new SideTurnCollector();
    collector.push(assistant('tail of the run before'), 0);
    collector.push(turnDuration, 0);
    collector.push(user('what time is it'), 1);
    collector.push(assistant('noon'), 2);
    collector.push(turnDuration, 3);
    expect(collector.take(3)).toEqual([]);
    collector.push(assistant('and a bit'), 3);
    expect(collector.take(1003)).toEqual([{ kind: 'typed', prompt: 'what time is it', text: 'noon\n\nand a bit' }]);
    expect(collector.take(5000)).toEqual([]);
  });

  it('tells a background task report apart and skips slash commands', () => {
    const collector = new SideTurnCollector();
    collector.push(user('<command-name>/compact</command-name>'), 0);
    collector.push(assistant('compacted'), 0);
    collector.push(turnDuration, 0);
    collector.push(user('<task-notification>build done</task-notification>'), 1);
    collector.push(assistant('the build passed'), 1);
    collector.push(turnDuration, 1);
    expect(collector.take(2000)).toEqual([{ kind: 'task', prompt: '<task-notification>build done</task-notification>', text: 'the build passed' }]);
  });

  it('closes a turn when the next prompt comes, and drops one cut off by a run of the bot', () => {
    const collector = new SideTurnCollector();
    collector.push(user('one'), 0);
    collector.push(assistant('1'), 0);
    collector.push(turnDuration, 0);
    collector.push(user('two'), 10);
    expect(collector.take(20)).toEqual([{ kind: 'typed', prompt: 'one', text: '1' }]);
    collector.reset();
    collector.push(assistant('2'), 30);
    collector.push(turnDuration, 30);
    expect(collector.take(5000)).toEqual([]);
  });
});

describe('wb-bot hooks', () => {
  const command = hookCommand('/opt/wb/claude-hook-main.js', '/data');

  it('adds its hooks next to the user\'s own, once, and takes only its own out again', () => {
    const own = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }], Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }] }, model: 'opus' };
    const installed = withHooks(own, command);
    expect(installedHookEvents(installed)).toEqual(['PreToolUse', 'PermissionRequest']);
    expect(installed.hooks!['PreToolUse']).toHaveLength(2);
    expect(withHooks(installed, command)).toEqual(installed);
    expect(withoutHooks(installed)).toEqual(own);
    expect(withoutHooks({ hooks: withHooks({}, command).hooks })).toEqual({});
  });

  it('install backs up settings.json first; uninstall restores what was there', () => {
    const config = tempDir('wb-hooks-');
    const path = join(config, 'settings.json');
    const original = { permissions: { allow: ['Bash(ls)'] } };
    writeFileSync(path, JSON.stringify(original));
    const lines: string[] = [];
    const deps = { env: { CLAUDE_CONFIG_DIR: config }, entryPath: '/opt/wb/claude-hook-main.js', dataDir: '/data', out: (line: string) => lines.push(line), now: new Date('2026-12-05T00:00:00Z') };
    expect(runHooksCommand('status', deps)).toBe(0);
    expect(lines.pop()).toContain('没装');
    expect(runHooksCommand('install', deps)).toBe(0);
    const backups = readdirSync(config).filter((name) => name.includes('wb-backup'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(config, backups[0]!), 'utf8'))).toEqual(original);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    expect(settings.permissions).toEqual(original.permissions);
    expect(settings.hooks.PermissionRequest[0].hooks[0]).toEqual({ type: 'command', command: hookCommand('/opt/wb/claude-hook-main.js', '/data'), timeout: 960 });
    expect(runHooksCommand('install', deps)).toBe(0);
    expect(lines.pop()).toContain('没有改动');
    expect(runHooksCommand('status', deps)).toBe(0);
    expect(lines.pop()).toContain('已装');
    expect(runHooksCommand('uninstall', deps)).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(original);
    expect(runHooksCommand('nope', deps)).toBe(2);
  });
});

/** Runs the hook `wb-bot hooks install` writes, with a payload on stdin. */
function runGlobalHook(dataDir: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const entry = claudeHookEntryPath(new URL('../../apps/wb-bot/src/cli/hooks.ts', import.meta.url).href);
  const child = spawn('/bin/sh', ['-c', hookCommand(entry, dataDir)], { env: { PATH: process.env['PATH'], ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stdin.end(JSON.stringify(payload));
  return new Promise((resolve) => child.once('close', () => resolve(out)));
}

describe('the hook in ~/.claude/settings.json', () => {
  const owner = (dataDir: string) => ({ dataDir, botId: 'bot', sessionId: 'bot:ou_a:t1', userOpenId: 'ou_a', threadId: 't1', agentId: 'claude-code' });
  const bash = { hook_event_name: 'PermissionRequest', session_id: 'sess-adopted', permission_mode: 'default', cwd: '/w', tool_name: 'Bash', tool_input: { command: 'touch x' } };

  it('stays out of the way of any claude the bot has not adopted, or that has no run going', async () => {
    const dataDir = tempDir('wb-ghook-');
    expect(await runGlobalHook(dataDir, bash)).toBe('');
    writeResidentRecord(residentDir(dataDir, 'bot'), {
      key: 'k1', name: 'adopted-k1', cwd: '/w', launchHash: 'adopted', sessionId: 'sess-adopted', claudePid: 1, createdAt: 1, lastUsedAt: 1,
      turn: null, adopted: { pane: '%1', socket: '/nonexistent' }, owner: owner(dataDir),
    });
    expect(await runGlobalHook(dataDir, bash)).toBe('');
    // A claude the bot started has its own hook.
    expect(await runGlobalHook(dataDir, bash, { WB_RESIDENT_FILE: '/x' })).toBe('');
    expect(new ApprovalRequestStore(dataDir).listPending()).toEqual([]);
  }, 30_000);

  it('asks on a card for an adopted claude while a run of the bot goes on', async () => {
    const dataDir = tempDir('wb-ghook-');
    writeResidentRecord(residentDir(dataDir, 'bot'), {
      key: 'k1', name: 'adopted-k1', cwd: '/w', launchHash: 'adopted', sessionId: 'sess-adopted', claudePid: 1, createdAt: 1, lastUsedAt: 1,
      turn: { runId: 'run-1', replyMessageId: 'card-1', sourceMessageId: 'om_1', startedAt: 1 }, adopted: { pane: '%1', socket: '/nonexistent' }, owner: owner(dataDir),
    });
    const hook = runGlobalHook(dataDir, bash);
    let request = undefined as ReturnType<ApprovalRequestStore['listPending']>[number] | undefined;
    for (let i = 0; i < 100 && !request; i++) {
      request = new ApprovalRequestStore(dataDir).listPending()[0];
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(request).toMatchObject({ anchor: 'toolPermission', runId: 'run-1', replyMessageId: 'card-1', userOpenId: 'ou_a', threadId: 't1' });
    new ApprovalRequestStore(dataDir).resolve(request!.requestId, { status: 'approved', reason: 'approved by configured approver', resolvedAt: new Date().toISOString(), resolvedBy: 'ou_a' });
    expect(JSON.parse(await hook)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  }, 30_000);
});

const WB_RUNNER_MAIN = fileURLToPath(new URL('../../packages/core/src/runner/wb-runner-main.ts', import.meta.url));
const FAKE_TUI = fileURLToPath(new URL('../fixtures/fake-claude-tui.mjs', import.meta.url));

class InstalledClaude extends ClaudeCodeAgent {
  override async isAvailable(): Promise<boolean> { return true; }
}

async function waitFor(check: () => boolean, ms = 30_000, context: () => string = () => ''): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out ${context()}`.trim());
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!hasTmux())('/adopt of a claude running in the user\'s tmux', () => {
  let botId = '';
  let tmuxDir = '';

  beforeEach(() => {
    botId = `ad${process.pid}x${Math.floor(Math.random() * 1e6)}`;
    // The "user's own" tmux server lives here, not in the real one.
    tmuxDir = tempDir('wb-usertmux-');
    process.env['TMUX_TMPDIR'] = tmuxDir;
    delete process.env['TMUX'];
    process.env['WB_CLAUDE_BACKEND'] = 'resident';
  });

  afterEach(() => {
    for (const args of [['-L', residentSocket(botId), 'kill-server'], ['kill-server']]) {
      try {
        execFileSync('tmux', args, { stdio: 'ignore', env: { ...process.env, TMUX_TMPDIR: tmuxDir } });
      } catch {
        // no server
      }
    }
  });

  it('takes over the pane, types into it, posts what is typed on the computer, and lets go on /detach', async () => {
    const dataDir = tempDir('wb-adopt-');
    const work = tempDir('wb-adopt-work-');
    const claudeDir = join(dataDir, 'claude-config');
    mkdirSync(claudeDir, { recursive: true });
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    process.env['WB_CLAUDE_COMMAND'] = `${process.execPath} ${FAKE_TUI}`;
    execFileSync('tmux', ['new-session', '-d', '-s', 'mine', '-x', '120', '-y', '30', '-c', work, '-e', `CLAUDE_CONFIG_DIR=${claudeDir}`, process.execPath, FAKE_TUI]);
    await waitFor(() => existsSync(join(claudeDir, 'sessions')) && readdirSync(join(claudeDir, 'sessions')).length > 0);

    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const cards: Array<{ id: string; card: string }> = [];
    let replies = 0;
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new InstalledClaude(), command: 'claude' }]), store, {
      async replyCard(_id, card) { replies += 1; cards.push({ id: `card-${replies}`, card: JSON.stringify(card) }); return `card-${replies}`; },
      async updateCard(id, card) { cards.push({ id, card: JSON.stringify(card) }); },
      async replyText() { return 'text-1'; },
    }, dataDir, 'auto', { dataDir, wbRunnerMainPath: WB_RUNNER_MAIN, botId });
    const text = () => cards.map((entry) => entry.card).join('\n');
    const idle = () => !(handler as unknown as { activeSessions: Map<string, unknown> }).activeSessions.size;
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/adopt' });
      const listing = cards.at(-1)!;
      expect(listing.card).toContain('mine:0.0');
      const pane = /"action":"adopt_pane","requestId":"(%\d+)"/.exec(listing.card)?.[1];
      expect(pane).toBeDefined();
      const result = await handler.handleCardAction({ eventId: 'c1', userOpenId: 'u1', threadId: 't1', messageId: listing.id, action: 'adopt_pane', requestId: pane! });
      expect(JSON.stringify(result)).toContain('已接管');
      expect(store.getThreadBinding(botId, 'u1', 't1')?.cwd).toBe(work);

      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'from the chat' });
      await waitFor(() => text().includes('echo: from the chat') && idle(), 30_000, () => text().slice(-1500));
      // Typed into the user's claude, not one of the bot's.
      expect(readFileSync(join(claudeDir, 'launches.log'), 'utf8').trim().split('\n')).toHaveLength(1);

      execFileSync('tmux', ['send-keys', '-t', pane!, '-l', 'from the computer']);
      execFileSync('tmux', ['send-keys', '-t', pane!, 'Enter']);
      await waitFor(() => text().includes('电脑上的一轮') && text().includes('echo: from the computer'), 15_000);

      await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't1', messageId: 'm3', text: '/detach' });
      expect(cards.at(-1)!.card).toContain('已断开');
      const key = residentKey(botId, 'u1', 't1');
      expect(existsSync(join(residentDir(dataDir, botId), `${key}.json`))).toBe(false);
      // The user's claude runs on.
      expect(execFileSync('tmux', ['list-panes', '-t', pane!, '-F', '#{pane_dead}']).toString().trim()).toBe('0');
    } finally {
      handler.dispose();
      store.close();
    }
  }, 60_000);
});
