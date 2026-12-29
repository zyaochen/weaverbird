import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apiErrorCode, contextWindowOf, localCommandOutput, TranscriptReader, TurnTracker, type TranscriptRecord } from '../../packages/core/src/resident/transcript.js';
import { commandRequestsBypass, detectSetupPage, detectStartupDialog, ensureResidentSession, launchHash, ResidentStartError } from '../../packages/core/src/resident/session.js';
import type { Tmux } from '../../packages/core/src/resident/tmux.js';
import { parseResidentTurnArgs, residentTurnArgs } from '../../packages/core/src/resident/resident-turn-main.js';
import { TranscriptWakeup } from '../../packages/core/src/resident/turn.js';
import {
  readResidentRecord,
  residentKey,
  residentRecordPath,
  withResidentTurn,
  writeResidentRecord,
} from '../../packages/core/src/resident/registry.js';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-resident-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const user = (content: unknown): TranscriptRecord => ({ type: 'user', message: { role: 'user', content } });
const assistant = (id: string, content: unknown[], extra: TranscriptRecord = {}): TranscriptRecord => ({
  type: 'assistant',
  message: { id, role: 'assistant', content, usage: { input_tokens: 7, output_tokens: 3 } },
  ...extra,
});
const turnDuration: TranscriptRecord = { type: 'system', subtype: 'turn_duration', durationMs: 100, isSidechain: false };

describe('TranscriptReader', () => {
  it('returns complete lines only and keeps a line being written for the next read', () => {
    const path = join(dir, 's.jsonl');
    writeFileSync(path, '{"type":"user","n":1}\n{"type":"assi');
    const reader = new TranscriptReader(path);
    expect(reader.read()).toEqual([{ type: 'user', n: 1 }]);
    appendFileSync(path, 'stant","n":2}\n');
    expect(reader.read()).toEqual([{ type: 'assistant', n: 2 }]);
    expect(reader.read()).toEqual([]);
  });

  it('starts from an offset and reads nothing from a missing file', () => {
    const path = join(dir, 's.jsonl');
    const reader = new TranscriptReader(path);
    expect(reader.read()).toEqual([]);
    writeFileSync(path, '{"a":1}\n');
    const later = new TranscriptReader(path, TranscriptReader.sizeOf(path));
    appendFileSync(path, '{"b":2}\n');
    expect(later.read()).toEqual([{ b: 2 }]);
  });

  it('keeps a multi-byte character split across reads intact', () => {
    const path = join(dir, 's.jsonl');
    const line = Buffer.from('{"t":"潮汐"}\n', 'utf8');
    writeFileSync(path, line.subarray(0, 8));
    const reader = new TranscriptReader(path);
    expect(reader.read()).toEqual([]);
    appendFileSync(path, line.subarray(8));
    expect(reader.read()).toEqual([{ t: '潮汐' }]);
  });

  it('tells the byte offset each record starts at, across reads', () => {
    const path = join(dir, 's.jsonl');
    const first = '{"t":"潮汐"}\n';
    const second = '{"n":2}\n';
    writeFileSync(path, `${first}\n${second}{"n":`);
    const reader = new TranscriptReader(path);
    expect(reader.readEntries()).toEqual([
      { record: { t: '潮汐' }, offset: 0 },
      { record: { n: 2 }, offset: Buffer.byteLength(first) + 1 },
    ]);
    appendFileSync(path, '3}\n');
    expect(reader.readEntries()).toEqual([{ record: { n: 3 }, offset: Buffer.byteLength(first) + 1 + Buffer.byteLength(second) }]);
    expect(reader.consumed).toBe(TranscriptReader.sizeOf(path));
  });
});

describe('TurnTracker', () => {
  it('maps a plain turn and ends it at turn_duration', () => {
    const tracker = new TurnTracker();
    const events = [
      user('Reply PONG'),
      { type: 'attachment', attachment: { type: 'skill_listing' } },
      assistant('m1', [{ type: 'thinking', thinking: 'hm' }]),
      assistant('m1', [{ type: 'text', text: 'PONG' }]),
      turnDuration,
    ].flatMap((record) => tracker.push(record));
    expect(events).toEqual([{ type: 'thinking', delta: 'hm' }, { type: 'text', delta: 'PONG' }]);
    expect(tracker.ended).toBe(true);
    tracker.finish();
    expect(tracker.outcome).toEqual({ kind: 'done' });
    expect(tracker.usageEvent()).toEqual({ type: 'usage', inputTokens: 7, outputTokens: 3, contextTokens: 7 });
  });

  it('takes the last assistant record claude writes after turn_duration, and stops at the next prompt', () => {
    const tracker = new TurnTracker();
    tracker.push(user('Say ONE'));
    tracker.push(assistant('m1', [{ type: 'thinking', thinking: '' }]));
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
    expect(tracker.outcome).toBeNull();
    expect(tracker.push(assistant('m1', [{ type: 'text', text: 'ONE' }]))).toEqual([{ type: 'text', delta: 'ONE' }]);
    expect(tracker.push(user('typed in the terminal'))).toEqual([]);
    expect(tracker.outcome).toEqual({ kind: 'done' });
  });

  it('ignores what was written before the prompt', () => {
    const tracker = new TurnTracker();
    expect(tracker.push(assistant('old', [{ type: 'text', text: 'old answer' }]))).toEqual([]);
    tracker.push(turnDuration);
    expect(tracker.outcome).toBeNull();
    expect(tracker.submitted).toBe(false);
  });

  it('maps tool calls and their results and knows when one is still running', () => {
    const tracker = new TurnTracker();
    tracker.push(user('run it'));
    expect(tracker.push(assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]))).toEqual([
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ]);
    expect(tracker.toolRunning).toBe(true);
    expect(tracker.push(user([{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }]))).toEqual([
      { type: 'tool_result', id: 't1', output: 'a.txt', isError: false },
    ]);
    expect(tracker.toolRunning).toBe(false);
  });

  it('runs on past turn_duration until a prompt typed ahead has been answered', () => {
    const tracker = new TurnTracker();
    tracker.push(user('Write a story'));
    tracker.expect('Then say OK');
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: 'Then say OK' });
    tracker.push(assistant('m1', [{ type: 'text', text: 'story' }]));
    tracker.push({ type: 'queue-operation', operation: 'dequeue' });
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(false);
    tracker.push(user('Then say OK'));
    tracker.push(assistant('m2', [{ type: 'text', text: 'OK' }]));
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
    expect(tracker.usageEvent()).toEqual({ type: 'usage', inputTokens: 14, outputTokens: 6, contextTokens: 7 });
  });

  it('goes on when a prompt is typed ahead just as the turn ended', () => {
    const tracker = new TurnTracker();
    tracker.push(user('first'));
    tracker.push(assistant('m1', [{ type: 'text', text: 'one' }]));
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
    // The bot announced it before claude wrote anything of it.
    tracker.expect('second');
    expect(tracker.ended).toBe(false);
    expect(tracker.push(user('second'))).toEqual([]);
    expect(tracker.outcome).toBeNull();
    expect(tracker.handedOver).toBe(false);
    expect(tracker.push(assistant('m2', [{ type: 'text', text: 'two' }]))).toEqual([{ type: 'text', delta: 'two' }]);
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
    expect(tracker.pendingCount).toBe(0);
  });

  it('hands over at a prompt that is not its own', () => {
    const tracker = new TurnTracker();
    tracker.push(user('first'));
    tracker.push(turnDuration);
    expect(tracker.handedOver).toBe(false);
    tracker.push(user('<task-notification>\n<summary>done</summary>\n</task-notification>'));
    expect(tracker.handedOver).toBe(true);
    expect(tracker.outcome).toEqual({ kind: 'done' });
  });

  it('stops waiting for a prompt typed ahead that was taken back or never taken', () => {
    const tracker = new TurnTracker();
    tracker.push(user('first'));
    tracker.expect('held back');
    tracker.expect('lost');
    tracker.unexpect('held  back ');
    expect(tracker.pendingCount).toBe(1);
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(false);
    expect(tracker.dropPending()).toBe(1);
    expect(tracker.pendingCount).toBe(0);
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
  });

  it('takes nothing of the turn our prompt queued behind', () => {
    const tracker = new TurnTracker();
    tracker.expectBehind('Which word?');
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: 'Which word?' });
    expect(tracker.submitted).toBe(true);
    expect(tracker.push(assistant('m0', [{ type: 'text', text: 'OK' }]))).toEqual([]);
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(false);
    tracker.push(user('Which word?'));
    expect(tracker.push(assistant('m1', [{ type: 'text', text: 'KIWI' }]))).toEqual([{ type: 'text', delta: 'KIWI' }]);
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
    expect(tracker.usageEvent()).toEqual({ type: 'usage', inputTokens: 7, outputTokens: 3, contextTokens: 7 });
  });

  it('counts a prompt claude takes in the middle of the turn', () => {
    const tracker = new TurnTracker();
    tracker.push(user('Run three commands'));
    tracker.expect('Add BANANA');
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: 'Add BANANA' });
    tracker.push({ type: 'queue-operation', operation: 'remove' });
    tracker.push({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'Add BANANA', commandMode: 'prompt' } });
    tracker.push(assistant('m1', [{ type: 'text', text: 'done, BANANA' }]));
    tracker.push(turnDuration);
    expect(tracker.ended).toBe(true);
  });

  it('confirms a prompt typed while claude was busy from its enqueue record', () => {
    const tracker = new TurnTracker();
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>x</task-notification>' });
    expect(tracker.submitted).toBe(false);
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: 'hello' });
    expect(tracker.submitted).toBe(true);
  });

  it('shows what a command claude ran itself printed', () => {
    const command = user('<command-name>/reload-plugins</command-name>\n<command-message>reload-plugins</command-message>\n<command-args></command-args>');
    const printed = (content: string): TranscriptRecord => ({ type: 'system', subtype: 'local_command', content, isMeta: false });
    const tracker = new TurnTracker();
    // Of a command run before this turn.
    expect(tracker.push(printed('<local-command-stdout>old</local-command-stdout>'))).toEqual([]);
    tracker.push(command);
    expect(tracker.submitted).toBe(true);
    expect(tracker.push(printed('<local-command-stdout>\u001b[1mReloaded:\u001b[22m 0 plugins · 6 agents</local-command-stdout>'))).toEqual([
      { type: 'text', delta: 'Reloaded: 0 plugins · 6 agents' },
    ]);
    expect(tracker.push(printed('<local-command-stdout></local-command-stdout>'))).toEqual([]);
    expect(tracker.push(printed('<local-command-stderr>no such plugin</local-command-stderr>'))).toEqual([{ type: 'text', delta: '\n\nno such plugin' }]);
    expect(tracker.ended).toBe(false);

    const afterAnswer = new TurnTracker();
    afterAnswer.push(user('hi'));
    afterAnswer.push(assistant('m1', [{ type: 'text', text: 'hello' }]));
    expect(afterAnswer.push(printed('<local-command-stdout>done</local-command-stdout>'))).toEqual([{ type: 'text', delta: '\n\ndone' }]);

    expect(localCommandOutput('<local-command-stdout> a \n</local-command-stdout><local-command-stderr>b</local-command-stderr>')).toBe('a\nb');
    expect(localCommandOutput('<command-name>/cost</command-name>')).toBe('');
    expect(localCommandOutput([{ type: 'text', text: 'x' }])).toBe('');
  });

  it('takes nothing a command printed in the turn our prompt queued behind', () => {
    const tracker = new TurnTracker();
    tracker.expectBehind('Which word?');
    tracker.push({ type: 'queue-operation', operation: 'enqueue', content: 'Which word?' });
    expect(tracker.push({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Compacted</local-command-stdout>' })).toEqual([]);
  });

  it('ends as interrupted on the Esc marker', () => {
    const tracker = new TurnTracker();
    tracker.push(user('Write an essay'));
    expect(tracker.push(assistant('m1', [{ type: 'text', text: 'partial' }], { message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: 'partial' }] } }))).toEqual([
      { type: 'text', delta: 'partial' },
    ]);
    tracker.push(user([{ type: 'text', text: '[Request interrupted by user]' }]));
    expect(tracker.outcome).toEqual({ kind: 'interrupted' });
  });

  it('turns an API error record into an error outcome', () => {
    const tracker = new TurnTracker();
    tracker.push(user('hi'));
    expect(tracker.push(assistant('m1', [{ type: 'text', text: 'API Error: 529 overloaded' }], { isApiErrorMessage: true }))).toEqual([]);
    tracker.push(turnDuration);
    tracker.finish();
    expect(tracker.outcome).toEqual({ kind: 'error', message: 'API Error: 529 overloaded' });
  });

  it('does not take a background task notification for the prompt', () => {
    const tracker = new TurnTracker();
    tracker.push(user('<task-notification>\n<task-id>b1</task-id>'));
    expect(tracker.submitted).toBe(false);
  });
});

describe('context use', () => {
  const reads = (id: string, usage: Record<string, number>, extra: TranscriptRecord = {}): TranscriptRecord => ({
    type: 'assistant',
    message: { id, role: 'assistant', content: [{ type: 'text', text: 'x' }], usage },
    ...extra,
  });

  it('reports what the last request of the conversation read, cache included', () => {
    const tracker = new TurnTracker();
    tracker.push(user('go'));
    tracker.push(reads('m1', { input_tokens: 10, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2000, output_tokens: 5 }));
    tracker.push(reads('m2', { input_tokens: 12, cache_read_input_tokens: 42_000, cache_creation_input_tokens: 988, output_tokens: 6 }));
    // A subagent's context is its own, and a message claude made up read nothing.
    tracker.push(reads('s1', { input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 1 }, { isSidechain: true }));
    tracker.push(reads('m3', { input_tokens: 0, output_tokens: 0 }));
    expect(tracker.usageEvent('sonnet')).toEqual({ type: 'usage', inputTokens: 27, outputTokens: 12, contextTokens: 43_000, contextWindow: 200_000 });
    expect(tracker.usageEvent()).toEqual({ type: 'usage', inputTokens: 27, outputTokens: 12, contextTokens: 43_000 });
  });

  it('knows the window only when the model does', () => {
    expect(contextWindowOf('opus[1m]', 1000)).toBe(1_000_000);
    expect(contextWindowOf('sonnet', 1000)).toBe(200_000);
    expect(contextWindowOf('sonnet', 250_000)).toBe(1_000_000);
    expect(contextWindowOf(undefined, 1000)).toBeUndefined();
    expect(contextWindowOf(undefined, 250_000)).toBe(1_000_000);
  });
});

describe('API errors', () => {
  it('sorts the messages claude prints into quota, login, context and the rest', () => {
    expect(apiErrorCode("You've hit your weekly limit · resets Mon 9am")).toBe('rate_limit');
    expect(apiErrorCode("You've hit your monthly spend limit.")).toBe('rate_limit');
    expect(apiErrorCode("You're out of usage credits · Your org is out of usage · contact your admin")).toBe('rate_limit');
    expect(apiErrorCode('Credit balance is too low')).toBe('rate_limit');
    expect(apiErrorCode('Invalid API key · Fix external API key')).toBe('auth');
    expect(apiErrorCode('OAuth token revoked · Please run /login')).toBe('auth');
    expect(apiErrorCode('Prompt is too long')).toBe('context_length');
    expect(apiErrorCode('API Error: 500 {"type":"error"}')).toBe('crashed');
  });
});

describe('startup dialogs', () => {
  it('recognises the trust prompt and the bypass warning', () => {
    expect(detectStartupDialog('Quick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder')).toBe('trust');
    expect(detectStartupDialog('WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept')).toBe('bypass');
    expect(detectStartupDialog('❯ \n  ? for shortcuts')).toBeNull();
  });

  it('recognises the pages a person has to go through once', () => {
    expect(detectSetupPage(" Let's get started.\n Choose the text style that looks best with your terminal\n ❯ 2. Dark mode ✔")).toBe('theme');
    expect(detectSetupPage(' Select login method:\n ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise')).toBe('login');
    expect(detectSetupPage(" Browser didn't open? Use the url below to sign in (c to copy)\n Paste code here if prompted >")).toBe('login');
    expect(detectSetupPage(' Detected a custom API key in your environment\n Do you want to use this API key?\n ❯ 2. No (recommended)')).toBe('api-key');
    expect(detectSetupPage(' Security notes:\n 1. Claude can make mistakes\n Press Enter to continue…')).toBe('security-notes');
    expect(detectSetupPage('❯ \n  ? for shortcuts')).toBeNull();
    expect(detectSetupPage('Quick safety check: Is this a project you created or one you trust?')).toBeNull();
  });

  it('detects when a launch command explicitly requested bypass permissions', () => {
    expect(commandRequestsBypass(['claude', '--dangerously-skip-permissions'])).toBe(true);
    expect(commandRequestsBypass(['claude', '--allow-dangerously-skip-permissions'])).toBe(true);
    expect(commandRequestsBypass(['claude', '--permission-mode', 'bypassPermissions'])).toBe(true);
    expect(commandRequestsBypass(['claude', '--permission-mode=bypassPermissions'])).toBe(true);
    expect(commandRequestsBypass(['claude', '--permission-mode', 'default'])).toBe(false);
    expect(commandRequestsBypass(['claude', '--permission-mode', 'plan'])).toBe(false);
  });

  it('refuses an unsolicited Bypass Permissions dialog and caps retries at 3 when requested', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-bypass-guard-'));
    try {
      const bypassScreen = 'WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept';
      const makeFakeTmux = (sentKeys: string[][], killed: string[]) => ({
        async hasSession() { return false; },
        async listSessions() { return []; },
        async killSession(name: string) { killed.push(name); },
        async newSession() {},
        async paneInfo() { return { pid: 123, dead: false, deadStatus: null }; },
        async capture() { return bypassScreen; },
        async sendKeys(_target: string, ...keys: string[]) { sentKeys.push(keys); },
        async bracketedPaste() { return false; },
      }) as unknown as Tmux;

      let now = 0;
      const fakeClock = {
        now: () => now,
        sleep: async (ms: number) => { now += ms; },
      };

      const sent1: string[][] = [];
      const killed1: string[] = [];
      await expect(ensureResidentSession({
        tmux: makeFakeTmux(sent1, killed1),
        dir,
        key: 'k-unsolicited',
        name: 'wb-k-unsolicited',
        cwd: dir,
        command: ['claude', '--permission-mode', 'default'],
        env: {},
        clock: fakeClock,
        findClaude: () => null,
      })).rejects.toThrow(/did not request/i);
      expect(sent1).toEqual([]);
      expect(killed1).toContain('wb-k-unsolicited');

      const sent2: string[][] = [];
      const killed2: string[] = [];
      await expect(ensureResidentSession({
        tmux: makeFakeTmux(sent2, killed2),
        dir,
        key: 'k-stuck',
        name: 'wb-k-stuck',
        cwd: dir,
        command: ['claude', '--permission-mode', 'bypassPermissions'],
        env: {},
        clock: fakeClock,
        findClaude: () => null,
      })).rejects.toThrow(ResidentStartError);
      expect(sent2).toEqual([['Down', 'Enter'], ['Down', 'Enter'], ['Down', 'Enter']]);
      expect(killed2).toContain('wb-k-stuck');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('launch hash', () => {
  it('changes with the command, the cwd and the model env, not with other env', () => {
    const base = launchHash(['claude', '--model', 'opus'], '/a', { ANTHROPIC_MODEL: 'x', WB_RUN_ID: 'r1' });
    expect(launchHash(['claude', '--model', 'opus'], '/a', { ANTHROPIC_MODEL: 'x', WB_RUN_ID: 'r2' })).toBe(base);
    expect(launchHash(['claude', '--model', 'sonnet'], '/a', { ANTHROPIC_MODEL: 'x' })).not.toBe(base);
    expect(launchHash(['claude', '--model', 'opus'], '/b', { ANTHROPIC_MODEL: 'x' })).not.toBe(base);
    expect(launchHash(['claude', '--model', 'opus'], '/a', { ANTHROPIC_MODEL: 'y' })).not.toBe(base);
  });
});

describe('resident-turn-main args', () => {
  it('round-trips and requires the run fields', () => {
    const args = {
      dir: '/d', key: 'k1', socket: 'wb-x', tmuxConfig: '/d/tmux.conf', runId: 'r', replyId: 'om_r', sourceId: 'om_s',
      token: 'tok', fork: 'tip', max: 4, model: 'opus', command: ['claude', '--settings', '/s.json'],
    };
    expect(parseResidentTurnArgs(residentTurnArgs(args))).toEqual(args);
    expect(() => parseResidentTurnArgs(['--dir', '/d', '--', 'claude'])).toThrow(/--key is required/);
    expect(() => parseResidentTurnArgs(['--bogus', 'x', '--', 'claude'])).toThrow(/unknown flag/);
  });
});

describe('registry', () => {
  it('derives a stable key per conversation', () => {
    expect(residentKey('b', 'ou_1', 't1')).toBe(residentKey('b', 'ou_1', 't1'));
    expect(residentKey('b', 'ou_1', 't1')).not.toBe(residentKey('b', 'ou_2', 't1'));
    expect(residentKey('b', 'ou_1', 't1')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('gives a process inside the claude the current turn', () => {
    writeResidentRecord(dir, {
      key: 'k1', name: 'wb-k1', cwd: '/x', launchHash: 'h', sessionId: 's', claudePid: 1, createdAt: 0, lastUsedAt: 0,
      turn: { runId: 'run-2', replyMessageId: 'om_card2', sourceMessageId: 'om_msg2', startedAt: 5 },
    });
    const path = residentRecordPath(dir, 'k1');
    expect(readResidentRecord(path)?.turn?.runId).toBe('run-2');
    const env = withResidentTurn({ WB_RESIDENT_FILE: path, WB_RUN_ID: 'run-1', WB_APPROVAL_RUN_ID: 'run-1', WB_APPROVAL_REPLY_MESSAGE_ID: 'om_card1', OTHER: 'x' });
    expect(env).toMatchObject({ WB_RUN_ID: 'run-2', WB_APPROVAL_RUN_ID: 'run-2', WB_APPROVAL_REPLY_MESSAGE_ID: 'om_card2', WB_APPROVAL_SOURCE_MESSAGE_ID: 'om_msg2', OTHER: 'x' });
    expect(withResidentTurn({ WB_RUN_ID: 'run-1' })).toEqual({ WB_RUN_ID: 'run-1' });
  });
});

describe('TranscriptWakeup', () => {
  it('wakes up immediately on transcript writes and falls back cleanly when the directory is missing', async () => {
    const file = join(dir, 'live.jsonl');
    writeFileSync(file, '');
    const wakeup = new TranscriptWakeup(file, true);
    try {
      const start = Date.now();
      const waiting = wakeup.wait(1500, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
      setTimeout(() => appendFileSync(file, '{"type":"assistant"}\n'), 30);
      await waiting;
      expect(Date.now() - start).toBeLessThan(800);
    } finally {
      wakeup.close();
    }

    // Missing directory: falls back to the caller-supplied sleep without throwing.
    const missing = new TranscriptWakeup(join(dir, 'does-not-exist', 'x.jsonl'), true);
    let slept = 0;
    try {
      await missing.wait(42, async (ms) => { slept = ms; });
      expect(slept).toBe(42);
    } finally {
      missing.close();
    }
  });
});
