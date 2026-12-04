import { spawn } from 'node:child_process';
import { AcpConnection, AcpRpcError, METHOD_NOT_FOUND } from './acp-client.js';
import type { ApprovalCheck } from './acp-bridge.js';
import type { AgentEvent, ErrorCode } from './types.js';

/**
 * Runs one turn against `codex app-server` (JSON-RPC over stdio, the protocol the Codex IDE
 * extension speaks) and reports it as weaverbird AgentEvents. Opt-in alternative to `codex exec`
 * (WB_CODEX_TRANSPORT=app-server): unlike exec, the app-server sends approval requests and
 * request_user_input questions to the client, which this bridge answers through weaverbird's
 * approval hook, so they reach Feishu as cards. The thread id is the continuation token, the same
 * id `codex exec` uses, so either transport can resume the other's thread.
 *
 * codex app-server is marked experimental and request_user_input is under development
 * (codex-cli 0.142).
 */

type JSONRecord = Record<string, unknown>;

function asRecord(value: unknown): JSONRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JSONRecord) : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * `statusMessage` of the PreToolUse hook weaverbird injects into codex. A hook run with this
 * message that completed for a tool call means the approval gate has already vetted that call.
 */
export const CODEX_APPROVAL_GATE_STATUS = 'Checking approval gate';

/** Reasoning efforts codex accepts (`model_reasoning_effort`). */
export const CODEX_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApprovalPolicy = 'untrusted' | 'on-failure' | 'on-request' | 'never';

/**
 * Sandbox and approval policy for a weaverbird consent level; undefined fields keep codex's own
 * config. plan-only matches the exec path's read-only sandbox (CODEX_READ_ONLY_ARGS); auto matches
 * claude's bypassPermissions, with the PreToolUse approval gate still in front of every tool call.
 * codex has no separate "accept edits" mode (writes inside the workspace never ask), so relaxed is
 * the same as normal.
 */
export function codexPolicyFor(consentLevel: string | undefined): { sandbox?: CodexSandboxMode; approvalPolicy?: CodexApprovalPolicy } {
  switch (consentLevel) {
    case 'plan-only':
    case 'strict':
      return { sandbox: 'read-only', approvalPolicy: 'never' };
    case 'normal':
    case 'relaxed':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
    case 'auto':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
    default:
      return {};
  }
}

/** A question as the approval hook's AskUserQuestion handler takes it. */
export type CodexAskQuestion = { question: string; header?: string; options: Array<{ label: string; description?: string }>; multiSelect: false };

/**
 * Puts questions to the user; resolves with the answers keyed by question text, or null when
 * nobody answered (timeout, the run stopping, no way to ask).
 */
export type AskCheck = (request: { questions: CodexAskQuestion[]; cwd: string; signal?: AbortSignal }) => Promise<Record<string, string> | null>;

export type CodexAppServerBridgeOptions = {
  /** The codex command, ending with `app-server` and its `-c` overrides. */
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  images?: string[];
  continuationToken?: string;
  model?: string;
  effort?: string;
  consentLevel?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Asked before codex runs a command or changes files outside what its sandbox allows; false
   * declines. Also tells codex to run the configured hooks without hook trust, which is how the
   * PreToolUse approval gate in the `-c` overrides runs at all.
   */
  approve?: ApprovalCheck;
  /** Answers request_user_input questions; without it they get no answer. */
  ask?: AskCheck;
  emit: (event: AgentEvent) => void;
  log?: (line: string) => void;
};

export type CodexAppServerBridgeRun = {
  /** Resolves with the exit code the bridge process should use. */
  readonly done: Promise<number>;
  /** turn/interrupt, then the turn ends without a terminal event (the runner reports the stop). */
  cancel(): void;
  /** Kills the app-server now. */
  kill(): void;
};

const STDERR_TAIL_MAX = 2000;
const TOOL_OUTPUT_MAX = 4000;
const TOOL_PROGRESS_INTERVAL_MS = 2000;
/** How long a cancelled turn waits for codex to confirm the interrupt; inside the main's 250ms. */
const CANCEL_SETTLE_MS = 200;

function truncate(text: string): string {
  return text.length > TOOL_OUTPUT_MAX ? `${text.slice(0, TOOL_OUTPUT_MAX)}…` : text;
}

/** `/bin/zsh -lc 'git push'` → `git push`; other commands as they are. */
export function unwrapShellCommand(command: string): string {
  const match = command.match(/^\S*\b(?:ba|z|da|k)?sh\s+-l?c\s+'((?:[^']|'\\'')*)'$/);
  return match ? match[1]!.replace(/'\\''/g, '\'') : command;
}

function itemCommand(item: JSONRecord): string {
  return unwrapShellCommand(readString(item['command']) ?? '');
}

type FileChange = { path: string; kind: string };

function fileChanges(item: JSONRecord): FileChange[] {
  const changes = Array.isArray(item['changes']) ? item['changes'] : [];
  return changes
    .map((change) => asRecord(change))
    .filter((change): change is JSONRecord => change !== null && typeof change['path'] === 'string')
    .map((change) => ({ path: change['path'] as string, kind: readString(asRecord(change['kind'])?.['type']) ?? 'update' }));
}

function errorCodeOf(info: unknown): ErrorCode {
  const key = typeof info === 'string' ? info : Object.keys(asRecord(info) ?? {})[0] ?? '';
  if (key === 'unauthorized') return 'auth';
  if (key === 'usageLimitExceeded' || key === 'serverOverloaded') return 'rate_limit';
  if (key === 'contextWindowExceeded') return 'context_length';
  if (/ConnectionFailed|Disconnected|TooManyFailedAttempts/.test(key)) return 'network';
  if (key === 'sandboxError') return 'tool_failure';
  return 'crashed';
}

function turnErrorEvent(error: unknown): AgentEvent {
  const record = asRecord(error) ?? {};
  const message = readString(record['message']) ?? 'codex turn failed';
  const details = readString(record['additionalDetails']);
  const code = errorCodeOf(record['codexErrorInfo']);
  return {
    type: 'error',
    message: details ? `${message}: ${details}` : message,
    code,
    recoverable: code === 'rate_limit' || code === 'network',
  };
}

/**
 * Maps app-server notifications of one turn to AgentEvents: message and reasoning deltas, tool
 * items, and token usage summed over the turn (reported once, when the turn completes).
 */
export class CodexAppServerMapper {
  private readonly announced = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly deltaItems = new Set<string>();
  private readonly lastProgress = new Map<string, number>();
  private lastTextItem: string | undefined;
  private textEmitted = false;
  private inputTokens = 0;
  private outputTokens = 0;
  private sawUsage = false;

  constructor(private readonly now: () => number = Date.now) {}

  map(method: string, params: unknown): AgentEvent[] {
    const record = asRecord(params) ?? {};
    switch (method) {
      case 'item/agentMessage/delta':
        return this.text(readString(record['itemId']) ?? '', readString(record['delta']) ?? '');
      case 'item/reasoning/summaryTextDelta': {
        const delta = readString(record['delta']) ?? '';
        return delta ? [{ type: 'thinking', delta }] : [];
      }
      case 'item/reasoning/summaryPartAdded':
        return [{ type: 'thinking', delta: '\n' }];
      case 'turn/plan/updated': {
        const steps = Array.isArray(record['plan']) ? record['plan'] : [];
        const lines = steps
          .map((step) => asRecord(step))
          .filter((step): step is JSONRecord => step !== null)
          .map((step) => `${step['status'] === 'completed' ? '☑' : '☐'} ${readString(step['step']) ?? ''}`);
        return lines.length > 0 ? [{ type: 'thinking', delta: `计划:\n${lines.join('\n')}\n` }] : [];
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
      case 'item/mcpToolCall/progress': {
        const id = readString(record['itemId']);
        if (!id || !this.announced.has(id) || this.finished.has(id)) return [];
        const last = this.lastProgress.get(id) ?? 0;
        if (this.now() - last < TOOL_PROGRESS_INTERVAL_MS) return [];
        this.lastProgress.set(id, this.now());
        return [{ type: 'tool_progress', id }];
      }
      case 'item/started':
        return this.toolUse(asRecord(record['item']));
      case 'item/completed':
        return this.itemCompleted(asRecord(record['item']));
      case 'thread/tokenUsage/updated': {
        const last = asRecord(asRecord(record['tokenUsage'])?.['last']);
        if (!last) return [];
        this.inputTokens += readNumber(last['inputTokens']) ?? 0;
        this.outputTokens += readNumber(last['outputTokens']) ?? 0;
        this.sawUsage = true;
        return [];
      }
      default:
        return [];
    }
  }

  /** Token usage of the turn so far, if codex reported any. */
  usage(): AgentEvent[] {
    return this.sawUsage ? [{ type: 'usage', inputTokens: this.inputTokens, outputTokens: this.outputTokens }] : [];
  }

  /** Announces a tool item now, e.g. when codex asks approval for it before item/started arrived. */
  announce(item: unknown): AgentEvent[] {
    return this.toolUse(asRecord(item));
  }

  private text(itemId: string, delta: string): AgentEvent[] {
    if (!delta) return [];
    this.deltaItems.add(itemId);
    // Separate agent messages of one turn (commentary, then the answer) by a blank line.
    const separator = this.textEmitted && this.lastTextItem !== itemId ? '\n\n' : '';
    this.lastTextItem = itemId;
    this.textEmitted = true;
    return [{ type: 'text', delta: `${separator}${delta}` }];
  }

  private toolUse(item: JSONRecord | null): AgentEvent[] {
    const id = readString(item?.['id']);
    if (!item || !id || this.announced.has(id)) return [];
    const type = readString(item['type']);
    let event: AgentEvent | null = null;
    if (type === 'commandExecution') {
      event = { type: 'tool_use', id, name: 'shell', input: { command: itemCommand(item) } };
    } else if (type === 'fileChange') {
      const changes = fileChanges(item);
      event = { type: 'tool_use', id, name: 'apply_patch', input: { path: changes.map((change) => change.path).join(', '), changes } };
    } else if (type === 'mcpToolCall') {
      const name = `${readString(item['server']) ?? 'mcp'}.${readString(item['tool']) ?? 'tool'}`;
      event = { type: 'tool_use', id, name, input: item['arguments'] ?? {} };
    }
    if (!event) return [];
    this.announced.add(id);
    return [event];
  }

  private itemCompleted(item: JSONRecord | null): AgentEvent[] {
    const id = readString(item?.['id']);
    if (!item || !id) return [];
    const type = readString(item['type']);
    if (type === 'agentMessage') {
      // A message that arrived whole, without deltas.
      return this.deltaItems.has(id) ? [] : this.text(id, readString(item['text']) ?? '');
    }
    if (this.finished.has(id)) return [];
    const status = readString(item['status']) ?? '';
    let result: AgentEvent | null = null;
    if (type === 'commandExecution') {
      const exitCode = readNumber(item['exitCode']);
      const output = readString(item['aggregatedOutput']) ?? '';
      result = {
        type: 'tool_result',
        id,
        output: truncate(output || `status=${status} exit_code=${exitCode ?? '-'}`),
        isError: status === 'failed' || status === 'declined' || (exitCode !== undefined && exitCode !== 0),
      };
    } else if (type === 'fileChange') {
      const lines = fileChanges(item).map((change) => `${change.kind} ${change.path}`);
      result = { type: 'tool_result', id, output: truncate(lines.join('\n') || `status=${status}`), isError: status === 'failed' || status === 'declined' };
    } else if (type === 'mcpToolCall') {
      const error = readString(asRecord(item['error'])?.['message']);
      const value = item['result'];
      const output = error ?? (value === undefined || value === null ? '' : JSON.stringify(value));
      result = { type: 'tool_result', id, output: truncate(output || `status=${status}`), isError: status === 'failed' || error !== undefined };
    }
    if (!result) return [];
    this.finished.add(id);
    return [...this.toolUse(item), result];
  }
}

/** Questions of a request_user_input call as the approval hook's AskUserQuestion input. */
export function askQuestionsOf(params: unknown): Array<CodexAskQuestion & { id: string }> {
  const questions = asRecord(params)?.['questions'];
  if (!Array.isArray(questions)) return [];
  return questions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is JSONRecord => entry !== null && typeof entry['id'] === 'string' && typeof entry['question'] === 'string')
    .map((entry) => {
      const options = (Array.isArray(entry['options']) ? entry['options'] : [])
        .map((option) => asRecord(option))
        .filter((option): option is JSONRecord => option !== null && typeof option['label'] === 'string')
        .map((option) => {
          const description = readString(option['description']);
          return description ? { label: option['label'] as string, description } : { label: option['label'] as string };
        });
      const header = readString(entry['header']);
      return { id: entry['id'] as string, question: entry['question'] as string, ...(header ? { header } : {}), options, multiSelect: false as const };
    });
}

/** Answers keyed by question text → request_user_input answers keyed by question id. */
export function codexAnswersOf(questions: ReadonlyArray<{ id: string; question: string }>, answers: Record<string, string> | null): { answers: Record<string, { answers: string[] }> } {
  const out: Record<string, { answers: string[] }> = {};
  if (answers) {
    for (const question of questions) {
      const answer = answers[question.question];
      // Questions are single-select, so an answer is one choice or one free text; it is kept whole.
      if (typeof answer === 'string' && answer.trim()) out[question.id] = { answers: [answer] };
    }
  }
  return { answers: out };
}

function describeFailure(error: unknown): string {
  if (error instanceof AcpRpcError) return `codex app-server 返回错误: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function startCodexAppServerBridge(options: CodexAppServerBridgeOptions): CodexAppServerBridgeRun {
  const { cwd, emit } = options;
  const log = options.log ?? (() => {});
  const planOnly = options.consentLevel === 'plan-only' || options.consentLevel === 'strict';
  const policy = codexPolicyFor(options.consentLevel);
  const mapper = new CodexAppServerMapper();
  let threadId: string | undefined;
  let turnId: string | undefined;
  /** Token usage that arrived before turn/start answered with the turn id; sorted out once it has. */
  const earlyUsage: Array<{ turnId: unknown; params: unknown }> = [];
  let cancelled = false;
  let interruptSent = false;
  let lastError: AgentEvent | undefined;
  /** Hook runs of the approval gate that let a tool call through, by run id (ends with the item id). */
  const gatePassed = new Set<string>();
  /** File changes by item id; approval requests for them carry no paths. */
  const changesByItem = new Map<string, JSONRecord>();
  const pendingChecks = new Set<() => void>();
  let resolveTurn: (params: JSONRecord) => void = () => {};
  const turnCompleted = new Promise<JSONRecord>((resolve) => { resolveTurn = resolve; });

  const child = spawn(options.command, options.args, { cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', (error) => log(`app-server stdin: ${error.message}`));
  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_MAX);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  /** Runs a check that a cancelled turn stops waiting for. */
  const abortable = async <T>(check: (signal: AbortSignal) => Promise<T>, onAbort: T): Promise<T> => {
    const controller = new AbortController();
    let abort = () => {};
    const aborted = new Promise<T>((resolve) => { abort = () => { controller.abort(); resolve(onAbort); }; });
    pendingChecks.add(abort);
    try {
      return await Promise.race([check(controller.signal), aborted]);
    } finally {
      pendingChecks.delete(abort);
    }
  };

  const gateVetted = (itemId: string) => [...gatePassed].some((runId) => runId.endsWith(`:${itemId}`));

  const decideApproval = async (method: string, params: unknown): Promise<unknown> => {
    const request = asRecord(params) ?? {};
    const itemId = readString(request['itemId']) ?? '';
    if (cancelled) return { decision: 'cancel' };
    if (planOnly) {
      log(`declined ${method} ${itemId}: plan-only`);
      return { decision: 'decline' };
    }
    // The PreToolUse gate already showed (and the user answered) any card this call needs;
    // what codex asks now is only to leave its sandbox.
    if (gateVetted(itemId)) {
      log(`accepted ${method} ${itemId}: approval gate already passed`);
      return { decision: 'accept' };
    }
    if (!options.approve) {
      log(`declined ${method} ${itemId}: no approval hook to ask`);
      return { decision: 'decline' };
    }
    const approve = options.approve;
    const tools: Array<{ toolName: string; toolInput: JSONRecord }> = [];
    if (method === 'item/commandExecution/requestApproval') {
      const command = unwrapShellCommand(readString(request['command']) ?? '');
      for (const event of mapper.announce({ type: 'commandExecution', id: itemId, command })) emit(event);
      tools.push({ toolName: 'Bash', toolInput: { command } });
    } else {
      const item = changesByItem.get(itemId);
      const changes = item ? fileChanges(item) : [];
      if (item) for (const event of mapper.announce(item)) emit(event);
      const grantRoot = readString(request['grantRoot']);
      for (const change of changes) tools.push({ toolName: change.kind === 'update' ? 'Edit' : 'Write', toolInput: { file_path: change.path } });
      if (tools.length === 0) tools.push({ toolName: 'Write', toolInput: { file_path: grantRoot ?? '' } });
    }
    let allow = true;
    for (const tool of tools) {
      allow = await abortable((signal) => approve({ ...tool, cwd: readString(request['cwd']) ?? cwd, signal }), false);
      if (!allow) break;
    }
    if (cancelled) return { decision: 'cancel' };
    log(`${allow ? 'accepted' : 'declined'} ${method} ${itemId}`);
    return { decision: allow ? 'accept' : 'decline' };
  };

  const answerQuestions = async (params: unknown): Promise<unknown> => {
    const questions = askQuestionsOf(params);
    const itemId = readString(asRecord(params)?.['itemId']) ?? `ask-${Date.now()}`;
    if (cancelled || questions.length === 0 || !options.ask) {
      if (!options.ask) log('request_user_input left unanswered: no approval hook to ask');
      return { answers: {} };
    }
    const ask = options.ask;
    const shown = questions.map(({ id: _id, ...question }) => question);
    // The card shows a pending AskUserQuestion as "waiting for your answer".
    emit({ type: 'tool_use', id: itemId, name: 'AskUserQuestion', input: { questions: shown } });
    const answers = await abortable((signal) => ask({ questions: shown, cwd, signal }), null);
    const reply = codexAnswersOf(questions, answers);
    const answered = Object.keys(reply.answers).length > 0;
    emit({
      type: 'tool_result',
      id: itemId,
      output: answered ? questions.map((q) => `${q.question} → ${reply.answers[q.id]?.answers.join(', ') ?? ''}`).join('\n') : '没有收到回答',
      isError: !answered,
    });
    return reply;
  };

  const connection = new AcpConnection(child.stdout, child.stdin, {
    onNotification(method, params) {
      const record = asRecord(params) ?? {};
      if (threadId && typeof record['threadId'] === 'string' && record['threadId'] !== threadId) return;
      if (method === 'turn/completed') {
        const turn = asRecord(record['turn']) ?? {};
        if (turnId && turn['id'] !== turnId) return;
        resolveTurn(turn);
        return;
      }
      if (method === 'error') {
        if (record['willRetry'] === true) {
          log(`codex will retry: ${readString(asRecord(record['error'])?.['message']) ?? ''}`);
          return;
        }
        lastError = turnErrorEvent(record['error']);
        return;
      }
      if (method === 'warning' || method === 'configWarning' || method === 'deprecationNotice') {
        log(`${method}: ${readString(record['message']) ?? readString(record['summary']) ?? JSON.stringify(record)}`);
        return;
      }
      if (method === 'hook/completed') {
        const run = asRecord(record['run']);
        if (run?.['eventName'] === 'preToolUse' && run['statusMessage'] === CODEX_APPROVAL_GATE_STATUS && run['status'] === 'completed' && typeof run['id'] === 'string') {
          gatePassed.add(run['id']);
        }
        return;
      }
      // Usage replayed for an earlier turn is skipped. The turn's own usage can come in before
      // turn/start's answer has been read, so it waits for the turn id.
      if (method === 'thread/tokenUsage/updated' && !turnId) {
        earlyUsage.push({ turnId: record['turnId'], params });
        return;
      }
      if (method === 'thread/tokenUsage/updated' && record['turnId'] !== turnId) return;
      if (method === 'item/started') {
        const item = asRecord(record['item']);
        if (item?.['type'] === 'fileChange' && typeof item['id'] === 'string') changesByItem.set(item['id'], item);
      }
      for (const event of mapper.map(method, params)) emit(event);
    },
    async onRequest(method, params) {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return decideApproval(method, params);
      if (method === 'item/tool/requestUserInput') return answerQuestions(params);
      // Requests weaverbird has no way to put to the user are declined rather than left hanging.
      if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null };
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'denied' };
      throw new AcpRpcError(METHOD_NOT_FOUND, `${method} is not offered by this client`);
    },
  });
  child.once('error', (error) => connection.close(error));
  void exited.then(({ code, signal }) => connection.close(new Error(`codex app-server exited (${signal ?? `code ${code}`}) before finishing the turn`)));

  const interrupt = () => {
    if (interruptSent || !threadId || !turnId) return;
    interruptSent = true;
    connection.request('turn/interrupt', { threadId, turnId }).catch((error: unknown) => log(`turn/interrupt failed: ${describeFailure(error)}`));
  };

  const openThread = async (): Promise<string | undefined> => {
    await connection.request('initialize', {
      clientInfo: { name: 'weaverbird', title: 'Weaverbird', version: '1' },
      capabilities: { experimentalApi: true },
    });
    connection.notify('initialized', undefined);
    const settings = {
      cwd,
      ...(policy.approvalPolicy ? { approvalPolicy: policy.approvalPolicy } : {}),
      ...(policy.sandbox ? { sandbox: policy.sandbox } : {}),
      ...(options.model ? { model: options.model } : {}),
      // The approval gate is a PreToolUse hook from `-c`; codex skips untrusted hooks unless told
      // otherwise, and app-server takes this only per thread (not as a `-c` override).
      ...(options.approve ? { config: { bypass_hook_trust: true } } : {}),
    };
    const token = options.continuationToken;
    if (token) {
      try {
        const resumed = asRecord(await connection.request('thread/resume', { ...settings, threadId: token, excludeTurns: true }));
        threadId = readString(asRecord(resumed?.['thread'])?.['id']) ?? token;
        return readString(resumed?.['model']);
      } catch (error) {
        log(`resuming thread ${token} failed: ${describeFailure(error)}`);
        emit({ type: 'thinking', delta: '(上次的会话接不上了, 这一轮从新会话开始)\n' });
      }
    }
    const started = asRecord(await connection.request('thread/start', settings));
    const id = readString(asRecord(started?.['thread'])?.['id']);
    if (!id) throw new Error('codex app-server returned no thread id');
    threadId = id;
    return readString(started?.['model']);
  };

  const runTurn = async (): Promise<number> => {
    try {
      const model = await openThread();
      emit({ type: 'system', continuationToken: threadId, cwd, ...(model ? { model } : {}) });
      if (cancelled) return 130;
      const input = [
        { type: 'text', text: options.prompt, text_elements: [] },
        ...(options.images ?? []).map((path) => ({ type: 'localImage', path })),
      ];
      const started = asRecord(await connection.request('turn/start', {
        threadId,
        input,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
      }));
      turnId = readString(asRecord(started?.['turn'])?.['id']);
      for (const early of earlyUsage.splice(0)) {
        if (turnId && early.turnId === turnId) for (const event of mapper.map('thread/tokenUsage/updated', early.params)) emit(event);
      }
      if (cancelled) {
        interrupt();
        return 130;
      }
      const turn = await Promise.race([
        turnCompleted,
        exited.then(({ code, signal }) => { throw new Error(`codex app-server exited (${signal ?? `code ${code}`}) before finishing the turn`); }),
      ]);
      if (cancelled) return 130;
      const status = readString(turn['status']);
      if (status === 'completed') {
        for (const event of mapper.usage()) emit(event);
        emit({ type: 'done', continuationToken: threadId });
        return 0;
      }
      for (const event of mapper.usage()) emit(event);
      if (status === 'interrupted') {
        emit({ type: 'error', message: 'codex 中断了这一轮', recoverable: true, code: 'crashed' });
        return 1;
      }
      emit(turn['error'] ? turnErrorEvent(turn['error']) : lastError ?? { type: 'error', message: `codex turn ended: ${status ?? 'unknown'}`, code: 'crashed', recoverable: false });
      return 1;
    } catch (error) {
      if (cancelled) return 130;
      let lastLine: string | undefined;
      if (!(error instanceof AcpRpcError)) {
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500).unref())]);
        lastLine = stderrTail.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').at(-1)?.trim();
      }
      const message = describeFailure(error);
      emit({ type: 'error', message: lastLine ? `${message}: ${lastLine}` : message, code: 'crashed', recoverable: false });
      return 1;
    }
  };

  const shutdown = async (): Promise<void> => {
    child.stdin.end();
    const wait = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref())]);
    if (await wait(300)) return;
    child.kill('SIGTERM');
    if (await wait(1000)) return;
    child.kill('SIGKILL');
  };

  const done = runTurn().then(async (code) => {
    await shutdown();
    return code;
  });

  return {
    done,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const abort of pendingChecks) abort();
      pendingChecks.clear();
      interrupt();
      // Give codex a moment to end the turn as interrupted (so its rollout records it), then stop
      // waiting either way.
      setTimeout(() => resolveTurn({ status: 'interrupted' }), CANCEL_SETTLE_MS).unref();
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
  };
}
