import type { StreamState, ToolEntry } from './stream-state.js';
import { getAgentDisplay, getAgentIcon } from '../agent-display.js';
import { describeRunError } from './error-text.js';
import { splitMarkdown, toFeishuMarkdown } from './markdown-style.js';

/**
 * 运行卡两种形态:
 *
 * - 进行中 (live): 结构固定、带 element_id 槽位 + `config.streaming_mode`. 传输层
 *   (card-transport.ts) 发现结构没变就只把槽位文本推给 `cardElement.content`,
 *   正文得到飞书原生打字机效果; 所以 live 卡里会变的内容 (耗时、阶段、工具) 都只能放在槽位里,
 *   header 与按钮在进行中保持不变.
 * - 结束 / 停止中 / 系统卡 (static): 完整重排, 思考与工具收进折叠面板, 页脚带用量.
 */

export const CARD_ELEMENT_IDS = {
  process: 'wb_process',
  main: 'wb_main',
  status: 'wb_status',
} as const;

export const STREAMING_CONFIG = {
  print_frequency_ms: { default: 30, android: 25, ios: 40, pc: 50 },
  print_step: { default: 2, android: 3, ios: 4, pc: 5 },
  print_strategy: 'fast',
};

/** 单个 markdown 组件的安全长度; 超出部分由续卡接着发. */
export const MAIN_TEXT_MAX = 12000;
const THINKING_LIVE_TAIL = 300;
const THINKING_FINAL_MAX = 1500;
const LIVE_TOOL_LINES = 3;
const TOOL_SUMMARY_MAX = 80;
const CARD_SIZE_LIMIT = 28 * 1024;

function formatElapsed(startedAt: number): string {
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const mins = Math.floor(elapsed / 60);
  const secs = elapsed % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function shortCwd(cwd: string | undefined): string {
  if (!cwd) return '-';
  const home = process.env['HOME'] ?? '';
  if (home && cwd.startsWith(home)) return `~${cwd.slice(home.length)}`;
  return cwd;
}

function statusBadge(state: StreamState): { label: string; template: string } {
  if (state.stopState === 'stopped') return { label: '⏹ 已停止', template: 'grey' };
  if (state.stopState === 'stopping') return { label: '🟡 停止中', template: 'grey' };
  if (state.terminalState === 'error') return { label: '🔴 出错', template: 'red' };
  if (state.terminalState === 'done') return { label: '✅ 完成', template: 'green' };
  return { label: '🟢 运行中', template: 'blue' };
}

/** The agent's name, after its emoji unless the header shows its logo. */
function agentLine(state: StreamState): string {
  if (getAgentIcon(state.agentId)) return state.agentDisplayName;
  return `${getAgentDisplay(state.agentId).emoji} ${state.agentDisplayName}`;
}

function agentHeader(state: StreamState, title: string): Record<string, unknown> {
  const imgKey = getAgentIcon(state.agentId);
  return {
    title: { tag: 'plain_text', content: title },
    ...(imgKey ? { icon: { tag: 'custom_icon', img_key: imgKey } } : {}),
  };
}

/** Agent name as the title; status, session, elapsed time and cwd as the subtitle. */
function buildHeader(state: StreamState, withElapsed: boolean): Record<string, unknown> {
  const badge = statusBadge(state);
  // System cards (command replies, notices) have no run: only flag the ones that report a problem.
  if (state.agentId === 'system') {
    const title = { tag: 'plain_text', content: agentLine(state) };
    if (state.terminalState === 'done' && state.stopState === 'running') return { title };
    return { title, subtitle: { tag: 'plain_text', content: badge.label }, template: badge.template };
  }
  const sessionLine = state.sessionShortId ? ` · #${state.sessionShortId}` : '';
  const elapsed = withElapsed ? ` · ${formatElapsed(state.startedAt)}` : '';
  return {
    ...agentHeader(state, agentLine(state)),
    subtitle: { tag: 'plain_text', content: `${badge.label}${sessionLine}${elapsed} · ${shortCwd(state.cwd)}` },
    template: badge.template,
  };
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…`;
}

function tail(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `…${text.slice(text.length - maxChars)}`;
}

function showThinking(): boolean {
  return process.env['WB_CARD_SHOW_THINKING'] !== '0';
}

/** 进行中的 agent 卡走流式形态; 系统提示卡 / 停止中 / 已结束都走完整卡. */
export function isLiveState(state: StreamState): boolean {
  return state.agentId !== 'system' && state.terminalState === 'running' && state.stopState === 'running';
}

const INPUT_SUMMARY_KEYS = ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt'];

/** 工具参数的一句话摘要: 优先取常见的语义字段, 否则退回 JSON. */
export function toolSummary(tool: ToolEntry): string {
  const input = tool.input;
  let summary = '';
  if (typeof input === 'string') {
    summary = input;
  } else if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>;
    const key = INPUT_SUMMARY_KEYS.find((candidate) => typeof record[candidate] === 'string' && record[candidate] !== '');
    summary = key ? String(record[key]) : JSON.stringify(record);
  }
  summary = summary.replace(/\s+/g, ' ').trim();
  if (summary === '{}') return '';
  return summary.length > TOOL_SUMMARY_MAX ? `${summary.slice(0, TOOL_SUMMARY_MAX)}…` : summary;
}

function toolLine(tool: ToolEntry, finished: boolean): string {
  const icon = tool.isError ? '❌' : tool.output !== undefined || finished ? '✅' : '⏳';
  const summary = toolSummary(tool).replace(/`/g, "'");
  return `${icon} **${tool.name}**${summary ? ` \`${summary}\`` : ''}`;
}

function liveProcessText(state: StreamState): string {
  const lines: string[] = [];
  const thinking = state.thinking.trim();
  if (thinking && showThinking()) lines.push(`🧠 ${tail(thinking, THINKING_LIVE_TAIL).replace(/\s*\n+\s*/g, ' ')}`);
  if (state.tools.length > LIVE_TOOL_LINES) lines.push(`☕ 已调用 ${state.tools.length} 个工具, 最近 ${LIVE_TOOL_LINES} 个:`);
  for (const tool of state.tools.slice(-LIVE_TOOL_LINES)) lines.push(toolLine(tool, false));
  return lines.join('\n');
}

function livePhase(state: StreamState): string {
  const lastTool = state.tools.at(-1);
  if (state.tools.some((tool) => tool.name === 'AskUserQuestion' && tool.output === undefined && !tool.isError)) return '❓ 等你回答问题';
  if (lastTool && lastTool.output === undefined && !lastTool.isError) return '🧰 调用工具中';
  if (state.text.trim()) return '✍️ 输出中';
  return '🧠 思考中';
}

// claude's names for what it waits on (the `waitingFor` of its state file).
const WAITING_FOR: Record<string, string> = {
  'permission prompt': '权限确认',
  'dialog open': '选择框或面板',
  'input needed': '要你输入的一项',
  'worker request': '子任务的权限请求',
  'sandbox request': '沙箱权限请求',
};

function noticeLines(state: StreamState): string[] {
  const lines = (state.notices ?? []).map((notice) => `⚠️ ${notice}`);
  if (state.waitingFor && state.terminalState === 'running' && state.stopState === 'running') {
    lines.push(`⏸ claude 在终端里等一个答复: ${WAITING_FOR[state.waitingFor] ?? state.waitingFor}。这里没有它的卡片, 主人可以发 /keys 用按键答, 或到电脑上答; 不想等就点停止`);
  }
  if (state.quietMinutes && state.terminalState === 'running' && state.stopState === 'running') {
    lines.push(`⏳ 已 ${state.quietMinutes} 分钟没有新输出, 可能在跑耗时的命令; 不想等可以点停止`);
  }
  if (state.queuedCount && state.terminalState === 'running') {
    lines.push(`📥 已排队 ${state.queuedCount} 条, 本轮结束后自动接着处理`);
  }
  return lines;
}

function liveStatusText(state: StreamState): string {
  const lines = [`${livePhase(state)} · ${formatElapsed(state.startedAt)}`, ...noticeLines(state)];
  if (state.text.trim().length > MAIN_TEXT_MAX) lines.push('📄 输出较长, 结束后分卡发送全文');
  return lines.join('\n');
}

/** 结束卡正文按长度切块 (不切在代码块中间); 第一块留在运行卡里, 其余作为续卡发出. */
export function answerChunks(state: StreamState): string[] {
  const text = state.text.trim();
  if (!text) return [];
  if (state.agentId === 'system') return [toFeishuMarkdown(text)];
  return splitMarkdown(toFeishuMarkdown(text), MAIN_TEXT_MAX);
}

export function renderContinuationCard(state: StreamState, chunk: string, index: number, total: number): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: `续 ${index}/${total}` } },
    header: agentHeader(state, `${agentLine(state)} · 续 ${index}/${total}`),
    body: { elements: [{ tag: 'markdown', content: chunk }] },
  };
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function usageText(state: StreamState): string {
  const usage = state.usage;
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    parts.push(`tokens ${formatTokens(usage.inputTokens ?? 0)} in / ${formatTokens(usage.outputTokens ?? 0)} out`);
  }
  if (usage.costUsd !== undefined) parts.push(`$${usage.costUsd.toFixed(usage.costUsd < 1 ? 3 : 2)}`);
  if (usage.contextTokens !== undefined) {
    const share = usage.contextWindow ? ` (${Math.round((usage.contextTokens / usage.contextWindow) * 100)}%)` : '';
    parts.push(`上下文 ${formatTokens(usage.contextTokens)}${share}`);
  }
  return parts.join(' · ');
}

function stopButtonText(state: StreamState): string {
  if (state.stopState === 'stopped') return '已停止';
  if (state.stopState === 'stopping') return '停止中...';
  return '停止';
}

/** Buttons packed to the left at their natural width; weighted columns stretch them across the card. */
export function buttonRow(buttons: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'auto',
      elements: [button],
    })),
  };
}

export function callbackButton(
  label: string,
  action: string | Record<string, unknown>,
  type: 'default' | 'primary_filled' = 'default',
): Record<string, unknown> {
  const value = typeof action === 'string' ? { action } : action;
  return { tag: 'button', text: { tag: 'plain_text', content: label }, type, behaviors: [{ type: 'callback', value }] };
}

export function linkButton(label: string, url: string): Record<string, unknown> {
  return { tag: 'button', text: { tag: 'plain_text', content: label }, type: 'default', behaviors: [{ type: 'open_url', default_url: url }] };
}

/** 结束卡的后续操作; 回调里校验发起人, 见 EventHandler.handleRunFollowUpAction. */
export const RUN_FOLLOW_UP_ACTIONS = { retry: 'run_retry', continue: 'run_continue', reset: 'run_reset' } as const;
export const SEND_ARTIFACT_ACTION = 'send_artifact';
/** 排队提示卡上的按钮: 停掉正在跑的这轮, 排队的消息随即开始处理. */
export const FOLLOW_UP_INTERRUPT_ACTION = 'follow_up_interrupt';
/** 等同目录另一个任务的提示卡上的按钮: 不等了, 直接开始. */
export const CWD_WAIT_SKIP_ACTION = 'cwd_wait_skip';

function artifactElements(state: StreamState): Array<Record<string, unknown>> {
  const artifacts = state.artifacts ?? [];
  if (artifacts.length === 0) return [];
  // 一行一个文件: 文件名在左边可以折行, 右边是固定宽度的短按钮; 文件名写进按钮在手机上会被截成「发送 ...」.
  return [
    { tag: 'markdown', content: '📎 本轮产物', text_size: 'notation' },
    ...artifacts.map((artifact, index) => ({
      tag: 'column_set',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `\`${artifact.label}\`` }] },
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '发送' },
            type: 'default',
            size: 'small',
            behaviors: [{ type: 'callback', value: { action: SEND_ARTIFACT_ACTION, index } }],
          }],
        },
      ],
    })),
  ];
}

function buildActionElements(state: StreamState): Array<Record<string, unknown>> {
  if (state.terminalState !== 'running' && state.stopState === 'running') {
    if (state.agentId === 'system') return [];
    return [buttonRow([
      callbackButton('继续', RUN_FOLLOW_UP_ACTIONS.continue, 'primary_filled'),
      callbackButton('重试', RUN_FOLLOW_UP_ACTIONS.retry),
      callbackButton('新会话', RUN_FOLLOW_UP_ACTIONS.reset),
    ])];
  }
  if (state.stopState !== 'running') {
    return [{
      tag: 'markdown',
      content: `操作: ${stopButtonText(state)}`,
    }];
  }

  if (state.cwdWaitNotice) {
    return [buttonRow([callbackButton('不等了, 直接跑', CWD_WAIT_SKIP_ACTION)])];
  }
  if (state.followUpNotice) {
    return [buttonRow([
      callbackButton('停下当前, 先处理这条', FOLLOW_UP_INTERRUPT_ACTION, 'primary_filled'),
      callbackButton('全部停止', 'stop'),
    ])];
  }
  const buttons = [callbackButton(stopButtonText(state), 'stop', 'primary_filled')];
  if (state.adminCancelEnabled && state.sessionShortId) {
    buttons.push(callbackButton('叫停', { action: 'admin_cancel', shortId: state.sessionShortId }));
  }
  if (state.terminalUrl) buttons.push(linkButton('看终端', state.terminalUrl));

  return [buttonRow(buttons)];
}

export function collapsiblePanel(title: string, content: string, border: 'grey' | 'red' = 'grey'): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'markdown', content: title },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    border: { color: border, corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content, text_size: 'notation' }],
  };
}

/** 会话列表 / 通知里的预览文字. */
function summaryText(state: StreamState): string {
  if (isLiveState(state)) return `${state.agentDisplayName} 处理中…`;
  if (state.stopState === 'stopping') return '停止中…';
  if (state.stopState === 'stopped') return '已停止';
  if (state.terminalState === 'error') return (describeRunError(state)?.headline ?? '出错了').slice(0, 50);
  const firstLine = state.text.split('\n').find((line) => line.trim()) ?? '';
  return firstLine.replace(/[#*`>|]/g, '').trim().slice(0, 60) || '已完成';
}

function renderLiveCard(state: StreamState): Record<string, unknown> {
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      streaming_mode: true,
      streaming_config: STREAMING_CONFIG,
      summary: { content: summaryText(state) },
    },
    header: buildHeader(state, false),
    body: {
      elements: [
        { tag: 'markdown', element_id: CARD_ELEMENT_IDS.process, content: liveProcessText(state), text_size: 'notation' },
        { tag: 'markdown', element_id: CARD_ELEMENT_IDS.main, content: toFeishuMarkdown(truncate(state.text.trim(), MAIN_TEXT_MAX)) },
        { tag: 'markdown', element_id: CARD_ELEMENT_IDS.status, content: liveStatusText(state), text_size: 'notation' },
        ...buildActionElements(state),
      ],
    },
  };
}

function toolsPanel(state: StreamState): Record<string, unknown> {
  const finished = state.terminalState !== 'running' || state.stopState !== 'running';
  const failed = state.tools.filter((tool) => tool.isError).length;
  const title = `🧰 **${state.tools.length} 个工具调用**${failed > 0 ? ` · ${failed} 个失败` : ''}`;
  const body = state.tools.map((tool) => {
    const line = `- ${toolLine(tool, finished)}`;
    return tool.isError && tool.output ? `${line}\n  ${truncate(tool.output.replace(/\s*\n+\s*/g, ' '), 200)}` : line;
  }).join('\n');
  return collapsiblePanel(title, body, failed > 0 ? 'red' : 'grey');
}

function errorElements(state: StreamState, text: string): Array<Record<string, unknown>> {
  const view = describeRunError(state);
  if (!view) return [];
  // claude 遇到 API 错误时会把同一句错误也作为正文输出, 正文已经以它结尾就不再重复一遍.
  const detail = view.detail && !text.endsWith(view.detail) ? truncate(view.detail, 2000) : undefined;
  const elements: Array<Record<string, unknown>> = [{
    tag: 'markdown',
    content: detail && !view.collapsed ? `**${view.headline}**\n${detail}` : `**${view.headline}**`,
  }];
  if (detail && view.collapsed) elements.push(collapsiblePanel('📄 详细输出', detail, 'red'));
  if (view.hint) elements.push({ tag: 'markdown', content: `💡 ${view.hint}`, text_size: 'notation' });
  return elements;
}

function renderStaticCard(state: StreamState): Record<string, unknown> {
  const sections: Array<Record<string, unknown>> = [];
  const text = state.text.trim();
  const isAgentCard = state.agentId !== 'system';
  const notices = noticeLines(state);
  if (notices.length > 0) sections.push({ tag: 'markdown', content: notices.join('\n'), text_size: 'notation' });
  const thinking = state.thinking.trim();
  if (isAgentCard && thinking && showThinking()) {
    sections.push(collapsiblePanel('🧠 **思考过程**', truncate(thinking, THINKING_FINAL_MAX)));
  }
  // 被停止的 run 工具记录没有参考价值, 只留结论.
  if (isAgentCard && state.tools.length > 0 && state.stopState === 'running') sections.push(toolsPanel(state));
  const chunks = answerChunks(state);
  if (chunks.length > 0) sections.push({ tag: 'markdown', content: truncate(chunks[0]!, MAIN_TEXT_MAX) });
  if (chunks.length > 1) sections.push({ tag: 'markdown', content: `📄 输出较长, 共 ${chunks.length} 张卡, 后续见下方「续」卡`, text_size: 'notation' });
  sections.push(...errorElements(state, text));
  // Agent and cwd are already in the header; the footer is one small line.
  if (state.includeMeta) {
    const meta = [state.model, state.hasContext ? '接着上次的对话' : '新对话', usageText(state)].filter(Boolean);
    sections.push({ tag: 'markdown', content: meta.join(' · '), text_size: 'notation' });
  }
  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: summaryText(state) } },
    header: buildHeader(state, true),
    body: {
      elements: [...sections, ...artifactElements(state), ...buildActionElements(state)],
    },
  } satisfies Record<string, unknown>;
  if (JSON.stringify(card).length <= CARD_SIZE_LIMIT) return card;
  return {
    ...card,
    body: {
      elements: [
        { tag: 'markdown', content: toFeishuMarkdown(truncate(text || state.errorMessage || '结果过长，已降级显示。', 6000)) },
        { tag: 'markdown', content: '完整结果过长，当前卡片已降级显示。' },
        ...buildActionElements(state),
      ],
    },
  };
}

/** 走 im.message 接口 (非 CardKit 实体) 时去掉流式配置; 消息卡片不认 streaming_mode. */
export function withoutStreaming(card: Record<string, unknown>): Record<string, unknown> {
  const config = card['config'];
  if (!config || typeof config !== 'object' || !('streaming_mode' in config)) return card;
  const { streaming_mode: _mode, streaming_config: _config, ...rest } = config as Record<string, unknown>;
  return { ...card, config: rest };
}

export function renderCard(state: StreamState): Record<string, unknown> {
  return isLiveState(state) ? renderLiveCard(state) : renderStaticCard(state);
}
