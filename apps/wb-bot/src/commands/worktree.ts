import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ThreadWorktree } from '../binding/store.js';
import { carryClaudeSession } from '../feishu/claude-session-files.js';
import type { CommandContext } from './router.js';

const execFileAsync = promisify(execFile);

/** Worktrees go next to the repo, in `<repo>.wb-worktrees/`, so they are easy to find and to tell apart. */
export const WORKTREE_DIR_SUFFIX = '.wb-worktrees';

const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const GIT_TIMEOUT_MS = 15_000;
/** `worktree add` checks out the whole tree and runs the repo's post-checkout hooks. */
const GIT_ADD_TIMEOUT_MS = 120_000;

const USAGE = [
  '/worktree new [分支名] — 从当前 HEAD 建一个 worktree 和新分支 (默认 wb/<对话短 id>), 这个对话切过去',
  '/worktree list — 列出这个仓库的 worktree',
  '/worktree remove [--force] — 删掉这个对话的 worktree, 切回原目录; 分支保留',
].join('\n');

type GitResult = { ok: true; stdout: string } | { ok: false; error: string };

/** Runs git without a shell; on failure returns the start of its stderr. */
async function git(args: string[], timeout = GIT_TIMEOUT_MS): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout };
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
    return { ok: false, error: briefly(text) };
  }
}

function briefly(text: string): string {
  const lines = text.trim().split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' / ');
  return lines.length > 300 ? `${lines.slice(0, 300)}…` : lines;
}

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep));
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** `wb/<last 8 letters or digits of the thread id>`. */
export function defaultWorktreeBranch(threadId: string): string {
  const short = threadId.replace(/[^A-Za-z0-9]/g, '').slice(-8);
  return `wb/${short || 'topic'}`;
}

/** `<parent of repo>/<repo name>.wb-worktrees/<branch with / as ->`. */
export function worktreePathFor(repoTop: string, branch: string): string {
  return join(dirname(repoTop), `${basename(repoTop)}${WORKTREE_DIR_SUFFIX}`, branch.replace(/\//g, '-'));
}

function isWeaverbirdWorktree(path: string): boolean {
  return basename(dirname(path)).endsWith(WORKTREE_DIR_SUFFIX);
}

function currentCwd(ctx: CommandContext): string | null {
  return ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId)?.cwd ?? ctx.defaultCwd ?? null;
}

function runActive(ctx: CommandContext): boolean {
  return (ctx.activeSessionsForThread?.(ctx.userOpenId, ctx.threadId).length ?? 0) > 0;
}

/** Moves claude's session along with the cwd, so the conversation keeps its context. */
function carrySession(ctx: CommandContext, fromCwd: string, toCwd: string): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  if ((binding?.agentId ?? 'claude-code') !== 'claude-code') return '';
  const token = ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, 'claude-code');
  if (!token) return '';
  try {
    carryClaudeSession(fromCwd, toCwd, token);
    return '';
  } catch (error) {
    return `\n⚠️ claude 会话文件没复制过去 (${error instanceof Error ? error.message : String(error)}), 下一条消息可能要从新会话开始.`;
  }
}

/** /worktree [new [branch] | list | remove [--force]]: a git worktree of its own for this conversation. */
export async function handleWorktree(args: string[], ctx: CommandContext): Promise<string> {
  const sub = args[0] ?? '';
  if (!sub) return showWorktree(ctx);
  if (sub === 'new') {
    if (args.length > 2) return 'Usage: /worktree new [分支名]';
    return newWorktree(args[1], ctx);
  }
  if (sub === 'list') return listWorktrees(ctx);
  if (sub === 'remove' || sub === 'rm') {
    const rest = args.slice(1);
    if (rest.some((arg) => arg !== '--force')) return 'Usage: /worktree remove [--force]';
    return removeWorktree(rest.includes('--force'), ctx);
  }
  return `未知子命令 ${sub}\n${USAGE}`;
}

function showWorktree(ctx: CommandContext): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const head = binding?.worktree
    ? [
      '这个对话在 worktree 上',
      `路径: ${binding.worktree.path}`,
      `分支: ${binding.worktree.branch}`,
      `原目录: ${binding.worktree.originCwd}`,
    ]
    : [`这个对话没有用 worktree, cwd: ${currentCwd(ctx) ?? '-'}`];
  return [...head, '', USAGE].join('\n');
}

async function newWorktree(requested: string | undefined, ctx: CommandContext): Promise<string> {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  if (binding?.worktree) return `这个对话已经在 worktree ${binding.worktree.path} (分支 ${binding.worktree.branch}) 上了; 要换先 /worktree remove`;
  if (runActive(ctx)) return '这个对话有 run 在跑, 等它结束 (或 /stop) 再建 worktree';
  const cwd = currentCwd(ctx);
  if (!cwd) return '这个对话还没有 cwd, 先用 /cwd 设置到仓库里';
  const top = await git(['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (!top.ok) return `cwd ${cwd} 不在 git 仓库里, 建不了 worktree. git: ${top.error}`;
  const repoTop = top.stdout.trim();

  const branch = requested ?? defaultWorktreeBranch(ctx.threadId);
  if (!BRANCH_PATTERN.test(branch) || branch.includes('..')) {
    return `分支名不合法: ${branch} (只含字母数字和 . _ / -, 字母或数字开头, 最长 100)`;
  }
  const refCheck = await git(['-C', repoTop, 'check-ref-format', '--branch', branch]);
  if (!refCheck.ok) return `分支名不合法: ${branch}. git: ${refCheck.error}`;

  const path = worktreePathFor(repoTop, branch);
  if (existsSync(path)) return `${path} 已经存在, 换个分支名, 或者先清掉这个目录`;

  const add = await git(['-C', repoTop, 'worktree', 'add', '-b', branch, '--', path, 'HEAD'], GIT_ADD_TIMEOUT_MS);
  if (!add.ok) return `❌ 建 worktree 失败. git: ${add.error}`;
  const worktreePath = realpathOr(path);
  const head = await git(['-C', worktreePath, 'rev-parse', '--short', 'HEAD']);

  // Keep the subdirectory the conversation was in, when the worktree has it.
  const sub = relative(repoTop, realpathOr(cwd));
  const inside = sub && !sub.startsWith('..') ? join(worktreePath, sub) : worktreePath;
  const target = existsSync(inside) ? inside : worktreePath;

  const worktree: ThreadWorktree = { path: worktreePath, branch, originCwd: cwd };
  ctx.store.setThreadWorktree(ctx.botId, ctx.userOpenId, ctx.threadId, worktree);
  ctx.store.setCurrentCwd(ctx.botId, ctx.userOpenId, ctx.threadId, target);
  const warning = carrySession(ctx, cwd, target);
  return [
    '已为这个对话建好 worktree',
    `路径: ${worktreePath}`,
    `分支: ${branch}${head.ok ? ` (基于 ${head.stdout.trim()})` : ''}`,
    `cwd 已切到 ${target}`,
    `原目录: ${cwd}`,
    `worktree 都建在仓库旁边的 ${basename(repoTop)}${WORKTREE_DIR_SUFFIX}/ 下, 这个对话的 run 不再和同仓库其他对话的 run 排队.`,
    '回原目录: /worktree remove (删掉 worktree, 分支保留)',
  ].join('\n') + warning;
}

async function listWorktrees(ctx: CommandContext): Promise<string> {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const cwd = binding?.worktree?.path ?? currentCwd(ctx);
  if (!cwd) return '这个对话还没有 cwd, 先用 /cwd 设置到仓库里';
  const list = await git(['-C', cwd, 'worktree', 'list', '--porcelain']);
  if (!list.ok) return `列不出 worktree. git: ${list.error}`;
  const mine = binding?.worktree ? realpathOr(binding.worktree.path) : null;
  const lines: string[] = [];
  for (const block of list.stdout.split('\n\n')) {
    const fields = block.split('\n');
    const path = fields.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    if (!path) continue;
    const branch = fields.find((line) => line.startsWith('branch '))?.slice('branch '.length).replace(/^refs\/heads\//, '');
    const head = fields.find((line) => line.startsWith('HEAD '))?.slice('HEAD '.length, 'HEAD '.length + 7);
    const marks = [
      ...(isWeaverbirdWorktree(path) ? ['weaverbird 建的'] : []),
      ...(mine && realpathOr(path) === mine ? ['这个对话'] : []),
    ];
    lines.push(`- ${path} · ${branch ?? (head ? `detached ${head}` : '-')}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`);
  }
  return lines.length > 0 ? lines.join('\n') : '没有 worktree';
}

async function removeWorktree(force: boolean, ctx: CommandContext): Promise<string> {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const worktree = binding?.worktree;
  if (!worktree) return '这个对话没有 weaverbird 建的 worktree; 别的 worktree 请在电脑上用 git worktree remove 删';
  if (runActive(ctx)) return '这个对话有 run 在跑, 等它结束 (或 /stop) 再删 worktree';

  if (existsSync(worktree.path)) {
    if (!force) {
      const status = await git(['-C', worktree.path, 'status', '--porcelain']);
      if (!status.ok) return `查不了 worktree 的改动, 没有删除. git: ${status.error}`;
      const changes = status.stdout.split('\n').filter((line) => line.trim());
      if (changes.length > 0) {
        return [
          `worktree 里有 ${changes.length} 处未提交的改动, 没有删除:`,
          ...changes.slice(0, 5),
          ...(changes.length > 5 ? ['…'] : []),
          '先提交或丢弃, 或用 /worktree remove --force 连改动一起删掉.',
        ].join('\n');
      }
    }
    const remove = await git(['-C', worktree.originCwd, 'worktree', 'remove', ...(force ? ['--force'] : []), '--', worktree.path]);
    if (!remove.ok) return `❌ 删 worktree 失败. git: ${remove.error}`;
  } else {
    // Deleted by hand: drop git's record of it.
    const prune = await git(['-C', worktree.originCwd, 'worktree', 'prune']);
    if (!prune.ok) return `❌ worktree 目录已经不在了, 清理 git 记录失败. git: ${prune.error}`;
  }

  ctx.store.setThreadWorktree(ctx.botId, ctx.userOpenId, ctx.threadId, null);
  const cwd = binding.cwd;
  const onWorktree = cwd !== null && isWithin(realpathOr(worktree.path), realpathOr(cwd));
  let warning = '';
  if (onWorktree) {
    ctx.store.setCurrentCwd(ctx.botId, ctx.userOpenId, ctx.threadId, worktree.originCwd);
    warning = carrySession(ctx, cwd, worktree.originCwd);
  }
  return [
    `已删除 worktree ${worktree.path}`,
    onWorktree ? `cwd 已切回 ${worktree.originCwd}` : `cwd 没动, 还是 ${cwd ?? '-'}`,
    `分支 ${worktree.branch} 保留着 (提交都在), 不要了可以在电脑上删: git -C ${worktree.originCwd} branch -D ${worktree.branch}`,
  ].join('\n') + warning;
}
