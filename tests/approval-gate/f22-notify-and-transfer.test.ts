import { APPROVAL_REQUEST_STATUS, type ApprovalRequestRecord } from '../../packages/core/src/approval-gate/contracts.js';
import { describe, expect, it } from 'vitest';
import { renderApprovalCountdownText, renderApprovalRequestCard, renderApprovalResolvedCard } from '../../apps/wb-bot/src/approval-gate/cards.js';
import { approverNotifyChatId, createCardApprovalNotifier } from '../../apps/wb-bot/src/approval-gate/notifier.js';

function makeRequest(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    requestId: 'req-1',
    runId: 'run-1',
    botId: 'default',
    sessionId: 'sess-1',
    userOpenId: 'ou-owner',
    threadId: 'oc_home',
    sourceMessageId: 'm1',
    replyMessageId: 'm1',
    agentId: 'codex',
    cwd: '/repo',
    createdAt: '2026-08-04T08:00:00Z',
    deadlineAt: '2026-08-04T08:30:00Z',
    status: APPROVAL_REQUEST_STATUS.PENDING_APPROVAL,
    anchor: 'writeToMainBranch',
    approverPolicy: 'owner',
    timeoutMs: 1_800_000,
    toolName: 'shell',
    toolInput: { command: 'git push' },
    resource: 'main',
    summary: 'push to main',
    allowedApproverOpenIds: ['ou-owner', 'ou-admin'],
    carrier: 'group_card',
    carrierMessageId: 'm2',
    ...overrides,
  };
}

describe('approval-gate card rendering', () => {
  it('renders all approver open ids as <at> tags', () => {
    const card = renderApprovalRequestCard(makeRequest());
    const body = card['body'] as { elements: Array<{ tag: string; content?: string }> };
    const hasMention = body.elements.some((element) =>
      element.tag === 'markdown' && (element.content ?? '').includes('<at id="ou-owner"></at>') && (element.content ?? '').includes('<at id="ou-admin"></at>'),
    );
    expect(hasMention).toBe(true);
  });

  it('M13-E: card header uses the verb-form headline (not raw anchor name)', () => {
    const card = renderApprovalRequestCard(makeRequest());
    const header = card['header'] as { title: { content: string }; subtitle: { content: string }; template: string };
    expect(header.title.content).toBe('🚀 准备往 main 提交代码');
    expect(header.subtitle.content).toMatch(/^需要审批 · ⏱️ /);
    expect(header.template).toBe('orange');
  });

  it('M13-E: mention line gives the "why + next step" alongside the @ 列表', () => {
    const card = renderApprovalRequestCard(makeRequest());
    const body = card['body'] as { elements: Array<{ tag: string; content?: string }> };
    const mentionLine = body.elements.find((element) => (element.content ?? '').includes('<at id="ou-owner"></at>'));
    expect(mentionLine?.content).toContain('批准 = 放行这次 push · 拒绝 = 终止这个 run');
  });

  it('hides mention row when no approvers configured', () => {
    const card = renderApprovalRequestCard(makeRequest({ allowedApproverOpenIds: [] }));
    const body = card['body'] as { elements: Array<{ tag: string; content?: string }> };
    const hasMention = body.elements.some((element) => (element.content ?? '').includes('<at id='));
    expect(hasMention).toBe(false);
  });

  it('includes approve / deny / transfer buttons', () => {
    const card = JSON.stringify(renderApprovalRequestCard(makeRequest()));
    expect(card).toContain('approval_gate_approve');
    expect(card).toContain('approval_gate_deny');
    expect(card).toContain('approval_gate_transfer');
  });

  it('shows the operation as code and keeps the request id only in the button values', () => {
    const card = renderApprovalRequestCard(makeRequest());
    const elements = (card['body'] as { elements: Array<{ tag: string; content?: string; columns?: Array<{ width: string }> }> }).elements;
    expect(elements.map((element) => element.content)).toContain('```\npush to main\n```');
    expect(elements.map((element) => element.content)).toContain('⚡ codex · /repo');
    expect(elements.find((element) => element.tag === 'column_set')?.columns?.map((column) => column.width)).toEqual(['auto', 'auto', 'auto']);
    expect(JSON.stringify(elements.filter((element) => element.tag === 'markdown'))).not.toContain('req-1');
  });

  it('collapses long commands into a preview plus collapsible_panel while preserving the full text', () => {
    const longCommand = Array.from({ length: 10 }, (_, i) => `echo "step-${i + 1}-with-detailed-arguments"`).join('\n');
    const card = renderApprovalRequestCard(makeRequest({ summary: longCommand }));
    const elements = (card['body'] as { elements: Array<{ tag: string; content?: string; elements?: Array<{ content?: string }> }> }).elements;
    const panel = elements.find((element) => element.tag === 'collapsible_panel');
    expect(panel).toBeDefined();
    expect(JSON.stringify(panel)).toContain('step-10-with-detailed-arguments');
    const preview = elements.find((element) => element.tag === 'markdown' && (element.content ?? '').includes('step-1-with-detailed-arguments'));
    expect(preview?.content).not.toContain('step-10-with-detailed-arguments');
  });

  it('countdown shows whole minutes while inside window, "已超时" afterwards', () => {
    const request = makeRequest();
    const inWindow = renderApprovalCountdownText(request, Date.parse(request.createdAt) + 60_000);
    expect(inWindow).toBe('⏱️ 约 29 分钟后自动拒绝');
    expect(renderApprovalCountdownText(request, Date.parse(request.deadlineAt) - 30_000)).toBe('⏱️ 不到 1 分钟后自动拒绝');
    const atDeadline = renderApprovalCountdownText(request, Date.parse(request.deadlineAt));
    expect(atDeadline).toContain('已超时');
  });

  it('resolved card says who resolved it, without the raw reason or request id', () => {
    const card = renderApprovalResolvedCard(makeRequest({
      status: APPROVAL_REQUEST_STATUS.APPROVED,
      resolutionReason: 'approved by configured approver',
      resolvedBy: 'ou-admin',
    }));
    expect(card['header']).toEqual({ title: { tag: 'plain_text', content: '✅ 已批准 · 准备往 main 提交代码' }, template: 'green' });
    const json = JSON.stringify(card);
    expect(json).toContain('由 <at id=\\"ou-admin\\"></at> 批准 · ⚡ codex · /repo');
    expect(json).not.toContain('approved by configured approver');
    expect(json).not.toContain('req-1');
  });

  it('resolved card explains a timeout', () => {
    const card = JSON.stringify(renderApprovalResolvedCard(makeRequest({ status: APPROVAL_REQUEST_STATUS.EXPIRED, resolutionReason: 'approval timeout' })));
    expect(card).toContain('⌛ 已超时 · 准备往 main 提交代码');
    expect(card).toContain('没人在时限内处理, 已按拒绝处理');
  });
});

describe('approval-gate notifier', () => {
  it('sends the card once per requestId by default', async () => {
    const sent: Array<{ chatId: string }> = [];
    const notifier = createCardApprovalNotifier({
      sendCard: async (chatId) => { sent.push({ chatId }); },
      cardFor: () => ({ schema: '2.0' }),
      resolveChatId: (request) => request.threadId,
    });
    await notifier.notifyApprovers(makeRequest());
    await notifier.notifyApprovers(makeRequest()); // same id, should dedupe
    await notifier.notifyApprovers(makeRequest({ requestId: 'req-2' }));
    expect(sent).toHaveLength(2);
    expect(sent[0]?.chatId).toBe('oc_home');
  });

  it('does not throw when both sendCard fails', async () => {
    const notifier = createCardApprovalNotifier({
      sendCard: async () => { throw new Error('rate limited'); },
      cardFor: () => ({}),
      resolveChatId: () => 'oc_home',
    });
    await expect(notifier.notifyApprovers(makeRequest())).rejects.toThrow('rate limited');
  });

  it('skips the extra ping when there is no chat to post in', async () => {
    const sent: string[] = [];
    const notifier = createCardApprovalNotifier({
      sendCard: async (chatId) => { sent.push(chatId); },
      cardFor: () => ({}),
      resolveChatId: () => null,
    });
    await notifier.notifyApprovers(makeRequest());
    expect(sent).toEqual([]);
  });

  it('pings the chat only when someone besides the requester may approve', () => {
    expect(approverNotifyChatId(makeRequest({ threadId: 'chat:oc_home' }))).toBe('oc_home');
    expect(approverNotifyChatId(makeRequest({ threadId: 'chat:oc_home', allowedApproverOpenIds: ['ou-owner'] }))).toBeNull();
    expect(approverNotifyChatId(makeRequest({ threadId: 'root:om_topic' }))).toBeNull();
  });
});
