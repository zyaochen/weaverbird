#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { isEntryModule } from '../util/entry-module.js';
import type { AgentEvent } from '../agent/types.js';
import { readResidentRecord, removeResidentRecord, residentRecordPath } from './registry.js';
import { attachAdoptedPane, ensureResidentSession, ResidentStartError } from './session.js';
import { Tmux, tmuxRunner } from './tmux.js';
import { runResidentTurn } from './turn.js';

/**
 * Process entry of one turn on a claude that stays running in tmux. wb-bot starts it through
 * wb-runner in place of `claude -p`; prompt on stdin, AgentEvent JSON lines on stdout:
 *
 *   resident-turn-main --dir D --key K --socket S --tmux-config F --run-id R --reply-id M
 *                      --source-id X [--token T] [--fork F] [--max N] [--model M] -- <claude command…>
 *
 * The claude command gets the session flags (`--resume` / `--session-id`) appended. SIGTERM
 * (wb-runner's stop) sends Esc to claude and leaves it running.
 */

export type ResidentTurnArgs = {
  dir: string;
  key: string;
  socket: string;
  tmuxConfig: string;
  runId: string;
  replyId: string;
  sourceId: string;
  token?: string;
  fork?: string;
  max?: number;
  model?: string;
  command: string[];
};

const USAGE = 'usage: resident-turn-main --dir D --key K --socket S --tmux-config F --run-id R --reply-id M --source-id X [--token T] [--fork F] [--max N] [--model M] -- <claude command...>';

export function parseResidentTurnArgs(argv: readonly string[]): ResidentTurnArgs {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) throw new Error(USAGE);
  const flags = argv.slice(0, separator);
  const values = new Map<string, string>();
  for (let i = 0; i < flags.length; i += 2) {
    const value = flags[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flags[i]}`);
    values.set(flags[i]!, value);
  }
  const known = new Set(['--dir', '--key', '--socket', '--tmux-config', '--run-id', '--reply-id', '--source-id', '--token', '--fork', '--max', '--model']);
  for (const flag of values.keys()) if (!known.has(flag)) throw new Error(`unknown flag ${flag}`);
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (!value) throw new Error(`${flag} is required\n${USAGE}`);
    return value;
  };
  const max = values.get('--max');
  return {
    dir: required('--dir'),
    key: required('--key'),
    socket: required('--socket'),
    tmuxConfig: required('--tmux-config'),
    runId: required('--run-id'),
    replyId: required('--reply-id'),
    sourceId: required('--source-id'),
    ...(values.get('--token') ? { token: values.get('--token')! } : {}),
    ...(values.get('--fork') ? { fork: values.get('--fork')! } : {}),
    ...(max ? { max: Number(max) } : {}),
    ...(values.get('--model') ? { model: values.get('--model')! } : {}),
    command: argv.slice(separator + 1),
  };
}

/** Bridge argv after `node <entry>`. */
export function residentTurnArgs(options: ResidentTurnArgs): string[] {
  return [
    '--dir', options.dir,
    '--key', options.key,
    '--socket', options.socket,
    '--tmux-config', options.tmuxConfig,
    '--run-id', options.runId,
    '--reply-id', options.replyId,
    '--source-id', options.sourceId,
    ...(options.token ? ['--token', options.token] : []),
    ...(options.fork ? ['--fork', options.fork] : []),
    ...(options.max ? ['--max', String(options.max)] : []),
    ...(options.model ? ['--model', options.model] : []),
    '--',
    ...options.command,
  ];
}

/** The entry next to this module: .ts when running from source, .js when built. */
export function residentTurnMainPath(moduleUrl: string = import.meta.url): string {
  const ext = moduleUrl.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./resident-turn-main${ext}`, moduleUrl));
}

/** Set by tmux for the pane; a value from the bot's environment would only get in the way. */
const PANE_OWN_ENV = new Set(['TERM', 'TMUX', 'TMUX_PANE', 'COLORTERM']);

/** An env for a program started in a pane: everything but what tmux sets there itself. */
export function paneEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && !PANE_OWN_ENV.has(key)) out[key] = value;
  return out;
}

/** Env claude starts with: what wb-runner gave this process, plus where hooks find the current turn. */
export function residentClaudeEnv(env: NodeJS.ProcessEnv, recordPath: string): Record<string, string> {
  return { ...paneEnv(env), WB_RESIDENT_FILE: recordPath };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
}

export async function runResidentTurnMain(args: ResidentTurnArgs, prompt: string, emit: (event: AgentEvent) => void, stopped: Promise<void>): Promise<number> {
  const log = (line: string) => process.stderr.write(`[resident] ${line}\n`);
  const tmux = new Tmux(tmuxRunner({ socket: args.socket, config: args.tmuxConfig }));
  const name = `wb-${args.key}`;
  const turn = { runId: args.runId, replyMessageId: args.replyId, sourceMessageId: args.sourceId };
  try {
    // A claude the user runs in their own tmux, taken over with /adopt.
    const existing = readResidentRecord(residentRecordPath(args.dir, args.key));
    // /new, /switch and the like moved the conversation to another session: let the pane go.
    if (existing?.adopted && (args.token ?? null) !== existing.sessionId) {
      log('the conversation left the adopted session; letting the pane go');
      removeResidentRecord(args.dir, args.key);
    } else if (existing?.adopted) {
      const userTmux = new Tmux(tmuxRunner({ socketPath: existing.adopted.socket }));
      const attached = args.fork ? null : await attachAdoptedPane({ tmux: userTmux, dir: args.dir, record: existing });
      if (attached) {
        const result = await runResidentTurn({ tmux: userTmux, dir: args.dir, record: attached.record, state: attached.state, prompt, turn, emit, stopped, log });
        return result === 'done' || result === 'stopped' ? 0 : 1;
      }
      // Gone from the computer (or a /fork, which needs a claude of its own): go on with the session here.
      log(args.fork ? 'forking an adopted session in a claude of the bot' : 'the adopted claude is gone; resuming its session in a claude of the bot');
      removeResidentRecord(args.dir, args.key);
    }
    const { record, state } = await ensureResidentSession({
      tmux,
      dir: args.dir,
      key: args.key,
      name,
      cwd: process.cwd(),
      command: args.command,
      env: residentClaudeEnv(process.env, residentRecordPath(args.dir, args.key)),
      ...(args.token ? { token: args.token } : {}),
      ...(args.fork ? { fork: args.fork } : {}),
      ...(args.max ? { max: args.max } : {}),
      log,
    });
    const result = await runResidentTurn({
      tmux,
      dir: args.dir,
      record,
      state,
      prompt,
      turn,
      ...(args.model ? { model: args.model } : {}),
      emit,
      stopped,
      log,
    });
    return result === 'done' || result === 'stopped' ? 0 : 1;
  } catch (error) {
    const screen = error instanceof ResidentStartError && error.screen.trim()
      ? `\n${error.screen.split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(-15).join('\n')}`
      : '';
    emit({ type: 'error', message: `${error instanceof Error ? error.message : String(error)}${screen}`, code: 'crashed', recoverable: false });
    return 1;
  }
}

async function main(): Promise<void> {
  let parsed: ResidentTurnArgs;
  try {
    parsed = parseResidentTurnArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  const prompt = await readStdin();
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  // wb-runner sends SIGKILL 500ms after SIGTERM; Esc goes out on the next poll, well inside that.
  process.once('SIGTERM', () => stop());
  process.exitCode = await runResidentTurnMain(parsed, prompt, (event) => process.stdout.write(`${JSON.stringify(event)}\n`), stopped);
}

if (isEntryModule(import.meta.url)) {
  void main();
}
