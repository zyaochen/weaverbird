import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';

const roots: string[] = [];
const savedCommand = process.env['WB_CLAUDE_COMMAND'];
const savedConfigDir = process.env['CLAUDE_CONFIG_DIR'];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (savedCommand === undefined) delete process.env['WB_CLAUDE_COMMAND'];
  else process.env['WB_CLAUDE_COMMAND'] = savedCommand;
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir;
});

type Invocation = { command: string; args: string[]; env: Record<string, string | undefined> };

function invocationFor(command: string): Invocation {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-claude-prefix-'));
  roots.push(dataDir);
  process.env['WB_CLAUDE_COMMAND'] = command;
  const agent = new ClaudeCodeAgent();
  const store = new BindingStore(join(dataDir, 'wb-bot.db'));
  const handler = new EventHandler(new DefaultAgentRegistry([{ agent, command: 'claude' }]), store, {
    async replyCard() { return 'card-1'; },
    async updateCard() {},
    async replyText() { return 'text-1'; },
  }, dataDir, undefined, { dataDir, wbRunnerMainPath: '/dev/null', botId: 'default' });
  try {
    const event = { eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: 'hi' };
    return (handler as unknown as { agentInvocation(...args: unknown[]): Invocation }).agentInvocation(agent, event, dataDir, undefined, 'auto');
  } finally {
    handler.dispose();
    store.close();
  }
}

describe('WB_CLAUDE_COMMAND with extra words', () => {
  it('keeps a launcher subcommand in front of the approval hook flag', () => {
    const { command, args } = invocationFor('llm-relay run my-preset');
    expect(command).toBe('llm-relay');
    expect(args.slice(0, 2)).toEqual(['run', 'my-preset']);
    expect(['--plugin-dir', '--settings']).toContain(args[2]);
  });

  it('still passes a wrapper flag such as --model before the claude args', () => {
    const { command, args } = invocationFor('claude-w --model some-model');
    expect(command).toBe('claude-w');
    expect(args.slice(0, 2)).toEqual(['--model', 'some-model']);
    expect(['--plugin-dir', '--settings']).toContain(args[2]);
  });

  it("runs claude with the user's own config: the approval hook comes from --plugin-dir or --settings, not a separate config dir", () => {
    delete process.env['CLAUDE_CONFIG_DIR'];
    const { args, env } = invocationFor('claude');
    expect(['--plugin-dir', '--settings']).toContain(args[0]);
    expect(env['CLAUDE_CONFIG_DIR']).toBeUndefined();
  });
});
