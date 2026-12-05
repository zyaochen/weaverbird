import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { ansiToHtml, DEFAULT_BG, DEFAULT_FG } from './ansi-html.js';

/**
 * A read-only web view of the claudes the bot keeps running in tmux. Each link carries an HMAC
 * over the conversation key and an expiry, so it opens that one terminal until it expires.
 * The page gets the screen over server-sent events; nothing the page sends reaches the pane.
 */

export type TerminalSettings = { enabled: boolean; host: string; port: number; publicUrl: string | null };

/**
 * WB_TERMINAL=0 turns it off; WB_TERMINAL_HOST (default 127.0.0.1, `0.0.0.0` for the LAN),
 * WB_TERMINAL_PORT (default 7690), WB_TERMINAL_URL: the address links use, when the default
 * (this host's address and the port) is not how the browser reaches it.
 */
export function terminalSettings(env: NodeJS.ProcessEnv = process.env): TerminalSettings {
  const port = Number.parseInt(env['WB_TERMINAL_PORT'] ?? '', 10);
  const url = env['WB_TERMINAL_URL']?.trim().replace(/\/+$/, '');
  return {
    enabled: (env['WB_TERMINAL'] ?? '').trim() !== '0',
    host: env['WB_TERMINAL_HOST']?.trim() || '127.0.0.1',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 7690,
    publicUrl: url || null,
  };
}

/** What the server reads: the conversation's screen, or null when its claude is not running. */
export type ScreenSource = (key: string) => Promise<{ text: string; width: number; height: number } | null>;

const LINK_TTL_MS = 12 * 60 * 60 * 1000;
const POLL_MS = 400;
const KEEPALIVE_MS = 15_000;
const MAX_VIEWERS = 16;
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The HMAC secret, kept under the data dir so links survive a restart. */
export function loadTerminalSecret(path: string): Buffer {
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8').trim();
    if (raw.length >= 64) return Buffer.from(raw, 'hex');
  }
  mkdirSync(dirname(path), { recursive: true });
  const secret = randomBytes(32);
  writeFileSync(path, secret.toString('hex'), { mode: 0o600 });
  chmodSync(path, 0o600);
  return secret;
}

export function signTerminalLink(secret: Buffer, key: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`${key}.${expiresAt}`).digest('base64url');
}

export function verifyTerminalLink(secret: Buffer, key: string, expires: string | null, signature: string | null, now = Date.now()): boolean {
  if (!KEY_PATTERN.test(key) || !expires || !signature || !/^\d+$/.test(expires)) return false;
  const expiresAt = Number(expires);
  if (expiresAt <= now) return false;
  const expected = Buffer.from(signTerminalLink(secret, key, expiresAt));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function lanAddress(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

function page(nonce: string, key: string, streamPath: string): string {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>claude · ${key}</title>
<style nonce="${nonce}">
  body { margin: 0; background: ${DEFAULT_BG}; color: ${DEFAULT_FG}; font-family: -apple-system, sans-serif; }
  header { padding: 6px 12px; font-size: 12px; color: #9a9a9a; border-bottom: 1px solid #333; }
  pre { margin: 0; padding: 8px 12px; font: 13px/1.25 Menlo, Consolas, "DejaVu Sans Mono", monospace; white-space: pre; overflow-x: auto; }
</style>
</head>
<body>
<header id="status">只读 · 连接中…</header>
<pre id="screen"></pre>
<script nonce="${nonce}">
  const status = document.getElementById('status');
  const screen = document.getElementById('screen');
  const source = new EventSource(${JSON.stringify(streamPath)});
  source.addEventListener('screen', (event) => {
    const frame = JSON.parse(event.data);
    screen.innerHTML = frame.html;
    status.textContent = '只读 · ' + frame.width + '×' + frame.height + ' · ' + new Date().toLocaleTimeString();
  });
  source.addEventListener('gone', () => { status.textContent = '只读 · 这个对话的 claude 已经停了'; source.close(); });
  source.addEventListener('error', () => { if (source.readyState === EventSource.CLOSED) status.textContent = '只读 · 连接断开, 刷新重试'; });
</script>
</body>
</html>`;
}

export class TerminalServer {
  private server: Server | null = null;
  private viewers = 0;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly settings: TerminalSettings,
    private readonly secret: Buffer,
    private readonly screen: ScreenSource,
    private readonly log: { warn(data: object, message: string): void; info(data: object, message: string): void },
  ) {}

  /** Starts listening; false when the port could not be taken (the bot runs on without it). */
  async start(): Promise<boolean> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.log.warn({ error }, 'terminal request failed');
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', (error) => {
        this.log.warn({ error, host: this.settings.host, port: this.settings.port }, 'web terminal could not listen; links are off');
        resolve(false);
      });
      server.listen(this.settings.port, this.settings.host, () => resolve(true));
    });
    if (!listening) return false;
    this.server = server;
    this.log.info({ host: this.settings.host, port: this.settings.port }, 'web terminal listening');
    return true;
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** A link to the conversation's terminal, good for 12 hours; null when the server is not up. */
  link(key: string, now = Date.now()): string | null {
    if (!this.server) return null;
    const expiresAt = now + LINK_TTL_MS;
    const port = (this.server.address() as AddressInfo | null)?.port ?? this.settings.port;
    const base = this.settings.publicUrl ?? `http://${this.linkHost()}:${port}`;
    return `${base}/t/${key}?e=${expiresAt}&s=${signTerminalLink(this.secret, key, expiresAt)}`;
  }

  private linkHost(): string {
    const host = this.settings.host;
    if (host === '0.0.0.0' || host === '::') return lanAddress() ?? '127.0.0.1';
    return host.includes(':') ? `[${host}]` : host;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://terminal');
    const match = /^\/t\/([^/]+)(\/stream)?$/.exec(url.pathname);
    const key = match?.[1] ?? '';
    if (req.method !== 'GET' || !match || !verifyTerminalLink(this.secret, key, url.searchParams.get('e'), url.searchParams.get('s'))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found or expired');
      return;
    }
    const common = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
    if (!match[2]) {
      const nonce = randomUUID();
      res.writeHead(200, {
        ...common,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}' 'unsafe-inline'; connect-src 'self'`,
      });
      res.end(page(nonce, key, `/t/${key}/stream${url.search}`));
      return;
    }
    if (this.viewers >= MAX_VIEWERS) {
      res.writeHead(503, common);
      res.end();
      return;
    }
    this.viewers += 1;
    res.writeHead(200, { ...common, 'content-type': 'text/event-stream', connection: 'keep-alive' });
    let last = '';
    let quietSince = Date.now();
    let busy = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearInterval(timer);
      if (timer) this.timers.delete(timer);
      timer = undefined;
    };
    const send = (event: string, data: string) => res.write(`event: ${event}\ndata: ${data}\n\n`);
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const frame = await this.screen(key);
        if (res.writableEnded) return;
        if (!frame) {
          finish();
          send('gone', '{}');
          res.end();
          return;
        }
        if (frame.text !== last) {
          last = frame.text;
          quietSince = Date.now();
          send('screen', JSON.stringify({ html: ansiToHtml(frame.text), width: frame.width, height: frame.height }));
        } else if (Date.now() - quietSince > KEEPALIVE_MS) {
          quietSince = Date.now();
          res.write(': keepalive\n\n');
        }
      } finally {
        busy = false;
      }
    };
    timer = setInterval(() => { void tick().catch(() => res.end()); }, POLL_MS);
    this.timers.add(timer);
    res.on('close', () => {
      finish();
      this.viewers -= 1;
    });
    await tick();
  }
}

export function terminalSecretPath(dataDir: string): string {
  return join(dataDir, 'terminal', 'secret');
}
