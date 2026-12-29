import { GUEST_REFUSAL } from '../security/sender-allowlist.js';
import type { AgentCapabilities, AgentRegistry } from '../../../../packages/core/src/index.js';
import type { MetricsSnapshot } from '../../../../packages/core/src/captain/queue-metrics/contracts.js';
import { BindingStore, type ScheduledTask } from '../binding/store.js';
import { isCaptainEnabled } from '../captain/captain-gate.js';
import { resolveCaptainContext } from '../captain/captain-context.js';
import { renderListBotsCard } from '../captain/list-bots.js';
import { renderCaptainStatusCard } from '../captain/captain-status.js';
import { captainStopAll, renderCaptainStopAllCard } from '../captain/captain-stop-all.js';
import type { ActiveSessionSnapshot, ControlPlaneConfig } from '../feishu/event-handler.js';
import { parseCommand } from './parser.js';
import { renderResidentList, renderStatus, type ResidentStatusEntry } from './status.js';
import type { ResidentCloseResult } from '../resident/manager.js';
import { renderLogs } from './logs.js';
import { renderHealth } from './health.js';
import { handleHistory } from './history.js';
import { renderQueueMetrics } from './queue-metrics.js';
import { handleMode } from './mode.js';
import { handleEffort, handleModel } from './model.js';
import { handleUpgrade, type ChatUpgradeContext } from './upgrade.js';
import { handleResume } from './resume.js';
import { handleNewSession, handleSessions, handleSwitchSession } from './sessions.js';
import { handleCron } from './cron.js';
import { handleWorktree } from './worktree.js';
import { handleFork, handleIdleCompact, handleRewind } from './branch.js';
import { handleWbSync } from './wb-sync.js';
import { handleWbAudit } from './wb-audit.js';
import { handleWbApproval } from './wb-approval.js';
import { handleWbMute, handleWbUnmute } from './wb-mute.js';
import type { MuteRegistry } from '../../../../packages/core/src/reverse-channel/index.js';
import { renderTasks } from './tasks.js';
import { BOT_COMMANDS, nearBotCommand } from './near-miss.js';
import { validateCwd, CWD_DENYLIST } from '../security/cwd-guard.js';

export type CommandContext = {
  userOpenId: string;
  threadId: string;
  registry: AgentRegistry;
  store: BindingStore;
  botId: string;
  controlPlane?: ControlPlaneConfig;
  activeSessions?: () => ActiveSessionSnapshot[];
  stopAllSessions?: () => Promise<void>;
  activeSessionsForThread?: (userOpenId: string, threadId: string) => Array<{ agentId: string }>;
  setFollowFlag?: (threadId: string) => void;
  queueMetricsSnapshot?: () => MetricsSnapshot;
  muteRegistry?: MuteRegistry;
  /** WB_CLAUDE_CONSENT_LEVEL; the ceiling for /mode. */
  defaultConsentLevel?: string;
  /** claude runs kept in tmux, so /mode ask and /mode edits can ask on cards. */
  claudeAsksInChat?: boolean;
  /** The Feishu chat the command came from; /cron posts its runs there. */
  chatId?: string;
  chatType?: string;
  /** Starts a scheduled task now (/cron run); returns the reply text. */
  runScheduledTask?: (task: ScheduledTask) => Promise<string>;
  now?: () => Date;
  /** False for a guest (WB_OWNER_OPEN_IDS set and the sender not in it); unset means owner. */
  isOwner?: boolean;
  /** The model runs use when /model is not set (WB_CLAUDE_COMMAND --model or ANTHROPIC_MODEL), for display. */
  configuredModel?: string;
  /** Where runs go when the conversation has no cwd (WB_DEFAULT_CWD), for /worktree. */
  defaultCwd?: string;
  /** /upgrade: version lookup, the install runner and the restart request. */
  upgrade?: ChatUpgradeContext;
  /** A line /status adds when a newer version is out (update-notice.ts). */
  updateNotice?: () => string | null;
  /** Live resident claude tmux sessions for /status and /resident. */
  residentSessions?: () => Promise<ResidentStatusEntry[]>;
  /** Stops an idle resident session (or all idle ones) via /resident close. */
  closeResident?: (target: string) => Promise<ResidentCloseResult>;
};

/**
 * Commands a guest may not use: they show or stop other people's runs, change where or how the
 * agent works, or run things unattended.
 */
const OWNER_ONLY_COMMANDS = new Set([
  '/status', '/resident', '/stop-all', '/logs', '/health', '/tasks', '/queue-metrics', '/wb', '/list-bots',
  '/cwd', '/cwd-add', '/cwd-list', '/cwd-rm', '/worktree', '/mode', '/cron', '/model', '/effort',
  '/idlecompact', '/upgrade', '/send-now',
]);

function summarizeCapabilities(caps: AgentCapabilities): string {
  const parts: string[] = [caps.type, caps.context.costClass];
  if (caps.output.streaming) parts.push('streaming');
  if (caps.output.thinking) parts.push('thinking');
  if (caps.output.toolUse) parts.push('tool-use');
  parts.push(caps.session.resumable ? 'resumable' : 'stateless');
  return parts.join('/');
}

// Per-context cache keyed by (botId, agentAllowed) — 避免不同 bot / 不同 agent 白名单互相覆盖结果.
// 行为不变量: TTL 仍 10_000 ms, resetAgentListCache() 仍清整个 cache. (W2.5-Hotfix-batch-D D2)
const cachedAgentList = new Map<string, { value: string; expiresAt: number }>();

function agentListCacheKey(ctx: CommandContext): string {
  const agentIds = ctx.registry.list().map((a) => a.id).slice().sort().join(',');
  return `${ctx.botId}|${agentIds}`;
}

export function resetAgentListCache(): void {
  cachedAgentList.clear();
}

/**
 * /help 分模式输出 (W2.5-Hotfix-batch-C P1-5):
 *  - single mode: 不暴露 /list-bots 等 Captain-only 命令, 不写 "W2.5 启用后..." 之类
 *    multi-bot 心智泄漏 (符合 docs/product-strategy.md §3 "单 agent 视图不暴露 multi 概念").
 *  - Captain mode (multi-bot + default + 未禁用): 增加 [Captain 跨 bot] 分组,
 *    把跨 bot 控制面命令清晰隔离.
 *
 * 不影响命令本身是否被路由处理 — 没 Captain 时用户输 /list-bots 依然有 degrade
 * fallback, 这里只是 /help 默认展示面收紧.
 */
function renderHelp(ctx: CommandContext): string {
  const captainEnabled = isCaptainEnabled({
    mode: process.env['WB_MODE'] === 'multi-bot' ? 'multi-bot' : 'single',
    botId: ctx.botId,
    disableCaptainEnv: process.env['WB_DISABLE_CAPTAIN'],
  });

  const core = [
    '[核心]',
    '/use <agent>',
    '/list-agents (alias: /agents)',
    '/now',
    '/whoami — 你的 open_id, 填进 WB_ALLOWED_OPEN_IDS 用',
    '/reset-context',
    '/mode [plan|auto|default] — 这个对话里 agent 只出方案还是直接动手 (claude-code 和 ACP agent)',
    '/model [名字|default] — 这个对话用的模型 (claude-code 和 codex)',
    '/effort [low|medium|high|xhigh|max|default] — 这个对话 claude 的思考力度',
    '/compact 等 claude 自带的命令和你的自定义命令 — 直接发, 交给 claude 执行; 和 weaverbird 命令重名时写成 //命令',
    '/new [名字] — 存档当前会话, 开一个新的',
    '/new --carry [名字] — 同上, 新会话带着旧会话的交接摘要',
    '/sessions — 列出存档的会话 (/sessions rm <名字> 删除)',
    '/switch <名字或序号> — 切回存档的会话',
    '/fork [名字] — 从这里分叉: 接下来在副本上聊, 原会话存档 (claude-code)',
    '/rewind [N] — 去掉最近 N 条消息, 回到那之前接着聊; 不带 N 列出最近的消息 (claude-code)',
    '/btw <问题> — 顺便问一句: 带着当前上下文只读回答, 不打断正在跑的任务, 也不记进会话 (claude-code)',
    '/idlecompact [分钟|off] — 空闲这么久后自动压缩上下文 (claude-code)',
    '/adopt [all|会话 id] — 接上电脑上的 Claude Code 会话 (all: 所有目录), 也给出回电脑接着用的命令',
    '/keys — 给 claude 的终端按键 (方向键, 回车, Esc, 数字), 答它在终端里弹出的选择框 (claude-code, 仅主人)',
    '/send-now [内容] — 向运行中的常驻 claude 发 Ctrl+X Ctrl+S 立即插入消息, 把当前耗时命令转到后台 (claude-code, 仅主人)',
    "/cron add <时间> <内容> — 定时让 agent 做事; /cron once <时间> <内容> 只做一次; --if '<命令>' 先检查 (/cron list · run · pause · resume · rm)",
    '/quote [N] [要求] — 把这个话题最近 N 条消息 (默认 20, 最多 50) 交给 agent, 按要求回答',
    '/summary [要求] — 总结这个话题最近 50 条消息: 结论, 分歧, 待办',
    '/stop',
    '/follow — 标记当前 thread, 完成时通过新消息额外通知',
    '/help',
  ];

  const cwd = [
    '',
    '[工作目录]',
    '/cwd <abs-or-alias>',
    '/cwd-add <name> <abs-path>',
    '/cwd-list',
    '/cwd-rm <name>',
    '/worktree [new [分支名]|list|remove] — 这个对话用自己的 git worktree 和分支, 和同仓库的其他对话互不干扰',
  ];

  const group = [
    '',
    '[群设置]',
    '/require-mention on|off — 本群是否必须 @bot 才响应 (群主 / 群管理员)',
  ];

  const localControl = [
    '',
    '[本 bot 控制]',
    '/status — 本 bot active run 与常驻终端摘要',
    '/resident [list|close <id|idle>] — 查看或清理常驻 claude 终端 (仅主人)',
    '/stop-all — 给本 bot 所有 active run 发 stop 信号',
    '/logs [tail=N] — 本 bot 最近日志',
    '/health — 本 bot 控制面 + WAL 健康',
    '/tasks [N] [<agentId>] — 本 bot 任务历史',
    '/queue-metrics — 当前 session 队列指标',
    '/wb mute <sid> <duration> — session 维度静音 (30s/15m/2h/7d)',
    '/wb unmute <sid> — 解除 session 静音',
    '/wb mute list — 查看当前静音列表',
    '/upgrade [now] — 当前版本和 npm 上的最新版本; now: 安装最新版, 等任务都结束后重启 bot',
  ];

  if (!captainEnabled) {
    return [...core, ...cwd, ...group, ...localControl].join('\n');
  }

  const captain = [
    '',
    '[Captain 跨 bot]',
    '/status — 所有 bot 汇总摘要 (per-bot 摘要视图)',
    '/stop-all — 给所有 bot 异步派发 stop 信号',
    '/health — Captain CP + 其它 bot 心跳状态',
    '/list-bots — 列出所有已配置 bot 及在线状态',
  ];

  return [...core, ...cwd, ...group, ...localControl, ...captain].join('\n');
}

async function renderAgents(ctx: CommandContext): Promise<string> {
  const now = Date.now();
  const key = agentListCacheKey(ctx);
  const hit = cachedAgentList.get(key);
  if (hit && hit.expiresAt > now) return hit.value;
  const items = await Promise.all(ctx.registry.list().map(async (agent) => {
    const [caps, available] = await Promise.all([
      agent.getCapabilities(),
      ctx.registry.isAvailable(agent.id),
    ]);
    return `- ${agent.displayName} (${agent.id}) · ${available ? 'available' : 'unavailable'} · ${summarizeCapabilities(caps)}`;
  }));
  const value = items.join('\n');
  cachedAgentList.set(key, { value, expiresAt: now + 10_000 });
  return value;
}

function isClaudeConversation(ctx: CommandContext): boolean {
  return (ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId)?.agentId ?? 'claude-code') === 'claude-code';
}

export async function runCommand(input: string, ctx: CommandContext): Promise<string | null> {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return null;
  if (ctx.isOwner === false && OWNER_ONLY_COMMANDS.has(trimmed.split(/\s+/)[0]!)) return GUEST_REFUSAL;
  // Before parseCommand: a prompt may contain an apostrophe, which it would read as a quote.
  const cron = trimmed.match(/^\/cron(?:\s+([\s\S]*))?$/);
  if (cron) return handleCron(cron[1] ?? '', ctx);
  let tokens: string[];
  try {
    tokens = parseCommand(trimmed);
  } catch (error) {
    // `/compact don't drop the plan`: not ours to parse; claude gets it as written.
    if (isClaudeConversation(ctx)) return null;
    return `命令解析失败: ${error instanceof Error ? error.message : String(error)}`;
  }
  const [command, ...args] = tokens;
  if (!command) return null;
  if (command === '/list-agents' || command === '/agents') return renderAgents(ctx);
  if (command === '/help') {
    return renderHelp(ctx);
  }
  if (command === '/status') {
    const captain = resolveCaptainContext({ botId: ctx.botId });
    const residents = !captain.enabled && ctx.residentSessions ? await ctx.residentSessions().catch(() => []) : [];
    const status = captain.enabled
      ? renderCaptainStatusCard({ bots: captain.bots, store: ctx.store, dataDir: captain.dataDir, captainBotId: ctx.botId })
      : renderStatus(ctx.activeSessions ? ctx.activeSessions() : [], ctx.controlPlane, residents);
    const notice = ctx.updateNotice?.();
    return notice ? `${status}\n\n${notice}` : status;
  }
  if (command === '/resident') {
    if (!ctx.residentSessions) return '当前未启用常驻 claude 终端 (WB_CLAUDE_BACKEND=print 或没有 tmux)';
    const sub = (args[0] ?? 'list').toLowerCase();
    if (sub === 'list' || sub === 'ls') {
      return renderResidentList(await ctx.residentSessions());
    }
    if (sub === 'close' || sub === 'rm' || sub === 'stop') {
      const target = args[1];
      if (!target) return '用法: `/resident close <id|idle>`';
      if (!ctx.closeResident) return '当前环境不支持关闭常驻终端';
      const result = await ctx.closeResident(target);
      if (result.notFound) return `没有找到唯一匹配的常驻终端: ${target}。先发 /resident 查看编号`;
      const parts: string[] = [];
      if (result.closed.length > 0) parts.push(`已关闭 ${result.closed.length} 个空闲常驻终端 (${result.closed.map((id) => id.slice(0, 8)).join(', ')})`);
      if (result.detached.length > 0) parts.push(`已断开 ${result.detached.length} 个接管终端 (${result.detached.map((id) => id.slice(0, 8)).join(', ')})`);
      if (result.skippedBusy.length > 0) parts.push(`跳过 ${result.skippedBusy.length} 个正在运行或等待确认的终端 (${result.skippedBusy.map((id) => id.slice(0, 8)).join(', ')})`);
      return parts.length > 0 ? parts.join('；') : '没有可关闭的空闲常驻终端';
    }
    return '用法: `/resident` 查看列表，`/resident close <id|idle>` 关闭空闲终端';
  }
  if (command === '/stop-all') {
    const captain = resolveCaptainContext({ botId: ctx.botId });
    if (!captain.enabled) {
      if (!ctx.stopAllSessions || !ctx.activeSessions) {
        return '⚠️ stop-all 不可用 (control plane 未启动)';
      }
      const before = ctx.activeSessions();
      if (before.length === 0) {
        return '✅ 当前没有 active run';
      }
      await ctx.stopAllSessions();
      const lines = ['✅ 已向 ' + before.length + ' 个 active run 发送 stop 信号', '─────────────────────────────────────'];
      for (const session of before) {
        const runShort = session.runId ? session.runId.slice(0, 12) : '(no run)';
        lines.push(`- ${session.agentId} / ${runShort} : signal sent`);
      }
      return lines.join('\n');
    }
    const result = captainStopAll({ bots: captain.bots, store: ctx.store, dataDir: captain.dataDir });
    return renderCaptainStopAllCard(result);
  }
  if (command === '/logs') {
    if (!ctx.controlPlane) return '⚠️ /logs 不可用 (control plane 未启动)';
    return renderLogs(args, ctx.controlPlane);
  }
  if (command === '/health') {
    if (!ctx.controlPlane) return '⚠️ /health 不可用 (control plane 未启动)';
    const captain = resolveCaptainContext({ botId: ctx.botId });
    if (!captain.enabled) {
      return await renderHealth(ctx.controlPlane, ctx.store);
    }
    const otherBots = captain.bots.filter((bot) => bot.botId !== ctx.botId);
    return await renderHealth({ cp: ctx.controlPlane, store: ctx.store, bots: otherBots });
  }
  if (command === '/tasks') {
    if (!ctx.controlPlane) return '⚠️ /tasks 不可用 (control plane 未启动)';
    return renderTasks(args, ctx.controlPlane, ctx.registry);
  }
  if (command === '/queue-metrics') {
    if (args.includes('--all')) return 'queue-metrics unavailable';
    if (!ctx.queueMetricsSnapshot) return 'queue-metrics unavailable';
    return renderQueueMetrics(ctx.queueMetricsSnapshot());
  }
  if (command === '/wb' && args[0] === 'history') {
    return handleHistory(args.slice(1), ctx);
  }
  if (command === '/wb' && args[0] === 'resume') {
    return handleResume(args, ctx);
  }
  if (command === '/wb' && args[0] === 'sync') {
    return handleWbSync(args, ctx);
  }
  if (command === '/wb' && args[0] === 'audit') {
    return handleWbAudit(args.slice(1), ctx);
  }
  if (command === '/wb' && args[0] === 'approval') {
    return handleWbApproval(args.slice(1), ctx);
  }
  if (command === '/wb' && args[0] === 'mute') {
    if (!ctx.muteRegistry) return '⚠️ /wb mute 不可用 (MuteRegistry 未注入)';
    return handleWbMute(args.slice(1), ctx, ctx.muteRegistry);
  }
  if (command === '/wb' && args[0] === 'unmute') {
    if (!ctx.muteRegistry) return '⚠️ /wb unmute 不可用 (MuteRegistry 未注入)';
    return handleWbUnmute(args.slice(1), ctx, ctx.muteRegistry);
  }
  if (command === '/list-bots') {
    const captain = resolveCaptainContext({ botId: ctx.botId });
    if (!captain.enabled) {
      const botId = ctx.controlPlane?.botId ?? 'default';
      const agentNames = ctx.registry.list().map((a) => a.id).join(', ') || '(none)';
      return [
        '📋 已配置 bot (single-bot mode)',
        '─────────────────────────────────────',
        `${botId} (Captain) · agents=[${agentNames}] · 在线 ✓ (本进程)`,
        '─────────────────────────────────────',
        '(当前为 single-bot 模式 · 启用 multi-bot 后会列出全部已配置 bot)',
      ].join('\n');
    }
    return renderListBotsCard(captain.bots, ctx.botId);
  }
  if (command === '/use') {
    const agentId = args[0] ?? '';
    if (!ctx.registry.lookup(agentId)) return `未知 agent: ${agentId}`;
    ctx.store.setCurrentAgent(ctx.botId, ctx.userOpenId, ctx.threadId, agentId);
    const token = ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, agentId);
    return token ? `已切换到 ${agentId}; 继续之前 ${agentId} 会话` : `已切换到 ${agentId}; ${agentId} 上下文从头开始`;
  }
  if (command === '/mode') return handleMode(args, ctx);
  if (command === '/model') return handleModel(args, ctx);
  if (command === '/effort') return handleEffort(args, ctx);
  if (command === '/new') return handleNewSession(args, ctx);
  if (command === '/sessions') return handleSessions(args, ctx);
  if (command === '/switch') return handleSwitchSession(args, ctx);
  if (command === '/upgrade') return handleUpgrade(args, ctx);
  if (command === '/whoami') return `你的 open_id: ${ctx.userOpenId}`;
  if (command === '/now') {
    const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
    const mode = binding?.consentLevel ? `\n模式: ${binding.consentLevel} (/mode)` : '';
    const model = binding?.model ? `\n模型: ${binding.model} (/model)` : '';
    const effort = binding?.effort ? `\neffort: ${binding.effort} (/effort)` : '';
    const fork = binding?.forkAt ? `\n下一条消息: ${binding.forkAt === 'tip' ? '在分叉上继续 (/fork)' : '从回退点继续 (/rewind)'}` : '';
    const idle = binding?.idleCompactMinutes ? `\n空闲压缩: ${binding.idleCompactMinutes} 分钟 (/idlecompact)` : '';
    return `agent: ${binding?.agentId ?? 'claude-code'}\ncwd: ${binding?.cwd ?? '-'}\n上下文: ${binding && ctx.store.getContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, binding.agentId) ? '有' : '无'}${mode}${model}${effort}${fork}${idle}`;
  }
  if (command === '/reset-context') {
    const binding = ctx.store.getThreadBinding(ctx.botId, ctx.userOpenId, ctx.threadId);
    const agentId = binding?.agentId ?? 'claude-code';
    const cleared = ctx.store.clearContinuation(ctx.botId, ctx.userOpenId, ctx.threadId, agentId);
    return cleared ? `已清空 ${agentId} 上下文` : `${agentId} 当前没有可清空的上下文`;
  }
  if (command === '/cwd-add') {
    const [name, ...rest] = args;
    const path = rest.join(' ');
    if (!name || !path) return 'Usage: /cwd-add <name> <abs-path>';
    // /cwd-add extends the allowlist, so we only check against the denylist (not the allowlist)
    const result = validateCwd(path, [path], CWD_DENYLIST);
    if (!result.ok) return `❌ 路径不允许: ${path}. ${result.reason}`;
    ctx.store.setAlias(ctx.userOpenId, name, result.path);
    return `已保存 cwd alias: ${name} -> ${result.path}`;
  }
  if (command === '/cwd-list') {
    const aliases = ctx.store.listAliases(ctx.userOpenId);
    return aliases.length > 0 ? aliases.map((item) => `- ${item.name}: ${item.path}`).join('\n') : '没有已保存的 cwd alias';
  }
  if (command === '/cwd-rm') {
    const name = args[0] ?? '';
    return ctx.store.removeAlias(ctx.userOpenId, name) ? `已删除 alias: ${name}` : `alias 不存在: ${name}`;
  }
  if (command === '/cwd') {
    const raw = args.join(' ');
    if (!raw) return 'Usage: /cwd <abs-or-alias>';
    const alias = ctx.store.listAliases(ctx.userOpenId).find((item) => item.name === raw);
    const target = alias?.path ?? raw;
    // If the path came from a saved alias it was already denylist-checked at /cwd-add time;
    // for raw paths apply the full allowlist check so operators must explicitly /cwd-add first.
    const result = alias
      ? validateCwd(target, [target], CWD_DENYLIST)
      : validateCwd(target);
    if (!result.ok) return `❌ 路径不允许: ${target}. ${result.reason}`;
    ctx.store.setCurrentCwd(ctx.botId, ctx.userOpenId, ctx.threadId, result.path);
    return `已设置 cwd: ${result.path}`;
  }
  if (command === '/worktree') return handleWorktree(args, ctx);
  if (command === '/fork') return handleFork(args, ctx);
  if (command === '/rewind') return handleRewind(args, ctx);
  if (command === '/idlecompact') return handleIdleCompact(args, ctx);
  if (command === '/stop') return '当前没有可停止的运行';
  if (command === '/follow') {
    if (!ctx.activeSessionsForThread || !ctx.setFollowFlag) {
      return '⚠️ /follow 不可用';
    }
    const sessions = ctx.activeSessionsForThread(ctx.userOpenId, ctx.threadId);
    if (sessions.length === 0) {
      return '⚠️ 当前 thread 无 active run, 请先发任务再 `/follow`';
    }
    ctx.setFollowFlag(ctx.threadId);
    return `⏰ /follow 已设置, 当前 thread (${sessions.length} 个 active run) 完成时将额外通知`;
  }
  // claude runs its own slash commands (/compact, /context, skills, .claude/commands) in print mode.
  if (isClaudeConversation(ctx)) return null;
  const near = nearBotCommand(command);
  return `未知命令 ${command}${near ? ` (是不是想发 ${near}?)` : ''}, 支持的命令: ${BOT_COMMANDS.join(' ')}`;
}
