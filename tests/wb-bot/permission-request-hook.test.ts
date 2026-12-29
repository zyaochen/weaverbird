import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APPROVAL_REQUEST_STATUS, type ApprovalRequestRecord } from '../../packages/core/src/approval-gate/contracts.js';
import { residentRecordPath, writeResidentRecord } from '../../packages/core/src/resident/registry.js';
import { PLAN_MODE_REASON } from '../../apps/wb-bot/src/approval-gate/hook-main.js';
import { prepareApprovalHookFiles } from '../../apps/wb-bot/src/approval-gate/hook-files.js';
import { ApprovalRequestStore } from '../../apps/wb-bot/src/approval-gate/store.js';
import { renderApprovalRequestCard } from '../../apps/wb-bot/src/approval-gate/cards.js';
import { AskRequestStore } from '../../apps/wb-bot/src/agent-ask/store.js';

let root = '';
let dataDir = '';
let residentDir = '';
let wrapper = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wb-perm-hook-'));
  dataDir = join(root, 'data');
  residentDir = join(root, 'resident');
  wrapper = prepareApprovalHookFiles({ dataDir, hookScriptPath: join(process.cwd(), 'apps/wb-bot/src/approval-gate/hook-main.ts') }).wrapperScriptPath;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Env of a claude started for the first turn; the record says which turn runs now. */
function hookEnv(resident: boolean): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'],
    WB_DATA_DIR: dataDir,
    WB_APPROVAL_RUN_ID: 'run-first',
    WB_APPROVAL_BOT_ID: 'bot',
    WB_APPROVAL_SESSION_ID: 'bot:ou_a:t1',
    WB_APPROVAL_USER_OPEN_ID: 'ou_a',
    WB_APPROVAL_THREAD_ID: 't1',
    WB_APPROVAL_SOURCE_MESSAGE_ID: 'om_first',
    WB_APPROVAL_REPLY_MESSAGE_ID: 'card-first',
    WB_APPROVAL_AGENT_ID: 'claude-code',
    ...(resident ? { WB_RESIDENT_FILE: residentRecordPath(residentDir, 'k1') } : {}),
  };
}

function writeTurn(endedAt?: number): void {
  writeResidentRecord(residentDir, {
    key: 'k1',
    name: 'wb-k1',
    cwd: root,
    launchHash: 'h',
    sessionId: 's1',
    claudePid: 1,
    createdAt: 1,
    lastUsedAt: 1,
    turn: { runId: 'run-now', replyMessageId: 'card-now', sourceMessageId: 'om_now', startedAt: 1, ...(endedAt ? { endedAt } : {}) },
  });
}

type Hook = { pid: number; done: Promise<string> };

function runHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv): Hook {
  const child = spawn(wrapper, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stdin.end(JSON.stringify(payload));
  return { pid: child.pid!, done: new Promise((resolve) => child.once('close', () => resolve(out))) };
}

const bash = { hook_event_name: 'PermissionRequest', permission_mode: 'default', cwd: '/work', tool_name: 'Bash', tool_input: { command: 'touch a.txt' } };

async function pendingRequest(): Promise<ApprovalRequestRecord> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const request = new ApprovalRequestStore(dataDir).listPending()[0];
    if (request) return request;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('no request');
}

function answer(request: ApprovalRequestRecord, approved: boolean): void {
  new ApprovalRequestStore(dataDir).resolve(request.requestId, {
    status: approved ? APPROVAL_REQUEST_STATUS.APPROVED : APPROVAL_REQUEST_STATUS.DENIED,
    reason: approved ? 'approved by configured approver' : 'denied by configured approver',
    resolvedAt: new Date().toISOString(),
    resolvedBy: 'ou_a',
  });
}

describe('PermissionRequest hook', () => {
  it('asks the running turn on a card and lets the tool run once approved', async () => {
    writeTurn();
    const hook = runHook(bash, hookEnv(true));
    const request = await pendingRequest();
    expect(request).toMatchObject({ anchor: 'toolPermission', runId: 'run-now', replyMessageId: 'card-now', toolName: 'Bash', summary: 'touch a.txt', allowedApproverOpenIds: ['ou_a'] });
    expect(request.hookPid).toBeGreaterThan(0);
    answer(request, true);
    expect(JSON.parse(await hook.done)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  }, 30_000);

  it('tells claude the step was refused', async () => {
    writeTurn();
    const hook = runHook(bash, hookEnv(true));
    answer(await pendingRequest(), false);
    const output = JSON.parse(await hook.done) as { hookSpecificOutput: { decision: { behavior: string; message: string } } };
    expect(output.hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'Refused in the chat; this was not run.' });
  }, 30_000);

  it('gives up when the prompt is answered in the terminal', async () => {
    writeTurn();
    const transcript = join(root, 's.jsonl');
    const toolUse = (id: string, command: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const toolResult = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: '' }] } });
    // An earlier identical call that already ran, then the one being asked about.
    writeFileSync(transcript, `${toolUse('t0', 'touch a.txt')}\n${toolResult('t0')}\n${toolUse('t1', 'touch a.txt')}\n`);
    const hook = runHook({ ...bash, transcript_path: transcript }, hookEnv(true));
    const request = await pendingRequest();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(new ApprovalRequestStore(dataDir).get(request.requestId)?.status).toBe('pending_dispatch');
    appendFileSync(transcript, `${toolResult('t1')}\n`);
    expect(await hook.done).toBe('');
    expect(new ApprovalRequestStore(dataDir).get(request.requestId)?.status).toBe('pending_dispatch');
  }, 30_000);

  it('refuses in plan mode without asking', async () => {
    writeTurn();
    const output = await runHook({ ...bash, permission_mode: 'plan', tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } }, hookEnv(true)).done;
    expect(JSON.parse(output).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: PLAN_MODE_REASON });
    expect(new ApprovalRequestStore(dataDir).listPending()).toEqual([]);
  }, 30_000);

  it('leaves the prompt to the terminal outside a running bot turn', async () => {
    expect(await runHook(bash, hookEnv(false)).done).toBe('');
    writeTurn(2);
    expect(await runHook(bash, hookEnv(true)).done).toBe('');
    expect(new ApprovalRequestStore(dataDir).listPending()).toEqual([]);
  }, 30_000);

  it('shows a plan as markdown on the card', () => {
    const store = new ApprovalRequestStore(dataDir);
    const request = store.create({
      runId: 'r', botId: 'b', sessionId: 's', userOpenId: 'ou_a', threadId: 't', sourceMessageId: 'm', replyMessageId: 'c', agentId: 'claude-code', cwd: '/w',
      match: { anchor: 'toolPermission', approverPolicy: 'owner', timeoutMs: 60_000, toolName: 'ExitPlanMode', toolInput: {}, summary: '1. **Add** hello.txt', resource: 'x' },
    });
    const card = JSON.stringify(renderApprovalRequestCard(request));
    expect(card).toContain('方案写好了');
    expect(card).toContain('"content":"1. **Add** hello.txt"');
  });

  it('returns updatedInput and setMode when approving ExitPlanMode', async () => {
    writeTurn();
    const planInput = { plan: '1. Edit a.ts' };
    const hook = runHook(
      { ...bash, tool_name: 'ExitPlanMode', tool_input: planInput },
      { ...hookEnv(true), WB_APPROVAL_PLAN_EXIT_MODE: 'acceptEdits' },
    );
    const request = await pendingRequest();
    expect(request.toolName).toBe('ExitPlanMode');
    answer(request, true);
    expect(JSON.parse(await hook.done)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: planInput,
          updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
        },
      },
    });
  }, 30_000);

  it('lets resident AskUserQuestion pass PreToolUse and answers through PermissionRequest on either side', async () => {
    writeTurn();
    const askInput = { questions: [{ question: 'Which color?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] }] };

    // PreToolUse passes in resident mode so Claude draws its terminal dialog.
    const preOut = await runHook({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'AskUserQuestion', tool_input: askInput }, hookEnv(true)).done;
    expect(preOut).toBe('');
    expect(new AskRequestStore(dataDir).listPending()).toEqual([]);

    // PermissionRequest posts the Feishu question card and hands back answers on allow.
    const askHook = runHook({ hook_event_name: 'PermissionRequest', permission_mode: 'default', cwd: root, tool_name: 'AskUserQuestion', tool_input: askInput }, hookEnv(true));
    const deadline = Date.now() + 20_000;
    let askReq = new AskRequestStore(dataDir).listPending()[0];
    while (!askReq && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      askReq = new AskRequestStore(dataDir).listPending()[0];
    }
    expect(askReq).toBeDefined();
    expect(askReq!.hookPid).toBeGreaterThan(0);
    new AskRequestStore(dataDir).resolve(askReq!.requestId, 'answered', { answers: { 'Which color?': 'Blue' }, answeredBy: 'ou_a' });
    expect(JSON.parse(await askHook.done)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...askInput, answers: { 'Which color?': 'Blue' } } },
      },
    });

    // When answered in the terminal first, the PermissionRequest AskUserQuestion hook exits silently.
    const transcript = join(root, 'ask.jsonl');
    const toolUse = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: askInput }] } });
    const toolResult = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: 'Red' }] } });
    writeFileSync(transcript, `${toolUse}\n`);
    const terminalHook = runHook(
      { hook_event_name: 'PermissionRequest', permission_mode: 'plan', cwd: root, transcript_path: transcript, tool_name: 'AskUserQuestion', tool_input: askInput },
      hookEnv(true),
    );
    const deadline2 = Date.now() + 20_000;
    while (new AskRequestStore(dataDir).listPending().length === 0 && Date.now() < deadline2) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    appendFileSync(transcript, `${toolResult}\n`);
    expect(await terminalHook.done).toBe('');
  }, 30_000);
});

describe('PreToolUse approval', () => {
  it('lets an approved tool run without claude asking again', async () => {
    const hook = runHook({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'Write', tool_input: { file_path: join(root, '.env'), content: 'A=1' } }, hookEnv(false));
    const request = await pendingRequest();
    expect(request.anchor).toBe('envVarChange');
    answer(request, true);
    expect(JSON.parse(await hook.done)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  }, 30_000);
});

describe('hook settings', () => {
  it('registers the hook for claude permission prompts with room for a 15 minute card', () => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'approval-gate', 'claude', 'settings.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>> };
    expect(settings.hooks['PermissionRequest']![0]!.hooks[0]).toMatchObject({ command: wrapper, timeout: 960 });
  });
});
