import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ansiToHtml } from '../../apps/wb-bot/src/terminal/ansi-html.js';
import {
  loadTerminalSecret,
  signTerminalLink,
  TerminalServer,
  terminalSettings,
  verifyTerminalLink,
  type ScreenSource,
} from '../../apps/wb-bot/src/terminal/server.js';
import { renderCard } from '../../apps/wb-bot/src/feishu/card-renderer.js';
import { createInitialState } from '../../apps/wb-bot/src/feishu/stream-state.js';

const ESC = String.fromCharCode(27);
const roots: string[] = [];
const servers: TerminalServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ansiToHtml', () => {
  it('turns colours and attributes into spans and escapes the text', () => {
    expect(ansiToHtml(`${ESC}[1m${ESC}[38;5;174m❯${ESC}[39m <b>&${ESC}[0m plain`)).toBe(
      '<span style="color:#d78787;font-weight:bold">❯</span><span style="font-weight:bold"> &lt;b&gt;&amp;</span> plain',
    );
  });

  it('reads truecolour, inverse and the colon forms', () => {
    expect(ansiToHtml(`${ESC}[38;2;255;0;10mR${ESC}[m`)).toBe('<span style="color:#ff000a">R</span>');
    expect(ansiToHtml(`${ESC}[7mI${ESC}[27m`)).toBe('<span style="color:#1e1e1e;background:#d4d4d4">I</span>');
    expect(ansiToHtml(`${ESC}[38:2::1:2:3mC${ESC}[0m`)).toBe('<span style="color:#010203">C</span>');
  });

  it('drops other escape sequences and control characters', () => {
    expect(ansiToHtml(`a${ESC}]8;;https://x${ESC}\\link${ESC}]8;;${ESC}\\${ESC}[?25l${ESC}[2Kb${String.fromCharCode(7)}\nc`)).toBe('alinkb\nc');
  });
});

describe('terminal links', () => {
  it('open one conversation until they expire', () => {
    const secret = Buffer.alloc(32, 1);
    const signature = signTerminalLink(secret, 'abc', 2000);
    expect(verifyTerminalLink(secret, 'abc', '2000', signature, 1000)).toBe(true);
    expect(verifyTerminalLink(secret, 'abd', '2000', signature, 1000)).toBe(false);
    expect(verifyTerminalLink(secret, 'abc', '2001', signature, 1000)).toBe(false);
    expect(verifyTerminalLink(secret, 'abc', '2000', signature, 2000)).toBe(false);
    expect(verifyTerminalLink(Buffer.alloc(32, 2), 'abc', '2000', signature, 1000)).toBe(false);
    expect(verifyTerminalLink(secret, '../x', '2000', signature, 1000)).toBe(false);
  });

  it('keep their secret in a file only the user reads, across restarts', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-term-'));
    roots.push(root);
    const path = join(root, 'terminal', 'secret');
    const first = loadTerminalSecret(path);
    expect(loadTerminalSecret(path).equals(first)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('listen on this machine only unless told otherwise', () => {
    expect(terminalSettings({})).toEqual({ enabled: true, host: '127.0.0.1', port: 7690, publicUrl: null });
    expect(terminalSettings({ WB_TERMINAL: '0', WB_TERMINAL_HOST: '0.0.0.0', WB_TERMINAL_PORT: '9000', WB_TERMINAL_URL: 'http://mac.local:9000/' }))
      .toEqual({ enabled: false, host: '0.0.0.0', port: 9000, publicUrl: 'http://mac.local:9000' });
  });
});

function get(url: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    request(url, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    }).on('error', reject).end();
  });
}

/** Reads server-sent events until `count` have arrived or the stream ends. */
function events(url: string, count: number): Promise<Array<{ event: string; data: string }>> {
  return new Promise((resolve, reject) => {
    const seen: Array<{ event: string; data: string }> = [];
    const req = request(url, (res) => {
      let buffer = '';
      res.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          if (event) seen.push({ event, data: /^data: (.*)$/m.exec(block)?.[1] ?? '' });
          if (seen.length >= count) {
            req.destroy();
            resolve(seen);
          }
        }
      });
      res.on('end', () => resolve(seen));
    });
    req.on('error', (error) => (seen.length >= count ? undefined : reject(error)));
    req.end();
  });
}

async function startServer(screen: ScreenSource): Promise<TerminalServer> {
  const server = new TerminalServer({ enabled: true, host: '127.0.0.1', port: 0, publicUrl: null }, Buffer.alloc(32, 3), screen, { warn() {}, info() {} });
  servers.push(server);
  expect(await server.start()).toBe(true);
  return server;
}

describe('TerminalServer', () => {
  it('serves the page and streams the screen as it changes, then says when claude is gone', async () => {
    let frames = [`${ESC}[1mhello${ESC}[0m`, `${ESC}[1mhello${ESC}[0m`, 'world'];
    const server = await startServer(async (key) => {
      if (key !== 'abc123') return null;
      const text = frames.shift();
      return text === undefined ? null : { text, width: 80, height: 24 };
    });
    // Port 0 picks a free port; the link reports it.
    const link = server.link('abc123')!;
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/t\/abc123\?e=\d+&s=[\w-]+$/);
    const pageResponse = await get(link);
    expect(pageResponse.status).toBe(200);
    expect(pageResponse.body).toContain('只读');
    expect(String(pageResponse.headers['content-security-policy'])).toContain("default-src 'none'");
    const stream = link.replace('/t/abc123?', '/t/abc123/stream?');
    const seen = await events(stream, 3);
    expect(seen.map((entry) => entry.event)).toEqual(['screen', 'screen', 'gone']);
    expect(JSON.parse(seen[0]!.data)).toEqual({ html: '<span style="font-weight:bold">hello</span>', width: 80, height: 24 });
    expect(JSON.parse(seen[1]!.data).html).toBe('world');
    frames = [];
  }, 15_000);

  it('turns away a link that is forged, for another conversation, or malformed', async () => {
    const server = await startServer(async () => ({ text: 'x', width: 1, height: 1 }));
    const link = server.link('abc123')!;
    expect((await get(link.replace(/s=[\w-]+$/, 's=forged'))).status).toBe(404);
    expect((await get(link.replace('/t/abc123', '/t/abc124'))).status).toBe(404);
    expect((await get(link.replace(/\?.*$/, ''))).status).toBe(404);
  });
});

describe('run card', () => {
  it('links to the terminal while the run goes', () => {
    const state = { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), terminalUrl: 'http://127.0.0.1:7690/t/k?e=1&s=x' };
    const card = JSON.stringify(renderCard(state));
    expect(card).toContain('看终端');
    expect(card).toContain('"default_url":"http://127.0.0.1:7690/t/k?e=1&s=x"');
  });
});
