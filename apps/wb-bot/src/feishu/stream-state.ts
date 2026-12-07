import type { AgentEvent } from '../../../../packages/core/src/index.js';
import { stopMessage } from '../../../../packages/core/src/runner/stop-signal.js';

export type StopState = 'running' | 'stopping' | 'stopped';
export type TerminalState = 'running' | 'done' | 'error';

export type ToolEntry = {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
};

export type StreamState = {
  agentId: string;
  agentDisplayName: string;
  agentPersona: string;
  text: string;
  /** How many tool calls there were when text was last added; text after newer calls starts a new paragraph. */
  textToolCount?: number;
  thinking: string;
  tools: ToolEntry[];
  cwd?: string;
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number; contextTokens?: number; contextWindow?: number };
  continuationToken?: string;
  sessionShortId?: string;
  adminCancelEnabled?: boolean;
  /** The run continued an earlier session (a continuation token was passed in), set when it starts. */
  hasContext: boolean;
  includeMeta: boolean;
  stopState: StopState;
  terminalState: TerminalState;
  errorMessage?: string;
  /** 输入组装告警 (附件下载失败等), 渲染在正文下方. */
  notices?: string[];
  /** 本轮进行中排队等待的消息数. */
  queuedCount?: number;
  /** When the agent last showed progress (text, thinking, a tool call or result); unset until it does. */
  lastProgressAt?: number;
  /** Minutes without progress, set by the bot's sweep once a run has gone quiet; cleared by the next progress. */
  quietMinutes?: number;
  /** The dialog claude sits on in its terminal that no card here answers (claude's own name for it). */
  waitingFor?: string;
  /** 排队提示卡: 带「停下当前, 先处理这条」按钮. */
  followUpNotice?: boolean;
  /** Notice of a message waiting for another conversation's run in the same repo: a 「不等了, 直接跑」 button. */
  cwdWaitNotice?: boolean;
  /** 结束后在 cwd 里找到的产物 (artifacts.ts), 结束卡上给发送按钮. */
  artifacts?: Array<{ path: string; label: string }>;
  /** Read-only web view of the claude this run types into (a claude kept running in tmux). */
  terminalUrl?: string;
  startedAt: number;
};

export function createInitialState(agentId: string, agentDisplayName: string, agentPersona: string): StreamState {
  return {
    agentId,
    agentDisplayName,
    agentPersona,
    text: '',
    thinking: '',
    tools: [],
    hasContext: false,
    includeMeta: true,
    stopState: 'running',
    terminalState: 'running',
    startedAt: Date.now(),
  };
}

export const SESSION_SHORT_ID_MIN_LEN = 8;

export function allocateSessionShortId(
  runId: string,
  existing: Iterable<string>,
  minLength = SESSION_SHORT_ID_MIN_LEN,
): string {
  const used = new Set(existing);
  for (let length = minLength; length <= runId.length; length += 1) {
    const candidate = runId.slice(0, length);
    if (!used.has(candidate)) return candidate;
  }
  return runId;
}

const PROGRESS_EVENTS = new Set<AgentEvent['type']>(['text', 'thinking', 'tool_use', 'tool_progress', 'tool_result']);

export function reduceStreamState(state: StreamState, event: AgentEvent): StreamState {
  const next = reduceEvent(state, event);
  if (!PROGRESS_EVENTS.has(event.type)) return next;
  const { quietMinutes: _quiet, waitingFor: _waiting, ...rest } = next;
  return { ...rest, lastProgressAt: Date.now() };
}

function reduceEvent(state: StreamState, event: AgentEvent): StreamState {
  if (event.type === 'text') {
    const resumes = state.text !== '' && state.tools.length > (state.textToolCount ?? 0) && !state.text.endsWith('\n\n');
    const separator = resumes ? (state.text.endsWith('\n') ? '\n' : '\n\n') : '';
    return { ...state, text: `${state.text}${separator}${event.delta}`, textToolCount: state.tools.length };
  }
  if (event.type === 'thinking') return { ...state, thinking: `${state.thinking}${event.delta}` };
  if (event.type === 'system') {
    return {
      ...state,
      cwd: event.cwd ?? state.cwd,
      model: event.model ?? state.model,
      continuationToken: event.continuationToken ?? state.continuationToken,
    };
  }
  if (event.type === 'tool_use') {
    return { ...state, tools: [...state.tools, { id: event.id, name: event.name, input: event.input }] };
  }
  if (event.type === 'tool_result') {
    return {
      ...state,
      tools: state.tools.map((tool) => (
        tool.id === event.id ? { ...tool, output: event.output, isError: event.isError } : tool
      )),
    };
  }
  if (event.type === 'usage') {
    const { inputTokens, outputTokens, costUsd, contextTokens, contextWindow } = event;
    return { ...state, usage: { inputTokens, outputTokens, costUsd, contextTokens, contextWindow } };
  }
  if (event.type === 'done') {
    return {
      ...state,
      terminalState: 'done',
      stopState: state.stopState === 'stopping' ? 'stopped' : state.stopState,
      continuationToken: event.continuationToken ?? state.continuationToken,
    };
  }
  if (event.type === 'error') {
    // A run the bot ended for a reason (approval denied or timed out) keeps that reason when the
    // runner then reports the stop.
    if (state.terminalState === 'error' && state.errorMessage && (event.message === stopMessage('user') || event.message === stopMessage('shutdown'))) {
      return { ...state, stopState: state.stopState === 'stopping' ? 'stopped' : state.stopState };
    }
    if (state.stopState === 'stopping') {
      return {
        ...state,
        terminalState: 'done',
        stopState: 'stopped',
        errorMessage: undefined,
      };
    }
    return { ...state, terminalState: 'error', errorMessage: event.message };
  }
  return state;
}
