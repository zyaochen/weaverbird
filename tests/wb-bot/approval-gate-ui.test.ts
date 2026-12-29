import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { createInitialState } from '../../apps/wb-bot/src/feishu/stream-state.js';
import { ApprovalRequestStore } from '../../apps/wb-bot/src/approval-gate/store.js';
import { APPROVAL_REQUEST_STATUS } from '../../packages/core/src/approval-gate/contracts.js';
import { detectKeypadLayout, renderKeypadCard } from '../../apps/wb-bot/src/commands/keys.js';

const roots: string[] = [];

function mkRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'wb-approval-ui-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env['WB_DATA_DIR'];
});

describe('approval gate card actions', () => {
  it('resolves approval requests via dedicated card actions and writes audit', async () => {
    const dataDir = mkRoot();
    process.env['WB_DATA_DIR'] = dataDir;
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const updateCard = vi.fn(async () => undefined);
    const handler = new EventHandler({
      register() {},
      lookup() { return null; },
      list() { return []; },
      async isAvailable() { return null; },
    }, store, {
      async replyCard() { return 'reply-approval'; },
      updateCard,
      async replyText() { return 'msg-1'; },
    });

    const approvalStore = new ApprovalRequestStore(dataDir, () => '2026-06-26T00:00:00.000Z');
    const request = approvalStore.create({
      runId: 'run-approval-1',
      botId: 'default',
      sessionId: 'default:ou_owner:grp',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      sourceMessageId: 'm1',
      replyMessageId: 'reply-1',
      agentId: 'claude-code',
      cwd: '/repo',
      match: {
        anchor: 'envVarChange',
        approverPolicy: 'owner',
        timeoutMs: 30 * 60 * 1000,
        toolName: 'Edit',
        toolInput: { file_path: '/repo/.env' },
        summary: '/repo/.env',
        resource: '/repo/.env',
      },
      allowedApproverOpenIds: ['ou_owner', 'ou_code_owner_1'],
      carrier: 'group_card',
    });
    approvalStore.markDispatched(request.requestId, 'group_card', 'reply-approval');

    const scopeKey = 'ou_owner:grp:claude-code';
    const session = {
      scopeKey,
      sourceMessageId: 'm1',
      replyMessageId: 'reply-1',
      run: null,
      runId: 'run-approval-1',
      pipeline: { force: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      state: { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), cwd: '/repo' },
      extraMessageIds: [],
      startedAt: Date.now(),
      agentId: 'claude-code',
      sessionId: 'default:ou_owner:grp',
    };
    (handler as any).activeSessions.set(scopeKey, session);
    (handler as any).activeSessionsByMessageId.set('reply-1', session);

    const approved = await handler.handleCardAction({
      eventId: 'evt-approve',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      messageId: 'reply-approval',
      action: 'approval_gate_approve',
      requestId: request.requestId,
    });
    expect((approved as { toast?: { content?: string } }).toast?.content).toBe('已批准');
    // Feishu locks the clicked card during the callback: the resolved card goes back in the response, not as a patch.
    expect(approved).toMatchObject({ card: { type: 'raw', data: { header: { title: { content: expect.stringContaining('已批准') } } } } });
    expect(updateCard).not.toHaveBeenCalled();

    const deniedRequest = approvalStore.create({
      runId: 'run-approval-2',
      botId: 'default',
      sessionId: 'default:ou_owner:grp',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      sourceMessageId: 'm2',
      replyMessageId: 'reply-2',
      agentId: 'claude-code',
      cwd: '/repo',
      match: {
        anchor: 'externalDepUpgrade',
        approverPolicy: 'owner',
        timeoutMs: 60 * 60 * 1000,
        toolName: 'Bash',
        toolInput: { command: 'pnpm add zod' },
        summary: 'pnpm add zod',
        resource: 'pnpm add zod',
      },
      allowedApproverOpenIds: ['ou_owner'],
      carrier: 'group_card',
    });
    approvalStore.markDispatched(deniedRequest.requestId, 'group_card', 'reply-approval-2');

    const denied = await handler.handleCardAction({
      eventId: 'evt-deny',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      messageId: 'reply-approval-2',
      action: 'approval_gate_deny',
      requestId: deniedRequest.requestId,
    });
    expect((denied as { toast?: { content?: string } }).toast?.content).toBe('已拒绝');

    const unauthorized = await handler.handleCardAction({
      eventId: 'evt-deny-unauthorized',
      userOpenId: 'ou_outsider',
      threadId: 'grp',
      messageId: 'reply-approval-2',
      action: 'approval_gate_deny',
      requestId: deniedRequest.requestId,
    });
    expect((unauthorized as { toast?: { content?: string } }).toast?.content).toBe('你无权处理该审批');

    const auditText = readFileSync(join(dataDir, 'audit-mirror.ndjson'), 'utf8');
    expect(auditText).toContain('approval-gate:resolved');
    expect(auditText).toContain('anchor=envVarChange');
    expect(auditText).toContain('anchor=externalDepUpgrade');

    const resolvedApprove = new ApprovalRequestStore(dataDir).get(request.requestId);
    const resolvedDeny = new ApprovalRequestStore(dataDir).get(deniedRequest.requestId);
    expect(resolvedApprove?.status).toBe(APPROVAL_REQUEST_STATUS.APPROVED);
    expect(resolvedDeny?.status).toBe(APPROVAL_REQUEST_STATUS.DENIED);

    store.close();
  });

  it('refuses to overwrite a terminal approval or accept a stale card revision', async () => {
    const dataDir = mkRoot();
    process.env['WB_DATA_DIR'] = dataDir;
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const handler = new EventHandler({
      register() {},
      lookup() { return null; },
      list() { return []; },
      async isAvailable() { return null; },
    }, store, {
      async replyCard() { return 'reply-approval'; },
      async updateCard() {},
      async replyText() { return 'msg-1'; },
    });

    const approvalStore = new ApprovalRequestStore(dataDir, () => '2026-06-26T00:00:00.000Z');
    const request = approvalStore.create({
      runId: 'run-rev-1',
      botId: 'default',
      sessionId: 'default:ou_owner:grp',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      sourceMessageId: 'm1',
      replyMessageId: 'reply-1',
      agentId: 'claude-code',
      cwd: '/repo',
      match: {
        anchor: 'envVarChange',
        approverPolicy: 'owner',
        timeoutMs: 30 * 60 * 1000,
        toolName: 'Edit',
        toolInput: { file_path: '/repo/.env' },
        summary: '/repo/.env',
        resource: '/repo/.env',
      },
      allowedApproverOpenIds: ['ou_owner', 'ou_admin'],
      carrier: 'group_card',
    });
    approvalStore.markDispatched(request.requestId, 'group_card', 'card-rev');
    expect(request.revision).toBe(1);

    // Transfer increments revision to 2 and removes ou_owner; clicking an old rev-1 card by ou_admin fails closed.
    const transferred = approvalStore.transferInPlace(request.requestId, ['ou_admin']);
    expect(transferred.revision).toBe(2);

    const staleClick = await handler.handleCardAction({
      eventId: 'evt-stale',
      userOpenId: 'ou_admin',
      threadId: 'grp',
      messageId: 'card-rev',
      action: 'approval_gate_approve',
      requestId: request.requestId,
      revision: 1,
    });
    expect((staleClick as { toast?: { content?: string } }).toast?.content).toBe('审批已更新，请操作最新卡片');
    expect(new ApprovalRequestStore(dataDir).get(request.requestId)?.status).toBe(APPROVAL_REQUEST_STATUS.PENDING_APPROVAL);

    // Deny with current revision 2 succeeds.
    const denied = await handler.handleCardAction({
      eventId: 'evt-deny-v2',
      userOpenId: 'ou_admin',
      threadId: 'grp',
      messageId: 'card-rev',
      action: 'approval_gate_deny',
      requestId: request.requestId,
      revision: 2,
    });
    expect((denied as { toast?: { content?: string } }).toast?.content).toBe('已拒绝');

    // A later approve click on the already-denied card must not flip it to APPROVED.
    const replayApprove = await handler.handleCardAction({
      eventId: 'evt-replay-approve',
      userOpenId: 'ou_admin',
      threadId: 'grp',
      messageId: 'card-rev',
      action: 'approval_gate_approve',
      requestId: request.requestId,
      revision: 2,
    });
    expect((replayApprove as { toast?: { content?: string } }).toast?.content).toBe('这条审批已经处理过了');
    expect(replayApprove).toMatchObject({ card: { type: 'raw', data: { header: { title: { content: expect.stringContaining('已拒绝') } } } } });
    expect(new ApprovalRequestStore(dataDir).get(request.requestId)?.status).toBe(APPROVAL_REQUEST_STATUS.DENIED);

    store.close();
  });

  it('reminds the owner to use /keys when Claude still sits on a safety dialog after a toolPermission allow', async () => {
    const dataDir = mkRoot();
    process.env['WB_DATA_DIR'] = dataDir;
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const replyText = vi.fn(async () => 'msg-warn');
    const handler = new EventHandler({
      register() {},
      lookup() { return null; },
      list() { return []; },
      async isAvailable() { return null; },
    }, store, {
      async replyCard() { return 'card-perm'; },
      async updateCard() {},
      replyText,
    });
    (handler as any).allowVerifyDelayMs = 20;
    (handler as any).residentClaudes = {
      keyFor: () => 'k1',
      waitingFor: () => 'permission prompt',
    };

    const approvalStore = new ApprovalRequestStore(dataDir, () => '2026-06-26T00:00:00.000Z');
    const request = approvalStore.create({
      runId: 'run-safety-1',
      botId: 'default',
      sessionId: 'default:ou_owner:grp',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      sourceMessageId: 'm1',
      replyMessageId: 'reply-run-1',
      agentId: 'claude-code',
      cwd: '/repo',
      match: {
        anchor: 'toolPermission',
        approverPolicy: 'owner',
        timeoutMs: 15 * 60 * 1000,
        toolName: 'Bash',
        toolInput: { command: 'rm -rf ./*' },
        summary: 'rm -rf ./*',
        resource: 'rm -rf ./*',
      },
      allowedApproverOpenIds: ['ou_owner'],
      carrier: 'group_card',
    });
    approvalStore.markDispatched(request.requestId, 'group_card', 'card-perm');

    const scopeKey = 'ou_owner:grp:claude-code';
    const session = {
      scopeKey,
      threadId: 'grp',
      homeGroupId: null,
      sourceMessageId: 'm1',
      replyMessageId: 'reply-run-1',
      run: null,
      runId: 'run-safety-1',
      pipeline: { force: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      state: { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), cwd: '/repo', terminalState: 'running' },
      extraMessageIds: [],
      startedAt: Date.now(),
      agentId: 'claude-code',
    };
    (handler as any).activeSessions.set(scopeKey, session);
    (handler as any).activeSessionsByMessageId.set('reply-run-1', session);

    const res = await handler.handleCardAction({
      eventId: 'evt-safety-allow',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      messageId: 'card-perm',
      action: 'approval_gate_approve',
      requestId: request.requestId,
      revision: 1,
    });
    expect((res as { toast?: { content?: string } }).toast?.content).toBe('已批准');

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(replyText).toHaveBeenCalledWith('reply-run-1', expect.stringContaining('/keys'));
    expect((session as { waitReminded?: boolean }).waitReminded).toBe(true);

    store.close();
  });

  it('posts a compact /keys keypad card directly when a post-allow safety dialog screen is readable, and expands on request', async () => {
    const dataDir = mkRoot();
    process.env['WB_DATA_DIR'] = dataDir;
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const postedCards: Array<{ target: string; card: Record<string, unknown> }> = [];
    const replyText = vi.fn(async () => 'msg-warn');
    const handler = new EventHandler({
      register() {},
      lookup() { return null; },
      list() { return []; },
      async isAvailable() { return null; },
    }, store, {
      async replyCard(target, card) {
        postedCards.push({ target, card });
        return `card-posted-${postedCards.length}`;
      },
      async updateCard() {},
      replyText,
    });
    const confirmScreen = 'Bash command\nrm -rf ./*\nDo you want to proceed?\n❯ 1. Yes\n  2. No';
    (handler as any).allowVerifyDelayMs = 20;
    (handler as any).residentClaudes = {
      keyFor: () => 'k1',
      waitingFor: () => 'permission prompt',
      screenText: async () => confirmScreen,
      onDialog: () => true,
      pressKey: async () => true,
    };

    const approvalStore = new ApprovalRequestStore(dataDir, () => '2026-06-26T00:00:00.000Z');
    const request = approvalStore.create({
      runId: 'run-safety-card',
      botId: 'default',
      sessionId: 'default:ou_owner:grp',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      sourceMessageId: 'm1',
      replyMessageId: 'reply-run-2',
      agentId: 'claude-code',
      cwd: '/repo',
      match: {
        anchor: 'toolPermission',
        approverPolicy: 'owner',
        timeoutMs: 15 * 60 * 1000,
        toolName: 'Bash',
        toolInput: { command: 'rm -rf ./*' },
        summary: 'rm -rf ./*',
        resource: 'rm -rf ./*',
      },
      allowedApproverOpenIds: ['ou_owner'],
      carrier: 'group_card',
    });
    approvalStore.markDispatched(request.requestId, 'group_card', 'card-perm-2');

    const scopeKey = 'ou_owner:grp:claude-code';
    const session = {
      scopeKey,
      threadId: 'grp',
      homeGroupId: null,
      sourceMessageId: 'm1',
      replyMessageId: 'reply-run-2',
      run: null,
      runId: 'run-safety-card',
      pipeline: { force: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      state: { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), cwd: '/repo', terminalState: 'running' },
      extraMessageIds: [],
      startedAt: Date.now(),
      agentId: 'claude-code',
    };
    (handler as any).activeSessions.set(scopeKey, session);
    (handler as any).activeSessionsByMessageId.set('reply-run-2', session);

    await handler.handleCardAction({
      eventId: 'evt-safety-allow-2',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      messageId: 'card-perm-2',
      action: 'approval_gate_approve',
      requestId: request.requestId,
      revision: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(replyText).not.toHaveBeenCalled();
    expect(postedCards).toHaveLength(1);
    const postedJson = JSON.stringify(postedCards[0]!.card);
    expect(postedJson).toContain('Do you want to proceed?');
    expect(postedJson).toContain('完整键位');
    expect(postedJson).not.toContain('"requestId":"tab:');

    // Clicking "完整键位" expands the keypad to include all keys.
    const expandId = /"requestId":"(expand:\d+)"/.exec(postedJson)?.[1];
    expect(expandId).toBeDefined();
    const expanded = await handler.handleCardAction({
      eventId: 'evt-expand-keypad',
      userOpenId: 'ou_owner',
      threadId: 'grp',
      messageId: 'card-posted-1',
      action: 'resident_key',
      requestId: expandId!,
    });
    expect(JSON.stringify(expanded)).toContain('已展开完整键位');
    expect(JSON.stringify(expanded)).toContain('"requestId":"tab:');

    // Layout classification sanity checks.
    expect(detectKeypadLayout(confirmScreen)).toBe('confirm');
    expect(detectKeypadLayout('Choose option:\n❯ 1. Fast\n  2. Careful')).toBe('menu');
    expect(detectKeypadLayout('❯ idle prompt')).toBe('full');
    expect(JSON.stringify(renderKeypadCard('Choose option:\n❯ 1. Fast\n  2. Careful', 1))).toContain('"requestId":"up:1"');

    store.close();
  });
});
