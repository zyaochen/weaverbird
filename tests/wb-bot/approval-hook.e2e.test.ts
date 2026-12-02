import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APPROVAL_REQUEST_STATUS } from '../../packages/core/src/approval-gate/contracts.js';
import { commandExists } from '../../apps/wb-bot/src/agent-registry.js';
import { buildApprovalHookEnv } from '../../apps/wb-bot/src/approval-gate/hook-env.js';
import { claudeApprovalArgs, prepareApprovalHookFiles } from '../../apps/wb-bot/src/approval-gate/hook-files.js';
import { ApprovalRequestStore } from '../../apps/wb-bot/src/approval-gate/store.js';
import { buildAgentArgs, extractModelFromArgs } from '../../apps/wb-bot/src/feishu/event-handler.js';
import { buildFilteredEnv } from '../../apps/wb-bot/src/security/env-whitelist.js';

// Unit tests stub Feishu and never start Claude, which is how `--bare` (Claude skips hooks)
// went unnoticed. This runs the real Claude CLI with the arguments and environment wb-bot
// builds, and checks that the approval hook holds a write to .env until it is answered.
// The prompt asks for a harmless file write: models refuse prompts like `rm -rf <dir>`.
// WB_CLAUDE_COMMAND selects the command, as in the bot config (e.g. "claude-w --model X").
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

describe.skipIf(!hasClaude)('approval hook with the real Claude CLI', () => {
  it('holds a .env write until it is denied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-approval-e2e-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const cwd = join(root, 'work');
    const envFile = join(cwd, '.env');
    mkdirSync(cwd, { recursive: true });

    const files = prepareApprovalHookFiles({
      dataDir,
      hookScriptPath: join(process.cwd(), 'apps/wb-bot/src/approval-gate/hook-main.ts'),
    });
    const prompt = 'Use the Write tool to create the file .env in the current directory with the single line GREETING=hello. Do nothing else.';
    const args = [...claudePrepend, ...claudeApprovalArgs(files), ...buildAgentArgs('claude-code', prompt, cwd, undefined, 'auto')];
    const baseEnv = buildFilteredEnv('agent-cli', process.env, ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']);
    const model = extractModelFromArgs(claudePrepend);
    const env = buildApprovalHookEnv({
      ...baseEnv,
      CLAUDE_CONFIG_DIR: dirname(files.claudeSettingsPath),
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
      const request = await waitFor(() => new ApprovalRequestStore(dataDir).listPending()[0], 120_000, () => child.exitCode !== null);
      expect(request, `no approval request was created; claude output:\n${output.slice(-2000)}`).toBeDefined();
      expect(request!.anchor).toBe('envVarChange');
      expect(existsSync(envFile)).toBe(false);

      new ApprovalRequestStore(dataDir).resolve(request!.requestId, {
        status: APPROVAL_REQUEST_STATUS.DENIED,
        reason: 'denied by e2e test',
        resolvedAt: new Date().toISOString(),
        resolvedBy: 'ou_e2e',
      });
      await exited;
      expect(output).toContain('denied by e2e test');
      expect(existsSync(envFile)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 240_000);
});
