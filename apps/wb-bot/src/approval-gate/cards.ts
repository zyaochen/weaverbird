import type { ApprovalRequestRecord } from '../../../../packages/core/src/approval-gate/contracts.js';
import { getAgentDisplay } from '../agent-display.js';
import { buttonRow, callbackButton, collapsiblePanel, shortCwd } from '../feishu/card-renderer.js';

function mentionApproversContent(request: ApprovalRequestRecord): string | null {
  if (!request.allowedApproverOpenIds.length) return null;
  return request.allowedApproverOpenIds.map((openId) => `<at id="${openId}"></at>`).join(' ');
}

/** Minute precision: the card is only refreshed on each approval sweep, so seconds would be stale. */
export function renderApprovalCountdownText(request: ApprovalRequestRecord, nowMs: number): string {
  const remainingMs = Date.parse(request.deadlineAt) - nowMs;
  if (remainingMs <= 0) return '⏱️ 已超时，默认拒绝';
  if (remainingMs < 60_000) return '⏱️ 不到 1 分钟后自动拒绝';
  return `⏱️ 约 ${Math.ceil(remainingMs / 60_000)} 分钟后自动拒绝`;
}

// M13-E: PRD §2.7 "@ 必带 '为什么 @ 你 + 下一步动作'" — 卡头中文化、动词短句
// 明确告诉被 @ 审批人"这是什么、下一步该怎么做"。
const ANCHOR_HEADLINE: Record<string, { emoji: string; verb: string; explanation: string }> = {
  writeToMainBranch: { emoji: '🚀', verb: '准备往 main 提交代码', explanation: '批准 = 放行这次 push · 拒绝 = 终止这个 run' },
  envVarChange: { emoji: '🔧', verb: '准备修改 / 读取环境变量', explanation: '批准 = 放行这次 env 变更 · 拒绝 = 终止这个 run' },
  externalDepUpgrade: { emoji: '📦', verb: '准备升级外部依赖', explanation: '批准 = 放行升级 · 拒绝 = 终止这个 run' },
  deleteOutsideCwd: { emoji: '🗑️', verb: '准备删除工作目录外的文件', explanation: '批准 = 放行这次删除 · 拒绝 = 终止这个 run' },
};

function anchorCallout(request: ApprovalRequestRecord): { emoji: string; verb: string; explanation: string } {
  if (request.anchor === 'toolPermission') {
    return request.toolName === 'ExitPlanMode'
      ? { emoji: '📋', verb: '方案写好了, 要开始动手吗', explanation: '批准 = 按这个方案动手 · 拒绝 = 先不动手, 可以接着提意见' }
      : { emoji: '🔐', verb: `想用 ${request.toolName}`, explanation: '批准 = 放行这一步 · 拒绝 = 这一步不做, claude 接着想别的办法' };
  }
  return ANCHOR_HEADLINE[request.anchor] ?? { emoji: '⚠️', verb: '准备动敏感操作', explanation: '批准或拒绝即可, 可以转派' };
}

const INLINE_SUMMARY_MAX_CHARS = 240;
const INLINE_SUMMARY_MAX_LINES = 5;
const PREVIEW_MAX_CHARS = 200;
const PREVIEW_MAX_LINES = 3;

function escapeCodeBlock(text: string): string {
  return text.replace(/```/g, "'''");
}

function previewText(text: string, maxLines: number, maxChars: number): string {
  const lines = text.split('\n');
  let snippet = lines.slice(0, maxLines).join('\n');
  if (snippet.length > maxChars) snippet = `${snippet.slice(0, maxChars).trimEnd()}…`;
  else if (lines.length > maxLines) snippet = `${snippet.trimEnd()}\n…`;
  return snippet;
}

/** The command, diff, or plan being approved; long payloads show a compact preview plus a collapsible full text panel. */
function operationElements(request: ApprovalRequestRecord): Array<Record<string, unknown>> {
  const isPlan = request.anchor === 'toolPermission' && request.toolName === 'ExitPlanMode';
  const summary = request.summary;
  const lineCount = summary.split('\n').length;
  const needsCollapse = summary.length > INLINE_SUMMARY_MAX_CHARS || lineCount > INLINE_SUMMARY_MAX_LINES;
  if (!needsCollapse) {
    if (isPlan) return [{ tag: 'markdown', content: summary }];
    return [{ tag: 'markdown', content: `\`\`\`\n${escapeCodeBlock(summary)}\n\`\`\`` }];
  }
  const preview = previewText(summary, isPlan ? 4 : PREVIEW_MAX_LINES, isPlan ? 280 : PREVIEW_MAX_CHARS);
  const fullContent = isPlan ? summary : `\`\`\`\n${escapeCodeBlock(summary)}\n\`\`\``;
  const panelTitle = isPlan
    ? `📋 查看完整方案 (${lineCount} 行 · ${summary.length} 字)`
    : `📄 查看完整内容 (${lineCount} 行 · ${summary.length} 字)`;
  return [
    { tag: 'markdown', content: isPlan ? preview : `\`\`\`\n${escapeCodeBlock(preview)}\n\`\`\`` },
    collapsiblePanel(panelTitle, fullContent),
  ];
}

function runLine(request: ApprovalRequestRecord): string {
  return `${getAgentDisplay(request.agentId).emoji} ${request.agentId} · ${shortCwd(request.cwd)}`;
}

export function renderApprovalRequestCard(request: ApprovalRequestRecord): Record<string, unknown> {
  const mentions = mentionApproversContent(request);
  const headline = anchorCallout(request);
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${headline.emoji} ${headline.verb}` },
      subtitle: { tag: 'plain_text', content: `需要审批 · ${renderApprovalCountdownText(request, Date.now())}` },
      template: 'orange',
    },
    body: {
      elements: [
        // 为什么 @ 你 + 下一步: PRD §2.7。
        { tag: 'markdown', content: mentions ? `${mentions} ${headline.explanation}` : headline.explanation },
        ...operationElements(request),
        { tag: 'markdown', content: runLine(request), text_size: 'notation' },
        buttonRow([
          callbackButton('批准', { action: 'approval_gate_approve', requestId: request.requestId, revision: request.revision ?? 1 }, 'primary_filled'),
          callbackButton('拒绝', { action: 'approval_gate_deny', requestId: request.requestId, revision: request.revision ?? 1 }),
          callbackButton('转派', { action: 'approval_gate_transfer', requestId: request.requestId, revision: request.revision ?? 1 }),
        ]),
      ],
    },
  };
}

/** resolutionReason of a request voided because its run ended (stopped, failed or done) first. */
export const RUN_ENDED_REASON = 'run ended before approval';

/** resolutionReason of a request whose hook stopped waiting: answered or cancelled in the terminal. */
export const HOOK_GONE_REASON = 'no longer awaited';

const RUN_ENDED_STATUS = { label: '⏹ 已作废', template: 'grey' };

const RESOLVED_STATUS: Record<string, { label: string; template: string }> = {
  approved: { label: '✅ 已批准', template: 'green' },
  denied: { label: '❌ 已拒绝', template: 'red' },
  expired: { label: '⌛ 已超时', template: 'grey' },
  failed_closed: { label: '⚠️ 未送达', template: 'grey' },
};

/** Who resolved it, in words; the English resolutionReason goes back to the agent, not to people. */
function resolutionText(request: ApprovalRequestRecord): string | null {
  if (request.resolutionReason === RUN_ENDED_REASON) return '任务已经结束, 这次审批不用再处理';
  if (request.resolutionReason === HOOK_GONE_REASON) return '已经在电脑上处理或取消了, 这张卡不用再管';
  if (request.status === 'expired') return '没人在时限内处理, 已按拒绝处理';
  if (request.status === 'failed_closed') return '审批卡没发出去, 已按拒绝处理';
  if (!request.resolvedBy) return null;
  return `由 <at id="${request.resolvedBy}"></at> ${request.status === 'approved' ? '批准' : '拒绝'}`;
}

export function renderApprovalResolvedCard(request: ApprovalRequestRecord): Record<string, unknown> {
  const status = request.resolutionReason === RUN_ENDED_REASON || request.resolutionReason === HOOK_GONE_REASON
    ? RUN_ENDED_STATUS
    : RESOLVED_STATUS[request.status] ?? { label: request.status, template: 'grey' };
  const resolution = resolutionText(request);
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `${status.label} · ${anchorCallout(request).verb}` },
      template: status.template,
    },
    body: {
      elements: [
        ...operationElements(request),
        { tag: 'markdown', content: [resolution, runLine(request)].filter(Boolean).join(' · '), text_size: 'notation' },
      ],
    },
  };
}
