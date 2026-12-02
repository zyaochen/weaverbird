import type { AlertPayload } from './contracts.js';

export function renderAtUser(openId: string): string {
  if (!openId.startsWith('ou_')) return openId;
  return `<at id="${openId}"></at>`;
}

/** "8 分 54 秒", "45 秒", "1 小时 3 分". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes > 0) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}

function exitDetail(payload: AlertPayload): string {
  const parts = [
    payload.exit_code !== null ? `退出码 ${payload.exit_code}` : null,
    payload.signal !== null ? `信号 ${payload.signal}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

const REASON_VIEW: Record<AlertPayload['reason'], { title: string; template: string; text: (payload: AlertPayload) => string; hint: string }> = {
  exit_nonzero: {
    title: '⚠️ 任务异常结束',
    template: 'red',
    text: (payload) => `你的任务异常结束了${exitDetail(payload)}`,
    hint: '运行卡上有详细错误; 点运行卡上的「重试」重新跑, 反复出现就发 /logs 看日志',
  },
  silent_timeout: {
    title: '⏳ 任务很久没有输出',
    template: 'orange',
    text: (payload) => `你的任务已经运行 ${formatDuration(payload.elapsed_s)}, 最近一直没有输出, 可能卡住了`,
    hint: '可以再等等, 或在运行卡上点「停止」后重试',
  },
};

export function renderAlertCard(payload: AlertPayload, operatorOpenId: string): Record<string, unknown> {
  const view = REASON_VIEW[payload.reason];
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: view.title },
      subtitle: { tag: 'plain_text', content: `#${payload.run_id.slice(0, 8)} · 运行了 ${formatDuration(payload.elapsed_s)}` },
      template: view.template,
    },
    body: {
      elements: [
        { tag: 'markdown', content: `${renderAtUser(operatorOpenId)} ${view.text(payload)}` },
        { tag: 'markdown', content: `💡 ${view.hint}`, text_size: 'notation' },
      ],
    },
  };
}
