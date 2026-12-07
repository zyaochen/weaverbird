import { stopMessage } from '../../../../packages/core/src/runner/stop-signal.js';
import { apiErrorCode } from '../../../../packages/core/src/resident/transcript.js';
import type { StreamState } from './stream-state.js';

/** How a run error is shown on the card: what happened, raw details, and what to do next. */
export type RunErrorView = {
  headline: string;
  /** Raw text worth keeping (stderr tail, API error); folded when `collapsed`. */
  detail?: string;
  collapsed?: boolean;
  hint?: string;
};

const RETRY_HINT = '点「重试」再跑一次, 或点「新会话」换个干净的上下文';

// Messages the bot itself writes when it denies an approval; they are also sent back to the
// agent as the deny reason, so they stay English at the source and are translated only here.
const APPROVAL_MESSAGES: Record<string, string> = {
  'approval timeout': '审批超时, 已按拒绝处理, 任务已停止',
  'denied by configured approver': '审批被拒绝, 任务已停止',
  'approval dispatch failed': '审批卡没发出去, 已按拒绝处理, 任务已停止',
};

// The pages of packages/core/src/resident/session.ts setupPageMessage().
export const SETUP_PAGES: Record<string, string> = {
  login: '登录页',
  'api-key': '「要不要用环境里的 API key」确认页',
  theme: '首次运行的主题选择页',
  'security-notes': '首次运行的安全须知页',
};

function describeMessage(message: string): RunErrorView {
  if (message === stopMessage('user')) return { headline: '⏹ 任务已被停止' };
  if (message === stopMessage('shutdown')) {
    return { headline: '⏹ wb-bot 重启或关闭, 这次任务被停了', hint: '点「重试」重新跑这条消息' };
  }
  const approval = APPROVAL_MESSAGES[message];
  if (approval) return { headline: `🛑 ${approval}` };
  if (/No conversation found with session ID/.test(message)) {
    return {
      headline: '❌ 接不上之前的会话: claude 找不到它的记录',
      detail: message,
      collapsed: true,
      hint: '已经清掉这个会话, 点「重试」会开一个新会话重跑这条消息 (之前的上下文带不过来)',
    };
  }
  const setup = /^claude stopped at a setup page \(([\w-]+)\)(?:\n([\s\S]*))?$/.exec(message);
  if (setup) {
    const screen = setup[2]?.trim();
    return {
      headline: `❌ claude 没启动起来: 停在${SETUP_PAGES[setup[1]!] ?? '首次设置页'}`,
      ...(screen ? { detail: screen, collapsed: true } : {}),
      hint: '这一页要人来答, bot 不替你选。在这台电脑的终端里用同样的命令和环境跑一次 claude, 走完登录和首次设置, 再点「重试」',
    };
  }
  const exited = /^child exited with code (-?\d+)(?:\n([\s\S]*))?$/.exec(message);
  if (exited) {
    const output = exited[2]?.trim();
    return {
      headline: `❌ agent 进程异常退出 (退出码 ${exited[1]})`,
      ...(output ? { detail: output, collapsed: true } : {}),
      hint: `${RETRY_HINT}; 反复出现就发 /logs 看日志`,
    };
  }
  const spawnFailed = /^spawn failed: ([\s\S]*)$/.exec(message);
  if (spawnFailed) {
    return {
      headline: '❌ agent 命令没能启动',
      detail: spawnFailed[1]!.trim(),
      hint: '检查配置里的 claude / codex 命令在 PATH 上, 可以在终端跑 wb-bot doctor',
    };
  }
  // claude's own one-line API errors; anything long is output that happens to mention one.
  const code = message.length <= 400 ? apiErrorCode(message) : 'crashed';
  if (code === 'rate_limit') {
    return { headline: '⏳ 额度用完了, 这一轮没有跑完', detail: message, hint: '等额度恢复 (上面写了恢复时间的话) 再点「重试」; 用 /model 换一个模型也可以' };
  }
  if (code === 'auth') {
    return { headline: '❌ claude 没有登录, 或者凭证失效了', detail: message, hint: '在这台电脑的终端里跑 claude, 用 /login 重新登录, 再点「重试」' };
  }
  if (code === 'context_length') {
    return { headline: '❌ 上下文太长, claude 接不下去了', detail: message, hint: '发 /compact 压缩上下文后重发, 或点「新会话」' };
  }
  return { headline: '❌ 出错了', detail: message, hint: RETRY_HINT };
}

/**
 * Plain-language view of `state.errorMessage`, or null when there is nothing to add: system
 * cards explain themselves in their text, and a stop the user asked for is already in the header.
 * The hint only shows while the follow-up buttons it refers to are on the card.
 */
export function describeRunError(state: StreamState): RunErrorView | null {
  const message = state.errorMessage?.trim();
  if (!message || state.agentId === 'system') return null;
  if (state.stopState === 'stopped' && message === stopMessage('user')) return null;
  const view = describeMessage(message);
  if (state.stopState !== 'running' && view.hint) {
    const { hint: _hint, ...rest } = view;
    return rest;
  }
  return view;
}
