import { archiveCurrentSession, validateName } from '../commands/sessions.js';
import { CARRY_SUMMARY_PROMPT, carrySeedPrompt } from './agent-prompts.js';
import type { EventHandler } from './event-handler.js';
import { logger, resolveDefaultAgent } from './handler-shared.js';
import type { ActiveSession, MessageEvent } from './handler-types.js';

/**
 * Turns the bot adds to a session on its own account: the summary of /new --carry, the one-off
 * question of /btw, and the /compact of an idle session. Split out of EventHandler; `h` is the
 * handler.
 */

/**
 * /new --carry [名字]: like /new, but the new session starts with a summary of the old one. The
 * old session writes the summary in one more turn (its run card shows it); when that turn ends,
 * continueCarry archives the old session and hands the summary to a new one.
 */
export async function handleCarry(h: EventHandler, event: MessageEvent, name: string | undefined): Promise<void> {
  if (name) {
    const invalid = validateName(name);
    if (invalid) {
      await h.replySystemCard(event.messageId, invalid);
      return;
    }
  }
  if (h.draining || h.heldForRestart) {
    await h.replySystemCard(event.messageId, 'bot 马上要重启, 重启后再发 /new --carry');
    return;
  }
  const binding = h.store.getThreadBinding(h.botId, event.userOpenId, event.threadId);
  const agent = (binding?.agentId ? h.registry.lookup(binding.agentId) : null) ?? await resolveDefaultAgent(h.registry);
  if (!agent) {
    await h.replySystemCard(event.messageId, '没有可用的 agent');
    return;
  }
  const scopeKey = h.scopeKey(event.userOpenId, event.threadId, agent.id);
  if (h.activeSessions.has(scopeKey) || h.startingScopes.has(scopeKey) || h.followUps.has(scopeKey)) {
    await h.replySystemCard(event.messageId, '这个对话还有任务在跑或在排队, 等它们结束再用 /new --carry');
    return;
  }
  if (!h.store.getContinuation(h.botId, event.userOpenId, event.threadId, agent.id)) {
    await h.replySystemCard(event.messageId, '当前会话还没有上下文, 不用带摘要, 直接 /new 就行');
    return;
  }
  if (name && h.store.listSavedSessions(h.botId, event.userOpenId, event.threadId).some((saved) => saved.name === name)) {
    await h.replySystemCard(event.messageId, `已经有叫「${name}」的会话, 换个名字`);
    return;
  }
  h.carryRequests.set(scopeKey, { messageId: event.messageId, ...(name ? { name } : {}) });
  try {
    await h.startAgentRun({ ...event, text: CARRY_SUMMARY_PROMPT }, agent, h.threadCwd(event.userOpenId, event.threadId), scopeKey, false);
  } catch (error) {
    h.carryRequests.delete(scopeKey);
    throw error;
  }
}

/** After the summary turn of /new --carry: archive the old session and seed a new one with the summary. */
export function continueCarry(h: EventHandler, session: ActiveSession, userOpenId: string, threadId: string): void {
  const carry = h.carryRequests.get(session.scopeKey);
  // The turn before the summary can end its card after /new --carry came in; only the summary turn counts.
  if (!carry || carry.messageId !== session.sourceMessageId) return;
  h.carryRequests.delete(session.scopeKey);
  const { state } = session;
  const summary = state.text.trim();
  const agent = h.registry.lookup(session.agentId);
  const finished = state.terminalState === 'done' && state.stopState === 'running' && summary.length > 0;
  if (!finished || !agent || h.draining || h.heldForRestart) {
    const why = h.draining || h.heldForRestart ? 'bot 要重启' : '摘要没有写完';
    void h.feishu.replyText(session.replyMessageId, `${why}, 没有开新会话, 还在原来的会话里`)
      .catch((error: unknown) => logger.warn({ scopeKey: session.scopeKey, error }, 'carry notice failed'));
    return;
  }
  const archived = archiveCurrentSession({ store: h.store, botId: h.botId, userOpenId, threadId }, session.agentId);
  if (carry.name) h.store.setSessionName(h.botId, userOpenId, threadId, carry.name);
  const opened = carry.name ? `已开新会话「${carry.name}」` : '已开新会话';
  const notice = archived ? `${opened}, 带着上面的摘要; 旧会话存为「${archived}」, /switch ${archived} 可以切回去` : `${opened}, 带着上面的摘要`;
  const seed: MessageEvent = {
    eventId: `carry:${session.replyMessageId}`,
    userOpenId,
    threadId,
    messageId: session.replyMessageId,
    text: carrySeedPrompt(summary),
    notices: [notice],
  };
  h.startAgentRun(seed, agent, h.threadCwd(userOpenId, threadId), session.scopeKey, false).catch((error: unknown) => {
    logger.error({ scopeKey: session.scopeKey, error }, 'starting the carried-over session failed');
  });
}

/**
 * /btw <问题>: answered next to whatever the conversation is running, on a read-only fork of its
 * claude session; the answer is not kept, so the conversation goes on as if it was not asked.
 */
export async function handleSideQuestion(h: EventHandler, event: MessageEvent, question: string): Promise<void> {
  if (!question) {
    await h.replySystemCard(event.messageId, 'Usage: /btw <问题>');
    return;
  }
  const agentId = h.store.getThreadBinding(h.botId, event.userOpenId, event.threadId)?.agentId ?? 'claude-code';
  const agent = h.registry.lookup('claude-code');
  if (agentId !== 'claude-code' || !agent) {
    await h.replySystemCard(event.messageId, '/btw 只对 claude-code 生效');
    return;
  }
  // Forking needs claude's command line, which only runs through wb-runner build.
  if (!h.runnerConfig) {
    await h.replySystemCard(event.messageId, '/btw 需要 wb-runner, 这个 bot 的运行方式不支持');
    return;
  }
  if (h.draining || h.heldForRestart) {
    await h.replySystemCard(event.messageId, 'bot 马上要重启, 重启后再问');
    return;
  }
  const scopeKey = `${h.scopeKey(event.userOpenId, event.threadId, agent.id)}:btw`;
  if (h.activeSessions.has(scopeKey) || h.startingScopes.has(scopeKey)) {
    await h.replySystemCard(event.messageId, '上一个 /btw 还没答完, 等它结束再问');
    return;
  }
  h.sideQuestions.add(event.messageId);
  try {
    await h.startAgentRun(event, agent, h.threadCwd(event.userOpenId, event.threadId), scopeKey, true);
  } catch (error) {
    if (!h.activeSessions.has(scopeKey)) h.sideQuestions.delete(event.messageId);
    throw error;
  }
}

/** /idlecompact: after a claude run of the thread ends, compact its session once it has been idle long enough. */
export function scheduleIdleCompact(h: EventHandler, userOpenId: string, threadId: string): void {
  const minutes = h.store.getThreadBinding(h.botId, userOpenId, threadId)?.idleCompactMinutes;
  h.cancelIdleCompact(userOpenId, threadId);
  if (!minutes) return;
  const timer = setTimeout(() => {
    h.idleCompactTimers.delete(`${userOpenId}:${threadId}`);
    h.idleCompact(userOpenId, threadId).catch((error: unknown) => logger.warn({ userOpenId, threadId, error }, 'idle compact failed'));
  }, minutes * 60_000);
  timer.unref?.();
  h.idleCompactTimers.set(`${userOpenId}:${threadId}`, timer);
}

export function cancelIdleCompact(h: EventHandler, userOpenId: string, threadId: string): void {
  const key = `${userOpenId}:${threadId}`;
  const timer = h.idleCompactTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  h.idleCompactTimers.delete(key);
}

export async function idleCompact(h: EventHandler, userOpenId: string, threadId: string): Promise<void> {
  if (h.draining || h.heldForRestart) return;
  const binding = h.store.getThreadBinding(h.botId, userOpenId, threadId);
  // A pending /fork or /rewind cuts the session as it is; compacting it first would move the cut.
  if (!binding?.idleCompactMinutes || binding.agentId !== 'claude-code' || binding.forkAt) return;
  if (h.activeSessionsForThread(userOpenId, threadId).length > 0) return;
  if ([...h.followUps.keys()].some((key) => key.startsWith(`${userOpenId}:${threadId}:`))) return;
  if (!h.store.getContinuation(h.botId, userOpenId, threadId, 'claude-code')) return;
  // A claude kept running has the session open: compact it there, not in a second claude.
  const residentKey = h.residentClaudes?.keyFor(userOpenId, threadId, h.botId);
  if (residentKey && h.residentClaudes?.record(residentKey)) {
    const typed = await h.residentClaudes.typeWhenIdle(residentKey, '/compact');
    logger.info({ userOpenId, threadId, typed }, typed ? 'compacting an idle resident claude' : 'resident claude busy; idle compact skipped');
    return;
  }
  const result = await h.runHeadless({ userOpenId, threadId, prompt: '/compact' });
  if (result.error) logger.warn({ userOpenId, threadId, error: result.error }, 'idle compact did not finish');
  else logger.info({ userOpenId, threadId }, 'compacted an idle claude session');
}
