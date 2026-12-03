/**
 * A scripted ACP agent built on the official SDK, so the bridge is checked against the SDK's
 * schema validation rather than our own reading of the protocol. Behaviour comes from the
 * FAKE_ACP env var (JSON); every request and notification it receives is appended to
 * FAKE_ACP_LOG as a JSON line.
 */
import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

type Scenario = {
  loadSession?: boolean;
  resume?: boolean;
  modes?: boolean;
  /** Mode the session starts in (default `default`); `auto` is offered too. */
  startMode?: string;
  authRequired?: boolean;
  /** Ask permission for this tool call during the prompt and report the outcome as text. */
  permission?: { kind: acp.ToolKind; title: string; rawInput?: Record<string, unknown>; locations?: Array<{ path: string }>; content?: string };
  stopReason?: acp.StopReason;
  /** Never finish the prompt on its own; only session/cancel ends it. */
  hang?: boolean;
};

const scenario = JSON.parse(process.env['FAKE_ACP'] ?? '{}') as Scenario;
const logPath = process.env['FAKE_ACP_LOG'];
const record = (method: string, params: unknown) => {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`);
};

const MODES = {
  currentModeId: scenario.startMode ?? 'default',
  availableModes: [{ id: 'default', name: 'Manual' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }],
};
let nextSession = 1;
const cancels = new Map<string, () => void>();

const text = (value: string): acp.ContentBlock => ({ type: 'text', text: value });

acp.agent({ name: 'fake-acp-agent' })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    record('initialize', params);
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: scenario.loadSession === true,
        ...(scenario.resume ? { sessionCapabilities: { resume: {} } } : {}),
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    record('session/new', params);
    if (scenario.authRequired) {
      process.stderr.write('[idle-compaction] skip: no request recorded in this process\n');
      throw acp.RequestError.authRequired();
    }
    return { sessionId: `sess-${nextSession++}`, ...(scenario.modes ? { modes: MODES } : {}) };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    record('session/load', params);
    if (params.sessionId === 'gone') throw acp.RequestError.sessionNotFound(params.sessionId);
    await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: text('old question') } });
    await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: text('old answer') } });
    return scenario.modes ? { modes: MODES } : {};
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    record('session/resume', params);
    return scenario.modes ? { modes: MODES } : {};
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    record('session/set_mode', params);
    return {};
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    record('session/cancel', params);
    cancels.get(params.sessionId)?.();
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    record('session/prompt', params);
    const { sessionId } = params;
    const update = (u: acp.SessionUpdate) => client.notify(acp.methods.client.session.update, { sessionId, update: u });
    const prompt = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
    await update({ sessionUpdate: 'agent_thought_chunk', content: text('thinking it over') });
    await update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read notes.md', kind: 'read', status: 'pending', rawInput: { path: 'notes.md' } });
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: text('notes body') }] });
    if (scenario.permission) {
      const { kind, title, rawInput, locations } = scenario.permission;
      const content: acp.ToolCallContent[] | undefined = scenario.permission.content ? [{ type: 'content', content: text(scenario.permission.content) }] : undefined;
      await update({ sessionUpdate: 'tool_call', toolCallId: 't2', title, kind, status: 'pending', ...(rawInput ? { rawInput } : {}), ...(locations ? { locations } : {}) });
      const answer: acp.RequestPermissionResponse = await client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: 't2', title, kind, ...(rawInput ? { rawInput } : {}), ...(locations ? { locations } : {}), ...(content ? { content } : {}) },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const outcome = answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled';
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: outcome === 'yes' ? 'completed' : 'failed', rawOutput: { outcome } });
      await update({ sessionUpdate: 'agent_message_chunk', content: text(`permission: ${outcome}\n`) });
    }
    if (scenario.hang) {
      await new Promise<void>((resolve) => cancels.set(sessionId, resolve));
      return { stopReason: 'cancelled' };
    }
    await update({ sessionUpdate: 'agent_message_chunk', content: text(`echo: ${prompt}`) });
    await update({ sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.0123, currency: 'USD' } });
    return { stopReason: scenario.stopReason ?? 'end_turn' };
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
