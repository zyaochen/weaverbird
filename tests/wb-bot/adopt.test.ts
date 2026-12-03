import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { ADOPT_SESSION_ACTION, adoptLocalSession, claudeProjectDir, listLocalSessions, renderAdoptCard } from '../../apps/wb-bot/src/commands/adopt.js';

const roots: string[] = [];
const savedConfigDir = process.env['CLAUDE_CONFIG_DIR'];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir;
});

const OLD = '11111111-1111-4111-8111-111111111111';
const TITLED = '22222222-2222-4222-8222-222222222222';
const FRESH = '33333333-3333-4333-8333-333333333333';
const BOT_RUN = '44444444-4444-4444-8444-444444444444';
const CWD = '/work/my_repo.v2';

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

function setup(): { root: string; env: NodeJS.ProcessEnv; now: number } {
  const root = mkdtempSync(join(tmpdir(), 'wb-adopt-'));
  roots.push(root);
  const env = { CLAUDE_CONFIG_DIR: join(root, 'claude') };
  const dir = claudeProjectDir(CWD, env);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const write = (id: string, body: string, ageMs: number) => {
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, body);
    utimesSync(path, (now - ageMs) / 1000, (now - ageMs) / 1000);
  };
  write(OLD, [
    line({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>ignored</local-command-caveat>' } }),
    line({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }),
    line({ type: 'user', message: { content: [{ type: 'text', text: 'Fix the flaky   login test' }] } }),
  ].join(''), 3 * 60 * 60 * 1000);
  write(TITLED, [
    line({ type: 'user', message: { content: 'first prompt' } }),
    line({ type: 'ai-title', aiTitle: 'Old title' }),
    line({ type: 'custom-title', customTitle: 'Release checklist' }),
    'truncated {"type":\n',
  ].join(''), 60 * 60 * 1000);
  write(FRESH, line({ type: 'user', entrypoint: 'cli', message: { content: 'still typing here' } }), 10_000);
  write(BOT_RUN, line({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'a run from the bot' } }), 5_000);
  writeFileSync(join(dir, 'notes.jsonl'), line({ type: 'user', message: { content: 'not a session' } }));
  return { root, env, now };
}

describe('local Claude Code sessions', () => {
  it('finds the project directory the way Claude Code names it', () => {
    expect(claudeProjectDir('/Users/me/a_b.c', { CLAUDE_CONFIG_DIR: '/cfg' })).toBe('/cfg/projects/-Users-me-a-b-c');
  });

  it('lists terminal sessions newest first with their title or first prompt, leaving out claude -p runs', () => {
    const { env } = setup();
    expect(listLocalSessions(CWD, { env }).map(({ id, title }) => ({ id, title }))).toEqual([
      { id: FRESH, title: 'still typing here' },
      { id: TITLED, title: 'Release checklist' },
      { id: OLD, title: 'Fix the flaky login test' },
    ]);
    expect(listLocalSessions('/no/such/dir', { env })).toEqual([]);
    expect(listLocalSessions(CWD, { env, includeHeadless: true })[0]).toMatchObject({ id: BOT_RUN, fromTerminal: false });
  });

  it('shows the resume command and warns about a session that may still be open', () => {
    const { env, now } = setup();
    const card = JSON.stringify(renderAdoptCard(listLocalSessions(CWD, { env }), CWD, OLD, now));
    expect(card).toContain(`claude --resume ${OLD}`);
    expect(card).toContain(ADOPT_SESSION_ACTION);
    expect(card).toContain(TITLED);
    expect(card).not.toContain(`"requestId":"${OLD}"`);
    expect(card).toContain('电脑上可能还开着');
  });

  it('binds the thread to the session and keeps the current one as a saved session', () => {
    const { root, env, now } = setup();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const scope = { store, botId: 'default', userOpenId: 'u1', threadId: 't1' };
      store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'bot-session');
      const reply = adoptLocalSession(scope, CWD, TITLED.slice(0, 8), { env, nowMs: now });
      expect(reply).toContain('已接上「Release checklist」');
      expect(reply).toContain(`claude --resume ${TITLED}`);
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(TITLED);
      expect(store.listSavedSessions('default', 'u1', 't1').map((session) => session.continuationToken)).toEqual(['bot-session']);

      expect(adoptLocalSession(scope, CWD, FRESH, { env, nowMs: now })).toContain('电脑上可能还开着');
      expect(adoptLocalSession(scope, CWD, 'ffff', { env, nowMs: now })).toContain('没有以 ffff 开头');
      expect(adoptLocalSession(scope, CWD, '', { env, nowMs: now })).toContain('有 4 个会话');
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(CWD);
      const botRun = adoptLocalSession(scope, CWD, BOT_RUN.slice(0, 8), { env, nowMs: now });
      expect(botRun).toContain('已接上「a run from the bot」');
      expect(botRun).not.toContain('电脑上可能还开着');
    } finally {
      store.close();
    }
  });
});

describe('/adopt in a thread', () => {
  it('lists the sessions of the thread cwd and binds one from the button', async () => {
    const { root, env } = setup();
    process.env['CLAUDE_CONFIG_DIR'] = env['CLAUDE_CONFIG_DIR'];
    const replies: Array<{ id: string; card: string }> = [];
    const store = new BindingStore(join(root, 'wb-bot.db'));
    store.setCurrentCwd('default', 'u1', 't1', CWD);
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard(id, card) { replies.push({ id, card: JSON.stringify(card) }); return `card-${replies.length}`; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
    });
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/adopt' });
      expect(replies[0]!.card).toContain('Release checklist');
      expect(replies[0]!.card).not.toContain(BOT_RUN);
      // A /cwd between listing and pressing the button must not strand the session in another directory.
      store.setCurrentCwd('default', 'u1', 't1', '/tmp');

      const refused = await handler.handleCardAction({ eventId: 'c1', userOpenId: 'u2', threadId: 'chat', messageId: 'card-1', action: ADOPT_SESSION_ACTION, requestId: TITLED });
      expect(refused).toMatchObject({ toast: { type: 'error' } });
      const response = await handler.handleCardAction({ eventId: 'c2', userOpenId: 'u1', threadId: 'chat', messageId: 'card-1', action: ADOPT_SESSION_ACTION, requestId: TITLED });
      expect(response).toMatchObject({ toast: { type: 'success' }, card: { type: 'raw' } });
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(TITLED);
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(CWD);

      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: `/adopt ${OLD.slice(0, 6)}` });
      expect(replies.at(-1)!.card).toContain('已接上「Fix the flaky login test」');
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(OLD);
    } finally {
      handler.dispose();
      store.close();
    }
  });
});
