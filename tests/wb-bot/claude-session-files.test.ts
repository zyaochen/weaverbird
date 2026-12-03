import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { approvalGateDir } from '../../packages/core/src/paths.js';
import { claudeProjectDir } from '../../apps/wb-bot/src/commands/adopt.js';
import { isMissingClaudeSession, restoreLegacyClaudeSession } from '../../apps/wb-bot/src/feishu/claude-session-files.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { describeRunError } from '../../apps/wb-bot/src/feishu/error-text.js';
import { createInitialState } from '../../apps/wb-bot/src/feishu/stream-state.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SESSION = '0ef7fabd-f031-41d2-ade5-07a0da5de789';
const MISSING = `child exited with code 1\nllm-relay: preset -> claude\nNo conversation found with session ID: ${SESSION}`;

function mkRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'wb-claude-sessions-'));
  roots.push(root);
  return root;
}

describe('sessions from the old bot-only claude config dir', () => {
  it('are copied to the user config dir before they are resumed', () => {
    const root = mkRoot();
    const dataDir = join(root, 'data');
    const env = { CLAUDE_CONFIG_DIR: join(root, 'home-claude') };
    const legacyDir = claudeProjectDir('/work/repo', { CLAUDE_CONFIG_DIR: join(approvalGateDir(dataDir), 'claude') });
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, `${SESSION}.jsonl`), '{"type":"user"}\n');

    expect(restoreLegacyClaudeSession(dataDir, '/work/repo', SESSION, env)).toBe(true);
    const target = join(claudeProjectDir('/work/repo', env), `${SESSION}.jsonl`);
    expect(readFileSync(target, 'utf8')).toBe('{"type":"user"}\n');
    expect(existsSync(join(legacyDir, `${SESSION}.jsonl`))).toBe(true);
    // Already there, unknown, or not an id: nothing to do.
    expect(restoreLegacyClaudeSession(dataDir, '/work/repo', SESSION, env)).toBe(false);
    expect(restoreLegacyClaudeSession(dataDir, '/work/repo', '11111111-1111-4111-8111-111111111111', env)).toBe(false);
    expect(restoreLegacyClaudeSession(dataDir, '/work/repo', '../../etc/passwd', env)).toBe(false);
  });
});

describe('a session claude cannot find', () => {
  it('is recognised and explained on the card', () => {
    expect(isMissingClaudeSession(MISSING)).toBe(true);
    expect(isMissingClaudeSession('child exited with code 1')).toBe(false);
    const view = describeRunError({ ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), terminalState: 'error', errorMessage: MISSING });
    expect(view?.headline).toContain('接不上之前的会话');
    expect(view?.hint).toContain('重试');
  });

  it('is dropped from the thread so that Retry starts a new session', () => {
    const root = mkRoot();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard() { return 'card-1'; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
    });
    try {
      const forget = (handler as unknown as { forgetMissingSession(output: unknown, user: string, thread: string, agent: string): void }).forgetMissingSession.bind(handler);
      store.upsertContinuation('default', 'u1', 't1', 'claude-code', SESSION);
      forget({ type: 'error', message: 'child exited with code 1' }, 'u1', 't1', 'claude-code');
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(SESSION);
      forget({ type: 'error', message: MISSING }, 'u1', 't1', 'claude-code');
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBeNull();
    } finally {
      handler.dispose();
      store.close();
    }
  });
});
