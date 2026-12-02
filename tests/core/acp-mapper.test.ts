import { describe, expect, it } from 'vitest';
import { AcpUpdateMapper, acpToolForApproval } from '../../packages/core/src/agent/acp-mapper.js';

describe('AcpUpdateMapper', () => {
  it('maps message, thought and plan updates', () => {
    const mapper = new AcpUpdateMapper();
    expect(mapper.map({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })).toEqual([{ type: 'text', delta: 'hi' }]);
    expect(mapper.map({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } })).toEqual([{ type: 'thinking', delta: 'hmm' }]);
    expect(mapper.map({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'x', mimeType: 'image/png' } })).toEqual([{ type: 'text', delta: '[image]' }]);
    expect(mapper.map({
      sessionUpdate: 'plan',
      entries: [{ content: 'read the code', status: 'completed', priority: 'high' }, { content: 'fix it', status: 'pending', priority: 'high' }],
    })).toEqual([{ type: 'thinking', delta: '计划:\n☑ read the code\n☐ fix it\n' }]);
  });

  it('announces a tool once and finishes it once', () => {
    const mapper = new AcpUpdateMapper();
    expect(mapper.map({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Run tests', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } }))
      .toEqual([{ type: 'tool_use', id: 'a', name: 'Run tests', input: { command: 'npm test' } }]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress' })).toEqual([{ type: 'tool_progress', id: 'a' }]);
    expect(mapper.map({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'a',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: '2 failed' } }, { type: 'diff', path: '/r/a.ts', oldText: 'a', newText: 'b' }],
    })).toEqual([{ type: 'tool_result', id: 'a', output: '2 failed\ndiff: /r/a.ts', isError: true }]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })).toEqual([]);
  });

  it('holds back a tool call announced without input until the input arrives', () => {
    const mapper = new AcpUpdateMapper();
    expect(mapper.map({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {} })).toEqual([]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'c', title: 'touch a.txt', rawInput: { command: 'touch a.txt' } }))
      .toEqual([{ type: 'tool_use', id: 'c', name: 'touch a.txt', input: { command: 'touch a.txt' } }]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'c', rawInput: { command: 'touch a.txt', description: 'x' } })).toEqual([]);

    expect(mapper.map({ sessionUpdate: 'tool_call', toolCallId: 'd', title: 'Terminal', kind: 'execute', status: 'pending' })).toEqual([]);
    expect(mapper.flush({ toolCallId: 'd', title: 'Terminal', kind: 'execute' })).toEqual([{ type: 'tool_use', id: 'd', name: 'Terminal', input: {} }]);
    expect(mapper.flush({ toolCallId: 'd' })).toEqual([]);

    expect(mapper.map({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'Think', kind: 'think', status: 'pending' })).toEqual([]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed', rawOutput: 'ok' }))
      .toEqual([{ type: 'tool_use', id: 'e', name: 'Think', input: {} }, { type: 'tool_result', id: 'e', output: 'ok', isError: false }]);
  });

  it('handles an update for a tool it never saw, and a tool that arrives already done', () => {
    const mapper = new AcpUpdateMapper();
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'b', kind: 'read', status: 'completed', rawOutput: 'body' }))
      .toEqual([{ type: 'tool_use', id: 'b', name: 'read', input: {} }, { type: 'tool_result', id: 'b', output: 'body', isError: false }]);
  });

  it('reports cost only in USD and ignores updates it does not show', () => {
    const mapper = new AcpUpdateMapper();
    expect(mapper.map({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 0.5, currency: 'usd' } })).toEqual([{ type: 'usage', costUsd: 0.5 }]);
    expect(mapper.map({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 3, currency: 'credits' } })).toEqual([]);
    expect(mapper.map({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })).toEqual([]);
    expect(mapper.map(null)).toEqual([]);
  });
});

describe('acpToolForApproval', () => {
  it('maps commands to Bash and file changes to Write', () => {
    expect(acpToolForApproval({ kind: 'execute', title: 'x', rawInput: { command: ['bash', '-lc', 'git push origin main'] } }))
      .toEqual({ toolName: 'Bash', toolInput: { command: 'bash -lc git push origin main' } });
    expect(acpToolForApproval({ kind: 'execute', title: '`rm -rf /tmp/x`' }))
      .toEqual({ toolName: 'Bash', toolInput: { command: 'rm -rf /tmp/x' } });
    expect(acpToolForApproval({ kind: 'other', rawInput: { cmd: 'npm install left-pad' } }))
      .toEqual({ toolName: 'Bash', toolInput: { cmd: 'npm install left-pad', command: 'npm install left-pad' } });
    expect(acpToolForApproval({ kind: 'delete', locations: [{ path: '/etc/hosts' }] }))
      .toEqual({ toolName: 'Write', toolInput: { file_path: '/etc/hosts' } });
    expect(acpToolForApproval({ kind: 'edit', rawInput: { file_path: '.env', content: 'A=1' } }))
      .toEqual({ toolName: 'Write', toolInput: { file_path: '.env', content: 'A=1' } });
    expect(acpToolForApproval({ kind: 'read', rawInput: { path: 'a' } })).toBeNull();
  });
});
