import { APPROVAL_GATE_ANCHORS, APPROVAL_REQUEST_STATUS } from '../../../../packages/core/src/approval-gate/contracts.js';
import { answersFromForm, answersFromOption, ASK_HOOK_GONE_REASON, renderAskCard, renderAskResolvedCard } from '../agent-ask/cards.js';
import type { AskRequestRecord } from '../agent-ask/store.js';
import { CRON_REQUESTS_PER_RUN, type CronRequest, takeCronRequests } from '../agent-cron/requests.js';
import { SEND_MAX_PER_RUN, type SendRequest, sendRequestProblem, takeSendRequests } from '../agent-send/outbox.js';
import { writeApprovalAudit } from '../approval-gate/audit.js';
import { HOOK_GONE_REASON, renderApprovalRequestCard, renderApprovalResolvedCard, RUN_ENDED_REASON } from '../approval-gate/cards.js';
import { addedLine, createTask, describeTask, removeTask } from '../commands/cron.js';
import { renderCard } from './card-renderer.js';
import type { EventHandler } from './event-handler.js';
import { logger } from './handler-shared.js';
import type { ActiveSession, CardActionEvent } from './handler-types.js';

/**
 * What the handler's request sweep does for the runs going: approvals and questions waiting on
 * cards, messages and scheduled tasks the agent asked for, runs gone quiet or waiting in the
 * terminal. Split out of EventHandler; `h` is the handler.
 */

/**
 * A run that ended while an approval was pending leaves nothing to approve: resolve the request
 * as a deny (the hook, if still waiting, exits) and turn its card into a voided one.
 */
export async function voidRunApprovals(h: EventHandler, runId: string): Promise<void> {
  for (const pending of h.approvalRequests.listPending()) {
    if (pending.runId !== runId) continue;
    const attempt = h.approvalRequests.tryResolve(pending.requestId, {
      status: APPROVAL_REQUEST_STATUS.EXPIRED,
      reason: RUN_ENDED_REASON,
      resolvedAt: new Date().toISOString(),
    });
    if (!attempt.changed) continue;
    const request = attempt.request;
    writeApprovalAudit({ dataDir: h.alertDataDir, request, phase: 'resolved', nowIso: request.resolvedAt });
    if (!request.carrierMessageId) continue;
    try {
      await h.feishu.updateCard(request.carrierMessageId, renderApprovalResolvedCard(request));
    } catch (patchError) {
      logger.warn({ requestId: request.requestId, patchError }, 'voided approval card refresh failed');
    }
  }
}

/**
 * Requests whose hook is no longer waiting: it gave up because the prompt was answered in the
 * terminal, or claude stopped it. Their cards are closed; the run goes on.
 */
export async function closeUnawaitedApprovals(h: EventHandler): Promise<void> {
  for (const pending of h.approvalRequests.listPending()) {
    if (!pending.hookPid || !h.isRunnerProcessStopped(pending.hookPid)) continue;
    const attempt = h.approvalRequests.tryResolve(pending.requestId, {
      status: APPROVAL_REQUEST_STATUS.EXPIRED,
      reason: HOOK_GONE_REASON,
      resolvedAt: new Date().toISOString(),
    });
    if (!attempt.changed) continue;
    const request = attempt.request;
    writeApprovalAudit({ dataDir: h.alertDataDir, request, phase: 'resolved', nowIso: request.resolvedAt });
    if (!request.carrierMessageId) continue;
    await h.feishu.updateCard(request.carrierMessageId, renderApprovalResolvedCard(request)).catch((error: unknown) => {
      logger.warn({ requestId: request.requestId, error }, 'unawaited approval card refresh failed');
    });
  }
}

/** A question the scope's run asked and that is posted, waiting for an answer. */
export function questionWaitingOn(h: EventHandler, scopeKey: string): AskRequestRecord | undefined {
  const runId = h.activeSessions.get(scopeKey)?.runId;
  if (!runId) return undefined;
  const request = h.askRequests.pendingForRun(runId);
  return request?.status === 'pending_answer' ? request : undefined;
}

/** Hands the answers to the waiting hook and turns the question card into a record of them. */
export async function answerQuestion(h: EventHandler, request: AskRequestRecord, answers: Record<string, string>, userOpenId: string, clickedMessageId?: string): Promise<Record<string, unknown> | null> {
  const resolved = h.askRequests.resolve(request.requestId, 'answered', { answers, answeredBy: userOpenId });
  if (!resolved) return null;
  const card = renderAskResolvedCard(resolved);
  // Feishu locks the clicked card until the callback returns: that one is replaced by the response.
  if (resolved.carrierMessageId && resolved.carrierMessageId === clickedMessageId) return card;
  if (resolved.carrierMessageId) {
    await h.feishu.updateCard(resolved.carrierMessageId, card).catch((error: unknown) => {
      logger.warn({ requestId: resolved.requestId, error }, 'answered question card refresh failed');
    });
  }
  return null;
}

export async function handleAskAnswer(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  const request = event.requestId ? h.askRequests.get(event.requestId) : undefined;
  if (!request || (request.status !== 'pending_answer' && request.status !== 'pending_dispatch')) {
    return { toast: { type: 'info', content: '这个问题已经结束了' } };
  }
  if (event.userOpenId !== request.userOpenId) return { toast: { type: 'error', content: '只有发起这次任务的人能回答' } };
  let answers: Record<string, string> | null = null;
  if (event.formValue) {
    const parsed = answersFromForm(request, event.formValue);
    if ('missing' in parsed) return { toast: { type: 'info', content: `第 ${parsed.missing} 题还没选` } };
    answers = parsed.answers;
  } else if (event.artifactIndex !== undefined) {
    answers = answersFromOption(request, event.artifactIndex);
  }
  if (!answers) return { toast: { type: 'error', content: '没读到你的选择, 可以直接回复文字作答' } };
  const card = await h.answerQuestion(request, answers, event.userOpenId, event.messageId);
  const toast = { type: 'success', content: '已回答, 它接着做' };
  return card ? { toast, card: { type: 'raw', data: card } } : { toast };
}

/** A run that ended while asking leaves nothing to answer: the hook, if still waiting, gives up. */
/** Messages the agents queued with `wb-bot send`, posted under each run's source message. */
export async function sweepAgentSends(h: EventHandler): Promise<void> {
  for (const session of h.activeSessions.values()) await h.deliverAgentSends(session);
}

export async function deliverAgentSends(h: EventHandler, session: ActiveSession): Promise<void> {
  if (!session.runId) return;
  let requests: SendRequest[];
  try {
    requests = takeSendRequests(h.alertDataDir, session.runId);
  } catch (error) {
    logger.warn({ runId: session.runId, error }, 'cannot read the wb-bot send outbox');
    return;
  }
  for (const request of requests) {
    const sent = h.agentSendCounts.get(session.runId) ?? 0;
    if (sent >= SEND_MAX_PER_RUN) {
      logger.warn({ runId: session.runId, sent }, 'dropped a wb-bot send over the per-run limit');
      continue;
    }
    h.agentSendCounts.set(session.runId, sent + 1);
    try {
      if ('text' in request) await h.feishu.replyText(session.sourceMessageId, request.text);
      else if (h.feishu.sendLocalFile && !sendRequestProblem(request)) await h.feishu.sendLocalFile(session.sourceMessageId, request.path);
      else logger.warn({ runId: session.runId, path: request.path }, 'dropped a wb-bot send file that cannot be sent');
    } catch (error) {
      logger.warn({ runId: session.runId, error }, 'wb-bot send delivery failed');
    }
  }
}

/** Scheduled tasks the agents asked for with `wb-bot cron`, applied for each run's owner and conversation. */
export async function sweepAgentCrons(h: EventHandler): Promise<void> {
  for (const session of h.activeSessions.values()) await h.applyAgentCrons(session);
}

export async function applyAgentCrons(h: EventHandler, session: ActiveSession): Promise<void> {
  if (!session.runId) return;
  let requests: CronRequest[];
  try {
    requests = takeCronRequests(h.alertDataDir, session.runId);
  } catch (error) {
    logger.warn({ runId: session.runId, error }, 'cannot read the wb-bot cron spool');
    return;
  }
  if (requests.length === 0) return;
  const userOpenId = session.scopeKey.slice(0, session.scopeKey.indexOf(':'));
  // Only an owner may add tasks (/cron is owner-only too); a guest's run is not told about the command.
  if (!h.owners.isOwner(userOpenId)) {
    logger.warn({ runId: session.runId, userOpenId, count: requests.length }, 'dropped wb-bot cron requests from a guest run');
    return;
  }
  for (const request of requests) {
    const handled = h.agentCronCounts.get(session.runId) ?? 0;
    if (handled >= CRON_REQUESTS_PER_RUN) {
      logger.warn({ runId: session.runId, handled }, 'dropped a wb-bot cron request over the per-run limit');
      continue;
    }
    h.agentCronCounts.set(session.runId, handled + 1);
    const notice = h.applyAgentCron(session, userOpenId, request);
    logger.info({ runId: session.runId, op: request.op, notice }, 'applied a wb-bot cron request');
    await h.feishu.replyText(session.sourceMessageId, notice).catch((error: unknown) => {
      logger.warn({ runId: session.runId, error }, 'wb-bot cron notice failed');
    });
  }
}

/** Carries out one `wb-bot cron` request; returns the notice for the conversation. */
export function applyAgentCron(h: EventHandler, session: ActiveSession, userOpenId: string, request: CronRequest): string {
  if (request.op === 'remove') {
    const task = h.store.getScheduledTask(h.botId, request.id);
    if (!task || task.ownerOpenId !== userOpenId) return `agent 想删除定时任务 #${request.id}, 但你没有这个编号的任务`;
    removeTask(h.store, h.botId, task);
    return `agent 删除了定时任务 #${task.id}\n${describeTask(task, new Date()).slice(1).join('\n')}`;
  }
  const chatId = session.chatId ?? session.homeGroupId;
  if (!chatId) return 'agent 想建定时任务, 但这次任务是重启后接上的, 不知道结果该发到哪个对话, 没有建; 可以用 /cron add 自己建';
  const binding = h.store.getThreadBinding(h.botId, userOpenId, session.threadId);
  const now = new Date();
  const created = createTask(h.store, h.botId, {
    spec: request.spec,
    ownerOpenId: userOpenId,
    chatId,
    chatType: session.chatType ?? null,
    // The task's session starts from this run's agent, directory and /mode.
    seed: {
      agentId: session.agentId,
      cwd: session.cwd ?? binding?.cwd ?? null,
      ...(binding?.consentLevel ? { consentLevel: binding.consentLevel } : {}),
    },
  }, now);
  if (typeof created === 'string') return `agent 想建定时任务, 但没建成: ${created.replace(/^❌ /, '')}`;
  const { task, next } = created;
  return [
    `⏰ agent 建了定时任务 ${addedLine(task, next)}`,
    ...describeTask(task, now).slice(1),
    `/cron list 查看 · /cron rm ${task.id} 删除`,
  ].join('\n');
}

export async function voidRunQuestions(h: EventHandler, runId: string): Promise<void> {
  for (const pending of h.askRequests.listPending()) {
    if (pending.runId !== runId) continue;
    const request = h.askRequests.resolve(pending.requestId, 'cancelled');
    if (!request?.carrierMessageId) continue;
    await h.feishu.updateCard(request.carrierMessageId, renderAskResolvedCard(request)).catch((error: unknown) => {
      logger.warn({ requestId: request.requestId, error }, 'voided question card refresh failed');
    });
  }
}

export async function sweepRequestsOnce(h: EventHandler): Promise<void> {
  if (h.requestSweepInFlight) return;
  h.requestSweepInFlight = true;
  try {
    await h.sweepApprovalRequests();
    await h.sweepAskRequests();
    await h.sweepAgentSends();
    await h.sweepAgentCrons();
    await h.sweepQuietRuns();
  } finally {
    h.requestSweepInFlight = false;
  }
}

/**
 * A run that shows no progress for a while gets a line on its card, and once a reminder in the
 * thread, so a long command is told apart from a stuck run. Runs waiting on an approval or on an
 * answer are not quiet, they are waiting for the user. Nothing is retried or stopped.
 */
export async function sweepQuietRuns(h: EventHandler, now = Date.now()): Promise<void> {
  const waiting = new Set([...h.approvalRequests.listPending(), ...h.askRequests.listPending()].map((request) => request.runId));
  for (const session of new Set(h.activeSessions.values())) {
    if (session.state.agentId === 'system' || session.state.terminalState !== 'running' || session.state.stopState !== 'running') continue;
    const carded = Boolean(session.runId && waiting.has(session.runId));
    const onDialog = await h.noteTerminalWait(session, carded);
    const { state } = session;
    const quietMs = now - (state.lastProgressAt ?? session.startedAt);
    const isQuiet = quietMs >= h.quietNoticeMs && !carded && !onDialog;
    const minutes = isQuiet ? Math.max(1, Math.floor(quietMs / 60_000)) : undefined;
    if (minutes !== state.quietMinutes) {
      const { quietMinutes: _previous, ...rest } = state;
      session.state = minutes ? { ...rest, quietMinutes: minutes } : rest;
      void session.pipeline.flush(renderCard(session.state)).catch((error: unknown) => {
        logger.warn({ scopeKey: session.scopeKey, error }, 'quiet run card refresh failed');
      });
    }
    if (!minutes || session.quietReminded || quietMs < h.quietNoticeMs * 3) continue;
    session.quietReminded = true;
    const userOpenId = session.scopeKey.slice(0, session.scopeKey.indexOf(':'));
    await h.feishu.replyText(
      session.replyMessageId,
      `<at user_id="${userOpenId}"></at> ⏳ ${session.agentId} 已经 ${minutes} 分钟没有新输出了。可能在跑耗时的命令, 也可能卡住了; 不想等就点运行卡上的停止。`,
    ).catch((error: unknown) => logger.warn({ scopeKey: session.scopeKey, error }, 'quiet run reminder failed'));
  }
}

/** What the run's resident claude waits on in its terminal; null for any other run. */
export function residentWaitingFor(h: EventHandler, session: ActiveSession): string | null {
  if (!h.residentClaudes || !session.runId || session.agentId !== 'claude-code') return null;
  const userOpenId = session.scopeKey.slice(0, session.scopeKey.indexOf(':'));
  return h.residentClaudes.waitingFor(h.residentClaudes.keyFor(userOpenId, session.threadId, h.botId), session.runId);
}

/**
 * A dialog in claude's terminal that no card answers (a picker, a prompt of a session whose
 * hooks do not reach the bot) goes on the run card, with one reminder in the thread. It has to
 * be up over two sweeps: a permission prompt is up a moment before its card request arrives.
 * Returns the dialog shown on the card.
 */
export async function noteTerminalWait(h: EventHandler, session: ActiveSession, carded: boolean): Promise<string | null> {
  const dialog = carded ? null : h.residentWaitingFor(session);
  const shown = dialog && session.waitSeen === dialog ? dialog : null;
  session.waitSeen = dialog ?? undefined;
  if ((session.state.waitingFor ?? null) !== shown) {
    const { waitingFor: _previous, quietMinutes: _quiet, ...rest } = session.state;
    session.state = shown ? { ...rest, waitingFor: shown } : rest;
    void session.pipeline.flush(renderCard(session.state)).catch((error: unknown) => {
      logger.warn({ scopeKey: session.scopeKey, error }, 'terminal wait card refresh failed');
    });
  }
  if (shown && !session.waitReminded) {
    session.waitReminded = true;
    const userOpenId = session.scopeKey.slice(0, session.scopeKey.indexOf(':'));
    await h.feishu.replyText(
      session.replyMessageId,
      `<at user_id="${userOpenId}"></at> ⏸ claude 在终端里等一个答复, 这里没有它的卡片 (详见运行卡)。主人可以发 /keys 用按键答, 或到电脑上答。`,
    ).catch((error: unknown) => logger.warn({ scopeKey: session.scopeKey, error }, 'terminal wait reminder failed'));
  }
  return shown;
}

export async function sweepAskRequests(h: EventHandler): Promise<void> {
  for (const request of h.askRequests.listPending()) {
    if (request.status !== 'pending_dispatch') continue;
    try {
      const carrierMessageId = await h.feishu.replyCard(request.replyMessageId, renderAskCard(request));
      h.askRequests.markDispatched(request.requestId, carrierMessageId);
    } catch (error) {
      // Nobody can answer a question that was not posted: let the agent ask in its reply instead.
      h.askRequests.resolve(request.requestId, 'expired');
      logger.error({ requestId: request.requestId, error }, 'question card dispatch failed');
    }
  }
  for (const pending of h.askRequests.listPending()) {
    if (!pending.hookPid || !h.isRunnerProcessStopped(pending.hookPid)) continue;
    const closed = h.askRequests.resolve(pending.requestId, 'cancelled', { reason: ASK_HOOK_GONE_REASON });
    if (!closed?.carrierMessageId) continue;
    await h.feishu.updateCard(closed.carrierMessageId, renderAskResolvedCard(closed)).catch((error: unknown) => {
      logger.warn({ requestId: closed.requestId, error }, 'unawaited question card refresh failed');
    });
  }
  for (const request of h.askRequests.expireOverdue()) {
    if (!request.carrierMessageId) continue;
    await h.feishu.updateCard(request.carrierMessageId, renderAskResolvedCard(request)).catch((error: unknown) => {
      logger.warn({ requestId: request.requestId, error }, 'expired question card refresh failed');
    });
  }
}

export async function sweepApprovalRequests(h: EventHandler): Promise<void> {
  for (const request of h.approvalRequests.listPending()) {
    if (request.status !== APPROVAL_REQUEST_STATUS.PENDING_DISPATCH) continue;
    try {
      const approvalMessageId = await h.feishu.replyCard(request.replyMessageId, renderApprovalRequestCard(request));
      const dispatched = h.approvalRequests.markDispatched(request.requestId, request.carrier ?? 'group_card', approvalMessageId);
      writeApprovalAudit({ dataDir: h.alertDataDir, request: dispatched, phase: 'dispatched', nowIso: dispatched.createdAt });
      // F22: 通知所有 allowed approvers。卡片本身已经渲染了 <at id=...>，
      // 但 approval card 挂在 replyMessageId 下，只有 requester 会被 ping；让 notifier
      // 用 home-group sendCard 再发一条让其他审批人真收到 @。
      await h.approvalNotifier.notifyApprovers(dispatched).catch((notifyError) => {
        logger.warn({ requestId: dispatched.requestId, notifyError }, 'approval approver notify failed');
      });
    } catch (approvalError) {
      const failed = h.approvalRequests.resolve(request.requestId, {
        status: APPROVAL_REQUEST_STATUS.FAILED_CLOSED,
        reason: 'approval dispatch failed',
        resolvedAt: new Date().toISOString(),
      });
      writeApprovalAudit({ dataDir: h.alertDataDir, request: failed, phase: 'resolved', nowIso: failed.resolvedAt });
      logger.error({ requestId: request.requestId, approvalError }, 'approval gate card dispatch failed');
    }
  }

  await h.closeUnawaitedApprovals();

  // F22 countdown self-update: 对所有还在 PENDING_APPROVAL 的卡，每一次 sweep
  // 都 patch 一次倒计时，让卡片始终显示剩余秒数，到点显示默认拒绝文案。失败不阻塞。
  for (const request of h.approvalRequests.listPending()) {
    if (request.status !== APPROVAL_REQUEST_STATUS.PENDING_APPROVAL) continue;
    if (!request.carrierMessageId) continue;
    try {
      await h.feishu.updateCard(request.carrierMessageId, renderApprovalRequestCard(request));
    } catch (countdownError) {
      logger.warn({ requestId: request.requestId, countdownError }, 'approval countdown card refresh failed');
    }
  }

  for (const request of h.approvalRequests.expireOverdue()) {
    writeApprovalAudit({ dataDir: h.alertDataDir, request, phase: 'resolved', nowIso: request.resolvedAt });
    const session = h.findActiveSessionByRunId(request.runId);
    if (request.carrierMessageId) {
      // 超时卡翻新为 resolved 文案，让审批人看到"已默认拒绝"，而不是一直 pending。
      try {
        await h.feishu.updateCard(request.carrierMessageId, renderApprovalResolvedCard(request));
      } catch (patchError) {
        logger.warn({ requestId: request.requestId, patchError }, 'approval expiry card refresh failed');
      }
    }
    if (!session || request.anchor === APPROVAL_GATE_ANCHORS.TOOL_PERMISSION) continue;
    // Expire = fail-closed deny: the run must not linger as a zombie holding the scopeKey busy check.
    await h.endRunOnDeny(session, request.resolutionReason ?? 'approval timeout');
  }
}

/**
 * A denied (or expired) approval ends the run, as the approval card says. The card shows the
 * reason; the runner is signalled to stop and the events-stream finally cleans the session up
 * once it drains the terminal event. A deny someone clicked counts as a stop, not a failure, so
 * it sends no "任务异常结束" alert; an expiry still does, since nobody may be watching.
 */
export async function endRunOnDeny(h: EventHandler, session: ActiveSession, reason: string, clicked = false): Promise<void> {
  if (session.state.terminalState !== 'running' || session.state.stopState !== 'running') return;
  session.state = { ...session.state, terminalState: 'error', errorMessage: reason, ...(clicked ? { stopState: 'stopping' as const } : {}) };
  await session.pipeline.force(renderCard(session.state));
  await h.stopSession(session);
}
