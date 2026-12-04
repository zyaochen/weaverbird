import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRegistry } from '../../packages/core/src/index.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { claudeProjectDir } from '../../apps/wb-bot/src/commands/adopt.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import { defaultWorktreeBranch, worktreePathFor } from '../../apps/wb-bot/src/commands/worktree.js';
import { GUEST_REFUSAL } from '../../apps/wb-bot/src/security/sender-allowlist.js';

let root = '';
let repo = '';
let store: BindingStore;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-worktree-')));
  // Keep the user's git config and hooks out of it, for the test's git and the command's alike.
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  writeFileSync(join(root, 'gitconfig'), '');
  mkdirSync(join(root, 'hooks'));
  repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'wb test');
  git(repo, 'config', 'user.email', 'wb@example.com');
  git(repo, 'config', 'core.hooksPath', join(root, 'hooks'));
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'src', 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  store = new BindingStore(join(root, 'wb-bot.db'));
  store.setCurrentCwd('default', 'u1', 't1', repo);
});

afterEach(() => {
  store.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const registry = { register() {}, lookup: () => null, list: () => [], async isAvailable() { return true; } } as AgentRegistry;

const ctx = (extra: Record<string, unknown> = {}) => ({
  userOpenId: 'u1', threadId: 't1', registry, store, botId: 'default', ...extra,
});

const worktreePath = () => join(root, 'repo.wb-worktrees', 'wb-t1');

describe('/worktree', () => {
  it('names the branch and the place predictably', () => {
    expect(defaultWorktreeBranch('omt_1a2b3c4d5e')).toBe('wb/2b3c4d5e');
    expect(defaultWorktreeBranch(':::')).toBe('wb/topic');
    expect(worktreePathFor('/x/repo', 'feat/a')).toBe('/x/repo.wb-worktrees/feat-a');
  });

  it('creates a worktree next to the repo and moves the conversation there', async () => {
    const reply = await runCommand('/worktree new', ctx());
    expect(reply).toContain('已为这个对话建好 worktree');
    expect(reply).toContain(`路径: ${worktreePath()}`);
    expect(reply).toContain('分支: wb/t1');
    expect(existsSync(join(worktreePath(), 'src', 'a.txt'))).toBe(true);
    expect(git(repo, 'branch', '--list', 'wb/t1')).toContain('wb/t1');
    const binding = store.getThreadBinding('default', 'u1', 't1');
    expect(binding?.cwd).toBe(worktreePath());
    expect(binding?.worktree).toEqual({ path: worktreePath(), branch: 'wb/t1', originCwd: repo });
    await expect(runCommand('/worktree', ctx())).resolves.toContain(`路径: ${worktreePath()}`);
    await expect(runCommand('/worktree new other', ctx())).resolves.toContain('已经在 worktree');
  });

  it('keeps the subdirectory and takes a branch name', async () => {
    store.setCurrentCwd('default', 'u1', 't1', join(repo, 'src'));
    await expect(runCommand('/worktree new feat/x', ctx())).resolves.toContain('分支: feat/x');
    const path = join(root, 'repo.wb-worktrees', 'feat-x');
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(join(path, 'src'));
    expect(store.getThreadBinding('default', 'u1', 't1')?.worktree?.originCwd).toBe(join(repo, 'src'));
  });

  it('rejects bad branch names', async () => {
    await expect(runCommand('/worktree new -b', ctx())).resolves.toContain('分支名不合法');
    await expect(runCommand('/worktree new a..b', ctx())).resolves.toContain('分支名不合法');
    // Passes the pattern; git itself says no.
    await expect(runCommand('/worktree new x.lock', ctx())).resolves.toMatch(/分支名不合法: x\.lock\. git:/);
    expect(store.getThreadBinding('default', 'u1', 't1')?.worktree).toBeUndefined();
  });

  it('surfaces git errors, e.g. a branch that already exists', async () => {
    git(repo, 'branch', 'wb/t1');
    const reply = await runCommand('/worktree new', ctx());
    expect(reply).toContain('建 worktree 失败. git:');
    expect(reply).toContain('already exists');
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(repo);
  });

  it('lists the repo\'s worktrees and marks the ones it made', async () => {
    await runCommand('/worktree new', ctx());
    git(repo, 'worktree', 'add', '-q', '-b', 'manual', join(root, 'manual'));
    const list = await runCommand('/worktree list', ctx());
    const lines = list!.split('\n');
    expect(lines.find((line) => line.startsWith(`- ${repo} `))).toBe(`- ${repo} · main`);
    expect(lines.find((line) => line.startsWith(`- ${worktreePath()} `))).toBe(`- ${worktreePath()} · wb/t1 (weaverbird 建的, 这个对话)`);
    expect(lines.find((line) => line.startsWith(`- ${join(root, 'manual')} `))).toBe(`- ${join(root, 'manual')} · manual`);
  });

  it('removes a clean worktree, goes back and keeps the branch', async () => {
    await runCommand('/worktree new', ctx());
    const reply = await runCommand('/worktree remove', ctx());
    expect(reply).toContain(`已删除 worktree ${worktreePath()}`);
    expect(reply).toContain(`cwd 已切回 ${repo}`);
    expect(reply).toContain(`git -C ${repo} branch -D wb/t1`);
    expect(existsSync(worktreePath())).toBe(false);
    expect(git(repo, 'branch', '--list', 'wb/t1')).toContain('wb/t1');
    const binding = store.getThreadBinding('default', 'u1', 't1');
    expect(binding?.cwd).toBe(repo);
    expect(binding?.worktree).toBeUndefined();
    await expect(runCommand('/worktree remove', ctx())).resolves.toContain('没有 weaverbird 建的 worktree');
  });

  it('refuses to remove a worktree with changes unless --force', async () => {
    await runCommand('/worktree new', ctx());
    writeFileSync(join(worktreePath(), 'src', 'a.txt'), 'changed\n');
    writeFileSync(join(worktreePath(), 'new.txt'), 'new\n');
    const refused = await runCommand('/worktree remove', ctx());
    expect(refused).toContain('有 2 处未提交的改动, 没有删除');
    expect(refused).toContain('/worktree remove --force');
    expect(existsSync(worktreePath())).toBe(true);
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(worktreePath());
    await expect(runCommand('/worktree remove --force', ctx())).resolves.toContain('已删除 worktree');
    expect(existsSync(worktreePath())).toBe(false);
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(repo);
  });

  it('cleans up after a worktree deleted by hand', async () => {
    await runCommand('/worktree new', ctx());
    rmSync(worktreePath(), { recursive: true, force: true });
    await expect(runCommand('/worktree remove', ctx())).resolves.toContain('已删除 worktree');
    expect(git(repo, 'worktree', 'list')).not.toContain('wb-t1');
    expect(store.getThreadBinding('default', 'u1', 't1')?.cwd).toBe(repo);
  });

  it('refuses guests, a cwd outside git, and a conversation with a run going', async () => {
    await expect(runCommand('/worktree new', ctx({ isOwner: false }))).resolves.toBe(GUEST_REFUSAL);
    await expect(runCommand('/worktree', ctx({ isOwner: false }))).resolves.toBe(GUEST_REFUSAL);
    await expect(runCommand('/worktree new', ctx({ activeSessionsForThread: () => [{ agentId: 'claude-code' }] }))).resolves.toContain('有 run 在跑');
    const plain = join(root, 'plain');
    mkdirSync(plain);
    store.setCurrentCwd('default', 'u1', 't1', plain);
    await expect(runCommand('/worktree new', ctx())).resolves.toContain(`cwd ${plain} 不在 git 仓库里`);
    expect(existsSync(join(root, 'repo.wb-worktrees'))).toBe(false);
  });

  it('uses the default cwd when the conversation has none', async () => {
    await expect(runCommand('/worktree new', { ...ctx({ defaultCwd: repo }), threadId: 't2' })).resolves.toContain('分支: wb/t2');
    expect(store.getThreadBinding('default', 'u1', 't2')?.worktree?.originCwd).toBe(repo);
  });

  it('takes the claude session along both ways', async () => {
    const session = '11111111-2222-3333-4444-555555555555';
    store.upsertContinuation('default', 'u1', 't1', 'claude-code', session);
    mkdirSync(claudeProjectDir(repo), { recursive: true });
    writeFileSync(join(claudeProjectDir(repo), `${session}.jsonl`), '{"turn":1}\n');
    await runCommand('/worktree new', ctx());
    const inWorktree = join(claudeProjectDir(worktreePath()), `${session}.jsonl`);
    expect(existsSync(inWorktree)).toBe(true);
    writeFileSync(inWorktree, '{"turn":1}\n{"turn":2}\n');
    await runCommand('/worktree remove', ctx());
    expect(readFileSync(join(claudeProjectDir(repo), `${session}.jsonl`), 'utf8')).toContain('"turn":2');
  });
});
