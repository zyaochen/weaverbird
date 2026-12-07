import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { AskRequestStore } from '../../apps/wb-bot/src/agent-ask/store.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler, parseQuietNoticeMs } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { renderCard } from '../../apps/wb-bot/src/feishu/card-renderer.js';
import { createInitialState, reduceStreamState, type StreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';

const MINUTE = 60_000;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Session = { runId: string; state: StreamState; quietReminded?: boolean; waitReminded?: boolean };

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-quiet-'));
  roots.push(dataDir);
  const texts: Array<{ id: string; text: string }> = [];
  const flushed: string[] = [];
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
    async replyCard() { return 'card-1'; },
    async updateCard() {},
    async replyText(id, text) { texts.push({ id, text }); return 'text-1'; },
  }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
  const internals = handler as unknown as { sweepQuietRuns(now: number): Promise<void>; activeSessions: Map<string, unknown>; residentWaitingFor(): string | null };
  const terminal = { waitingFor: null as string | null };
  internals.residentWaitingFor = () => terminal.waitingFor;
  const now = Date.now();
  const session: Session & Record<string, unknown> = {
    scopeKey: 'u1:t1:claude-code', threadId: 't1', homeGroupId: null, sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId: 'run-1',
    pipeline: { force: async () => {}, flush: async (card: unknown) => { flushed.push(JSON.stringify(card)); } },
    state: { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), lastProgressAt: now },
    extraMessageIds: [], startedAt: now, agentId: 'claude-code',
  };
  internals.activeSessions.set('u1:t1:claude-code', session);
  return {
    dataDir, texts, flushed, session, now, terminal,
    sweep: (at: number) => internals.sweepQuietRuns(at),
    close() { handler.dispose(); store.close(); },
  };
}

describe('quiet run notice', () => {
  it('notes a quiet run on the card from 5 minutes and reminds the thread once at 15', async () => {
    const t = setup();
    try {
      await t.sweep(t.now + 4 * MINUTE);
      expect(t.session.state.quietMinutes).toBeUndefined();
      expect(t.flushed).toHaveLength(0);

      await t.sweep(t.now + 6 * MINUTE);
      expect(t.session.state.quietMinutes).toBe(6);
      expect(t.flushed.at(-1)).toContain('已 6 分钟没有新输出');
      await t.sweep(t.now + 6 * MINUTE + 5_000);
      expect(t.flushed).toHaveLength(1);
      expect(t.texts).toHaveLength(0);

      await t.sweep(t.now + 16 * MINUTE);
      await t.sweep(t.now + 20 * MINUTE);
      expect(t.texts).toHaveLength(1);
      expect(t.texts[0]).toMatchObject({ id: 'reply-1' });
      expect(t.texts[0]!.text).toContain('16 分钟没有新输出');
      expect(t.texts[0]!.text).toContain('<at user_id="u1"></at>');
    } finally {
      t.close();
    }
  });

  it('clears the note when the agent shows progress again', async () => {
    const t = setup();
    try {
      await t.sweep(t.now + 6 * MINUTE);
      t.session.state = reduceStreamState(t.session.state, { type: 'tool_result', id: 'x', output: 'ok', isError: false });
      expect(t.session.state.quietMinutes).toBeUndefined();
      expect(JSON.stringify(renderCard(t.session.state))).not.toContain('没有新输出');
    } finally {
      t.close();
    }
  });

  it('leaves a run waiting for an answer alone', async () => {
    const t = setup();
    try {
      new AskRequestStore(t.dataDir).create({ runId: 'run-1', botId: 'default', userOpenId: 'u1', threadId: 't1', replyMessageId: 'reply-1', agentId: 'claude-code', questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }] }] });
      await t.sweep(t.now + 20 * MINUTE);
      expect(t.session.state.quietMinutes).toBeUndefined();
      expect(t.texts).toHaveLength(0);
    } finally {
      t.close();
    }
  });

  it('says what claude waits on in its terminal once it has been up over two sweeps, and reminds once', async () => {
    const t = setup();
    try {
      t.terminal.waitingFor = 'dialog open';
      await t.sweep(t.now + 5_000);
      expect(t.session.state.waitingFor).toBeUndefined();
      expect(t.flushed).toHaveLength(0);

      await t.sweep(t.now + 10_000);
      expect(t.session.state.waitingFor).toBe('dialog open');
      expect(t.flushed.at(-1)).toContain('claude 在终端里等一个答复: 选择框或面板');
      expect(t.texts).toHaveLength(1);
      expect(t.texts[0]!.text).toContain('<at user_id="u1"></at>');
      expect(t.texts[0]!.text).toContain('/keys');

      // Waiting on the user is not a quiet run.
      await t.sweep(t.now + 20 * MINUTE);
      expect(t.session.state.quietMinutes).toBeUndefined();
      expect(t.texts).toHaveLength(1);

      t.terminal.waitingFor = null;
      await t.sweep(t.now + 20 * MINUTE + 5_000);
      expect(t.session.state.waitingFor).toBeUndefined();
      expect(t.flushed.at(-1)).not.toContain('claude 在终端里等一个答复');
    } finally {
      t.close();
    }
  });

  it('leaves a dialog that has a card to that card', async () => {
    const t = setup();
    try {
      t.terminal.waitingFor = 'permission prompt';
      await t.sweep(t.now + 5_000);
      new AskRequestStore(t.dataDir).create({ runId: 'run-1', botId: 'default', userOpenId: 'u1', threadId: 't1', replyMessageId: 'reply-1', agentId: 'claude-code', questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }] }] });
      await t.sweep(t.now + 10_000);
      await t.sweep(t.now + 15_000);
      expect(t.session.state.waitingFor).toBeUndefined();
      expect(t.texts).toHaveLength(0);
    } finally {
      t.close();
    }
  });

  it('drops the terminal wait from the card when claude goes on', async () => {
    const t = setup();
    try {
      t.terminal.waitingFor = 'permission prompt';
      await t.sweep(t.now + 5_000);
      await t.sweep(t.now + 10_000);
      expect(JSON.stringify(renderCard(t.session.state))).toContain('权限确认');
      t.session.state = reduceStreamState(t.session.state, { type: 'tool_result', id: 'x', output: 'ok', isError: false });
      expect(t.session.state.waitingFor).toBeUndefined();
    } finally {
      t.close();
    }
  });

  it('reads WB_QUIET_NOTICE_MS', () => {
    expect(parseQuietNoticeMs(undefined)).toBe(5 * MINUTE);
    expect(parseQuietNoticeMs('60000')).toBe(MINUTE);
    expect(parseQuietNoticeMs('-1')).toBe(5 * MINUTE);
    expect(parseQuietNoticeMs('abc')).toBe(5 * MINUTE);
  });
});
