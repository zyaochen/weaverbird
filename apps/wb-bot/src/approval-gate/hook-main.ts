import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { matchApprovalGate, matchToolPermission } from '../../../../packages/core/src/approval-gate/matcher.js';
import { APPROVAL_REQUEST_STATUS, type ApprovalRequestRecord } from '../../../../packages/core/src/approval-gate/contracts.js';
import { ApprovalRequestStore, readApprovalResolution } from './store.js';
import { writeApprovalAudit } from './audit.js';
import { loadApprovalCodeOwnerConfig, resolveConfiguredCodeOwners } from '../config/approval-code-owners.js';
import { isEntryModule } from '../../../../packages/core/src/util/entry-module.js';
import { ASK_TOOL_NAME, answerAskUserQuestion } from '../agent-ask/hook.js';
import { readResidentRecord, withResidentTurn } from '../../../../packages/core/src/resident/registry.js';
import { PermissionPromptWatch } from '../../../../packages/core/src/resident/permission-watch.js';

type HookPayload = {
  hook_event_name?: string;
  transcript_path?: string;
  cwd?: string;
  permission_mode?: string;
  tool_name?: string;
  tool_input?: unknown;
};

const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;

export function shellCommand(input: unknown): string {
  const command = (input as { command?: unknown } | null)?.command;
  return typeof command === 'string' ? command : '';
}

/**
 * M12-F (2026-08-04 owner-authorized): envVarChange / externalDepUpgrade 的 approver
 * 不应该是触发者本身 (userOpenId), 应该是 config 表里的 owner/admin。
 * 通过 env `WB_APPROVAL_ADMIN_OPEN_IDS` (逗号分隔 ou_*) 读；为空时回退到 [userOpenId]
 * 并在 stderr 留 warn 提示配置缺失 (不 deny,以免 block 合法流程)。
 */
export function resolveAdminApproverOpenIds(env: NodeJS.ProcessEnv, fallbackUserOpenId: string): { approvers: string[]; fallbackNote: string | null } {
  const raw = env['WB_APPROVAL_ADMIN_OPEN_IDS'] ?? '';
  const ids = raw.split(',').map((value) => value.trim()).filter((value) => value && OPEN_ID_PATTERN.test(value));
  if (ids.length === 0) {
    return {
      approvers: [fallbackUserOpenId],
      fallbackNote: 'WB_APPROVAL_ADMIN_OPEN_IDS missing/unset — falling back to [userOpenId]; approval from the requester is a degenerate case, configure the owner set before production.',
    };
  }
  return { approvers: [...new Set(ids)].sort(), fallbackNote: null };
}


export function gitStdout(args: string[], cwd: string): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `git ${args.join(' ')} failed`).trim());
  }
  return result.stdout.trim();
}

export function resolveWriteToMainBranchApprovers(
  cwd: string,
  userOpenId: string,
  env: NodeJS.ProcessEnv = process.env,
  gitRunner: (args: string[], runnerCwd: string) => string = gitStdout,
): string[] {
  const configPath = env['WB_APPROVAL_CODE_OWNER_CONFIG_PATH'];
  if (!configPath) throw new Error('approval code owner config path is missing');
  const config = loadApprovalCodeOwnerConfig({ configPath, env });
  const repoRoot = gitRunner(['rev-parse', '--show-toplevel'], cwd);
  const changedRaw = gitRunner(['diff', '--name-only', 'HEAD^', 'HEAD'], cwd);
  const changedPaths = changedRaw.split('\n').map((line) => line.trim()).filter(Boolean);
  if (changedPaths.length === 0) {
    throw new Error('unable to determine changed paths for writeToMainBranch');
  }
  const codeOwners = resolveConfiguredCodeOwners(config, {
    repoRoot,
    branch: 'main',
    changedPaths,
  });
  return [...new Set([userOpenId, ...codeOwners])].sort();
}

export function readPayload(raw = readFileSync(0, 'utf8')): HookPayload {
  return JSON.parse(raw) as HookPayload;
}

/** Lets the tool run without claude asking again: someone has just approved it on a card. */
function allow(): never {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
  }));
  process.exit(0);
}

function deny(reason: string): never {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
}

type HookOptions = { skipWait?: boolean; gitRunner?: (args: string[], runnerCwd: string) => string };

/** Hook entry for claude: PreToolUse (approval gate, question cards) and PermissionRequest. */
export function runApprovalHook(
  env: NodeJS.ProcessEnv = process.env,
  payload = readPayload(),
  options: HookOptions = {},
): void {
  if (payload.hook_event_name === 'PermissionRequest') {
    runPermissionRequestHook(env, payload, options);
    return;
  }
  runPreToolUseHook(env, payload, options);
}

function runPreToolUseHook(env: NodeJS.ProcessEnv, payload: HookPayload, options: HookOptions): void {
  const dataDir = env['WB_DATA_DIR'];
  const runId = env['WB_APPROVAL_RUN_ID'];
  const botId = env['WB_APPROVAL_BOT_ID'];
  const sessionId = env['WB_APPROVAL_SESSION_ID'];
  const userOpenId = env['WB_APPROVAL_USER_OPEN_ID'];
  const threadId = env['WB_APPROVAL_THREAD_ID'];
  const sourceMessageId = env['WB_APPROVAL_SOURCE_MESSAGE_ID'];
  const replyMessageId = env['WB_APPROVAL_REPLY_MESSAGE_ID'];
  const agentId = env['WB_APPROVAL_AGENT_ID'];
  if (!dataDir || !runId || !botId || !sessionId || !userOpenId || !threadId || !sourceMessageId || !replyMessageId || !agentId) {
    deny('approval gate misconfigured');
  }

  const toolName = payload.tool_name ?? '';
  const toolInput = payload.tool_input;
  if (toolName === ASK_TOOL_NAME) {
    // In a resident tmux session, let PreToolUse pass so Claude draws its terminal dialog;
    // PermissionRequest follows ~60ms later and posts the Feishu card so either side can answer.
    if (residentTurnRunning(env)) process.exit(0);
    const output = answerAskUserQuestion(dataDir, { runId, botId, userOpenId, threadId, replyMessageId, agentId }, toolInput, { skipWait: options.skipWait });
    if (output) process.stdout.write(JSON.stringify(output));
    process.exit(0);
  }
  const match = matchApprovalGate(toolName, toolInput, { cwd: payload.cwd ?? process.cwd() });
  if (!match) {
    process.exit(0);
  }

  let allowedApproverOpenIds = [userOpenId];
  if (match.anchor === 'writeToMainBranch') {
    try {
      allowedApproverOpenIds = resolveWriteToMainBranchApprovers(payload.cwd ?? process.cwd(), userOpenId, env, options.gitRunner);
    } catch (error) {
      deny(error instanceof Error ? error.message : String(error));
    }
  } else if (match.anchor === 'envVarChange' || match.anchor === 'externalDepUpgrade') {
    const resolved = resolveAdminApproverOpenIds(env, userOpenId);
    allowedApproverOpenIds = resolved.approvers;
    if (resolved.fallbackNote) {
      process.stderr.write(`[approval-gate] ${resolved.fallbackNote}\n`);
    }
  }

  const store = new ApprovalRequestStore(dataDir);
  const request = store.create({
    runId,
    botId,
    sessionId,
    userOpenId,
    threadId,
    sourceMessageId,
    replyMessageId,
    agentId,
    cwd: payload.cwd ?? process.cwd(),
    match,
    allowedApproverOpenIds,
    hookPid: process.pid,
  });
  // Left in pending_dispatch: the bot's sweep posts the card and marks it dispatched.
  writeApprovalAudit({ dataDir, request, phase: 'created' });

  if (options.skipWait) {
    return;
  }

  const outcome = waitForResolution(dataDir, store, request);
  if (outcome.approved) allow();
  deny(outcome.reason);
}

function waitForResolution(
  dataDir: string,
  store: ApprovalRequestStore,
  request: ApprovalRequestRecord,
  answeredElsewhere: () => boolean = () => false,
): { approved: boolean; reason: string } {
  while (true) {
    const resolution = readApprovalResolution(dataDir, request.requestId);
    if (!resolution) {
      // Nothing to hand back; the bot sees this process gone and closes the card.
      if (answeredElsewhere()) process.exit(0);
      const expired = store.expireOverdue();
      const matching = expired.find((entry) => entry.requestId === request.requestId);
      if (matching) {
        writeApprovalAudit({ dataDir, request: matching, phase: 'resolved' });
        return { approved: false, reason: matching.resolutionReason ?? 'approval timeout' };
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      continue;
    }
    const resolved = store.get(request.requestId);
    if (resolved) writeApprovalAudit({ dataDir, request: resolved, phase: 'resolved', nowIso: resolution.resolvedAt });
    return { approved: resolution.status === APPROVAL_REQUEST_STATUS.APPROVED, reason: resolution.reason };
  }
}

/** Why a permission prompt was refused without asking: a plan-mode conversation only reads. */
export const PLAN_MODE_REASON = 'This conversation is in plan mode and only reads. Do not run this; give the plan or the answer as your reply.';

type PermissionRequestDecision =
  | {
      behavior: 'allow';
      updatedInput?: unknown;
      updatedPermissions?: Array<{ type: 'setMode'; mode: string; destination: 'session' }>;
    }
  | { behavior: 'deny'; message: string };

const VALID_PLAN_EXIT_MODES = new Set(['default', 'acceptEdits', 'bypassPermissions']);

export function resolvePlanExitMode(env: NodeJS.ProcessEnv, currentPermissionMode?: string): string {
  const fromEnv = env['WB_APPROVAL_PLAN_EXIT_MODE']?.trim();
  if (fromEnv && VALID_PLAN_EXIT_MODES.has(fromEnv)) return fromEnv;
  if (currentPermissionMode && VALID_PLAN_EXIT_MODES.has(currentPermissionMode)) return currentPermissionMode;
  return 'default';
}

function decide(decision: PermissionRequestDecision): never {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
  process.exit(0);
}

/** The turn of a claude the bot keeps running, when one is running now. */
function residentTurnRunning(env: NodeJS.ProcessEnv): boolean {
  const file = env['WB_RESIDENT_FILE'];
  const turn = file ? readResidentRecord(file)?.turn : null;
  return Boolean(turn && !turn.endedAt);
}

/**
 * claude's own permission prompt. In plan mode mutating tools and ExitPlanMode are refused, as
 * `claude -p` would; AskUserQuestion is read-only and still allowed. Inside a claude the bot keeps
 * running, with a turn running, it becomes a card the conversation's owner answers; claude shows
 * its prompt in the terminal meanwhile, and when it is answered there the hook gives up. Anywhere
 * else the hook says nothing and claude asks in its terminal.
 */
function runPermissionRequestHook(env: NodeJS.ProcessEnv, payload: HookPayload, options: HookOptions): void {
  if (payload.permission_mode === 'plan' && payload.tool_name !== ASK_TOOL_NAME) {
    decide({ behavior: 'deny', message: PLAN_MODE_REASON });
  }
  if (!residentTurnRunning(env)) process.exit(0);
  const dataDir = env['WB_DATA_DIR'];
  const runId = env['WB_APPROVAL_RUN_ID'];
  const botId = env['WB_APPROVAL_BOT_ID'];
  const sessionId = env['WB_APPROVAL_SESSION_ID'];
  const userOpenId = env['WB_APPROVAL_USER_OPEN_ID'];
  const threadId = env['WB_APPROVAL_THREAD_ID'];
  const sourceMessageId = env['WB_APPROVAL_SOURCE_MESSAGE_ID'];
  const replyMessageId = env['WB_APPROVAL_REPLY_MESSAGE_ID'];
  const agentId = env['WB_APPROVAL_AGENT_ID'];
  if (!dataDir || !runId || !botId || !sessionId || !userOpenId || !threadId || !sourceMessageId || !replyMessageId || !agentId) {
    process.exit(0);
  }
  const watch = payload.transcript_path ? new PermissionPromptWatch(payload.transcript_path, payload.tool_name ?? '', payload.tool_input) : null;
  if (payload.tool_name === ASK_TOOL_NAME) {
    const output = answerAskUserQuestion(
      dataDir,
      { runId, botId, userOpenId, threadId, replyMessageId, agentId, hookPid: process.pid },
      payload.tool_input,
      {
        skipWait: options.skipWait,
        hookEventName: 'PermissionRequest',
        answeredElsewhere: () => watch?.answered() ?? false,
      },
    );
    if (output) process.stdout.write(JSON.stringify(output));
    process.exit(0);
  }
  const store = new ApprovalRequestStore(dataDir);
  const request = store.create({
    runId,
    botId,
    sessionId,
    userOpenId,
    threadId,
    sourceMessageId,
    replyMessageId,
    agentId,
    cwd: payload.cwd ?? process.cwd(),
    match: matchToolPermission(payload.tool_name ?? '', payload.tool_input),
    allowedApproverOpenIds: [userOpenId],
    hookPid: process.pid,
  });
  writeApprovalAudit({ dataDir, request, phase: 'created' });
  if (options.skipWait) return;
  const outcome = waitForResolution(dataDir, store, request, () => watch?.answered() ?? false);
  if (outcome.approved) {
    // ExitPlanMode needs updatedInput + setMode or Claude's TUI keeps asking to proceed;
    // ordinary tool allows MUST omit unmodified updatedInput so Claude does not re-run safetyCheck.
    if (payload.tool_name === 'ExitPlanMode') {
      decide({
        behavior: 'allow',
        updatedInput: payload.tool_input ?? {},
        updatedPermissions: [{ type: 'setMode', mode: resolvePlanExitMode(env, payload.permission_mode), destination: 'session' }],
      });
    }
    decide({ behavior: 'allow' });
  }
  decide({ behavior: 'deny', message: outcome.reason === 'approval timeout' ? 'Nobody answered in the chat in time; this was not run.' : 'Refused in the chat; this was not run.' });
}

if (isEntryModule(import.meta.url)) {
  // Inside a claude kept running across turns, act for the turn running now.
  runApprovalHook(withResidentTurn(process.env));
}
