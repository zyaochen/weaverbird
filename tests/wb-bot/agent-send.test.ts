import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { parseArgs } from '../../apps/wb-bot/src/cli/parse-args.js';
import { runSendCommand } from '../../apps/wb-bot/src/cli/send.js';
import { parseSendArgs, SEND_MAX_PER_RUN, takeSendRequests, writeSendRequest } from '../../apps/wb-bot/src/agent-send/outbox.js';
import { agentSendNote, buildAgentArgs, EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { createInitialState } from '../../apps/wb-bot/src/feishu/stream-state.js';

let dir = '';

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wb-send-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('wb-bot send outbox', () => {
  it('parses text and files, resolving files against the cwd', () => {
    expect(parseSendArgs(['build', 'is', 'green', '--file', 'out/a.png', '--image', '/abs/b.pdf'], '/w')).toEqual([
      { text: 'build is green' }, { path: '/w/out/a.png' }, { path: '/abs/b.pdf' },
    ]);
    expect(() => parseSendArgs(['--file'], '/w')).toThrow('--file');
    expect(parseArgs(['send', '--help', '--bot', 'x'])).toEqual({ command: 'send', sendArgs: ['--help', '--bot', 'x'] });
  });

  it('keeps messages in order and hands each out once', () => {
    const file = join(dir, 'shot.png');
    writeFileSync(file, 'png');
    writeSendRequest(dir, 'run-1', { text: 'step 1 done' });
    writeSendRequest(dir, 'run-1', { path: file });
    expect(takeSendRequests(dir, 'run-1')).toEqual([{ text: 'step 1 done' }, { path: file }]);
    expect(takeSendRequests(dir, 'run-1')).toEqual([]);
  });

  it('refuses what cannot be sent', () => {
    expect(() => writeSendRequest(dir, 'run-1', { text: '  ' })).toThrow('空');
    expect(() => writeSendRequest(dir, 'run-1', { text: 'x'.repeat(4001) })).toThrow('4000');
    expect(() => writeSendRequest(dir, 'run-1', { path: join(dir, 'missing.txt') })).toThrow('不存在');
    expect(() => writeSendRequest(dir, '../escape', { text: 'x' })).toThrow('invalid run id');
  });

  it('only works inside a run', () => {
    const errors: string[] = [];
    expect(runSendCommand(['hi'], {}, dir, (line) => errors.push(line))).toBe(2);
    expect(errors[0]).toContain('只能在 weaverbird 起的任务里用');
    expect(runSendCommand(['hi'], { WB_DATA_DIR: dir, WB_RUN_ID: 'run-2' }, dir)).toBe(0);
    expect(takeSendRequests(dir, 'run-2')).toEqual([{ text: 'hi' }]);
    expect(runSendCommand(['--file', 'nope.txt'], { WB_DATA_DIR: dir, WB_RUN_ID: 'run-2' }, dir, () => {})).toBe(1);
  });

  it('tells claude about the command, and only through the system prompt', () => {
    const args = buildAgentArgs('claude-code', 'task', '/w', undefined, 'auto', undefined, [], { systemNote: agentSendNote('wb-bot') });
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('wb-bot send "文字"');
    expect(args.at(-1)).toBe('task');
  });
});

describe('EventHandler delivers wb-bot send messages', () => {
  function harness() {
    const texts: Array<{ id: string; text: string }> = [];
    const files: Array<{ id: string; path: string }> = [];
    const store = new BindingStore(join(dir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent() }]), store, {
      async replyCard() { return 'card-1'; },
      async updateCard() {},
      async replyText(id: string, text: string) { texts.push({ id, text }); return 'text-1'; },
      async sendLocalFile(id: string, path: string) { files.push({ id, path }); },
    }, '/tmp', undefined, { dataDir: dir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    const internals = handler as unknown as {
      sweepAgentSends(): Promise<void>;
      cleanupSession(session: unknown, userOpenId: string, threadId: string): void;
      activeSessions: Map<string, unknown>;
    };
    return { handler, store, internals, texts, files };
  }

  function session(runId: string): Record<string, unknown> {
    return {
      scopeKey: 'u1:t1:claude-code', threadId: 't1', homeGroupId: null, sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId,
      pipeline: { force: async () => {}, flush: async () => {} },
      state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code',
    };
  }

  it('posts text and files under the run\'s source message, up to the per-run limit', async () => {
    const h = harness();
    try {
      const file = join(dir, 'chart.png');
      writeFileSync(file, 'png');
      h.internals.activeSessions.set('u1:t1:claude-code', session('run-1'));
      writeSendRequest(dir, 'run-1', { text: 'halfway' });
      writeSendRequest(dir, 'run-1', { path: file });
      await h.internals.sweepAgentSends();
      expect(h.texts).toEqual([{ id: 'm1', text: 'halfway' }]);
      expect(h.files).toEqual([{ id: 'm1', path: file }]);
      for (let i = 0; i < SEND_MAX_PER_RUN + 5; i++) writeSendRequest(dir, 'run-1', { text: `n${i}` });
      await h.internals.sweepAgentSends();
      expect(h.texts.length + h.files.length).toBe(SEND_MAX_PER_RUN);
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });

  it('sends what was queued right before the run ended, then removes the outbox', async () => {
    const h = harness();
    try {
      const s = session('run-9');
      h.internals.activeSessions.set('u1:t1:claude-code', s);
      writeSendRequest(dir, 'run-9', { text: 'last words' });
      h.internals.cleanupSession(s, 'u1', 't1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.texts).toEqual([{ id: 'm1', text: 'last words' }]);
      expect(existsSync(join(dir, 'agent-send', 'run-9'))).toBe(false);
    } finally {
      h.handler.dispose();
      h.store.close();
    }
  });
});
