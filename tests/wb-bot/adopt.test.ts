import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import { ClaudeCodeAgent } from '../../packages/core/src/agent/claude-code.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import {
  ADOPT_SESSION_ACTION,
  adoptListing,
  adoptLocalSession,
  claudeProjectDir,
  listAllLocalSessions,
  listLocalSessions,
  renderAdoptCard,
} from '../../apps/wb-bot/src/commands/adopt.js';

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
const ELSEWHERE = '55555555-5555-4555-8555-555555555555';
const GONE = '66666666-6666-4666-8666-666666666666';

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

type Fixture = { root: string; env: NodeJS.ProcessEnv; now: number; cwd: string; other: string; empty: string };

/** Sessions in `cwd`, one in `other`, one whose directory is gone; `empty` has none. */
function setup(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-adopt-')));
  roots.push(root);
  const env = { CLAUDE_CONFIG_DIR: join(root, 'claude') };
  const cwd = join(root, 'my_repo.v2');
  const other = join(root, 'other-repo');
  const empty = join(root, 'empty');
  for (const dir of [cwd, other, empty]) mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const write = (dirCwd: string, id: string, body: string, ageMs: number) => {
    const dir = claudeProjectDir(dirCwd, env);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, body);
    utimesSync(path, (now - ageMs) / 1000, (now - ageMs) / 1000);
  };
  write(cwd, OLD, [
    line({ type: 'user', isMeta: true, cwd, message: { content: '<local-command-caveat>ignored</local-command-caveat>' } }),
    line({ type: 'user', message: { content: '<command-name>/clear</command-name>' } }),
    line({ type: 'user', message: { content: [{ type: 'text', text: 'Fix the flaky   login test' }] } }),
  ].join(''), 3 * 60 * 60 * 1000);
  write(cwd, TITLED, [
    line({ type: 'user', cwd, message: { content: 'first prompt' } }),
    line({ type: 'ai-title', aiTitle: 'Old title' }),
    line({ type: 'custom-title', customTitle: 'Release checklist' }),
    'truncated {"type":\n',
  ].join(''), 60 * 60 * 1000);
  write(cwd, FRESH, line({ type: 'user', cwd, entrypoint: 'cli', message: { content: 'still typing here' } }), 10_000);
  write(cwd, BOT_RUN, line({ type: 'user', cwd, entrypoint: 'sdk-cli', message: { content: 'a run from the bot' } }), 5_000);
  write(other, '77777777-7777-4777-8777-777777777777', line({ type: 'user', cwd: other, entrypoint: 'sdk-ts', message: { content: 'an ACP run' } }), 1_000);
  write(other, ELSEWHERE, line({ type: 'user', cwd: other, entrypoint: 'cli', message: { content: 'work in the other repo' } }), 30 * 60 * 1000);
  write(join(root, 'deleted'), GONE, line({ type: 'user', cwd: join(root, 'deleted'), entrypoint: 'cli', message: { content: 'dir was removed' } }), 2 * 60 * 60 * 1000);
  writeFileSync(join(claudeProjectDir(cwd, env), 'notes.jsonl'), line({ type: 'user', message: { content: 'not a session' } }));
  return { root, env, now, cwd, other, empty };
}

describe('local Claude Code sessions', () => {
  it('finds the project directory the way Claude Code names it', () => {
    expect(claudeProjectDir('/Users/me/a_b.c', { CLAUDE_CONFIG_DIR: '/cfg' })).toBe('/cfg/projects/-Users-me-a-b-c');
  });

  it('lists terminal sessions newest first with their title or first prompt, leaving out claude -p runs', () => {
    const { env, cwd } = setup();
    expect(listLocalSessions(cwd, { env }).map(({ id, title }) => ({ id, title }))).toEqual([
      { id: FRESH, title: 'still typing here' },
      { id: TITLED, title: 'Release checklist' },
      { id: OLD, title: 'Fix the flaky login test' },
    ]);
    expect(listLocalSessions('/no/such/dir', { env })).toEqual([]);
    expect(listLocalSessions(cwd, { env, includeHeadless: true })[0]).toMatchObject({ id: BOT_RUN, fromTerminal: false });
  });

  it('lists across directories with the directory each session ran in, skipping directories that are gone', () => {
    const { env, cwd, other } = setup();
    expect(listAllLocalSessions({ env }).map(({ id, cwd: dir }) => ({ id, dir }))).toEqual([
      { id: FRESH, dir: cwd },
      { id: ELSEWHERE, dir: other },
      { id: TITLED, dir: cwd },
      { id: OLD, dir: cwd },
    ]);
  });

  it('falls back to every directory when the thread cwd has no terminal session', () => {
    const { env, cwd, empty, now } = setup();
    expect(adoptListing(cwd, null, false, env).allDirs).toBe(false);
    expect(adoptListing(cwd, null, true, env).allDirs).toBe(true);
    const fallback = adoptListing(empty, null, false, env);
    expect(fallback.allDirs).toBe(true);
    const card = JSON.stringify(renderAdoptCard(fallback, now));
    expect(card).toContain('下没有在终端里开的会话, 下面是所有目录里最近的');
    expect(card).toContain('other-repo');
    expect(card).not.toContain('其他目录的会话');
  });

  it('shows the resume command and warns about a session that may still be open', () => {
    const { env, now, cwd } = setup();
    const card = JSON.stringify(renderAdoptCard(adoptListing(cwd, OLD, false, env), now));
    expect(card).toContain(`claude --resume ${OLD}`);
    expect(card).toContain(ADOPT_SESSION_ACTION);
    expect(card).toContain(TITLED);
    expect(card).not.toContain(`"requestId":"${OLD}"`);
    expect(card).toContain('电脑上可能还开着');
    expect(card).toContain('/adopt all');
  });

  it('binds the thread to the session and its directory, keeping the current one as a saved session', () => {
    const { root, env, now, cwd, other, empty } = setup();
    const store = new BindingStore(join(root, 'wb-bot.db'));
    try {
      const scope = { store, botId: 'default', userOpenId: 'u1', threadId: 't1' };
      store.upsertContinuation('default', 'u1', 't1', 'claude-code', 'bot-session');
      const reply = adoptLocalSession(scope, cwd, TITLED.slice(0, 8), { env, nowMs: now });
      expect(reply).toContain('已接上「Release checklist」');
      expect(reply).toContain(`claude --resume ${TITLED}`);
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(TITLED);
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(cwd);
      expect(store.listSavedSessions('default', 'u1', 't1').map((session) => session.continuationToken)).toEqual(['bot-session']);

      expect(adoptLocalSession(scope, cwd, FRESH, { env, nowMs: now })).toContain('电脑上可能还开着');
      expect(adoptLocalSession(scope, cwd, 'ffff', { env, nowMs: now })).toContain('没有以 ffff 开头');
      expect(adoptLocalSession(scope, cwd, '', { env, nowMs: now })).toContain('有 4 个会话');
      const botRun = adoptLocalSession(scope, cwd, BOT_RUN.slice(0, 8), { env, nowMs: now });
      expect(botRun).toContain('已接上「a run from the bot」');
      expect(botRun).not.toContain('电脑上可能还开着');

      // An id from another directory is found there, and the thread moves to that directory.
      const moved = adoptLocalSession(scope, empty, ELSEWHERE.slice(0, 8), { env, nowMs: now });
      expect(moved).toContain('工作目录切到了');
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(other);
      expect(adoptLocalSession(scope, cwd, GONE.slice(0, 8), { env, nowMs: now })).toContain('现在不能用');
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(ELSEWHERE);
    } finally {
      store.close();
    }
  });
});

describe('/adopt in a thread', () => {
  it('lists the sessions of the thread cwd and binds one from the button', async () => {
    const { root, env, cwd, other } = setup();
    process.env['CLAUDE_CONFIG_DIR'] = env['CLAUDE_CONFIG_DIR'];
    const replies: Array<{ id: string; card: string }> = [];
    const store = new BindingStore(join(root, 'wb-bot.db'));
    store.setCurrentCwd('default', 'u1', 't1', cwd);
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent: new ClaudeCodeAgent(), command: 'claude' }]), store, {
      async replyCard(id, card) { replies.push({ id, card: JSON.stringify(card) }); return `card-${replies.length}`; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
    });
    try {
      await handler.handleMessage({ eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'm1', text: '/adopt' });
      expect(replies[0]!.card).toContain('Release checklist');
      expect(replies[0]!.card).not.toContain(BOT_RUN);
      expect(replies[0]!.card).not.toContain(ELSEWHERE);
      // A /cwd between listing and pressing the button must not strand the session in another directory.
      store.setCurrentCwd('default', 'u1', 't1', '/tmp');

      const refused = await handler.handleCardAction({ eventId: 'c1', userOpenId: 'u2', threadId: 'chat', messageId: 'card-1', action: ADOPT_SESSION_ACTION, requestId: TITLED });
      expect(refused).toMatchObject({ toast: { type: 'error' } });
      const response = await handler.handleCardAction({ eventId: 'c2', userOpenId: 'u1', threadId: 'chat', messageId: 'card-1', action: ADOPT_SESSION_ACTION, requestId: TITLED });
      expect(response).toMatchObject({ toast: { type: 'success' }, card: { type: 'raw' } });
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(TITLED);
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(cwd);

      await handler.handleMessage({ eventId: 'e2', userOpenId: 'u1', threadId: 't1', messageId: 'm2', text: `/adopt ${OLD.slice(0, 6)}` });
      expect(replies.at(-1)!.card).toContain('已接上「Fix the flaky login test」');
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(OLD);

      await handler.handleMessage({ eventId: 'e3', userOpenId: 'u1', threadId: 't1', messageId: 'm3', text: '/adopt list' });
      expect(replies.at(-1)!.card).toContain(ADOPT_SESSION_ACTION);
      expect(replies.at(-1)!.card).not.toContain('没有以 list 开头');

      await handler.handleMessage({ eventId: 'e4', userOpenId: 'u1', threadId: 't1', messageId: 'm4', text: '/adopt all' });
      const allCard = `card-${replies.length}`;
      expect(replies.at(-1)!.card).toContain('所有目录里最近在终端里开的');
      await handler.handleCardAction({ eventId: 'c3', userOpenId: 'u1', threadId: 'chat', messageId: allCard, action: ADOPT_SESSION_ACTION, requestId: ELSEWHERE });
      expect(store.getContinuation('default', 'u1', 't1', 'claude-code')).toBe(ELSEWHERE);
      expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(other);
    } finally {
      handler.dispose();
      store.close();
    }
  });
});
