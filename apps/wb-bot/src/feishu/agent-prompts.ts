import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { siblingEntry } from '../boot/entry-path.js';

/**
 * 飞书 mention 占位符正则: `@_user_<n>` 单个用户 mention, `@_all` 全员 mention.
 * 当用户在群里 `@bot` 时, 飞书 message content 会用这种占位符表示 mention.
 *
 * 实测形态 (主设计师 lark log 2026-06-03):
 *   raw content: {"text":"@_user_1"}       # 只 @bot 没附文字
 *   raw content: {"text":"@_user_1 hello"} # @bot + 文字
 */
const LARK_MENTION_PLACEHOLDER_RE = /@_user_\d+|@_all/g;

/**
 * Strip 所有飞书 mention 占位符. 仅做 placeholder replace, **不 trim 不 collapse 空白**:
 * - 不 trim: 保留 trailing whitespace 让 caller 内部 regex (例如 `AGENT_PREFIX` 的
 *   `\s+(.+)$`) 仍能解析 user 的 trailing-whitespace + empty prompt body 这种边界
 * - 不 collapse: prompt body 内的多空白让 caller 决定怎么处理
 *
 * 用途:
 * - 用户只 `@bot` 不附文字: helper 返回 '', caller 用 `.trim() === ''` 判 empty
 * - 用户 `@bot + 文字`: helper 返回 ' 文字...' (含 leading space), caller 内的
 *   `.trimStart()` 已经处理
 *
 * 背景: 不 strip placeholder 直接把 `@_user_1` 当 prompt 传 claude code, claude 会
 * 把 `@<id>` 解释成 file ref / sigil, 在 --print 模式报 "Input must be provided
 * either through stdin or as a prompt argument".
 *
 * 测试见 `tests/wb-bot/lark-mention-strip.test.ts`.
 */
export function stripLarkMentionPlaceholders(text: string): string {
  return text.replace(LARK_MENTION_PLACEHOLDER_RE, '');
}

/**
 * Tells an owner's claude how to post to the conversation mid-run (agent-send/outbox.ts) and how
 * to add scheduled tasks to it (agent-cron/requests.ts).
 */
export function agentSendNote(command = wbBotCommand()): string {
  return [
    '你在一个飞书对话里运行, 最终回复会显示在对话的运行卡片上.',
    `任务进行中需要另外给用户发进度、截图或文件时, 运行 \`${command} send "文字"\` 或 \`${command} send --file <路径>\` (可写多个 --file).`,
    '只在用户确实需要中途看到东西时用, 不要用它重复最终回复.',
    `用户要你定时或过一阵再做某事时, 用 \`${command} cron add '<5 段 cron>' '到点要做的事'\` 或 \`${command} cron once <10m|2h|HH:MM> '到点要做的事'\` 建定时任务, 结果发回这个对话;`
      + ` 可加 --if '<命令>', 到点先跑它, 退出码 0 才做. \`${command} cron list\` 查看, \`${command} cron remove <编号>\` 删除.`,
  ].join('\n');
}

/** `wb-bot` when it is on PATH, otherwise this install's entry run with this node. */
function wbBotCommand(): string {
  const onPath = (process.env['PATH'] ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, 'wb-bot')));
  if (onPath) return 'wb-bot';
  return `"${process.execPath}" "${siblingEntry(import.meta.url, '../main')}"`;
}

/** What a /btw run is given: the question, answered from the conversation so far without changing anything. */
export function sideQuestionPrompt(text: string): string {
  const question = text.replace(/^\/btw\s*/, '');
  return `[顺便问一句: 只根据已有上下文和只读查看回答, 不要修改任何文件, 不要请求退出 plan 模式, 直接给出答案.]\n${question}`;
}

/** The turn /new --carry runs in the old session; its answer seeds the new one. */
export const CARRY_SUMMARY_PROMPT = [
  '我们要换一个新会话接着做, 新会话只能看到你现在写的这份交接摘要. 请把这个会话压缩成摘要, 分三部分, 用列表, 总共不超过 1500 字:',
  '1. 我提过的需求、约定和偏好',
  '2. 你做过的操作和改动 (文件路径、命令、提交、MR)',
  '3. 没做完的事和下一步',
  '只输出摘要本身, 不要再做别的操作.',
].join('\n');

const CARRY_SUMMARY_MAX_CHARS = 8_000;

/** The first turn of the new session: hands it the summary. */
export function carrySeedPrompt(summary: string): string {
  const text = summary.trim().slice(0, CARRY_SUMMARY_MAX_CHARS);
  return `这是上一个会话结束前写的交接摘要, 作为这个新会话的背景. 后面处理请求时参考它, 不用复述. 这一轮只回复「已记住」.\n\n${text}`;
}
