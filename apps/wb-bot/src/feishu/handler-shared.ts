import pino from 'pino';
import type { AgentAdapter, AgentRegistry } from '../../../../packages/core/src/index.js';
import { logSink } from '../boot/log-sink.js';
import { errorSerializers } from './log-redact.js';
import type { StreamState } from './stream-state.js';

export const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'info', serializers: errorSerializers }, logSink);
/** 回复 / 引用的消息已被撤回. */
export const MESSAGE_WITHDRAWN = 230011;

/**
 * Why a run that ended with an error event ended. Read after reduceStreamState, which has
 * already moved a requested stop from 'stopping' to 'stopped'; checking for 'stopping' alone
 * counted every stop as a failure and sent the "任务异常结束" alert.
 */
export function runEndReason(state: Pick<StreamState, 'stopState'>): 'cancelled' | 'failed' {
  return state.stopState === 'running' ? 'failed' : 'cancelled';
}

export function summarizeState(state: StreamState): Record<string, unknown> {
  return {
    agentId: state.agentId,
    cwd: state.cwd ?? '-',
    hasContext: state.hasContext,
    stopState: state.stopState,
    terminalState: state.terminalState,
    model: state.model ?? '-',
    toolCount: state.tools.length,
    textLength: state.text.length,
    errorMessage: state.errorMessage,
  };
}

const FOLLOW_UP_MEMORY = 200;

export function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > FOLLOW_UP_MEMORY) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const PREFERRED_AGENT_ORDER = ['claude-code', 'codex'] as const;

export async function resolveDefaultAgent(registry: AgentRegistry): Promise<AgentAdapter | null> {
  for (const id of PREFERRED_AGENT_ORDER) {
    const agent = registry.lookup(id);
    if (agent && await agent.isAvailable()) return agent;
  }
  for (const agent of registry.list()) {
    if (await agent.isAvailable()) return agent;
  }
  return null;
}
