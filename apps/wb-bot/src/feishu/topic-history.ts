import type { ApiMessageItem } from '@larksuiteoapi/node-sdk';
import { parseApiMessageItem, type ParseInboundOptions } from './message-parser.js';

/**
 * `/quote [N] [要求]` 与 `/summary [要求]`: 把话题 (不在话题里时是整个会话) 最近的消息
 * 拼成一段文字, 放在本轮 prompt 前面交给 agent. 消息由 `im.v1.message.list` 拉取,
 * 正文和收到的消息走同一个解析 (message-parser.ts).
 */

export const QUOTE_DEFAULT_COUNT = 20;
export const QUOTE_MAX_COUNT = 50;
/** One long message (a run card, a pasted log) should not crowd out the rest. */
const MESSAGE_MAX_CHARS = 2000;

const QUOTE_DEFAULT_INSTRUCTION = '请基于以上内容回答/继续.';
const SUMMARY_INSTRUCTION = '总结以上讨论: 结论, 分歧, 待办.';

export type HistoryMessage = {
  messageId: string;
  sender: string;
  text: string;
  /** Milliseconds since the epoch. */
  createTime?: number;
};

export type TopicQuoteRequest = { count: number; instruction: string };

/** `/quote`, `/quote 30`, `/quote 30 要求`, `/quote 要求`, `/summary [要求]`; null for anything else. */
export function parseTopicQuote(text: string): TopicQuoteRequest | null {
  const summary = text.match(/^\/summary(?:\s+([\s\S]*))?$/);
  if (summary) {
    const extra = summary[1]?.trim();
    return { count: QUOTE_MAX_COUNT, instruction: extra ? `${SUMMARY_INSTRUCTION}\n${extra}` : SUMMARY_INSTRUCTION };
  }
  const quote = text.match(/^\/quote(?:\s+(\d+))?(?:\s+([\s\S]*))?$/);
  if (!quote) return null;
  const count = quote[1] ? Math.min(Math.max(Number(quote[1]), 1), QUOTE_MAX_COUNT) : QUOTE_DEFAULT_COUNT;
  return { count, instruction: quote[2]?.trim() || QUOTE_DEFAULT_INSTRUCTION };
}

function formatTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `[${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}] `;
}

function clip(text: string): string {
  return text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS)}…(已截断)` : text;
}

/** Messages oldest first; continuation lines are indented so each message stays one block. */
export function renderTopicQuote(messages: HistoryMessage[], instruction: string, inTopic: boolean): string {
  const lines = messages.map((message) => `${formatTime(message.createTime)}${message.sender}: ${clip(message.text).split('\n').join('\n  ')}`);
  return `以下是这个${inTopic ? '话题' : '会话'}最近 ${messages.length} 条消息:\n${lines.join('\n')}\n\n${instruction}`;
}

/** An item of `im.v1.message.list`. */
export type ListedMessage = ApiMessageItem & {
  deleted?: boolean;
  sender?: { id?: string; id_type?: string; sender_type?: string };
};

export type HistoryParseOptions = ParseInboundOptions & {
  /** This bot's app_id: its own messages are labelled with botName. */
  botAppId?: string;
};

/** Items as listed (newest first) to history messages in the same order; deleted, system and empty messages are left out. */
export async function historyFromListedMessages(items: ListedMessage[], opts: HistoryParseOptions): Promise<HistoryMessage[]> {
  const kept = items.filter((item) => item.message_id && !item.deleted && item.msg_type !== 'system');
  const userIds = kept.flatMap((item) => (item.sender?.sender_type === 'user' && item.sender.id ? [item.sender.id] : []));
  if (opts.userNames && userIds.length > 0) await opts.userNames.batchResolveNames(userIds);
  const messages: HistoryMessage[] = [];
  for (const item of kept) {
    const parsed = await parseApiMessageItem(item, opts);
    const text = parsed.text.trim();
    if (!text) continue;
    const createTime = Number(item.create_time);
    messages.push({
      messageId: item.message_id!,
      sender: senderLabel(item.sender, opts),
      text,
      ...(Number.isFinite(createTime) && createTime > 0 ? { createTime } : {}),
    });
  }
  return messages;
}

function senderLabel(sender: ListedMessage['sender'], opts: HistoryParseOptions): string {
  if (!sender?.id) return '?';
  if (sender.sender_type === 'app') return sender.id === opts.botAppId && opts.botName ? opts.botName : '机器人';
  return opts.userNames?.resolveUserName(sender.id) ?? sender.id;
}
