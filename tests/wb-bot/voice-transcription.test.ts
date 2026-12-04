import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asrConfigFromEnv, transcribeAudio, type AsrConfig, type AsrFetch } from '../../apps/wb-bot/src/feishu/asr.js';
import { buildAgentInput } from '../../apps/wb-bot/src/feishu/inbound-context.js';
import { MediaCache } from '../../apps/wb-bot/src/feishu/media-cache.js';
import { EventHandler } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { DefaultAgentRegistry } from '../../packages/core/src/agent/registry.js';
import type { AgentAdapter, AgentRun, RunRequest } from '../../packages/core/src/index.js';

const OGG = Buffer.from('OggS fake voice');
const KEY = 'sk-secret-123';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wb-asr-')); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const config = (extra: Partial<AsrConfig> = {}): AsrConfig => ({ baseUrl: 'https://asr.test/v1', apiKey: KEY, model: 'whisper-1', timeoutMs: 1000, ...extra });

function audioFile(): string {
  const path = join(dir, 'voice.opus');
  writeFileSync(path, OGG);
  return path;
}

describe('asrConfigFromEnv', () => {
  it('is off without WB_ASR_BASE_URL and fills defaults when on', () => {
    expect(asrConfigFromEnv({})).toBeNull();
    expect(asrConfigFromEnv({ WB_ASR_BASE_URL: '  ', WB_ASR_API_KEY: KEY })).toBeNull();
    expect(asrConfigFromEnv({ WB_ASR_BASE_URL: 'https://api.openai.com/v1/' })).toEqual({
      baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', timeoutMs: 60_000,
    });
    expect(asrConfigFromEnv({ WB_ASR_BASE_URL: 'http://x', WB_ASR_API_KEY: KEY, WB_ASR_MODEL: 'sensevoice', WB_ASR_LANGUAGE: 'zh' }))
      .toMatchObject({ apiKey: KEY, model: 'sensevoice', language: 'zh' });
  });
});

describe('transcribeAudio', () => {
  it('posts the file as multipart form data and returns the text', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: AsrFetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ text: ' 明天下午三点开会 ' }), { status: 200 });
    };
    await expect(transcribeAudio(audioFile(), config({ language: 'zh' }), fetchImpl)).resolves.toBe('明天下午三点开会');
    expect(calls[0]!.url).toBe('https://asr.test/v1/audio/transcriptions');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toEqual({ Authorization: `Bearer ${KEY}` });
    const form = calls[0]!.init.body as FormData;
    const file = form.get('file') as File;
    expect(file.name).toBe('voice.ogg');
    expect(file.type).toBe('audio/ogg');
    expect(Buffer.from(await file.arrayBuffer())).toEqual(OGG);
    expect([form.get('model'), form.get('language'), form.get('response_format')]).toEqual(['whisper-1', 'zh', 'json']);
  });

  it('sends no Authorization header and no language when they are not set', async () => {
    let init: RequestInit | undefined;
    await transcribeAudio(audioFile(), config({ apiKey: undefined }), async (_url, i) => {
      init = i;
      return new Response('{"text":"hi"}');
    });
    expect(init!.headers).toEqual({});
    expect((init!.body as FormData).has('language')).toBe(false);
  });

  it('reports HTTP errors without the key, timeouts and empty results', async () => {
    await expect(transcribeAudio(audioFile(), config(), async () => new Response(`bad key ${KEY}`, { status: 401 })))
      .rejects.toThrow('HTTP 401: bad key ***');
    await expect(transcribeAudio(audioFile(), config({ timeoutMs: 10 }), (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    }))).rejects.toThrow('超时');
    await expect(transcribeAudio(audioFile(), config(), async () => new Response('{"text":"  "}'))).rejects.toThrow('转写结果为空');
    await expect(transcribeAudio(audioFile(), config(), async () => { throw new Error(`connect refused ${KEY}`); }))
      .rejects.toThrow('请求失败: connect refused ***');
  });
});

describe('buildAgentInput with voice messages', () => {
  const event = { messageId: 'om_1', text: '<audio key="file_v1" duration="3s"/>', resources: [{ type: 'audio' as const, fileKey: 'file_v1' }] };
  const media = () => new MediaCache({ rootDir: dir, download: async () => OGG });

  it('puts the transcript after the audio path', async () => {
    const transcribe = vi.fn(async () => '帮我看下日志');
    const input = await buildAgentInput(event, { botOpenId: '', media: media(), transcribe });
    const path = input.attachments[0]!;
    expect(path).toMatch(/\.opus$/);
    expect(transcribe).toHaveBeenCalledWith(path);
    expect(input.text).toBe(`<audio path="${path}" duration="3s"/>\n[语音转写] 帮我看下日志`);
    expect(input.notices).toEqual([]);
  });

  it('keeps the audio and notes the failure when transcription fails', async () => {
    const input = await buildAgentInput(event, { botOpenId: '', media: media(), transcribe: async () => { throw new Error('HTTP 500'); } });
    expect(input.text).toBe(`<audio path="${input.attachments[0]}" duration="3s"/>\n[语音转写失败: HTTP 500]`);
    expect(input.notices).toEqual(['语音转写失败: HTTP 500']);
  });

  it('leaves the audio alone without a transcriber', async () => {
    const input = await buildAgentInput(event, { botOpenId: '', media: media() });
    expect(input.text).toBe(`<audio path="${input.attachments[0]}" duration="3s"/>`);
  });
});

describe('EventHandler voice transcription', () => {
  async function sendVoice(): Promise<RunRequest[]> {
    vi.stubEnv('WB_DATA_DIR', dir);
    const store = new BindingStore(join(dir, 'wb-bot.db'));
    const requests: RunRequest[] = [];
    const agent: AgentAdapter = {
      id: 'codex',
      displayName: 'Codex',
      async isAvailable() { return true; },
      async getCapabilities() { return {} as never; },
      run(req: RunRequest): AgentRun {
        requests.push(req);
        return {
          events: { async *[Symbol.asyncIterator]() { yield { type: 'done' as const }; } },
          async stop() {},
          async waitForExit() { return true; },
        };
      },
    };
    const handler = new EventHandler(new DefaultAgentRegistry([{ agent, command: 'codex' }]), store, {
      async replyCard() { return 'reply-1'; },
      async updateCard() {},
      async replyText() { return 'text-1'; },
      async downloadResource() { return OGG; },
    }, dir);
    try {
      await handler.handleMessage({
        eventId: 'e1', userOpenId: 'u1', threadId: 't1', messageId: 'om_1',
        text: '<audio key="file_v1" duration="2s"/>', resources: [{ type: 'audio', fileKey: 'file_v1' }],
      });
    } finally {
      handler.dispose();
      store.close();
    }
    return requests;
  }

  it('runs the agent with the transcript when WB_ASR_BASE_URL is set', async () => {
    vi.stubEnv('WB_ASR_BASE_URL', 'https://asr.test/v1');
    const fetchMock = vi.fn(async () => new Response('{"text":"部署一下"}'));
    vi.stubGlobal('fetch', fetchMock);
    const requests = await sendVoice();
    expect(fetchMock).toHaveBeenCalledWith('https://asr.test/v1/audio/transcriptions', expect.objectContaining({ method: 'POST' }));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('.opus" duration="2s"/>\n[语音转写] 部署一下');
  });

  it('still runs, with a note, when transcription fails', async () => {
    vi.stubEnv('WB_ASR_BASE_URL', 'https://asr.test/v1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream down', { status: 503 })));
    const requests = await sendVoice();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('[语音转写失败: HTTP 503: upstream down]');
  });

  it('does not call any endpoint when WB_ASR_BASE_URL is unset', async () => {
    vi.stubEnv('WB_ASR_BASE_URL', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const requests = await sendVoice();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requests[0]!.prompt).not.toContain('语音转写');
  });
});
