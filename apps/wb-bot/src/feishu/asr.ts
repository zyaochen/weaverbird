import { readFile } from 'node:fs/promises';

/**
 * 语音消息转文字, 走 OpenAI 兼容的 `POST {base}/audio/transcriptions`.
 * 默认关闭: 只有设了 `WB_ASR_BASE_URL` 才转写; key / 模型 / 语种见 asrConfigFromEnv.
 */

export type AsrConfig = {
  baseUrl: string;
  apiKey?: string;
  model: string;
  language?: string;
  timeoutMs: number;
};

export type AsrFetch = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_MODEL = 'whisper-1';
const DEFAULT_TIMEOUT_MS = 60_000;
const ERROR_BODY_CHARS = 200;

export function asrConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AsrConfig | null {
  const baseUrl = env['WB_ASR_BASE_URL']?.trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  const apiKey = env['WB_ASR_API_KEY']?.trim();
  const language = env['WB_ASR_LANGUAGE']?.trim();
  return {
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    model: env['WB_ASR_MODEL']?.trim() || DEFAULT_MODEL,
    ...(language ? { language } : {}),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Feishu voice messages are Opus in an Ogg container (cached as `.opus`). The upload is named
 * `.ogg`: OpenAI picks the decoder from the file name and rejects `.opus`.
 */
export async function transcribeAudio(path: string, config: AsrConfig, fetchImpl: AsrFetch = fetch): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([await readFile(path)], { type: 'audio/ogg' }), 'voice.ogg');
  form.append('model', config.model);
  if (config.language) form.append('language', config.language);
  form.append('response_format', 'json');
  let response: Response;
  let body: string;
  try {
    response = await fetchImpl(`${config.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      body: form,
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    body = await response.text();
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`超时 (${Math.round(config.timeoutMs / 1000)}s)`);
    throw new Error(`请求失败: ${redact(error instanceof Error ? error.message : String(error), config.apiKey)}`);
  }
  if (!response.ok) {
    const detail = redact(body.trim().slice(0, ERROR_BODY_CHARS), config.apiKey);
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  let text: unknown;
  try {
    text = (JSON.parse(body) as { text?: unknown }).text;
  } catch {
    throw new Error('返回的不是 JSON');
  }
  if (typeof text !== 'string' || !text.trim()) throw new Error('转写结果为空');
  return text.trim();
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('***') : text;
}
