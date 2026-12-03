#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from '../util/entry-module.js';
import { startAcpBridge, type ApprovalCheck } from './acp-bridge.js';

/**
 * Process entry of the ACP bridge: one prompt turn per process, prompt on stdin, AgentEvent
 * JSON lines on stdout. Spawned by wb-runner (and AcpAgent) in place of a CLI agent:
 *
 *   acp-bridge-main [--token <sessionId>] [--consent <level>] [--approval-hook <path>] -- <agent command…>
 */

export type AcpBridgeArgs = {
  command: string;
  args: string[];
  token?: string;
  consent?: string;
  approvalHook?: string;
};

export function parseAcpBridgeArgs(argv: readonly string[]): AcpBridgeArgs {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) throw new Error('usage: acp-bridge-main [--token T] [--consent L] [--approval-hook P] -- <agent command...>');
  const flags = argv.slice(0, separator);
  const [command, ...args] = argv.slice(separator + 1);
  const out: AcpBridgeArgs = { command: command!, args };
  for (let i = 0; i < flags.length; i += 2) {
    const value = flags[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flags[i]}`);
    if (flags[i] === '--token') out.token = value;
    else if (flags[i] === '--consent') out.consent = value;
    else if (flags[i] === '--approval-hook') out.approvalHook = value;
    else throw new Error(`unknown flag ${flags[i]}`);
  }
  return out;
}

/** The bridge entry next to this module: .ts when running from source, .js when built. */
export function acpBridgeMainPath(moduleUrl: string = import.meta.url): string {
  const ext = moduleUrl.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./acp-bridge-main${ext}`, moduleUrl));
}

/** `node <entry>`, with the tsx loader when the entry is TypeScript source. */
export function nodeEntryCommand(entryPath: string): { command: string; args: string[] } {
  const entry = resolve(entryPath);
  if (entry.endsWith('.js')) return { command: process.execPath, args: [entry] };
  for (let dir = dirname(entry); ; dir = dirname(dir)) {
    const loader = join(dir, 'node_modules/tsx/dist/esm/index.mjs');
    if (existsSync(loader)) return { command: process.execPath, args: ['--import', loader, entry] };
    if (dirname(dir) === dir) return { command: process.execPath, args: ['--import', 'tsx', entry] };
  }
}

/**
 * Runs weaverbird's approval hook (the PreToolUse hook Claude Code also uses): payload on stdin,
 * blocks until the Feishu card is answered, prints a deny decision or nothing. Anything but a
 * clean allow counts as a rejection.
 */
export function approvalHookCheck(hookPath: string, env: NodeJS.ProcessEnv = process.env): ApprovalCheck {
  return ({ toolName, toolInput, cwd, signal }) => new Promise<boolean>((resolveCheck) => {
    const hook = spawn(hookPath, [], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
    // A cancelled turn no longer waits for the answer; don't leave the hook waiting either.
    signal?.addEventListener('abort', () => hook.kill('SIGTERM'), { once: true });
    let stdout = '';
    hook.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    hook.once('error', () => resolveCheck(false));
    hook.once('close', (code) => resolveCheck(code === 0 && !/"permissionDecision"\s*:\s*"deny"/.test(stdout)));
    hook.stdin.on('error', () => {});
    hook.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name: toolName, tool_input: toolInput }));
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
}

/** wb-runner sends SIGKILL 500ms after SIGTERM; cancel and leave well inside that. */
const CANCEL_WAIT_MS = 250;

async function main(): Promise<void> {
  let parsed: AcpBridgeArgs;
  try {
    parsed = parseAcpBridgeArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  const prompt = await readStdin();
  const run = startAcpBridge({
    command: parsed.command,
    args: parsed.args,
    cwd: process.cwd(),
    prompt,
    ...(parsed.token ? { continuationToken: parsed.token } : {}),
    ...(parsed.consent ? { consentLevel: parsed.consent } : {}),
    ...(parsed.approvalHook ? { approve: approvalHookCheck(parsed.approvalHook) } : {}),
    emit: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
    log: (line) => process.stderr.write(`[acp-bridge] ${line}\n`),
  });
  process.once('SIGTERM', () => {
    run.cancel();
    setTimeout(() => {
      run.kill();
      process.exit(143);
    }, CANCEL_WAIT_MS).unref();
  });
  const code = await run.done;
  process.exitCode = code;
}

if (isEntryModule(import.meta.url)) {
  void main();
}
