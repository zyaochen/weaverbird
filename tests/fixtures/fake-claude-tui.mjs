#!/usr/bin/env node
// A stand-in for interactive claude, for the resident (tmux) tests. It reads keys from its
// terminal and writes the files claude writes: <CLAUDE_CONFIG_DIR>/sessions/<pid>.json and the
// transcript under projects/. Prompts:
//   anything      -> answers "echo: <prompt>" after FAKE_DELAY_MS (default 300)
//   SLOW ...      -> answers after 3s, unless Esc comes first
//   TOOL ...      -> a Bash tool call and its result, then the answer
//   NODURATION .. -> answers without a turn_duration record (like a local slash command)
//   ASK [ms] ...  -> a Bash tool call behind a permission dialog: Enter approves it, Esc denies
//                    it, and with [ms] it is approved from outside (a hook) after that long.
//                    Every approval is logged to approvals.log with what gave it.
//   NOTIFY ...    -> answers, then a background task reports back as a turn of its own
//   /panel        -> opens a panel (no transcript record) that Esc closes
//   /reload-plugins -> a command it runs itself: a local_command record with what it printed, no answer
//   /other ...    -> "Unknown command" on the screen only, with no transcript record
// A slash command alone in the input box gets a list of commands above it, as claude shows one:
// those starting with what was typed, else those with its first letter in the name. Enter runs
// the first of the list, whatever was typed. Backspace takes a character back.
//   NOBRACKETS .. -> answers, then turns bracketed paste off, as claude may in the middle of a session
// Like claude, Enter after a backslash is a line break, and a line feed is one too.
// A prompt typed while a turn runs is queued and answered as its own turn after it.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const config = process.env.CLAUDE_CONFIG_DIR;
if (!config) throw new Error('CLAUDE_CONFIG_DIR is required');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
// FAKE_LOGIN_PAGE=1: stays on the login page, as a claude that is not logged in does.
if (process.env.FAKE_LOGIN_PAGE === '1') {
  process.stdout.write('\x1b[?2004h Select login method:\r\n ❯ 1. Claude account with subscription\r\n   2. Anthropic Console account\r\n');
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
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
// From the env, or from a file for a claude started through wb-runner, which passes on few variables.
const versionFile = join(config, 'fake-version');
const version = process.env.FAKE_CLAUDE_VERSION ?? (existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : undefined);
const setStatus = (status, waitingFor) => writeFileSync(statePath, JSON.stringify({ pid: process.pid, sessionId, cwd, status, ...(waitingFor ? { waitingFor } : {}), ...(version ? { version } : {}), kind: 'interactive' }));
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
// The dialog on screen: { kind: 'permission', prompt, toolId, timer } or { kind: 'panel' }.
let dialog = null;
const queue = [];
const delay = Number(process.env.FAKE_DELAY_MS ?? 300);
const COMMANDS = ['/clear', '/panel', '/reload-plugins', '/compact'];
// What the list on the screen was drawn for.
let listedFor = '';

function matching(typed) {
  const prefixed = COMMANDS.filter((name) => name.startsWith(typed));
  return prefixed.length > 0 ? prefixed : COMMANDS.filter((name) => name.includes(typed[1] ?? ' '));
}

function drawInput() {
  if (input === listedFor) return;
  if (/^\/[^\s/]\S*$/.test(input)) {
    const names = matching(input);
    const list = names.length > 0 ? names.map((name) => `  ${name.padEnd(30)}  does ${name.slice(1)}`).join('\r\n') : `  No commands match "${input}"\r\n`;
    process.stdout.write(`\r\n\r\n${list}\r\n${'─'.repeat(40)}\r\n❯ ${input}`);
  } else if (listedFor && input === '') {
    process.stdout.write('\r\n❯ ');
  }
  listedFor = /^\/[^\s/]\S*$/.test(input) ? input : '';
}

function finishTurn(prompt, withDuration) {
  const id = `msg_${randomUUID()}`;
  write({ type: 'assistant', message: { id, role: 'assistant', model: 'fake', content: [{ type: 'text', text: `echo: ${prompt}` }], usage: { input_tokens: 10, output_tokens: 5 } } });
  if (withDuration) write({ type: 'system', subtype: 'turn_duration', durationMs: delay });
  if (prompt.startsWith('NOTIFY')) {
    write({ type: 'user', message: { role: 'user', content: '<task-notification>\n<summary>done</summary>\n</task-notification>' } });
    write({ type: 'assistant', message: { id: `msg_${randomUUID()}`, role: 'assistant', model: 'fake', content: [{ type: 'text', text: 'the task is done' }], usage: { input_tokens: 1, output_tokens: 1 } } });
    write({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
  }
  busy = false;
  timer = null;
  if (prompt.startsWith('NOBRACKETS')) process.stdout.write('\x1b[?2004l');
  process.stdout.write(`\r\necho: ${prompt}\r\n❯ `);
  const next = queue.shift();
  if (next !== undefined) {
    write({ type: 'queue-operation', operation: 'dequeue' });
    startTurn(next);
  } else {
    setStatus('idle');
  }
}

function answerPermission(by) {
  const { prompt, toolId } = dialog;
  clearTimeout(dialog.timer);
  dialog = null;
  appendFileSync(join(config, 'approvals.log'), `${by}\n`);
  write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] } });
  setStatus('busy');
  timer = setTimeout(() => finishTurn(prompt, true), delay);
}

function startTurn(prompt) {
  if (prompt === '/clear') {
    sessionId = randomUUID();
    setStatus('idle');
    return;
  }
  if (prompt === '/panel') {
    dialog = { kind: 'panel' };
    setStatus('waiting', 'dialog open');
    process.stdout.write('\r\nStatus panel\r\n  Esc to close\r\n');
    return;
  }
  if (prompt === '/reload-plugins') {
    write({ type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat: generated while running local commands.</local-command-caveat>' } });
    write({ type: 'user', message: { role: 'user', content: '<command-name>/reload-plugins</command-name>\n<command-message>reload-plugins</command-message>\n<command-args></command-args>' } });
    write({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>\u001b[1mReloaded:\u001b[22m 0 plugins</local-command-stdout>', isMeta: false });
    setStatus('idle');
    process.stdout.write('\r\n❯ ');
    return;
  }
  if (prompt.startsWith('/') && !COMMANDS.includes(prompt.split(/\s/)[0])) {
    process.stdout.write(`\r\n⏺ Unknown command: ${prompt.split(/\s/)[0]}\r\n\r\n❯ `);
    return;
  }
  busy = true;
  setStatus('busy');
  write({ type: 'user', message: { role: 'user', content: prompt } });
  if (prompt.startsWith('ASK')) {
    const toolId = `toolu_${randomUUID()}`;
    write({ type: 'assistant', message: { id: `msg_${randomUUID()}`, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'rm x' } }], usage: { input_tokens: 3, output_tokens: 2 } } });
    const auto = Number(/^ASK (\d+)/.exec(prompt)?.[1] ?? 0);
    dialog = { kind: 'permission', prompt, toolId, timer: auto > 0 ? setTimeout(() => answerPermission('hook'), auto) : null };
    setStatus('waiting', 'permission prompt');
    process.stdout.write('\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n');
    return;
  }
  if (prompt.startsWith('TOOL')) {
    const toolId = `toolu_${randomUUID()}`;
    write({ type: 'assistant', message: { id: `msg_${randomUUID()}`, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], usage: { input_tokens: 3, output_tokens: 2 } } });
    write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi' }] } });
  }
  const wait = prompt.startsWith('SLOW') ? 3000 : delay;
  timer = setTimeout(() => finishTurn(prompt, !prompt.startsWith('NODURATION')), wait);
}

function submit() {
  // The first of the list is what runs.
  const prompt = listedFor && input === listedFor ? matching(input)[0] ?? input : input;
  input = '';
  listedFor = '';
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
    if (dialog) {
      // A dialog takes keys only; a paste is nothing to it.
      if (pasting) continue;
      if (dialog.kind === 'panel') {
        if (ch === '\r') appendFileSync(join(config, 'approvals.log'), 'panel-enter\n');
        if (ch === '\r' || ch === '\x1b') {
          dialog = null;
          setStatus('idle');
          process.stdout.write('\r\n❯ ');
        }
      } else if (ch === '\r') {
        answerPermission('enter');
      } else if (ch === '\x1b') {
        clearTimeout(dialog.timer);
        dialog = null;
        busy = false;
        write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
        setStatus('idle');
      }
      continue;
    }
    if (pasting) { input += ch === '\r' ? '\n' : ch; continue; }
    if (!trusted) {
      if (ch === '\r') {
        trusted = true;
        setStatus('idle');
        process.stdout.write('\x1b[2J\x1b[H❯ ');
      }
      continue;
    }
    if (ch === '\r' && input.endsWith('\\')) { input = `${input.slice(0, -1)}\n`; continue; }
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
    if (ch === '\x7f') { input = input.slice(0, -1); continue; }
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
  if (!dialog && trusted) drawInput();
  if (input === '/exit') {
    rmSync(statePath, { force: true });
    process.exit(0);
  }
});
process.on('SIGTERM', () => {
  rmSync(statePath, { force: true });
  process.exit(0);
});
