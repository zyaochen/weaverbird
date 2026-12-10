import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir, runDir as resolveRunDir, runEventsPath, runSpecPath, runStopSignalPath } from '../../../../packages/core/src/paths.js';
import { sendAdminAlert } from './admin-alert.js';
import { CardPipeline } from './card-pipeline.js';
import { renderCard } from './card-renderer.js';
import type { EventHandler } from './event-handler.js';
import { EventsFileReader, extractLatestContinuationToken, readEventsSync, runnerEventMapper } from './events-file-reader.js';
import { logger } from './handler-shared.js';
import type { ActiveSession } from './handler-types.js';
import { renderRestartedCard } from './restart-cards.js';
import { judgeRunState as judgeRunStatePure } from './run-state.js';
import { STALE_SELF_HEAL_MAX_ATTEMPTS } from './stale-runs.js';
import { createInitialState, reduceStreamState } from './stream-state.js';

/**
 * After a restart: the run cards left open are matched with the runs behind them. A run still
 * going gets its card and event stream back; one that is gone has its card closed or is started
 * over once. Split out of EventHandler; `h` is the handler.
 */

export async function recoverInflightCards(h: EventHandler): Promise<void> {
  const cards = h.store.listInflightCards(h.botId);
  for (const card of cards) {
    try {
      if (card.runId) {
        const dataDir = resolveDataDir({ dataDir: h.runnerConfig?.dataDir });
        const botId = h.runnerConfig?.botId ?? 'default';
        const runDir = resolveRunDir(dataDir, card.runId, botId);
        const recovered = h.judgeRunState(card.runId, botId);

        let agentId: string | undefined = card.agentId;
        let displayName: string | undefined;
        let runStartedAt: number | undefined;
        let continuedSession = false;
        let specCwd: string | undefined;
        try {
          const specRaw = readFileSync(runSpecPath(dataDir, card.runId, botId), 'utf8');
          const spec = JSON.parse(specRaw) as Record<string, unknown>;
          agentId = (spec['agentId'] as string) ?? agentId;
          const specStartedAt = typeof spec['startedAt'] === 'string' ? Date.parse(spec['startedAt']) : Number.NaN;
          if (Number.isFinite(specStartedAt)) runStartedAt = specStartedAt;
          continuedSession = typeof spec['continuationToken'] === 'string';
          if (typeof spec['cwd'] === 'string') specCwd = spec['cwd'];
          const agent = agentId ? h.registry.lookup(agentId) : null;
          displayName = agent?.displayName;
        } catch { /* spec.json may not exist */ }

        if (recovered === 'resumed') {
          const shortId = card.runId.slice(0, 12);
          await h.feishu.updateCard(card.replyMessageId, renderRestartedCard('resumed', shortId, agentId, displayName));
          logger.info({ runId: card.runId, agentId, replyMessageId: card.replyMessageId }, 'run resumed after restart (heartbeat fresh)');

          if (h.runnerConfig) {
            const agent = agentId ? h.registry.lookup(agentId) : null;
            const caps = agent ? await agent.getCapabilities() : null;
            if (caps?.tokenRotation === 'rotating' && agentId) {
              const mapEvent = runnerEventMapper(agentId, { cwd: dataDir });
              const historicalEvents = readEventsSync(runEventsPath(dataDir, card.runId, botId))
                .flatMap((raw) => mapEvent(raw) as unknown as Array<Record<string, unknown>>);
              const latestToken = extractLatestContinuationToken(historicalEvents);
              if (latestToken) {
                h.store.upsertContinuation(h.botId, card.userOpenId, card.threadId, agentId, latestToken);
                logger.info({
                  runId: card.runId,
                  agentId,
                  tokenSuffix: latestToken.slice(-8),
                }, 'F6 backfill: updated store with latest continuationToken from events.ndjson');
              }
            }
            h.reattachEventsStream(card, runDir, agentId, runStartedAt, continuedSession);
            // The run came back: it still holds its repo against other conversations' runs.
            if (specCwd) {
              h.runLocks.set(h.scopeKey(card.userOpenId, card.threadId, agentId ?? 'system'), h.runLock(card.userOpenId, card.threadId, agentId ?? 'system', specCwd));
            }
          }
        } else {
          const gate = h.reserveStaleSelfHeal(card);
          if (gate.kind === 'blocked') {
            await h.handleBlockedStaleSelfHeal(card, 'restart', gate.attempts, gate.shouldEscalate);
            logger.warn({ runId: card.runId, attempts: gate.attempts, replyMessageId: card.replyMessageId }, 'restart recovery stale-run auto-recovery disabled after attempt limit');
          } else {
            writeFileSync(runStopSignalPath(dataDir, card.runId, botId), String(Date.now()));
            h.reconcileLostCaptainRun(card.userOpenId, card.threadId, card.runId);
            await h.feishu.updateCard(card.replyMessageId, renderRestartedCard('lost'));
            await sendAdminAlert(
              h.alertSink,
              h.alertDataDir,
              `restart recovery auto-stopped stale run: ${card.runId} (attempt=${gate.attempts}/${STALE_SELF_HEAL_MAX_ATTEMPTS})`,
              'warn',
            );
            logger.info({ runId: card.runId, replyMessageId: card.replyMessageId, attempts: gate.attempts }, 'run lost after restart (heartbeat stale), stop.signal written');
          }
        }
      } else {
        await h.feishu.updateCard(card.replyMessageId, renderRestartedCard('lost'));
        logger.info({
          sourceMessageId: card.sourceMessageId,
          replyMessageId: card.replyMessageId,
          threadId: card.threadId,
        }, 'patched pre-W2 stale in-flight card after restart');
      }
    } catch (error) {
      logger.error({
        sourceMessageId: card.sourceMessageId,
        replyMessageId: card.replyMessageId,
        threadId: card.threadId,
        error,
      }, 'failed to patch stale in-flight card after restart');
      void sendAdminAlert(h.alertSink, h.alertDataDir, `recover inflight card failed: ${card.replyMessageId}`, 'error');
    } finally {
      if (h.activeSessionsForThread(card.userOpenId, card.threadId).length === 0) {
        h.store.clearInflightCard(h.botId, card.userOpenId, card.threadId, card.agentId);
      }
    }
  }
}

export function reattachEventsStream(
  h: EventHandler,
  card: { userOpenId: string; threadId: string; runId?: string | null; replyMessageId: string },
  runDir: string,
  agentId?: string,
  runStartedAt?: number,
  continuedSession = false,
): void {
  const ndjsonPath = join(runDir, 'events.ndjson');
  const eventsReader = new EventsFileReader(ndjsonPath, 0, runnerEventMapper(agentId, { cwd: runDir }));
  const scopeKey = h.scopeKey(card.userOpenId, card.threadId, agentId ?? 'system');
  const pipeline = new CardPipeline((c) => h.feishu.updateCard(card.replyMessageId, c), {
    logger,
    label: `reply:${card.replyMessageId}`,
    minIntervalMs: h.cardIntervalMs(card.replyMessageId),
  });
  const agent = agentId ? h.registry.lookup(agentId) : null;
  // 耗时和完成推送门槛按 run 真正的开始时间算, 不从 bot 重启那一刻重新计.
  const startedAt = runStartedAt ?? Date.now();
  const state = {
    ...createInitialState(agentId ?? 'system', agent?.displayName ?? 'Weaverbird', agent?.displayName ?? 'Weaverbird'),
    startedAt,
    hasContext: continuedSession,
    // What the run did before the restart is unknown: count quiet time from the restart, not from its start.
    lastProgressAt: Date.now(),
  };
  const activeSession: ActiveSession = {
    scopeKey,
    threadId: card.threadId,
    homeGroupId: null,
    sourceMessageId: card.replyMessageId,
    replyMessageId: card.replyMessageId,
    run: null,
    runId: card.runId ?? undefined,
    pipeline,
    state,
    extraMessageIds: [],
    eventsReader,
    startedAt,
    agentId: agentId ?? 'system',
    sessionId: h.sessionIdFor(card.userOpenId, card.threadId),
  };
  h.activeSessions.set(scopeKey, activeSession);
  h.activeSessionsByMessageId.set(card.replyMessageId, activeSession);

  eventsReader.start();
  void (async () => {
    try {
      for await (const output of eventsReader.events()) {
        const newState = reduceStreamState(activeSession.state, output);
        activeSession.state = newState;
        if (agentId) h.forgetMissingSession(output, card.userOpenId, card.threadId, agentId);
        if ((output.type === 'done' || output.type === 'system') && (output as any).continuationToken && agentId) {
          h.store.upsertContinuation(h.botId, card.userOpenId, card.threadId, agentId, (output as any).continuationToken);
        }
        await (output.type === 'tool_use' || output.type === 'tool_result' || output.type === 'done' || output.type === 'error'
          ? pipeline.force(renderCard(newState))
          : pipeline.flush(renderCard(newState)));
        if (output.type === 'done') {
          const recoveryAgent = agentId ? h.registry.lookup(agentId) : null;
          if (recoveryAgent) {
            await h.handleCompletionPush(activeSession, recoveryAgent, card.userOpenId, card.threadId);
          }
          break;
        }
        if (output.type === 'error') break;
      }
    } finally {
      eventsReader.stop();
      h.cleanupSession(activeSession, card.userOpenId, card.threadId);
    }
  })();
}

export function judgeRunState(h: EventHandler, runId: string, botId: string): 'resumed' | 'lost' {
  const staleMs = parseInt(process.env['WB_HEARTBEAT_STALE_MS'] ?? '240000', 10);
  return judgeRunStatePure(botId, runId, { dataDir: h.alertDataDir, staleMs });
}
