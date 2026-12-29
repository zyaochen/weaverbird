import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { agentAskRequestPath } from '../../packages/core/src/paths.js';
import { AskRequestStore, parseAskQuestions, readAskResolution, type AskQuestion, type AskRequestRecord } from '../../apps/wb-bot/src/agent-ask/store.js';
import { ASK_CANCELLED_REASON, ASK_EXPIRED_REASON, answerAskUserQuestion } from '../../apps/wb-bot/src/agent-ask/hook.js';
import { AGENT_ASK_ANSWER_ACTION, answersFromForm, answersFromOption, answersFromText, renderAskCard, renderAskResolvedCard, usesOptionButtons } from '../../apps/wb-bot/src/agent-ask/cards.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler, type CardActionEvent } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { renderCard } from '../../apps/wb-bot/src/feishu/card-renderer.js';
import { createInitialState, reduceStreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mkDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-ask-'));
  roots.push(dir);
  return dir;
}

const COLOR: AskQuestion = { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] };
const TOPPINGS: AskQuestion = { question: 'Which toppings?', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Ham' }, { label: 'Olive' }] };
const CONTEXT = { runId: 'run-1', botId: 'default', userOpenId: 'u1', threadId: 't1', replyMessageId: 'reply-1', agentId: 'claude-code' };

function createRequest(dataDir: string, questions: AskQuestion[] = [COLOR], runId = 'run-1'): AskRequestRecord {
  return new AskRequestStore(dataDir).create({ ...CONTEXT, runId, questions });
}

describe('parseAskQuestions', () => {
  it('reads the AskUserQuestion input and keeps option descriptions', () => {
    expect(parseAskQuestions({ questions: [COLOR] })).toEqual([COLOR]);
    expect(parseAskQuestions({ questions: [{ ...TOPPINGS, multiSelect: undefined }] })?.[0]?.multiSelect).toBe(false);
  });

  it('rejects inputs it cannot show', () => {
    expect(parseAskQuestions(null)).toBeNull();
    expect(parseAskQuestions({ questions: [] })).toBeNull();
    expect(parseAskQuestions({ questions: [{ question: 'x', options: [{ description: 'no label' }] }] })).toBeNull();
    expect(parseAskQuestions({ questions: [{ options: [{ label: 'a' }] }] })).toBeNull();
  });
});

describe('answerAskUserQuestion (the hook side)', () => {
  it('waits for the answer and passes it back as the tool input', () => {
    const dataDir = mkDataDir();
    const toolInput = { questions: [COLOR] };
    let polls = 0;
    const output = answerAskUserQuestion(dataDir, CONTEXT, toolInput, {
      sleep: () => {
        polls += 1;
        const [request] = new AskRequestStore(dataDir).listPending();
        new AskRequestStore(dataDir).resolve(request!.requestId, 'answered', { answers: { 'Which color?': 'Blue' } });
      },
    });
    expect(polls).toBe(1);
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { questions: [COLOR], answers: { 'Which color?': 'Blue' } },
      },
    });
  });

  it('denies with a reason the model can act on when the run stops or nobody answers', () => {
    const dataDir = mkDataDir();
    const cancelled = answerAskUserQuestion(dataDir, CONTEXT, { questions: [COLOR] }, {
      sleep: () => {
        const [request] = new AskRequestStore(dataDir).listPending();
        new AskRequestStore(dataDir).resolve(request!.requestId, 'cancelled');
      },
    });
    expect(cancelled?.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: ASK_CANCELLED_REASON });

    let now = Date.now();
    const expired = answerAskUserQuestion(mkDataDir(), CONTEXT, { questions: [COLOR] }, {
      now: () => now,
      sleep: () => { now += 31 * 60 * 1000; },
    });
    expect(expired?.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: ASK_EXPIRED_REASON });
  });

  it('leaves inputs it cannot show alone and files nothing', () => {
    const dataDir = mkDataDir();
    expect(answerAskUserQuestion(dataDir, CONTEXT, { questions: 'oops' }, { sleep: () => { throw new Error('should not wait'); } })).toBeNull();
    expect(new AskRequestStore(dataDir).listPending()).toEqual([]);
  });
});

describe('question cards', () => {
  it('uses option buttons for one short single-choice question and a form otherwise', () => {
    const dataDir = mkDataDir();
    const single = createRequest(dataDir);
    expect(usesOptionButtons(single)).toBe(true);
    const card = JSON.stringify(renderAskCard(single));
    expect(card).toContain(AGENT_ASK_ANSWER_ACTION);
    expect(card).toContain('"index":1');
    expect(card).toContain('Red: warm');
    expect(card).not.toContain('"tag":"form"');

    const multi = createRequest(dataDir, [COLOR, TOPPINGS]);
    expect(usesOptionButtons(multi)).toBe(false);
    const form = JSON.stringify(renderAskCard(multi));
    expect(form).toContain('"tag":"form"');
    expect(form).toContain('"tag":"multi_select_static"');
    expect(form).toContain('"name":"q1_other"');
    expect(form).toContain('"form_action_type":"submit"');

    const verbose = createRequest(dataDir, [{
      question: 'Pick a deployment plan?',
      header: 'Deploy',
      multiSelect: false,
      options: [
        { label: 'Canary', description: 'Roll out to 5% traffic first, watch p99 latency, error budget burn rate, and saturation metrics for 30 minutes before scaling up.' },
        { label: 'BlueGreen', description: 'Provision a parallel full-capacity cluster, run synthetic verification probes, flip load balancer weights atomically, and keep rollback warm.' },
        { label: 'Shadow', description: 'Mirror production requests asynchronously to the new build and compare diffs without affecting any user-visible responses.' },
      ],
    }]);
    const verboseCard = JSON.stringify(renderAskCard(verbose));
    expect(verboseCard).toContain('"tag":"collapsible_panel"');
    expect(verboseCard).toContain('查看各选项说明');
    expect(verboseCard).toContain('synthetic verification probes');
  });

  it('turns form values into answers keyed by question text', () => {
    const request = createRequest(mkDataDir(), [COLOR, TOPPINGS]);
    expect(answersFromForm(request, { q0: '1', q1: ['0', '2'], q1_other: ' extra pickles ' })).toEqual({
      answers: { 'Which color?': 'Blue', 'Which toppings?': 'Cheese, Olive, extra pickles' },
    });
    expect(answersFromForm(request, { q0: '', q0_other: 'Purple', q1: [] })).toEqual({ missing: 2 });
    expect(answersFromForm(request, { q0_other: 'Purple', q1: ['1'] })).toEqual({ answers: { 'Which color?': 'Purple', 'Which toppings?': 'Ham' } });
    expect(answersFromOption(request, 0)).toEqual({ 'Which color?': 'Red' });
    expect(answersFromOption(request, 9)).toBeNull();
    expect(answersFromText(request, ' both, surprise me ')).toEqual({ 'Which color?': 'both, surprise me', 'Which toppings?': 'both, surprise me' });
  });

  it('shows the answers once resolved', () => {
    const dataDir = mkDataDir();
    const request = createRequest(dataDir);
    const answered = new AskRequestStore(dataDir).resolve(request.requestId, 'answered', { answers: { 'Which color?': 'Blue' }, answeredBy: 'u1' })!;
    const card = JSON.stringify(renderAskResolvedCard(answered));
    expect(card).toContain('✅ 已回答');
    expect(card).toContain('→ Blue');
    expect(card).not.toContain(AGENT_ASK_ANSWER_ACTION);
    expect(new AskRequestStore(dataDir).resolve(request.requestId, 'cancelled')).toBeNull();
  });

  it('marks the live run card as waiting for an answer', () => {
    let state = createInitialState('claude-code', 'Claude Code', 'Claude Code');
    state = reduceStreamState(state, { type: 'tool_use', id: 'tool-1', name: 'AskUserQuestion', input: { questions: [COLOR] } });
    expect(JSON.stringify(renderCard(state))).toContain('等你回答问题');
    state = reduceStreamState(state, { type: 'tool_result', id: 'tool-1', output: 'answered', isError: false });
    expect(JSON.stringify(renderCard(state))).not.toContain('等你回答问题');
  });
});

type Harness = {
  handler: EventHandler;
  replies: Array<{ id: string; card: string }>;
  updates: Array<{ id: string; card: string }>;
  internals: {
    sweepAskRequests(): Promise<void>;
    cleanupSession(session: unknown, userOpenId: string, threadId: string): void;
    activeSessions: Map<string, unknown>;
  };
  close(): void;
};

/** Available whether or not `claude` is on PATH; CI has no `claude`. */
class AvailableClaude extends ClaudeCodeAgent {
  override async isAvailable(): Promise<boolean> { return true; }
}

function harness(dataDir: string): Harness {
  const replies: Array<{ id: string; card: string }> = [];
  const updates: Array<{ id: string; card: string }> = [];
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new AvailableClaude() }]), store, {
    async replyCard(id, card) { replies.push({ id, card: JSON.stringify(card) }); return `card-${replies.length}`; },
    async updateCard(id, card) { updates.push({ id, card: JSON.stringify(card) }); },
    async replyText() { return 'text-1'; },
  }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
  return {
    handler,
    replies,
    updates,
    internals: handler as unknown as Harness['internals'],
    close() { handler.dispose(); store.close(); },
  };
}

function fakeSession(runId: string): Record<string, unknown> {
  return {
    scopeKey: 'u1:t1:claude-code', threadId: 't1', homeGroupId: null, sourceMessageId: 'm1', replyMessageId: 'reply-1', run: null, runId,
    pipeline: { force: async () => {}, flush: async () => {} },
    state: createInitialState('claude-code', 'Claude Code', 'Claude Code'), extraMessageIds: [], eventsReader: { stop() {} }, startedAt: Date.now(), agentId: 'claude-code',
  };
}

function click(overrides: Partial<CardActionEvent>): CardActionEvent {
  return { eventId: '', userOpenId: 'u1', threadId: 'chat', messageId: 'card-1', action: AGENT_ASK_ANSWER_ACTION, ...overrides };
}

describe('EventHandler and agent questions', () => {
  it('posts the question under the run card and takes the answer from a button', async () => {
    const dataDir = mkDataDir();
    const request = createRequest(dataDir);
    const h = harness(dataDir);
    try {
      await h.internals.sweepAskRequests();
      expect(h.replies).toHaveLength(1);
      expect(h.replies[0]!.id).toBe('reply-1');
      expect(new AskRequestStore(dataDir).get(request.requestId)).toMatchObject({ status: 'pending_answer', carrierMessageId: 'card-1' });

      const refused = await h.handler.handleCardAction(click({ userOpenId: 'someone-else', requestId: request.requestId, artifactIndex: 1 }));
      expect(refused).toMatchObject({ toast: { type: 'error' } });
      expect(readAskResolution(dataDir, request.requestId)).toBeNull();

      const response = await h.handler.handleCardAction(click({ eventId: 'e2', requestId: request.requestId, artifactIndex: 1 }));
      expect(response).toMatchObject({ toast: { type: 'success' }, card: { type: 'raw' } });
      expect(JSON.stringify(response)).toContain('→ Blue');
      expect(readAskResolution(dataDir, request.requestId)).toMatchObject({ status: 'answered', answers: { 'Which color?': 'Blue' } });

      const again = await h.handler.handleCardAction(click({ eventId: 'e3', requestId: request.requestId, artifactIndex: 0 }));
      expect(again).toMatchObject({ toast: { type: 'info' } });
    } finally {
      h.close();
    }
  });

  it('posts a question once even when posting is slower than the sweep interval', async () => {
    const dataDir = mkDataDir();
    createRequest(dataDir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let posted = 0;
    const store = new BindingStore(join(dataDir, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new AvailableClaude() }]), store, {
      async replyCard() { posted += 1; await gate; return 'card-1'; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
    }, '/tmp', undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
    try {
      const sweep = (handler as unknown as { sweepStaleRuns(): Promise<void> }).sweepStaleRuns.bind(handler);
      const first = sweep();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sweep();
      release();
      await first;
      expect(posted).toBe(1);
    } finally {
      handler.dispose();
      store.close();
    }
  });

  it('lets a form be submitted again after a question was left empty', async () => {
    const dataDir = mkDataDir();
    const request = createRequest(dataDir, [COLOR, TOPPINGS]);
    const h = harness(dataDir);
    try {
      await h.internals.sweepAskRequests();
      const first = await h.handler.handleCardAction(click({ requestId: request.requestId, formValue: { q0: '0' } }));
      expect(first).toMatchObject({ toast: { type: 'info', content: '第 2 题还没选' } });
      const second = await h.handler.handleCardAction(click({ requestId: request.requestId, formValue: { q0: '0', q1: ['1'] } }));
      expect(second).toMatchObject({ toast: { type: 'success' } });
      expect(readAskResolution(dataDir, request.requestId)?.answers).toEqual({ 'Which color?': 'Red', 'Which toppings?': 'Ham' });
    } finally {
      h.close();
    }
  });

  it('takes a plain reply in the thread as the answer instead of queueing it', async () => {
    const dataDir = mkDataDir();
    const request = createRequest(dataDir);
    const h = harness(dataDir);
    try {
      await h.internals.sweepAskRequests();
      h.internals.activeSessions.set('u1:t1:claude-code', fakeSession('run-1'));
      await h.handler.handleMessage({ eventId: 'e-text', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: 'green, actually' });
      expect(readAskResolution(dataDir, request.requestId)).toMatchObject({ status: 'answered', answers: { 'Which color?': 'green, actually' } });
      expect(h.updates.find((update) => update.id === 'card-1')?.card).toContain('→ green, actually');
      expect(h.replies.some((reply) => reply.card.includes('已排队'))).toBe(false);
    } finally {
      h.close();
    }
  });

  it('voids the questions of a run that ended and expires unanswered ones', async () => {
    const dataDir = mkDataDir();
    const ended = createRequest(dataDir, [COLOR], 'run-ended');
    const other = createRequest(dataDir, [COLOR], 'run-other');
    const h = harness(dataDir);
    try {
      await h.internals.sweepAskRequests();
      h.internals.cleanupSession(fakeSession('run-ended'), 'u1', 't1');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(readAskResolution(dataDir, ended.requestId)?.status).toBe('cancelled');
      expect(readAskResolution(dataDir, other.requestId)).toBeNull();
      expect(h.updates.some((update) => update.card.includes('⏹ 已作废'))).toBe(true);

      const [expired] = new AskRequestStore(dataDir).expireOverdue(Date.now() + 31 * 60 * 1000);
      expect(expired?.requestId).toBe(other.requestId);
      expect(existsSync(agentAskRequestPath(dataDir, other.requestId))).toBe(true);
      expect(readAskResolution(dataDir, other.requestId)?.status).toBe('expired');
    } finally {
      h.close();
    }
  });
});
