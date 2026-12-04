#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from '../util/entry-module.js';
import { approvalHookCheck } from './acp-bridge-main.js';
import { startCodexAppServerBridge, type AskCheck } from './codex-app-server-bridge.js';

/**
 * Process entry of the codex app-server bridge: one turn per process, prompt on stdin, AgentEvent
 * JSON lines on stdout. wb-bot starts it through wb-runner instead of `codex exec` when
 * WB_CODEX_TRANSPORT=app-server:
 *
 *   codex-app-server-main [--token T] [--consent L] [--model M] [--effort E] [--image P]...
 *                         [--approval-hook P] -- <codex command…> app-server [-c …]
 */

export type CodexAppServerArgs = {
  command: string;
  args: string[];
  token?: string;
  consent?: string;
  model?: string;
  effort?: string;
  images: string[];
  approvalHook?: string;
};

const USAGE = 'usage: codex-app-server-main [--token T] [--consent L] [--model M] [--effort E] [--image P]... [--approval-hook P] -- <codex command...>';

export function parseCodexAppServerArgs(argv: readonly string[]): CodexAppServerArgs {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) throw new Error(USAGE);
  const flags = argv.slice(0, separator);
  const [command, ...args] = argv.slice(separator + 1);
  const out: CodexAppServerArgs = { command: command!, args, images: [] };
  for (let i = 0; i < flags.length; i += 2) {
    const value = flags[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flags[i]}`);
    switch (flags[i]) {
      case '--token': out.token = value; break;
      case '--consent': out.consent = value; break;
      case '--model': out.model = value; break;
      case '--effort': out.effort = value; break;
      case '--image': out.images.push(value); break;
      case '--approval-hook': out.approvalHook = value; break;
      default: throw new Error(`unknown flag ${flags[i]}`);
    }
  }
  return out;
}

/** Bridge argv after `node <entry>`: flags, `--`, then the codex command. */
export function codexAppServerBridgeArgs(options: Omit<CodexAppServerArgs, 'command' | 'args'> & { codex: readonly string[] }): string[] {
  return [
    ...(options.token ? ['--token', options.token] : []),
    ...(options.consent ? ['--consent', options.consent] : []),
    ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['--effort', options.effort] : []),
    ...options.images.flatMap((path) => ['--image', path]),
    ...(options.approvalHook ? ['--approval-hook', options.approvalHook] : []),
    '--',
    ...options.codex,
  ];
}

/** The bridge entry next to this module: .ts when running from source, .js when built. */
export function codexAppServerMainPath(moduleUrl: string = import.meta.url): string {
  const ext = moduleUrl.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./codex-app-server-main${ext}`, moduleUrl));
}

function answersOf(stdout: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const output = (parsed as { hookSpecificOutput?: { permissionDecision?: unknown; updatedInput?: { answers?: unknown } } } | null)?.hookSpecificOutput;
  const answers = output?.permissionDecision === 'allow' ? output.updatedInput?.answers : undefined;
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) return null;
  return Object.fromEntries(Object.entries(answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/**
 * Puts questions to the user through the approval hook, the way Claude Code's AskUserQuestion
 * reaches it: the hook posts the question card, waits for the answer and returns it as
 * `updatedInput.answers` (keyed by question text). Anything else counts as no answer.
 */
export function approvalHookAsk(hookPath: string, env: NodeJS.ProcessEnv = process.env): AskCheck {
  return ({ questions, cwd, signal }) => new Promise<Record<string, string> | null>((resolveAsk) => {
    const hook = spawn(hookPath, [], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
    signal?.addEventListener('abort', () => hook.kill('SIGTERM'), { once: true });
    let stdout = '';
    hook.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    hook.once('error', () => resolveAsk(null));
    hook.once('close', (code) => resolveAsk(code === 0 ? answersOf(stdout) : null));
    hook.stdin.on('error', () => {});
    hook.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name: 'AskUserQuestion', tool_input: { questions } }));
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
}

/** wb-runner sends SIGKILL 500ms after SIGTERM; interrupt and leave well inside that. */
const CANCEL_WAIT_MS = 250;

async function main(): Promise<void> {
  let parsed: CodexAppServerArgs;
  try {
    parsed = parseCodexAppServerArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  const prompt = await readStdin();
  const run = startCodexAppServerBridge({
    command: parsed.command,
    args: parsed.args,
    cwd: process.cwd(),
    prompt,
    images: parsed.images,
    ...(parsed.token ? { continuationToken: parsed.token } : {}),
    ...(parsed.consent ? { consentLevel: parsed.consent } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    ...(parsed.approvalHook ? { approve: approvalHookCheck(parsed.approvalHook), ask: approvalHookAsk(parsed.approvalHook) } : {}),
    emit: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
    log: (line) => process.stderr.write(`[codex-app-server] ${line}\n`),
  });
  process.once('SIGTERM', () => {
    run.cancel();
    setTimeout(() => {
      run.kill();
      process.exit(143);
    }, CANCEL_WAIT_MS).unref();
  });
  process.exitCode = await run.done;
}

if (isEntryModule(import.meta.url)) {
  void main();
}
