import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { APPROVAL_REQUEST_STATUS } from '../../packages/core/src/approval-gate/contracts.js';
import { ApprovalRequestStore } from '../../apps/wb-bot/src/approval-gate/store.js';
import { HOOK_GONE_REASON, RUN_ENDED_REASON, renderApprovalResolvedCard } from '../../apps/wb-bot/src/approval-gate/cards.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler, runEndReason } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { renderCard } from '../../apps/wb-bot/src/feishu/card-renderer.js';
import { createInitialState, reduceStreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';
import { runStopSignalPath } from '../../packages/core/src/paths.js';
import { readStopReason, stopMessage } from '../../packages/core/src/runner/stop-signal.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pendingRequest(dataDir: string, runId: string, extra: { anchor?: 'envVarChange' | 'toolPermission'; hookPid?: number } = {}): string {
  const store = new ApprovalRequestStore(dataDir);
  const request = store.create({
    runId, botId: 'default', sessionId: 'sid', userOpenId: 'u1', threadId: 't1', sourceMessageId: 'm1', replyMessageId: 'reply-1', agentId: 'claude-code', cwd: '/repo',
    match: { anchor: extra.anchor ?? 'envVarChange', approverPolicy: 'owner', timeoutMs: 30 * 60 * 1000, toolName: 'Write', toolInput: { file_path: '/repo/.env' }, summary: '/repo/.env', resource: '/repo/.env' },
    ...(extra.hookPid ? { hookPid: extra.hookPid } : {}),
  });
  store.markDispatched(request.requestId, 'group_card', `card-of-${runId}`);
  return request.requestId;
}

describe('approvals of a run that ended', () => {
  it('are voided and their cards lose the buttons; other runs keep theirs', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-approval-void-'));
    roots.push(dataDir);
    const stopped = pendingRequest(dataDir, 'run-stopped');
    const other = pendingRequest(dataDir, 'run-other');
    const updates: Array<{ id: string; card: string }> = [];
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard() { return 'reply-1'; },
      async updateCard(id, card) { updates.push({ id, card: JSON.stringify(card) }); },
      async replyText() { return 'msg-1'; },
    }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    const session = {
      scopeKey: 'u1:t1:claude-code', sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId: 'run-stopped', pipeline: { force: async () => {} },
      state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code', sessionId: 'sid',
    };
    try {
      (handler as any).cleanupSession(session, 'u1', 't1');
      await new Promise((resolve) => setTimeout(resolve, 50));
      const after = new ApprovalRequestStore(dataDir);
      expect(after.get(stopped)).toMatchObject({ status: APPROVAL_REQUEST_STATUS.EXPIRED, resolutionReason: RUN_ENDED_REASON });
      expect(after.get(other)?.status).toBe(APPROVAL_REQUEST_STATUS.PENDING_APPROVAL);
      const voided = updates.find((update) => update.id === 'card-of-run-stopped');
      expect(voided?.card).toContain('⏹ 已作废');
      expect(voided?.card).toContain('任务已经结束, 这次审批不用再处理');
      expect(voided?.card).not.toContain('approval_gate_approve');
      expect(updates.some((update) => update.id === 'card-of-run-other')).toBe(false);
    } finally {
      handler.dispose();
      store.close();
    }
  });

  it('keep the timeout wording for a plain expiry', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-approval-void-'));
    roots.push(dataDir);
    pendingRequest(dataDir, 'run-slow');
    const [expired] = new ApprovalRequestStore(dataDir).expireOverdue(new Date(Date.now() + 31 * 60 * 1000).toISOString());
    const card = JSON.stringify(renderApprovalResolvedCard(expired!));
    expect(card).toContain('⌛ 已超时');
    expect(card).not.toContain('已作废');
  });
});

describe('denying an approval', () => {
  it('ends the run, as the approval card says', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-approval-deny-'));
    roots.push(dataDir);
    const requestId = pendingRequest(dataDir, 'run-denied');
    mkdirSync(join(dataDir, 'runs', 'default', 'run-denied'), { recursive: true });
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard() { return 'reply-1'; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
    }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    (handler as any).denyStopDelayMs = 0;
    const forced: string[] = [];
    const session = {
      scopeKey: 'u1:t1:claude-code', sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId: 'run-denied',
      pipeline: { force: async (card: unknown) => { forced.push(JSON.stringify(card)); } },
      state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code', sessionId: 'sid',
    };
    (handler as any).activeSessions.set(session.scopeKey, session);
    try {
      await handler.handleCardAction({ eventId: 'e-deny', userOpenId: 'u1', threadId: 't1', messageId: 'card-of-run-denied', action: 'approval_gate_deny', requestId });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(session.state).toMatchObject({ terminalState: 'error', errorMessage: 'denied by configured approver' });
      expect(forced.at(-1)).toContain('审批被拒绝, 任务已停止');
      expect(existsSync(runStopSignalPath(dataDir, 'run-denied', 'default'))).toBe(true);
      expect(readStopReason(runStopSignalPath(dataDir, 'run-denied', 'default'))).toBe('user');
      // The runner then reports the stop; the card keeps saying why.
      const ended = reduceStreamState(session.state, { type: 'error', message: stopMessage('user') });
      expect(ended).toMatchObject({ terminalState: 'error', stopState: 'stopped', errorMessage: 'denied by configured approver' });
      // Counted as a stop: no "任务异常结束" alert.
      expect(runEndReason(ended)).toBe('cancelled');
      const finalCard = JSON.stringify(renderCard(ended));
      expect(finalCard).toContain('审批被拒绝, 任务已停止');
      expect(finalCard).not.toContain('任务已被停止');
    } finally {
      handler.dispose();
      store.close();
    }
  });
});

describe('a claude permission prompt', () => {
  function setup(prefix: string) {
    const dataDir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dataDir);
    mkdirSync(join(dataDir, 'runs', 'default', 'run-1'), { recursive: true });
    const updates: Array<{ id: string; card: string }> = [];
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard() { return 'reply-1'; },
      async updateCard(id, card) { updates.push({ id, card: JSON.stringify(card) }); },
      async replyText() { return 'msg-1'; },
    }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    return { dataDir, updates, store, handler };
  }

  it('refused on its card skips the step and leaves the run going', async () => {
    const { dataDir, store, handler } = setup('wb-perm-deny-');
    const requestId = pendingRequest(dataDir, 'run-1', { anchor: 'toolPermission' });
    (handler as any).denyStopDelayMs = 0;
    const session = {
      scopeKey: 'u1:t1:claude-code', sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId: 'run-1', pipeline: { force: async () => {} },
      state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code', sessionId: 'sid',
    };
    (handler as any).activeSessions.set(session.scopeKey, session);
    try {
      await handler.handleCardAction({ eventId: 'e-deny', userOpenId: 'u1', threadId: 't1', messageId: 'card-of-run-1', action: 'approval_gate_deny', requestId });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(session.state.terminalState).toBe('running');
      expect(existsSync(runStopSignalPath(dataDir, 'run-1', 'default'))).toBe(false);
    } finally {
      handler.dispose();
      store.close();
    }
  });

  it('answered in the terminal closes its card', async () => {
    const { dataDir, updates, store, handler } = setup('wb-perm-gone-');
    // A pid that is not running: the hook claude dropped.
    const gone = pendingRequest(dataDir, 'run-1', { anchor: 'toolPermission', hookPid: 2 ** 22 + 7 });
    const waiting = pendingRequest(dataDir, 'run-2', { anchor: 'toolPermission', hookPid: process.pid });
    try {
      await (handler as any).sweepApprovalRequests();
      const after = new ApprovalRequestStore(dataDir);
      expect(after.get(gone)).toMatchObject({ status: APPROVAL_REQUEST_STATUS.EXPIRED, resolutionReason: HOOK_GONE_REASON });
      expect(after.get(waiting)?.status).toBe(APPROVAL_REQUEST_STATUS.PENDING_APPROVAL);
      const closed = updates.find((update) => update.id === 'card-of-run-1');
      expect(closed?.card).toContain('已经在电脑上处理或取消了');
      expect(closed?.card).not.toContain('approval_gate_approve');
    } finally {
      handler.dispose();
      store.close();
    }
  });
});
