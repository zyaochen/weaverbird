import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { runSpecPath, runStatusPath, runStopSignalPath } from '../../../../packages/core/src/paths.js';
import { sendControlSignal } from '../../../../packages/core/src/reverse-channel/ipc-control-handler.js';
import { resolveCliPid } from '../../../../packages/core/src/reverse-channel/pid-resolver.js';
import { ProgressStore } from '../../../../packages/core/src/run-observability/index.js';
import type { InflightCard } from '../binding/store.js';
import { sendAdminAlert } from './admin-alert.js';
import type { EventHandler } from './event-handler.js';
import { logger } from './handler-shared.js';
import type { ActiveSession } from './handler-types.js';
import { renderWatchdogEscalatedCard, renderWatchdogRecoveredCard } from './restart-cards.js';

/**
 * Runs whose runner is gone: telling them from runs still starting or finishing, stopping what
 * is left of them, and the limit on doing so automatically. Split out of EventHandler; `h` is
 * the handler.
 */

export const STALE_SELF_HEAL_MAX_ATTEMPTS = 1;
const RUNNER_STARTUP_GRACE_MS = 5_000;
/** How long a finished runner's events may take to reach the card before the run counts as lost. */
const RUNNER_DRAIN_GRACE_MS = 60_000;

export function isFreshRunnerStartupSession(session: ActiveSession, now = Date.now()): boolean {
  // wb-runner sessions persist the inflight card before the detached runner process finishes
  // writing spec/status/heartbeat. Skip the first watchdog window so a new run is not
  // misclassified as lost during this startup race.
  if (session.run !== null) return false;
  if (session.state.terminalState !== 'running') return false;
  return (now - session.startedAt) < RUNNER_STARTUP_GRACE_MS;
}

export function isFreshRunnerStartupRun(h: EventHandler, runId: string, botId: string, now = Date.now()): boolean {
  try {
    const specRaw = readFileSync(runSpecPath(h.alertDataDir, runId, botId), 'utf8');
    const spec = JSON.parse(specRaw) as { startedAt?: string };
    if (!spec.startedAt) return false;
    const startedAt = Date.parse(spec.startedAt);
    if (!Number.isFinite(startedAt)) return false;
    return (now - startedAt) < RUNNER_STARTUP_GRACE_MS;
  } catch {
    return false;
  }
}

/**
 * The runner wrote its final status a moment ago, but the live session is still working through
 * the last events (card patches can lag the file). The run ended normally; it is not lost.
 */
export function isRunnerJustFinished(h: EventHandler, runId: string, botId: string, now = Date.now()): boolean {
  try {
    const statusPath = runStatusPath(h.alertDataDir, runId, botId);
    if (readFileSync(statusPath, 'utf8').trim() === 'running') return false;
    return (now - statSync(statusPath).mtimeMs) < RUNNER_DRAIN_GRACE_MS;
  } catch {
    return false;
  }
}

export function staleSelfHealStore(h: EventHandler, card: InflightCard): ProgressStore | null {
  if (!card.runId) return null;
  return new ProgressStore({
    dataDir: h.alertDataDir,
    botId: h.botId,
    runId: card.runId,
    sessionId: `${h.botId}:${card.userOpenId}:${card.threadId}`,
    originMessageId: card.sourceMessageId,
    cardMessageId: card.replyMessageId,
  });
}

export function reserveStaleSelfHeal(h: EventHandler, card: InflightCard): {
  kind: 'allowed';
  attempts: number;
} | {
  kind: 'blocked';
  attempts: number;
  shouldEscalate: boolean;
} {
  const store = h.staleSelfHealStore(card);
  const now = new Date().toISOString();
  if (!store) return { kind: 'allowed', attempts: 0 };

  const entry = store.readOrInitEntry(now);
  if (entry.stale_self_heal_attempts >= STALE_SELF_HEAL_MAX_ATTEMPTS) {
    const shouldEscalate = entry.stale_self_heal_escalated_at == null;
    if (shouldEscalate) {
      entry.stale_self_heal_escalated_at = now;
      store.saveEntry(entry);
    }
    return {
      kind: 'blocked',
      attempts: entry.stale_self_heal_attempts,
      shouldEscalate,
    };
  }

  entry.stale_self_heal_attempts += 1;
  entry.stale_self_heal_last_attempt_at = now;
  store.saveEntry(entry);
  return {
    kind: 'allowed',
    attempts: entry.stale_self_heal_attempts,
  };
}

export async function handleBlockedStaleSelfHeal(
  h: EventHandler,
  card: InflightCard,
  source: 'watchdog' | 'restart',
  attempts: number,
  shouldEscalate: boolean,
): Promise<void> {
  if (!card.runId) return;
  await h.feishu.updateCard(card.replyMessageId, renderWatchdogEscalatedCard(card.runId.slice(0, 12), card.runId));
  if (!shouldEscalate) return;
  const sourceLabel = source === 'watchdog' ? 'watchdog' : 'restart recovery';
  await sendAdminAlert(
    h.alertSink,
    h.alertDataDir,
    `${sourceLabel} stale-run auto-recovery disabled after limit: ${card.runId} (attempts=${attempts}/${STALE_SELF_HEAL_MAX_ATTEMPTS})`,
    'error',
  );
}

export async function bestEffortStopLostRun(h: EventHandler, runId: string): Promise<{ pid: number | null; stopSignalWritten: boolean; signalSent: boolean }> {
  const botId = h.botId;
  const stopSignalPath = runStopSignalPath(h.alertDataDir, runId, botId);
  let stopSignalWritten = false;
  if (!existsSync(stopSignalPath)) {
    writeFileSync(stopSignalPath, String(Date.now()));
    stopSignalWritten = true;
  }

  const pid = resolveCliPid(h.alertDataDir, runId);
  let signalSent = false;
  if (pid) {
    try {
      await sendControlSignal('cancel', pid);
      signalSent = true;
    } catch (error) {
      logger.warn({ runId, pid, error }, 'watchdog cancel signal failed');
    }
  }

  return { pid, stopSignalWritten, signalSent };
}

export async function sweepStaleRuns(h: EventHandler): Promise<void> {
  if (!h.runnerConfig || h.draining) return;
  await h.sweepRequestsOnce();
  if (h.staleRunSweepInFlight) return;
  h.staleRunSweepInFlight = true;
  try {
    const botId = h.botId;
    const now = Date.now();
    const cards = h.store.listInflightCards(botId);
    for (const card of cards) {
      if (!card.runId) continue;
      const activeSession = h.findActiveSessionByRunId(card.runId);
      if (activeSession && activeSession.state.terminalState !== 'running') continue;
      if ((activeSession && h.isFreshRunnerStartupSession(activeSession, now)) || h.isFreshRunnerStartupRun(card.runId, botId, now)) continue;
      if (activeSession && h.isRunnerJustFinished(card.runId, botId, now)) continue;
      if (h.judgeRunState(card.runId, botId) !== 'lost') continue;
      activeSession?.eventsReader?.stop();

      try {
        const gate = h.reserveStaleSelfHeal(card);
        if (gate.kind === 'blocked') {
          await h.handleBlockedStaleSelfHeal(card, 'watchdog', gate.attempts, gate.shouldEscalate);
          logger.warn({ runId: card.runId, attempts: gate.attempts, replyMessageId: card.replyMessageId }, 'watchdog stale-run auto-recovery disabled after attempt limit');
          // Blocked escalation still tears the run down. If the runner is actually gone,
          // drop the card now; if it is alive beyond the attempt limit, leave state so a
          // human-approved retry has something to act on.
          h.finalizeLostRun(activeSession, card, { pid: resolveCliPid(h.alertDataDir, card.runId) });
          continue;
        }

        const stopResult = await h.bestEffortStopLostRun(card.runId);
        h.reconcileLostCaptainRun(card.userOpenId, card.threadId, card.runId);
        await h.feishu.updateCard(card.replyMessageId, renderWatchdogRecoveredCard(card.runId.slice(0, 12), card.runId));
        await sendAdminAlert(
          h.alertSink,
          h.alertDataDir,
          `watchdog auto-recovered stale run: ${card.runId} (attempt=${gate.attempts}/${STALE_SELF_HEAL_MAX_ATTEMPTS} signalSent=${stopResult.signalSent} stopSignalWritten=${stopResult.stopSignalWritten}${stopResult.pid ? ` pid=${stopResult.pid}` : ''})`,
          'warn',
        );
        logger.info({ runId: card.runId, stopResult, replyMessageId: card.replyMessageId, attempts: gate.attempts }, 'watchdog auto-recovered stale run');
        h.finalizeLostRun(activeSession, card, stopResult);
      } catch (error) {
        logger.error({ runId: card.runId, replyMessageId: card.replyMessageId, error }, 'watchdog stale-run recovery failed');
        void sendAdminAlert(h.alertSink, h.alertDataDir, `watchdog stale-run recovery failed: ${card.runId}`, 'warn');
        // Best-effort stop already ran (or pid-file lookup failed). Only drop the card once
        // the runner is actually gone; a live runner must keep state so the scope stays armed.
        const pid = resolveCliPid(h.alertDataDir, card.runId);
        h.finalizeLostRun(activeSession, card, { pid });
      }
    }
  } finally {
    h.staleRunSweepInFlight = false;
  }
}

// Waits for the sweep to settle, then confirms the runner process actually stopped before
// clearing state. If the CLI subprocess is still alive (e.g. it ignored the cancel signal or
// the heartbeat writer stalled while the agent kept running), keep the session/card so the
// busy check blocks duplicate runs and the next sweep can retry instead of orphaning them.
export function finalizeLostRun(h: EventHandler, activeSession: ActiveSession | undefined, card: InflightCard, stopResult: { pid: number | null }): 'cleared' | 'still-running' {
  if (!h.isRunnerProcessStopped(stopResult.pid)) {
    logger.warn({ runId: card.runId, pid: stopResult.pid }, 'watchdog keeping state: runner process still alive after cancel signal');
    void sendAdminAlert(
      h.alertSink,
      h.alertDataDir,
      `watchdog retained stale-run state, runner ${stopResult.pid ?? 'unknown'} still alive: ${card.runId}`,
      'warn',
    );
    return 'still-running';
  }
  if (activeSession) {
    h.cleanupSession(activeSession, card.userOpenId, card.threadId);
  } else {
    h.store.clearInflightCard(h.botId, card.userOpenId, card.threadId, card.agentId);
  }
  return 'cleared';
}

export function isRunnerProcessStopped(pid: number | null | undefined): boolean {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // ESRCH = no such process -> stopped; EPERM = exists but not ours -> still alive.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
