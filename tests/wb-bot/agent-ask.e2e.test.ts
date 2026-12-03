import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commandExists } from '../../apps/wb-bot/src/agent-registry.js';
import { buildApprovalHookEnv } from '../../apps/wb-bot/src/approval-gate/hook-env.js';
import { claudeApprovalArgs, prepareApprovalHookFiles } from '../../apps/wb-bot/src/approval-gate/hook-files.js';
import { AskRequestStore } from '../../apps/wb-bot/src/agent-ask/store.js';
import { buildAgentArgs, extractModelFromArgs } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { buildFilteredEnv } from '../../apps/wb-bot/src/security/env-whitelist.js';

// Runs the real Claude CLI in print mode with the hook wb-bot installs, and checks that an
// AskUserQuestion call waits for the answer filed from "Feishu" and that the model gets it.
// WB_CLAUDE_COMMAND selects the command, as in the bot config (e.g. "llm-relay run my-preset").
const [claudeHead, ...claudePrepend] = (process.env['WB_CLAUDE_COMMAND']?.trim() || 'claude').split(/\s+/);
const hasClaude = commandExists(claudeHead!);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number, gaveUp: () => boolean): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !gaveUp()) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

describe.skipIf(!hasClaude)('AskUserQuestion with the real Claude CLI', () => {
  it('waits for the answer from Feishu and hands it to the model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-ask-e2e-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });

    const files = prepareApprovalHookFiles({
      dataDir,
      hookScriptPath: join(process.cwd(), 'apps/wb-bot/src/approval-gate/hook-main.ts'),
    });
    const prompt = 'Use the AskUserQuestion tool exactly once to ask me which color I prefer, with the options Red, Blue and Green. Then reply with exactly CHOSEN=<the answer you got> and nothing else.';
    const args = [...claudePrepend, ...claudeApprovalArgs(files), ...buildAgentArgs('claude-code', prompt, cwd, undefined, 'auto')];
    const baseEnv = buildFilteredEnv('agent-cli', process.env, ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']);
    const model = extractModelFromArgs(claudePrepend);
    const env = buildApprovalHookEnv({
      ...baseEnv,
      ...(model && !baseEnv['ANTHROPIC_MODEL'] ? { ANTHROPIC_MODEL: model } : {}),
    } as typeof baseEnv, {
      dataDir,
      runId: 'run-e2e',
      botId: 'e2e',
      sessionId: 'e2e:ou_e2e:chat:oc_e2e',
      userOpenId: 'ou_e2e',
      threadId: 'chat:oc_e2e',
      sourceMessageId: 'om_source',
      replyMessageId: 'om_reply',
      agentId: 'claude-code',
    });

    const child = spawn(claudeHead!, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('close', resolve));

    try {
      const request = await waitFor(() => new AskRequestStore(dataDir).listPending()[0], 120_000, () => child.exitCode !== null);
      expect(request, `no question was filed; claude output:\n${output.slice(-2000)}`).toBeDefined();
      const question = request!.questions[0]!;
      const green = question.options.find((option) => /green/i.test(option.label));
      expect(green, JSON.stringify(question)).toBeDefined();

      new AskRequestStore(dataDir).resolve(request!.requestId, 'answered', { answers: { [question.question]: green!.label }, answeredBy: 'ou_e2e' });
      await exited;
      expect(output).toMatch(/CHOSEN=\s*Green/i);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 240_000);
});
