import type { BindingStore, SavedSession } from '../binding/store.js';
import { CWD_DENYLIST, validateCwd } from '../security/cwd-guard.js';
import type { CommandContext } from './router.js';

const NAME_MAX = 32;
const BUSY = '这个对话还有任务在跑, 等它结束或 /stop 之后再切换会话';

type Scope = { store: BindingStore; botId: string; userOpenId: string; threadId: string };

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatTime(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i += 1) {
    if (!taken.has(`${base} (${i})`)) return `${base} (${i})`;
  }
}

export function validateName(name: string): string | null {
  if (!name) return '会话名不能为空';
  if ([...name].length > NAME_MAX) return `会话名最长 ${NAME_MAX} 个字`;
  if (/^\d+$/.test(name)) return '会话名不能是纯数字 (数字留给 /switch 的序号)';
  return null;
}

/**
 * Moves the current continuation of `agentId` into the saved list under its name (or the time,
 * when it has none) and starts the thread on a fresh one. Returns the saved name, or null when
 * there was no context to keep.
 */
export function archiveCurrentSession(scope: Scope, agentId: string, nowMs = Date.now()): string | null {
  const { store, botId, userOpenId, threadId } = scope;
  const token = store.getContinuation(botId, userOpenId, threadId, agentId);
  const binding = store.getThreadBinding(botId, userOpenId, threadId);
  if (!token) {
    if (binding?.sessionName) store.setSessionName(botId, userOpenId, threadId, null);
    return null;
  }
  const taken = new Set(store.listSavedSessions(botId, userOpenId, threadId).map((session) => session.name));
  const name = uniqueName(binding?.sessionName ?? formatTime(nowMs), taken);
  store.saveSession(botId, userOpenId, threadId, { name, agentId, continuationToken: token, cwd: binding?.cwd ?? null, savedAt: nowMs });
  store.clearContinuation(botId, userOpenId, threadId, agentId);
  store.setSessionName(botId, userOpenId, threadId, null);
  return name;
}

function scopeOf(ctx: CommandContext): Scope {
  return { store: ctx.store, botId: ctx.botId, userOpenId: ctx.userOpenId, threadId: ctx.threadId };
}

function isBusy(ctx: CommandContext): boolean {
  return (ctx.activeSessionsForThread?.(ctx.userOpenId, ctx.threadId).length ?? 0) > 0;
}

function currentAgent(ctx: CommandContext): string {
  return ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId)?.agentId ?? 'claude-code';
}

export function handleNewSession(args: string[], ctx: CommandContext): string {
  const name = args.join(' ').trim();
  if (name) {
    const invalid = validateName(name);
    if (invalid) return invalid;
    if (ctx.store.listSavedSessions(ctx.botId, ctx.userOpenId, ctx.threadId).some((session) => session.name === name)) {
      return `已经有叫「${name}」的会话, 用 /switch ${name} 切过去, 或换个名字`;
    }
  }
  if (isBusy(ctx)) return BUSY;
  const archived = archiveCurrentSession(scopeOf(ctx), currentAgent(ctx));
  if (name) ctx.store.setSessionName(ctx.botId, ctx.userOpenId, ctx.threadId, name);
  const opened = name ? `已开新会话「${name}」` : '已开新会话';
  return archived ? `${opened}; 之前的会话存为「${archived}」, /switch ${archived} 可以切回去` : `${opened} (之前没有上下文, 没有存档)`;
}

function savedLine(session: SavedSession, index: number): string {
  return `${index + 1}. ${session.name} · ${session.agentId} · ${session.cwd ?? '-'} · ${formatTime(session.savedAt)}`;
}

export function renderSessions(ctx: CommandContext): string {
  const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
  const agentId = binding?.agentId ?? 'claude-code';
  const hasContext = ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, agentId) !== null;
  const saved = ctx.store.listSavedSessions(ctx.botId, ctx.userOpenId, ctx.threadId);
  const lines = [`▶ 当前: ${binding?.sessionName ?? '未命名'} · ${agentId} · ${hasContext ? '有上下文' : '还没有上下文'}`];
  if (saved.length === 0) {
    lines.push('', '没有存档的会话. /new [名字] 会把当前会话存档并开一个新的.');
  } else {
    lines.push('', ...saved.map(savedLine), '', '/switch <名字或序号> 切回 · /sessions rm <名字> 删除');
  }
  return lines.join('\n');
}

function findSaved(saved: SavedSession[], key: string): SavedSession | undefined {
  if (/^\d+$/.test(key)) return saved[Number(key) - 1];
  return saved.find((session) => session.name === key);
}

export function handleSwitchSession(args: string[], ctx: CommandContext): string {
  const key = args.join(' ').trim();
  if (!key) return 'Usage: /switch <名字或序号>, 先用 /sessions 看列表';
  const saved = ctx.store.listSavedSessions(ctx.botId, ctx.userOpenId, ctx.threadId);
  const target = findSaved(saved, key);
  if (!target) return `没有找到会话「${key}」, 用 /sessions 看列表`;
  if (isBusy(ctx)) return BUSY;

  // Take the target out first so the current session can be archived under the same name.
  ctx.store.removeSavedSession(ctx.botId, ctx.userOpenId, ctx.threadId, target.name);
  const archived = archiveCurrentSession(scopeOf(ctx), currentAgent(ctx));
  ctx.store.setCurrentAgent(ctx.botId, ctx.userOpenId, ctx.threadId, target.agentId);
  const notes: string[] = [];
  if (target.cwd) {
    // Claude keeps sessions per project directory, so the session must resume in its own cwd.
    const cwd = validateCwd(target.cwd, [target.cwd], CWD_DENYLIST);
    if (cwd.ok) ctx.store.setCurrentCwd(ctx.botId, ctx.userOpenId, ctx.threadId, cwd.path);
    else notes.push(`⚠️ 原工作目录 ${target.cwd} 现在不能用 (${cwd.reason}), 可能接不上之前的上下文`);
  }
  ctx.store.upsertContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, target.agentId, target.continuationToken);
  ctx.store.setSessionName(ctx.botId, ctx.userOpenId, ctx.threadId, target.name);
  return [
    `已切到「${target.name}」 · ${target.agentId} · ${target.cwd ?? '-'}`,
    ...(archived ? [`刚才的会话存为「${archived}」`] : []),
    ...notes,
  ].join('\n');
}

export function handleSessions(args: string[], ctx: CommandContext): string {
  if (args[0] === 'rm' || args[0] === 'remove') {
    const name = args.slice(1).join(' ').trim();
    if (!name) return 'Usage: /sessions rm <名字>';
    return ctx.store.removeSavedSession(ctx.botId, ctx.userOpenId, ctx.threadId, name) ? `已删除会话「${name}」` : `没有找到会话「${name}」`;
  }
  return renderSessions(ctx);
}
