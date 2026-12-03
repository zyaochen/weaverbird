import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../packages/core/src/index.js';
import { createInitialState, reduceStreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';

describe('stream state', () => {
  it('converges stopping + error into stopped done state', () => {
    const state = {
      ...createInitialState('claude-code', 'Claude Code', 'Claude Code'),
      stopState: 'stopping' as const,
      terminalState: 'running' as const,
      errorMessage: 'previous error',
    };

    const next = reduceStreamState(state, { type: 'error', message: 'stopped by user' });

    expect(next.stopState).toBe('stopped');
    expect(next.terminalState).toBe('done');
    expect(next.errorMessage).toBeUndefined();
  });

  it('keeps non-stop errors as errors', () => {
    const state = createInitialState('claude-code', 'Claude Code', 'Claude Code');

    const next = reduceStreamState(state, { type: 'error', message: 'boom' });

    expect(next.stopState).toBe('running');
    expect(next.terminalState).toBe('error');
    expect(next.errorMessage).toBe('boom');
  });

  it('starts a new paragraph when the agent writes again after tool calls', () => {
    const events: AgentEvent[] = [
      { type: 'text', delta: 'Fetching ' },
      { type: 'text', delta: 'data.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false },
      { type: 'text', delta: 'Done: ' },
      { type: 'text', delta: 'the list.' },
    ];
    const state = events.reduce(reduceStreamState, createInitialState('claude-code', 'Claude Code', 'Claude Code'));

    expect(state.text).toBe('Fetching data.\n\nDone: the list.');
  });
});
