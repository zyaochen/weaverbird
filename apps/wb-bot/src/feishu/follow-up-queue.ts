import { homedir } from 'node:os';
import { renderCard } from './card-renderer.js';
import { feishuErrorCode } from './card-transport.js';
import { cwdLockKey } from './cwd-lock.js';
import type { EventHandler } from './event-handler.js';
import { logger, MESSAGE_WITHDRAWN } from './handler-shared.js';
import type { CardActionEvent, FollowUp, MessageEvent, RunLock, SavedFollowUp } from './handler-types.js';
import { mergeMessageEvents } from './pending-queue.js';
import { createInitialState } from './stream-state.js';

/**
 * Messages that came in while their conversation could not take one: queued behind the run going,
 * behind another conversation working in the same directory, or held for a restart; saved so a
 * restart does not lose them, and started when their turn comes. Split out of EventHandler; `h` is
 * the handler.
 */

function cwdWaitNotice(lockKey: string): string {
  const home = homedir();
  const where = lockKey === home || lockKey.startsWith(`${home}/`) ? `~${lockKey.slice(home.length)}` : lockKey;
  return `⏳ 另一个对话正在 ${where} 里跑任务, 这条等它结束再开始, 免得两边同时改文件`;
}

const RESTART_HOLD_NOTICE = '⏳ bot 马上要重启, 这条已排队, 重启后自动处理';

/** A queued message older than this when the bot comes back is dropped instead of run. */
const FOLLOW_UP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function followUpPayload(item: FollowUp): string {
  const saved: SavedFollowUp = { event: item.event, agentId: item.agent.id, cwd: item.cwd, isAgentOverride: item.isAgentOverride };
  if (item.noticeMessageId) saved.noticeMessageId = item.noticeMessageId;
  return JSON.stringify(saved);
}

function parseFollowUpPayload(payload: string): SavedFollowUp | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const saved = value as Partial<SavedFollowUp>;
  const event = saved.event as Partial<MessageEvent> | undefined;
  if (!event || typeof event.messageId !== 'string' || typeof event.userOpenId !== 'string'
    || typeof event.threadId !== 'string' || typeof event.text !== 'string' || typeof event.eventId !== 'string') return null;
  if (typeof saved.agentId !== 'string' || typeof saved.cwd !== 'string') return null;
  return {
    event: event as MessageEvent,
    agentId: saved.agentId,
    cwd: saved.cwd,
    isAgentOverride: saved.isAgentOverride === true,
    ...(typeof saved.noticeMessageId === 'string' ? { noticeMessageId: saved.noticeMessageId } : {}),
  };
}

export async function enqueueFollowUp(h: EventHandler, scopeKey: string, item: FollowUp): Promise<void> {
  const queue = h.followUps.get(scopeKey) ?? [];
  queue.push(item);
  h.followUps.set(scopeKey, queue);
  h.saveFollowUp(scopeKey, item);
  h.ackReactions.add(item.event.messageId);
  // 起跑中还没有 session: 运行卡上的排队数在 session 注册时补上.
  const activeSession = h.activeSessions.get(scopeKey);
  if (activeSession) {
    activeSession.state = { ...activeSession.state, queuedCount: queue.length };
    void activeSession.pipeline.flush(renderCard(activeSession.state));
  }
  item.heldNotice = h.heldForRestart;
  const ownRun = h.activeSessions.has(scopeKey) || h.startingScopes.has(scopeKey);
  const lock = h.runLock(item.event.userOpenId, item.event.threadId, item.agent.id, item.cwd);
  item.cwdNotice = !h.heldForRestart && !ownRun && h.cwdHolder(scopeKey, lock) !== null;
  const noticeId = await h.feishu.replyCard(item.event.messageId, renderCard({
    ...createInitialState('system', 'Weaverbird', 'bot'),
    text: h.heldForRestart
      ? RESTART_HOLD_NOTICE
      : item.cwdNotice
        ? cwdWaitNotice(lock.lockKey)
        : `⏳ ${item.agent.id} 正在处理上一条, 这条已排队 (第 ${queue.length} 条), 结束后自动接着处理`,
    includeMeta: false,
    // Interrupting the run in front would not start this one before the restart.
    followUpNotice: !h.heldForRestart && !item.cwdNotice,
    cwdWaitNotice: item.cwdNotice,
    stopState: 'running',
    terminalState: 'running',
  }));
  item.noticeMessageId = noticeId;
  h.saveFollowUp(scopeKey, item);
  const current = h.activeSessions.get(scopeKey);
  if (current) {
    current.extraMessageIds.push(noticeId);
    h.activeSessionsByMessageId.set(noticeId, current);
  }
}

/**
 * 用户撤回消息. 只处理还没开始跑的排队消息: 从队列移除并改写它的排队提示卡;
 * 已经在跑的 run 不动 (撤回不等于叫停, 要停请点停止).
 */
export async function handleMessageRecalled(h: EventHandler, messageId: string): Promise<boolean> {
  for (const [scopeKey, queue] of h.followUps) {
    const index = queue.findIndex((item) => item.event.messageId === messageId);
    if (index === -1) continue;
    const [item] = queue.splice(index, 1);
    if (queue.length === 0) h.followUps.delete(scopeKey);
    if (item) h.forgetFollowUps([item]);
    void h.ackReactions.clear(messageId);
    const active = h.activeSessions.get(scopeKey);
    if (active) {
      active.state = { ...active.state, queuedCount: queue.length };
      void active.pipeline.flush(renderCard(active.state));
    }
    if (item?.noticeMessageId) {
      await h.feishu.updateCard(item.noticeMessageId, renderCard({
        ...createInitialState('system', 'Weaverbird', 'bot'),
        text: '↩️ 消息已撤回, 不再处理',
        includeMeta: false,
        terminalState: 'done',
      }));
    }
    logger.info({ scopeKey, messageId }, 'dropped recalled follow-up');
    return true;
  }
  return false;
}

/**
 * 排队提示卡上的「停下当前, 先处理这条」: 停掉正在跑的这轮但保留队列, 这轮收尾时
 * (cleanupSession) 排队的消息照常合并成下一轮.
 */
export async function handleFollowUpInterrupt(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  const session = h.activeSessionsByMessageId.get(event.messageId);
  const queued = session ? h.followUps.get(session.scopeKey)?.find((item) => item.noticeMessageId === event.messageId) : undefined;
  if (!session || !queued) return { toast: { type: 'info', content: '上一条已经结束, 这条会接着处理' } };
  if (queued.event.userOpenId !== event.userOpenId) return { toast: { type: 'error', content: '只有发这条消息的人能打断' } };
  if (h.heldForRestart) return { toast: { type: 'info', content: 'bot 马上要重启, 这条重启后处理' } };
  if (session.state.stopState !== 'running' || session.state.terminalState !== 'running') {
    return { toast: { type: 'info', content: '上一条正在收尾, 这条会接着处理' } };
  }
  session.state = { ...session.state, stopState: 'stopping', notices: [...(session.state.notices ?? []), '已停下, 先处理后面排队的消息'] };
  await session.pipeline.force(renderCard(session.state));
  void h.stopSession(session, 'user', { keepFollowUps: true }).catch((error: unknown) => {
    logger.error({ scopeKey: session.scopeKey, error }, 'interrupt for a queued message failed');
  });
  return { toast: { type: 'success', content: '已停下当前, 马上处理排队的消息' } };
}

/** 停止 = 这个 scope 不再处理: 排队消息一起丢弃, 不在停止后自动起新 run. */
export function dropFollowUps(h: EventHandler, scopeKey: string): void {
  const queue = h.followUps.get(scopeKey);
  if (!queue) return;
  h.followUps.delete(scopeKey);
  h.forgetFollowUps(queue);
  for (const item of queue) {
    void h.ackReactions.clear(item.event.messageId);
    if (!item.noticeMessageId) continue;
    void h.feishu.updateCard(item.noticeMessageId, renderCard({
      ...createInitialState('system', 'Weaverbird', 'bot'),
      text: '⏹ 已随上一条一起停止, 需要的话重新发送',
      includeMeta: false,
      terminalState: 'done',
    })).catch((error: unknown) => logger.warn({ noticeId: item.noticeMessageId, error }, 'follow-up notice update failed'));
  }
}

/** Writes a queued message to the store (again, once its notice card is known). */
export function saveFollowUp(h: EventHandler, scopeKey: string, item: FollowUp): void {
  try {
    if (item.rowId === undefined) {
      const rowId = h.store.addFollowUp(h.botId, scopeKey, item.event.messageId, followUpPayload(item));
      if (rowId !== null) item.rowId = rowId;
    } else {
      h.store.updateFollowUp(item.rowId, followUpPayload(item));
    }
  } catch (error) {
    // The queue still works in memory; only a restart before its turn would lose the message.
    logger.error({ scopeKey, messageId: item.event.messageId, error }, 'saving queued message failed');
  }
}

export function forgetFollowUps(h: EventHandler, items: FollowUp[]): void {
  try {
    h.store.deleteFollowUps(items.flatMap((item) => (item.rowId === undefined ? [] : [item.rowId])));
  } catch (error) {
    logger.error({ error }, 'removing queued messages from the store failed');
  }
}

/**
 * After a restart: puts the messages queued before it back in their queues. A scope whose run
 * came back keeps waiting for it; the others start now. Messages older than a day, or for an
 * agent that is no longer there, are dropped and their queue notice says so.
 */
export async function restoreFollowUps(h: EventHandler, now = Date.now()): Promise<void> {
  const dropped: Array<{ rowId: number; noticeMessageId?: string; messageId?: string }> = [];
  for (const row of h.store.listFollowUps(h.botId)) {
    const saved = parseFollowUpPayload(row.payload);
    const agent = saved ? h.registry.lookup(saved.agentId) : null;
    if (!saved || !agent || now - row.createdAt > FOLLOW_UP_MAX_AGE_MS) {
      dropped.push({ rowId: row.id, noticeMessageId: saved?.noticeMessageId, messageId: saved?.event.messageId });
      continue;
    }
    const queue = h.followUps.get(row.scopeKey) ?? [];
    queue.push({ event: saved.event, agent, cwd: saved.cwd, isAgentOverride: saved.isAgentOverride, noticeMessageId: saved.noticeMessageId, rowId: row.id });
    h.followUps.set(row.scopeKey, queue);
    // A redelivered event of this message must not queue it twice.
    h.isDuplicate(h.messageDedupKey(saved.event));
    h.ackReactions.add(saved.event.messageId);
  }
  h.store.deleteFollowUps(dropped.map((item) => item.rowId));
  for (const item of dropped) {
    logger.info({ messageId: item.messageId }, 'dropped a queued message on restart: too old or its agent is gone');
    if (!item.noticeMessageId) continue;
    await h.feishu.updateCard(item.noticeMessageId, renderCard({
      ...createInitialState('system', 'Weaverbird', 'bot'),
      text: '⌛ bot 重启前排队的这条没处理到, 已超过一天或 agent 不在了, 需要的话重新发送',
      includeMeta: false,
      terminalState: 'done',
    })).catch((error: unknown) => logger.warn({ noticeId: item.noticeMessageId, error }, 'follow-up notice update failed'));
  }
  const restored = [...h.followUps.keys()];
  if (restored.length > 0) logger.info({ scopes: restored.length }, 'restored queued messages after restart');
  for (const scopeKey of restored) {
    const active = h.activeSessions.get(scopeKey);
    if (active) {
      h.attachQueue(active);
      void active.pipeline.flush(renderCard(active.state));
      continue;
    }
    // Not awaited: a run may take as long as it takes, and the scopes are independent.
    void h.drainFollowUps(scopeKey).catch((error: unknown) => logger.error({ scopeKey, error }, 'follow-up drain failed'));
  }
}

/** 本轮结束后把排队的消息合并成下一轮. 关停 drain 中则留着 (库里有), 重启后再跑. */
export async function drainFollowUps(h: EventHandler, scopeKey: string): Promise<void> {
  const queue = h.followUps.get(scopeKey);
  if (!queue || queue.length === 0) return;
  if (h.activeSessions.has(scopeKey)) return;
  if (h.draining) {
    for (const item of queue) void h.ackReactions.clear(item.event.messageId);
    return;
  }
  if (h.heldForRestart) {
    h.noteHeldForRestart(queue);
    return;
  }
  const last = queue[queue.length - 1]!;
  if (!queue.some((item) => item.ignoreCwdLock)) {
    const lock = h.runLock(last.event.userOpenId, last.event.threadId, last.agent.id, last.cwd);
    if (h.cwdHolder(scopeKey, lock)) {
      h.noteWaitingForCwd(queue, lock.lockKey);
      return;
    }
  }
  h.followUps.delete(scopeKey);
  h.forgetFollowUps(queue);
  const notices = queue.map((item) => item.noticeMessageId).filter((id): id is string => Boolean(id));
  for (const noticeId of notices) {
    void h.feishu.updateCard(noticeId, renderCard({
      ...createInitialState('system', 'Weaverbird', 'bot'),
      text: queue.length > 1 ? `▶️ 已合并 ${queue.length} 条排队消息开始处理` : '▶️ 已开始处理这条',
      includeMeta: false,
      terminalState: 'done',
    })).catch((error: unknown) => logger.warn({ noticeId, error }, 'follow-up notice update failed'));
  }
  // 运行卡回复在最后一条上. 它已被撤回 (没订阅撤回事件, 或事件晚到) 时回复会报 230011:
  // 去掉这条, 用剩下的重来.
  let items = queue;
  while (items.length > 0) {
    const last = items[items.length - 1]!;
    try {
      await h.startAgentRun(mergeMessageEvents(items.map((item) => item.event)), last.agent, last.cwd, scopeKey, last.isAgentOverride);
      return;
    } catch (error) {
      if (feishuErrorCode(error) !== MESSAGE_WITHDRAWN) throw error;
      logger.info({ scopeKey, messageId: last.event.messageId }, 'queued message was withdrawn before its turn, skipping');
      void h.ackReactions.clear(last.event.messageId);
      if (last.noticeMessageId) {
        void h.feishu.updateCard(last.noticeMessageId, renderCard({
          ...createInitialState('system', 'Weaverbird', 'bot'),
          text: '↩️ 消息已撤回, 不再处理',
          includeMeta: false,
          terminalState: 'done',
        })).catch((noticeError: unknown) => logger.warn({ noticeId: last.noticeMessageId, error: noticeError }, 'follow-up notice update failed'));
      }
      items = items.slice(0, -1);
    }
  }
}

/** Where a run of this thread would write. Plan mode does not write, so it neither waits nor blocks. */
export function runLock(h: EventHandler, userOpenId: string, threadId: string, agentId: string, cwd: string): RunLock {
  const writes = h.cwdLock && h.consentLevelFor(userOpenId, threadId, agentId) !== 'plan-only';
  return { lockKey: writes ? cwdLockKey(cwd) : cwd, writes };
}

/**
 * Another conversation's run that may write where this one would, if any. Runs of different
 * agents in one conversation do not wait for each other: the user started both and sees both.
 */
export function cwdHolder(h: EventHandler, scopeKey: string, lock: RunLock): string | null {
  if (!lock.writes) return null;
  const conversation = scopeKey.slice(0, scopeKey.lastIndexOf(':'));
  for (const [key, held] of h.runLocks) {
    if (key.slice(0, key.lastIndexOf(':')) !== conversation && held.writes && held.lockKey === lock.lockKey) return key;
  }
  return null;
}

export function noteWaitingForCwd(h: EventHandler, queue: FollowUp[], lockKey: string): void {
  for (const item of queue) {
    if (item.cwdNotice || !item.noticeMessageId) continue;
    item.cwdNotice = true;
    void h.feishu.updateCard(item.noticeMessageId, renderCard({
      ...createInitialState('system', 'Weaverbird', 'bot'),
      text: cwdWaitNotice(lockKey),
      includeMeta: false,
      cwdWaitNotice: true,
      stopState: 'running',
      terminalState: 'running',
    })).catch((error: unknown) => logger.warn({ noticeId: item.noticeMessageId, error }, 'follow-up notice update failed'));
  }
}

/** 「不等了, 直接跑」 on a message waiting for another conversation's run in the same repo. */
export async function handleCwdWaitSkip(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  for (const [scopeKey, queue] of h.followUps) {
    const item = queue.find((queued) => queued.noticeMessageId === event.messageId);
    if (!item) continue;
    if (item.event.userOpenId !== event.userOpenId) return { toast: { type: 'error', content: '只有发这条消息的人能点' } };
    if (h.heldForRestart) return { toast: { type: 'info', content: 'bot 马上要重启, 这条重启后处理' } };
    if (h.activeSessions.has(scopeKey) || h.startingScopes.has(scopeKey)) {
      return { toast: { type: 'info', content: '这条排在本对话上一条后面, 它结束就开始' } };
    }
    for (const queued of queue) queued.ignoreCwdLock = true;
    void h.drainFollowUps(scopeKey).catch((error: unknown) => logger.error({ scopeKey, error }, 'follow-up drain failed'));
    return { toast: { type: 'success', content: '不等了, 马上开始' } };
  }
  return { toast: { type: 'info', content: '这条已经开始, 或者不在队列里了' } };
}

export function noteHeldForRestart(h: EventHandler, queue: FollowUp[]): void {
  for (const item of queue) {
    if (item.heldNotice || !item.noticeMessageId) continue;
    item.heldNotice = true;
    void h.feishu.updateCard(item.noticeMessageId, renderCard({
      ...createInitialState('system', 'Weaverbird', 'bot'),
      text: RESTART_HOLD_NOTICE,
      includeMeta: false,
      stopState: 'running',
      terminalState: 'running',
    })).catch((error: unknown) => logger.warn({ noticeId: item.noticeMessageId, error }, 'follow-up notice update failed'));
  }
}
