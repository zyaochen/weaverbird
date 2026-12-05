#!/usr/bin/env node
// A stand-in for interactive claude, for the resident (tmux) tests. It reads keys from its
// terminal and writes the files claude writes: <CLAUDE_CONFIG_DIR>/sessions/<pid>.json and the
// transcript under projects/. Prompts:
//   anything      -> answers "echo: <prompt>" after FAKE_DELAY_MS (default 300)
//   SLOW ...      -> answers after 3s, unless Esc comes first
//   TOOL ...      -> a Bash tool call and its result, then the answer
//   NODURATION .. -> answers without a turn_duration record (like a local slash command)
// A prompt typed while a turn runs is queued and answered as its own turn after it.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const config = process.env.CLAUDE_CONFIG_DIR;
if (!config) throw new Error('CLAUDE_CONFIG_DIR is required');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
if (process.env.FAKE_TRUST_PROMPT === '1') process.stdout.write('Quick safety check: Is this a project you created or one you trust?\r\n❯ 1. Yes, I trust this folder\r\n');
let sessionId = flag('--session-id') ?? flag('--resume') ?? randomUUID();
if (args.includes('--fork-session')) sessionId = randomUUID();
const cwd = realpathSync(process.cwd());
const projectDir = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(projectDir, { recursive: true });
mkdirSync(join(config, 'sessions'), { recursive: true });
const statePath = join(config, 'sessions', `${process.pid}.json`);
const transcript = () => join(projectDir, `${sessionId}.jsonl`);
const write = (record) => appendFileSync(transcript(), `${JSON.stringify({ sessionId, cwd, ...record })}\n`);
const setStatus = (status) => writeFileSync(statePath, JSON.stringify({ pid: process.pid, sessionId, cwd, status, kind: 'interactive' }));
appendFileSync(join(config, 'launches.log'), `${JSON.stringify(args)}\n`);
// FAKE_LOG_ENV=NAME: record what that variable arrived as.
if (process.env.FAKE_LOG_ENV) appendFileSync(join(config, 'env.log'), `${JSON.stringify(process.env[process.env.FAKE_LOG_ENV])}\n`);

let trusted = process.env.FAKE_TRUST_PROMPT !== '1';
if (trusted) setStatus('idle');
process.stdout.write('\x1b[?2004h');
process.stdout.write(`fake claude ${sessionId}\r\n❯ `);

let input = '';
let lastCtrlC = 0;
let pasting = false;
let busy = false;
let timer = null;
const queue = [];
const delay = Number(process.env.FAKE_DELAY_MS ?? 300);

function finishTurn(prompt, withDuration) {
  const id = `msg_${randomUUID()}`;
  write({ type: 'assistant', message: { id, role: 'assistant', model: 'fake', content: [{ type: 'text', text: `echo: ${prompt}` }], usage: { input_tokens: 10, output_tokens: 5 } } });
  if (withDuration) write({ type: 'system', subtype: 'turn_duration', durationMs: delay });
  busy = false;
  timer = null;
  process.stdout.write(`\r\necho: ${prompt}\r\n❯ `);
  const next = queue.shift();
  if (next !== undefined) {
    write({ type: 'queue-operation', operation: 'dequeue' });
    startTurn(next);
  } else {
    setStatus('idle');
  }
}

function startTurn(prompt) {
  if (prompt === '/clear') {
    sessionId = randomUUID();
    setStatus('idle');
    return;
  }
  busy = true;
  setStatus('busy');
  write({ type: 'user', message: { role: 'user', content: prompt } });
  if (prompt.startsWith('TOOL')) {
    const toolId = `toolu_${randomUUID()}`;
    write({ type: 'assistant', message: { id: `msg_${randomUUID()}`, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], usage: { input_tokens: 3, output_tokens: 2 } } });
    write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi' }] } });
  }
  const wait = prompt.startsWith('SLOW') ? 3000 : delay;
  timer = setTimeout(() => finishTurn(prompt, !prompt.startsWith('NODURATION')), wait);
}

function submit() {
  const prompt = input;
  input = '';
  if (!prompt.trim()) return;
  if (busy) {
    queue.push(prompt);
    write({ type: 'queue-operation', operation: 'enqueue', content: prompt });
    return;
  }
  startTurn(prompt);
}

process.stdin.setRawMode?.(true);
process.stdin.on('data', (chunk) => {
  let data = chunk.toString('utf8');
  while (data.length > 0) {
    if (data.startsWith('\x1b[200~')) { pasting = true; data = data.slice(6); continue; }
    if (data.startsWith('\x1b[201~')) { pasting = false; data = data.slice(6); continue; }
    const ch = data[0];
    data = data.slice(1);
    if (pasting) { input += ch === '\r' ? '\n' : ch; continue; }
    if (!trusted) {
      if (ch === '\r') {
        trusted = true;
        setStatus('idle');
        process.stdout.write('\x1b[2J\x1b[H❯ ');
      }
      continue;
    }
    if (ch === '\r') { submit(); continue; }
    if (ch === '\x03') {
      // Like claude: clears the input; on an empty one, a second Ctrl+C within a second quits.
      if (input) { input = ''; continue; }
      if (Date.now() - lastCtrlC < 1000) {
        rmSync(statePath, { force: true });
        process.exit(0);
      }
      lastCtrlC = Date.now();
      continue;
    }
    if (ch === '\x1b') {
      if (busy && timer) {
        clearTimeout(timer);
        timer = null;
        busy = false;
        write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
        setStatus('idle');
      }
      continue;
    }
    input += ch;
  }
  if (input === '/exit') {
    rmSync(statePath, { force: true });
    process.exit(0);
  }
});
process.on('SIGTERM', () => {
  rmSync(statePath, { force: true });
  process.exit(0);
});
