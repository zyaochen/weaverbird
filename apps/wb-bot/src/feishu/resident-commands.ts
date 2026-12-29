import type { ResidentRecord } from '../../../../packages/core/src/resident/registry.js';
import type { SideTurn } from '../../../../packages/core/src/resident/side-turns.js';
import { claudeHooksInstalled } from '../cli/hooks.js';
import { ADOPT_PANE_ACTION, adoptListing, adoptLiveSession, adoptLocalSession, type LiveSession, renderAdoptCard, sessionTitle } from '../commands/adopt.js';
import { keypadKey, renderKeypadCard } from '../commands/keys.js';
import { GUEST_REFUSAL } from '../security/sender-allowlist.js';
import { buttonRow, callbackButton, renderCard } from './card-renderer.js';
import type { EventHandler } from './event-handler.js';
import { logger, rememberBounded } from './handler-shared.js';
import type { CardActionEvent, MessageEvent } from './handler-types.js';
import { createInitialState } from './stream-state.js';

/**
 * The commands and card actions for a claude that lives in a terminal: /adopt and /detach, /keys
 * and its key presses, and the turns typed at the computer. Split out of EventHandler; `h` is the
 * handler.
 */

/** How long claude is given to redraw after a key from a /keys card before its screen is read. */
const KEYPAD_REDRAW_MS = 400;

const ADOPT_BUSY = '这个对话还有任务在跑, 等它结束或 /stop 之后再接';

export async function handleAdopt(h: EventHandler, event: MessageEvent, key: string | undefined): Promise<void> {
  // The sessions listed are the owner's own, on this computer.
  if (!h.owners.isOwner(event.userOpenId)) {
    await h.replySystemCard(event.messageId, GUEST_REFUSAL);
    return;
  }
  if (!h.registry.lookup('claude-code')) {
    await h.replySystemCard(event.messageId, '/adopt 只接 Claude Code 的会话, 这个机器人没有启用 claude-code');
    return;
  }
  const cwd = h.threadCwd(event.userOpenId, event.threadId);
  const subcommand = key?.toLowerCase();
  if (key && subcommand !== 'list' && subcommand !== 'ls' && subcommand !== 'all') {
    const busy = h.activeSessionsForThread(event.userOpenId, event.threadId).length > 0;
    await h.replySystemCard(event.messageId, busy ? ADOPT_BUSY : adoptLocalSession(h.adoptScope(event.userOpenId, event.threadId), cwd, key));
    return;
  }
  const currentId = h.store.getContinuation(h.botId, event.userOpenId, event.threadId, 'claude-code');
  const wantAll = subcommand === 'all';
  const live = await h.liveSessions();
  const cardId = await h.feishu.replyCard(event.messageId, renderAdoptCard(adoptListing(cwd, currentId, wantAll), Date.now(), wantAll, live));
  rememberBounded(h.adoptCards, cardId, { userOpenId: event.userOpenId, threadId: event.threadId, cwd });
}

/** claudes running in the owner's own tmux panes, for /adopt to take over. */
export async function liveSessions(h: EventHandler): Promise<LiveSession[]> {
  if (!h.residentClaudes) return [];
  try {
    return (await h.residentClaudes.livePanes()).map(({ pane, where, state }) => ({
      pane,
      where,
      sessionId: state.sessionId,
      cwd: state.cwd,
      title: sessionTitle(state.cwd, state.sessionId),
      busy: state.status === 'busy',
    }));
  } catch (error) {
    logger.warn({ error }, 'listing claudes in tmux failed');
    return [];
  }
}

export async function handleAdoptPaneAction(h: EventHandler, event: CardActionEvent, origin: { userOpenId: string; threadId: string; cwd: string }): Promise<Record<string, unknown>> {
  const resident = h.residentClaudes;
  const pane = event.requestId!;
  const live = (await h.liveSessions()).find((session) => session.pane === pane);
  if (!resident || !live) return { toast: { type: 'info', content: '那个窗格里的 claude 已经不在了, 重新发 /adopt' } };
  const scope = h.adoptScope(origin.userOpenId, origin.threadId);
  const bound = adoptLiveSession(scope, origin.cwd, live);
  if (!bound.ok) return { toast: { type: 'error', content: bound.text } };
  const key = resident.keyFor(origin.userOpenId, origin.threadId, h.botId);
  const owner = {
    dataDir: h.runnerConfig?.dataDir ?? h.alertDataDir,
    botId: h.botId,
    sessionId: h.sessionIdFor(origin.userOpenId, origin.threadId),
    userOpenId: origin.userOpenId,
    threadId: origin.threadId,
    agentId: 'claude-code',
  };
  if (!(await resident.adopt(key, pane, owner, event.messageId))) return { toast: { type: 'info', content: '那个窗格里的 claude 已经不在了, 重新发 /adopt' } };
  h.adoptCards.delete(event.messageId);
  const hooks = claudeHooksInstalled() ? [] : ['那边的权限确认要弹卡的话, 在电脑上运行一次 `wb-bot hooks install`'];
  const text = [bound.text, ...hooks].join('\n');
  const card = renderCard({ ...createInitialState('system', 'Weaverbird', 'bot'), text, includeMeta: false, terminalState: 'done' });
  return { toast: { type: 'success', content: '已接管' }, card: { type: 'raw', data: card } };
}

export async function handleDetach(h: EventHandler, event: MessageEvent): Promise<void> {
  if (!h.owners.isOwner(event.userOpenId)) {
    await h.replySystemCard(event.messageId, GUEST_REFUSAL);
    return;
  }
  const resident = h.residentClaudes;
  const detached = resident?.detach(resident.keyFor(event.userOpenId, event.threadId, h.botId)) ?? false;
  await h.replySystemCard(event.messageId, detached
    ? '已断开, 电脑上的 claude 继续跑。这个对话的下一条消息由机器人自己的 claude 接着这个会话, 两边不要同时用'
    : '这个对话没有接管电脑上的 claude');
}

/** Card button action for Claude Code's Send Now chord (Ctrl+X Ctrl+S). */
export const RESIDENT_SEND_NOW_ACTION = 'resident_send_now';

export function renderTypeAheadNoticeCard(triggered = false): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: triggered
        ? '⚡ 已触发立即插入 (Ctrl+X Ctrl+S): claude 会把当前耗时命令转到后台并马上处理新消息, 回复接在上面那张卡里'
        : '✉️ 已送进正在跑的会话: claude 做完手上这一步就会看到, 回复接在上面那张卡里',
    },
  ];
  if (!triggered) {
    elements.push(buttonRow([
      callbackButton('⚡ 立即插入 (当前命令转后台)', { action: RESIDENT_SEND_NOW_ACTION }),
    ]));
    elements.push({
      tag: 'markdown',
      content: '不想等当前耗时命令跑完时点一下, 或直接发 `/send-now` (仅主人)。',
      text_size: 'notation',
    });
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: triggered ? '已触发立即插入' : '已送进正在跑的会话' } },
    body: { elements },
  };
}

export async function handleSendNow(h: EventHandler, event: MessageEvent, text: string | undefined): Promise<void> {
  if (!h.owners.isOwner(event.userOpenId)) {
    await h.replySystemCard(event.messageId, GUEST_REFUSAL);
    return;
  }
  const resident = h.residentClaudes;
  if (!resident) {
    await h.replySystemCard(event.messageId, '这个机器人的 claude 不是常驻在终端里的 (WB_CLAUDE_BACKEND=print 或没有 tmux), 无法使用 /send-now');
    return;
  }
  const key = resident.keyFor(event.userOpenId, event.threadId, h.botId);
  if (!resident.turnRunning(key)) {
    await h.replySystemCard(event.messageId, '这个对话现在没有正在跑的 claude 回合, 直接发消息即可');
    return;
  }
  const payload = text?.trim();
  if (payload) {
    try {
      await resident.typeAhead(key, h.agentPrompt(event.userOpenId, payload));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await h.replySystemCard(event.messageId, `无法把这条消息送进正在跑的会话 (${detail}); 先处理终端里的确认框或等本轮结束再发`);
      return;
    }
  }
  const outcome = await resident.sendNow(key);
  if (outcome === 'dialog') {
    await h.replySystemCard(event.messageId, 'claude 正在等权限或选择框确认, 不能触发立即插入; 先答复确认框或发 /keys');
    return;
  }
  if (outcome === 'not-running') {
    await h.replySystemCard(event.messageId, '这一轮已经结束, 不需要立即插入');
    return;
  }
  await h.replySystemCard(event.messageId, payload
    ? '⚡ 已送入并触发立即插入 (Ctrl+X Ctrl+S): claude 会把当前耗时命令转到后台并立刻处理这条消息, 回复接在上面那张卡里'
    : '⚡ 已触发立即插入 (Ctrl+X Ctrl+S): claude 会把当前耗时命令转到后台并立刻处理排队中的消息');
}

export async function handleSendNowAction(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  const origin = h.sendNowCards.get(event.messageId);
  if (!origin) return { toast: { type: 'info', content: '这张卡已经过期, 可以直接发 /send-now' } };
  if (origin.userOpenId !== event.userOpenId) return { toast: { type: 'error', content: '只有发这条消息的人能触发立即插入' } };
  if (!h.owners.isOwner(event.userOpenId)) return { toast: { type: 'error', content: GUEST_REFUSAL } };
  const resident = h.residentClaudes;
  if (!resident) return { toast: { type: 'info', content: '当前不是常驻终端模式' } };
  const key = resident.keyFor(origin.userOpenId, origin.threadId, h.botId);
  const outcome = await resident.sendNow(key);
  if (outcome === 'dialog') return { toast: { type: 'info', content: 'claude 正在等确认框, 请先处理确认框或发 /keys' } };
  if (outcome === 'not-running') {
    h.sendNowCards.delete(event.messageId);
    return { toast: { type: 'info', content: '这一轮已经结束, 不需要再插入' } };
  }
  h.sendNowCards.delete(event.messageId);
  logger.info({ userOpenId: event.userOpenId, threadId: origin.threadId }, 'triggered Send Now (Ctrl+X Ctrl+S) on resident claude');
  return {
    toast: { type: 'success', content: '已触发立即插入' },
    card: { type: 'raw', data: renderTypeAheadNoticeCard(true) },
  };
}

export async function handleKeys(h: EventHandler, event: MessageEvent): Promise<void> {
  // A key answers a permission prompt as well as a picker.
  if (!h.owners.isOwner(event.userOpenId)) {
    await h.replySystemCard(event.messageId, GUEST_REFUSAL);
    return;
  }
  const resident = h.residentClaudes;
  if (!resident) {
    await h.replySystemCard(event.messageId, '这个机器人的 claude 不是常驻在终端里的 (WB_CLAUDE_BACKEND=print 或没有 tmux), 没有可以按键的画面');
    return;
  }
  const residentKey = resident.keyFor(event.userOpenId, event.threadId, h.botId);
  const screen = await resident.screenText(residentKey);
  if (screen === null) {
    await h.replySystemCard(event.messageId, '这个对话现在没有在跑的 claude 终端, 发一条消息它才会启动');
    return;
  }
  const cardId = await h.feishu.replyCard(event.messageId, renderKeypadCard(screen, Date.now(), undefined, resident.onDialog(residentKey)));
  rememberBounded(h.keypadCards, cardId, { userOpenId: event.userOpenId, threadId: event.threadId });
}

export async function handleKeyAction(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  const origin = h.keypadCards.get(event.messageId);
  const key = keypadKey(event.requestId);
  if (!origin || !key) return { toast: { type: 'info', content: '这张卡已经过期, 重新发 /keys' } };
  if (origin.userOpenId !== event.userOpenId) return { toast: { type: 'error', content: '只有发 /keys 的人能按' } };
  if (!h.owners.isOwner(event.userOpenId)) return { toast: { type: 'error', content: GUEST_REFUSAL } };
  const resident = h.residentClaudes;
  const residentKey = resident?.keyFor(origin.userOpenId, origin.threadId, h.botId);
  if (!resident || !residentKey) return { toast: { type: 'info', content: '这个对话现在没有在跑的 claude 终端' } };
  if (key.tmux !== null) {
    if (!(await resident.pressKey(residentKey, key.tmux))) return { toast: { type: 'info', content: '这个对话的 claude 已经不在跑了' } };
    logger.info({ userOpenId: event.userOpenId, threadId: origin.threadId, key: key.tmux }, 'key pressed in a resident claude from a /keys card');
    // claude redraws after the key; the card shows what came of it.
    await new Promise((resolve) => setTimeout(resolve, KEYPAD_REDRAW_MS));
  }
  const screen = await resident.screenText(residentKey);
  if (screen === null) return { toast: { type: 'info', content: '这个对话的 claude 已经不在跑了' } };
  const card = renderKeypadCard(
    screen,
    Date.now(),
    key.tmux === null ? undefined : key.label,
    resident.onDialog(residentKey),
    { forceFull: Boolean(key.expand) },
  );
  const toastText = key.expand ? '已展开完整键位' : key.tmux === null ? '已刷新' : `已按 ${key.label}`;
  return { toast: { type: 'success', content: toastText }, card: { type: 'raw', data: card } };
}

/** A turn of a resident claude that no run started (typed on the computer, a background task's report), posted to its conversation. */
export async function postSideTurn(h: EventHandler, record: ResidentRecord, turn: SideTurn): Promise<void> {
  const target = record.turn?.replyMessageId ?? record.replyTo;
  if (!target) return;
  const clip = (text: string, max: number) => ([...text].length <= max ? text : `${[...text].slice(0, max).join('')}…`);
  const reply = clip(turn.text.trim(), 4000) || '(没有文字回复)';
  const text = turn.kind === 'task'
    ? `📬 后台任务有结果了\n\n${reply}`
    : `💻 电脑上的一轮\n${clip(turn.prompt, 300).split('\n').map((line) => `> ${line}`).join('\n')}\n\n${reply}`;
  await h.feishu.replyCard(target, renderCard({ ...createInitialState('system', 'Weaverbird', 'bot'), text, includeMeta: false, terminalState: 'done' }));
}

export function adoptScope(h: EventHandler, userOpenId: string, threadId: string) {
  return { store: h.store, botId: h.botId, userOpenId, threadId };
}

export async function handleAdoptAction(h: EventHandler, event: CardActionEvent): Promise<Record<string, unknown>> {
  const origin = h.adoptCards.get(event.messageId);
  if (!origin || !event.requestId) return { toast: { type: 'info', content: '这张卡已经过期, 重新发 /adopt' } };
  if (origin.userOpenId !== event.userOpenId) return { toast: { type: 'error', content: '只有发 /adopt 的人能接' } };
  if (!h.owners.isOwner(event.userOpenId)) return { toast: { type: 'error', content: GUEST_REFUSAL } };
  if (h.activeSessionsForThread(origin.userOpenId, origin.threadId).length > 0) return { toast: { type: 'info', content: ADOPT_BUSY } };
  if (event.action === ADOPT_PANE_ACTION) return h.handleAdoptPaneAction(event, origin);
  const text = adoptLocalSession(h.adoptScope(origin.userOpenId, origin.threadId), origin.cwd, event.requestId);
  h.adoptCards.delete(event.messageId);
  const card = renderCard({ ...createInitialState('system', 'Weaverbird', 'bot'), text, includeMeta: false, terminalState: 'done' });
  return { toast: { type: 'success', content: '已接上' }, card: { type: 'raw', data: card } };
}
