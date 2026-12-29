import type { ApiMessageItem } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter, AgentRun } from '../../../../packages/core/src/index.js';
import type { TaskIndex } from '../binding/task-index.js';
import type { CardPipeline } from './card-pipeline.js';
import type { EventsFileReader } from './events-file-reader.js';
import type { ResourceDownloadType } from './media-cache.js';
import type { InboundResource } from './message-parser.js';
import type { StreamState } from './stream-state.js';
import type { HistoryMessage } from './topic-history.js';

export type WbRunnerConfig = {
  dataDir: string;
  wbRunnerMainPath: string;
  botId?: string;
};

export type WsClientStatusSnapshot = {
  lastEventAt: number | null;
  /** SDK getConnectionStatus().state; 缺省时 /health 退回只看最近事件时间. */
  state?: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
  lastReconnectAt?: number | null;
  forcedReconnects?: number;
};

export type ControlPlaneConfig = {
  botId: string;
  dataDir: string;
  taskIndex: TaskIndex;
  logFilePath: string;
  wsClientStatus: () => WsClientStatusSnapshot;
};

export type ActiveSessionSnapshot = {
  scopeKey: string;
  agentId: string;
  runId: string | undefined;
  sessionShortId?: string;
  startedAt: number;
  stopState: string;
  terminalState: string;
  replyMessageId: string;
};

export type MessageEvent = {
  eventId: string;
  userOpenId: string;
  threadId: string;
  messageId: string;
  text: string;
  chatId?: string;
  rootId?: string;
  /** 飞书 thread_id (消息在话题里时有), 与 scope 用的 threadId 不同; /quote 据此拉话题消息. */
  larkThreadId?: string;
  /** 飞书 chat_type (p2p / group / topic); 群级命令据此判断. */
  chatType?: string;
  /** 消息里的图片 / 文件 / 音视频 (message-parser.ts 解析), 进 agent 前下载到本地. */
  resources?: InboundResource[];
  /** 引用回复的父消息 id; 进 agent 前取父消息正文作为引用上下文. */
  parentId?: string;
  /** buildAgentInput 之后的本地附件路径 (images 给 codex `--image`, 二者都已写进 text). */
  images?: string[];
  attachments?: string[];
  /** 组装输入时的告警 (附件下载失败 / 引用读取失败), 展示在运行卡上. */
  notices?: string[];
  /** 合并进本条的其他消息 id (连发合并 / 排队合并), 用于撤 Typing 回执. */
  mergedMessageIds?: string[];
};

export type CardActionEvent = {
  eventId: string;
  userOpenId: string;
  threadId: string;
  messageId: string;
  action: string;
  shortId?: string;
  requestId?: string;
  revision?: number;
  chatId?: string;
  /** send_artifact 按钮的产物序号; 提问卡选项按钮的选项序号. */
  artifactIndex?: number;
  /** 表单提交 (提问卡) 时各输入组件的值, 键是组件 name. */
  formValue?: Record<string, unknown>;
};

export type FeishuClient = {
  replyCard(messageId: string, card: Record<string, unknown>): Promise<string>;
  updateCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  replyText(messageId: string, text: string): Promise<string>;
  replyCardInThread?(messageId: string, card: Record<string, unknown>): Promise<void>;
  sendCard?(chatId: string, card: Record<string, unknown>): Promise<void>;
  /** M13-C: owner DM 通道 (`im.v1.message.create` w/ receive_id_type='open_id')。缺省时不存在 */
  sendDm?(openId: string, text: string): Promise<void>;
  /** 下载用户消息里的资源 (`im.v1.messageResource.get`)。缺省时附件只提示不下载 */
  downloadResource?(messageId: string, fileKey: string, type: ResourceDownloadType): Promise<Buffer>;
  /** 拉取单条消息 (`im.v1.message.get`), 用于引用回复与合并转发展开 */
  fetchMessage?(messageId: string): Promise<ApiMessageItem[]>;
  /** 消息表情回执 (`im.v1.messageReaction.*`); 返回 reaction_id 供撤回 */
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  /** 该消息是 CardKit 流式卡时为 true, 运行卡刷新间隔随之缩短 */
  isStreamingCard?(messageId: string): boolean;
  /** 上传本地文件 / 图片并回复到该消息下 (产物回传按钮) */
  sendLocalFile?(replyToMessageId: string, path: string): Promise<void>;
  /** 往会话里发一条文字消息, 返回 message_id; 群里的回复挂进它的话题. 定时任务用. */
  postMessage?(chatId: string, text: string, chatType: string | null): Promise<string>;
  /** 话题 (给了 threadId) 或会话最近的至多 limit 条消息, 新的在前 (`im.v1.message.list`). /quote 用. */
  listThreadMessages?(container: { threadId?: string; chatId?: string }, limit: number): Promise<HistoryMessage[]>;
};

export type RunCardOrigin = { sourceMessageId: string; userOpenId: string; threadId: string; agentId: string; cwd: string };

export type ActiveSession = {
  scopeKey: string;
  threadId: string;
  homeGroupId: string | null;
  sourceMessageId: string;
  replyMessageId: string;
  run: AgentRun | null;
  runId?: string;
  pipeline: CardPipeline;
  state: StreamState;
  extraMessageIds: string[];
  eventsReader?: EventsFileReader;
  startedAt: number;
  agentId: string;
  sessionId?: string;
  /** The thread already got the one reminder that this run has gone quiet. */
  quietReminded?: boolean;
  /** What claude waited on in its terminal at the last sweep, with no card for it. */
  waitSeen?: string;
  /** The thread already got the one reminder that claude waits in its terminal. */
  waitReminded?: boolean;
  /** The Feishu chat and directory of the run; unknown for a run picked up after a restart. */
  chatId?: string;
  chatType?: string;
  cwd?: string;
};

export type FollowUp = {
  event: MessageEvent;
  agent: AgentAdapter;
  cwd: string;
  isAgentOverride: boolean;
  noticeMessageId?: string;
  /** Row in the follow_up table that keeps it across restarts. */
  rowId?: number;
  /** Its notice already says it waits for the restart. */
  heldNotice?: boolean;
  /** Its notice already says it waits for another conversation's run in the same repo. */
  cwdNotice?: boolean;
  /** The sender chose not to wait for that run. */
  ignoreCwdLock?: boolean;
};

/** The repo or directory a run may write in; writes is false for plan mode, or with the lock off. */
export type RunLock = { lockKey: string; writes: boolean };

export type SavedFollowUp = { event: MessageEvent; agentId: string; cwd: string; isAgentOverride: boolean; noticeMessageId?: string };

export type PendingCaptainRun = {
  event: MessageEvent;
  agent: AgentAdapter;
  cwd: string;
  scopeKey: string;
  skipBindingUpdate: boolean;
  runId: string;
};

export type CommandReceived = {
  source: 'im' | 'calendar' | 'periodic';
  requestId: string;
  sessionId: string;
  runId: string;
  revision: number;
  text: string;
  userOpenId: string;
  threadId: string;
  messageId: string;
  scheduledAt?: string;
};

export type CaptainEndReason = 'succeeded' | 'failed' | 'cancelled' | 'preempted';
