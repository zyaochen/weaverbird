import { spawn } from 'node:child_process';
import { AcpConnection, AcpRpcError, METHOD_NOT_FOUND } from './acp-client.js';
import { ACP_READ_ONLY_KINDS, AcpUpdateMapper, acpToolCallText, acpToolForApproval } from './acp-mapper.js';
import type { AgentEvent } from './types.js';

/**
 * Runs one prompt turn against an ACP agent and reports it as weaverbird AgentEvents. The
 * bridge is the ACP client: it starts the agent, opens or resumes the session (the session id
 * is the continuation token), sends the prompt and answers the agent's permission requests.
 * It offers no fs / terminal methods, so the agent uses its own tools.
 */

type JSONRecord = Record<string, unknown>;

function asRecord(value: unknown): JSONRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JSONRecord) : null;
}

export const ACP_PROTOCOL_VERSION = 1;

/** `signal` aborts when the turn is cancelled; the check should stop waiting and clean up. */
export type ApprovalCheck = (request: { toolName: string; toolInput: JSONRecord; cwd: string; signal?: AbortSignal }) => Promise<boolean>;

export type AcpBridgeOptions = {
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  continuationToken?: string;
  /** 'plan-only' rejects every tool call that is not a read; anything else allows them. */
  consentLevel?: string;
  env?: NodeJS.ProcessEnv;
  /** Asked before allowing a command or file change; false rejects it. */
  approve?: ApprovalCheck;
  emit: (event: AgentEvent) => void;
  log?: (line: string) => void;
};

export type AcpBridgeRun = {
  /** Resolves with the exit code the bridge process should use. */
  readonly done: Promise<number>;
  /** session/cancel, then the turn ends without a terminal event (the runner reports the stop). */
  cancel(): void;
  /** Kills the agent process now. */
  kill(): void;
};

type SessionMode = { id: string; name?: string };

/** How much of the agent's stderr is kept for the crash message. */
const STDERR_TAIL_MAX = 2000;

const STOP_REASON_TEXT: Record<string, string> = {
  max_tokens: 'agent 的回答超出了 token 上限, 这一轮停了',
  max_turn_requests: 'agent 这一轮的工具调用次数到了上限',
  refusal: 'agent 拒绝继续这个请求',
  cancelled: 'agent 取消了这一轮',
};

function planModeOf(modes: unknown): SessionMode | undefined {
  const state = asRecord(modes);
  const available = Array.isArray(state?.['availableModes']) ? state['availableModes'] as SessionMode[] : [];
  return available.find((mode) => /plan|read.?only/i.test(`${mode.id} ${mode.name ?? ''}`));
}

/**
 * The agent's ask-before-acting mode (`default`, `ask` or `manual`). With an approval hook the
 * bridge switches to it, because an agent only sends permission requests, and so only reaches
 * the hook, in such a mode; in its own auto mode commands would run past the approval cards.
 */
function askModeOf(modes: unknown): SessionMode | undefined {
  const state = asRecord(modes);
  const available = Array.isArray(state?.['availableModes']) ? state['availableModes'] as SessionMode[] : [];
  return available.find((mode) => /^(default|ask|manual)$/i.test(mode.id));
}

function describeFailure(error: unknown): string {
  if (error instanceof AcpRpcError) {
    if (error.code === -32000) return `agent 要求先登录 (${error.message}): 在终端里登录一次这个 agent; 用 API key 或网关的话, 把凭证变量名写进 WB_ACP_ENV, 或在 WB_ACP_AGENTS 里换成设好凭证的包装脚本`;
    return `agent 返回错误: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function startAcpBridge(options: AcpBridgeOptions): AcpBridgeRun {
  const { cwd, emit } = options;
  const log = options.log ?? (() => {});
  const planOnly = options.consentLevel === 'plan-only';
  const mapper = new AcpUpdateMapper();
  let sessionId: string | undefined;
  let replaying = false;
  let cancelled = false;
  /** Set when, in plan-only, the agent asked to leave plan mode and its plan became the answer. */
  let planShown = false;
  const pendingPermissions = new Set<() => void>();

  const child = spawn(options.command, options.args, { cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', (error) => log(`agent stdin: ${error.message}`));
  // The agent's stderr goes to ours as is; its tail explains a crash on the card.
  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_MAX);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  const decidePermission = async (params: unknown): Promise<unknown> => {
    const cancelledOutcome = { outcome: { outcome: 'cancelled' } };
    const request = asRecord(params);
    const toolCall = asRecord(request?.['toolCall']) ?? {};
    const choices = (Array.isArray(request?.['options']) ? request['options'] : []) as Array<{ optionId: string; kind?: string }>;
    if (cancelled) return cancelledOutcome;
    for (const event of mapper.flush(toolCall)) emit(event);
    const kind = typeof toolCall['kind'] === 'string' ? toolCall['kind'] : undefined;
    let allow = true;
    if (planOnly) {
      allow = kind !== undefined && ACP_READ_ONLY_KINDS.has(kind);
      // Asking to leave plan mode comes with the plan: show it as the answer and stay in plan mode.
      const plan = kind === 'switch_mode' ? acpToolCallText(toolCall) : '';
      if (plan) {
        emit({ type: 'text', delta: `${plan}\n` });
        planShown = true;
      }
    } else if (options.approve) {
      const tool = acpToolForApproval(toolCall);
      if (tool) {
        const controller = new AbortController();
        let abort = () => {};
        const aborted = new Promise<boolean>((resolve) => { abort = () => { controller.abort(); resolve(false); }; });
        pendingPermissions.add(abort);
        try {
          allow = await Promise.race([options.approve({ ...tool, cwd, signal: controller.signal }), aborted]);
        } finally {
          pendingPermissions.delete(abort);
        }
      }
    }
    if (cancelled) return cancelledOutcome;
    const pick = (...kinds: string[]) => kinds.map((k) => choices.find((choice) => choice.kind === k)).find(Boolean);
    const choice = allow ? pick('allow_once', 'allow_always') : pick('reject_once', 'reject_always');
    log(`permission ${allow ? 'allowed' : 'rejected'}: ${kind ?? '-'} ${String(toolCall['title'] ?? '')}`);
    return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : cancelledOutcome;
  };

  const connection = new AcpConnection(child.stdout, child.stdin, {
    onNotification(method, params) {
      if (method !== 'session/update' || replaying) return;
      const notification = asRecord(params);
      if (sessionId && notification?.['sessionId'] !== sessionId) return;
      for (const event of mapper.map(notification?.['update'])) emit(event);
    },
    async onRequest(method, params) {
      if (method === 'session/request_permission') return decidePermission(params);
      throw new AcpRpcError(METHOD_NOT_FOUND, `${method} is not offered by this client`);
    },
  });
  child.once('error', (error) => connection.close(error));
  void exited.then(({ code, signal }) => connection.close(new Error(`agent exited (${signal ?? `code ${code}`}) before finishing the turn`)));

  const openSession = async (): Promise<unknown> => {
    const init = asRecord(await connection.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'weaverbird', version: '1' },
    }));
    if (init?.['protocolVersion'] !== ACP_PROTOCOL_VERSION) {
      throw new Error(`agent speaks ACP version ${String(init?.['protocolVersion'])}, weaverbird speaks ${ACP_PROTOCOL_VERSION}`);
    }
    const caps = asRecord(init['agentCapabilities']) ?? {};
    const token = options.continuationToken;
    const sessionParams = { cwd, mcpServers: [] };
    if (token) {
      try {
        if (asRecord(caps['sessionCapabilities'])?.['resume']) {
          const resumed = asRecord(await connection.request('session/resume', { ...sessionParams, sessionId: token }));
          sessionId = token;
          return resumed?.['modes'];
        }
        if (caps['loadSession'] === true) {
          // session/load replays the history as session/update; it is already on earlier cards.
          replaying = true;
          const loaded = asRecord(await connection.request('session/load', { ...sessionParams, sessionId: token }));
          sessionId = token;
          return loaded?.['modes'];
        }
        log('agent cannot resume sessions; starting a new one');
      } catch (error) {
        log(`resuming session ${token} failed: ${describeFailure(error)}`);
        emit({ type: 'thinking', delta: '(上次的会话接不上了, 这一轮从新会话开始)\n' });
      } finally {
        replaying = false;
      }
    }
    const created = asRecord(await connection.request('session/new', sessionParams));
    if (typeof created?.['sessionId'] !== 'string') throw new Error('agent returned no sessionId');
    sessionId = created['sessionId'];
    return created['modes'];
  };

  const runTurn = async (): Promise<number> => {
    try {
      const modes = await openSession();
      emit({ type: 'system', continuationToken: sessionId, cwd });
      const mode = planOnly ? planModeOf(modes) : options.approve ? askModeOf(modes) : undefined;
      if (mode && mode.id !== asRecord(modes)?.['currentModeId']) {
        await connection.request('session/set_mode', { sessionId, modeId: mode.id })
          .catch((error: unknown) => log(`set_mode ${mode.id} failed: ${describeFailure(error)}`));
      }
      if (cancelled) return 130;
      const response = asRecord(await connection.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: options.prompt }] }));
      if (cancelled) return 130;
      const stopReason = typeof response?.['stopReason'] === 'string' ? response['stopReason'] : 'end_turn';
      // Some agents end the turn as cancelled once leaving plan mode is refused; the plan is the answer.
      if (stopReason === 'end_turn' || (stopReason === 'cancelled' && planShown)) {
        emit({ type: 'done', continuationToken: sessionId });
        return 0;
      }
      emit({ type: 'error', message: STOP_REASON_TEXT[stopReason] ?? `agent stopped: ${stopReason}`, recoverable: true });
      return 1;
    } catch (error) {
      if (cancelled) return 130;
      // An agent that died says why on stderr; an error response from a live agent already says it.
      let lastLine: string | undefined;
      if (!(error instanceof AcpRpcError)) {
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500).unref())]);
        lastLine = stderrTail.trim().split('\n').at(-1)?.trim();
      }
      emit({ type: 'error', message: lastLine ? `${describeFailure(error)}: ${lastLine}` : describeFailure(error), code: 'crashed', recoverable: false });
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
      for (const abort of pendingPermissions) abort();
      pendingPermissions.clear();
      if (sessionId) connection.notify('session/cancel', { sessionId });
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
  };
}
