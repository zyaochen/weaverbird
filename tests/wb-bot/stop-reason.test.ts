import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { runStopSignalPath } from '../../packages/core/src/paths.js';
import { readStopReason } from '../../packages/core/src/runner/stop-signal.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler, runEndReason } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { createInitialState, reduceStreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';
import { stopMessage } from '../../packages/core/src/runner/stop-signal.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function handlerWithRunnerSession(runId: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-stop-reason-'));
  roots.push(dataDir);
  mkdirSync(join(dataDir, 'runs', 'default', runId), { recursive: true });
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const registry = new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]);
  const handler = new EventHandler(registry, store, {
    async replyCard() { return 'reply-1'; },
    async updateCard() {},
    async replyText() { return 'msg-1'; },
  }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
  const session = {
    scopeKey: 'u1:t1:claude-code',
    sourceMessageId: 'm1',
    replyMessageId: 'reply-1',
    run: null,
    runId,
    pipeline: {},
    state: createInitialState('claude-code', 'Claude Code', 'Claude Code'),
    extraMessageIds: [],
    eventsReader: { stop() {} },
    startedAt: Date.now(),
    agentId: 'claude-code',
    sessionId: 'default:u1:t1',
  };
  (handler as any).activeSessions.set(session.scopeKey, session);
  return { handler, store, signalPath: runStopSignalPath(dataDir, runId, 'default') };
}

describe('stop reasons written by the bot', () => {
  it('marks runs stopped during shutdown with the shutdown reason', async () => {
    const { handler, store, signalPath } = handlerWithRunnerSession('run-shutdown');
    await handler.stopAllSessions(0, 'shutdown');
    expect(readStopReason(signalPath)).toBe('shutdown');
    handler.dispose();
    store.close();
  });

  it('keeps /stop-all and the stop button as user stops', async () => {
    const { handler, store, signalPath } = handlerWithRunnerSession('run-user');
    await handler.stopAllSessions();
    expect(readStopReason(signalPath)).toBe('user');
    handler.dispose();
    store.close();
  });

  it('treats the error event of a requested stop as a cancel, not a failure', () => {
    const running = createInitialState('claude-code', 'Claude Code', 'Claude Code');
    const stopped = reduceStreamState({ ...running, stopState: 'stopping' }, { type: 'error', message: stopMessage('user') });
    expect(runEndReason(stopped)).toBe('cancelled');
    expect(runEndReason(reduceStreamState(running, { type: 'error', message: 'child exited with code 1' }))).toBe('failed');
  });
});
