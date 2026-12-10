import { CODEX_READ_ONLY_ARGS } from '../../../../packages/core/src/index.js';
import { CLAUDE_PARTIAL_MESSAGES_FLAG } from '../../../../packages/core/src/agent/claude-code.js';

/** The model claude runs use without /model, for display in /model. */
export function configuredClaudeModel(): { configuredModel?: string } {
  const model = process.env['ANTHROPIC_MODEL'] || extractModelFromArgs((process.env['WB_CLAUDE_COMMAND'] ?? '').trim().split(/\s+/));
  return model ? { configuredModel: model } : {};
}

/**
 * 从 args 数组里抽 `--model` 的值. 支持 4 种 form:
 *   --model gpt-5.4         (separated)
 *   --model=gpt-5.4         (equal-sign)
 *   -m gpt-5.4              (short)
 *   -mgpt-5.4               (short concat)
 *
 * 用于把用户在 `WB_CLAUDE_COMMAND` 里写的 model 自动 propagate 到 child env
 * 作 `ANTHROPIC_MODEL`. 背景: claude-code `--print --output-format stream-json`
 * mode 某些版本不 honor CLI `--model` flag, 需要 env var 兜底. 同时 wrapper
 * `claude-w` wrapper 在 has_model_flag=1 path 下不 export ANTHROPIC_MODEL,
 * 所以 wb-bot 必须自己补这一步, 让用户单一 source of truth (WB_CLAUDE_COMMAND).
 *
 * 测试见 `tests/wb-bot/build-agent-args.test.ts`.
 */
export function extractModelFromArgs(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === '--model' || a === '-m') {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) return next;
    }
    if (a.startsWith('--model=')) return a.slice('--model='.length) || undefined;
    if (a.startsWith('-m') && a.length > 2 && !a.startsWith('--')) return a.slice(2);
  }
  return undefined;
}

/**
 * 从 args 数组里把 `--model` / `-m` (含 4 种 form) 移除. 用于 codex 路径:
 * `WB_CODEX_COMMAND="codex --model X"` 时, head=`codex`, prepend=[`--model`,`X`].
 * core CodexAgent 把 `--model` splice 进 `exec` 子命令的固定位置, prepend 里再带一份就
 * 重复且位置错. 抽出 model 到 buildAgentArgs 的 6th 参数后, 必须把 prepend 里的剥掉.
 *
 * 与 `extractModelFromArgs` 解析规则保持对称. 测试见 `tests/wb-bot/codex-argv-alignment.test.ts`.
 */
export function stripModelArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) { out.push(a as unknown as string); continue; }
    if (a === '--model' || a === '-m') {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) {
        i++;
        continue;
      }
      continue;
    }
    if (a.startsWith('--model=')) continue;
    if (a.startsWith('-m') && a.length > 2 && !a.startsWith('--')) continue;
    out.push(a);
  }
  return out;
}

/**
 * The claude flags that set how a session runs, the same for `claude -p` and a claude kept
 * running in tmux: model, effort, permission mode and the appended system prompt.
 */
export function claudeLaunchArgs(
  consentLevel?: string,
  model?: string,
  extras: { effort?: string; systemNote?: string; asksInChat?: boolean } = {},
): string[] {
  const args: string[] = [];
  // A /model override comes after any --model in WB_CLAUDE_COMMAND, and the last one wins.
  const claudeModel = model ?? process.env['ANTHROPIC_MODEL'];
  if (claudeModel) args.push('--model', claudeModel);
  if (extras.effort) args.push('--effort', extras.effort);
  args.push(
    '--permission-mode',
    consentLevel === 'auto'
      ? 'bypassPermissions'
      : consentLevel === 'relaxed'
        ? 'acceptEdits'
        : consentLevel === 'plan-only'
          ? 'plan'
          : 'default',
  );
  // A claude kept running in tmux asks its permission prompts on cards, so `normal` and
  // `relaxed` keep them; `claude -p` cannot ask, and skips them.
  const asks = extras.asksInChat && (consentLevel === 'normal' || consentLevel === 'relaxed');
  if (consentLevel !== 'plan-only' && !asks) {
    args.push('--dangerously-skip-permissions');
  }
  // Append optional system prompt from env (e.g. fail-fast guidance for
  // internal-auth tools 这类). 不动 contract (RunRequest/ConsentLevel), pure
  // claude CLI passthrough. 多行 prompt 用 dotenv multi-line 语法或 \\n escape.
  const appendSysPrompt = [process.env['WB_CLAUDE_APPEND_SYSTEM_PROMPT'], extras.systemNote]
    .filter((part): part is string => Boolean(part?.trim())).join('\n\n');
  if (appendSysPrompt) {
    args.push('--append-system-prompt', appendSysPrompt);
  }
  return args;
}

/**
 * 构造传给 claude-code / codex CLI 的 argv.
 *
 * **wb-bot invariant**: wb-bot 永远 backend 进程, 通过 `spawn` + `stdio: ['ignore', file, file]`
 * + `detached: true` 起 agent CLI 子进程, **永远无 TTY 无 stdin**. 任何 claude / codex 自身的
 * startup-phase interactive prompt (workspace trust / model picker / etc) 都会 hang 子进程,
 * 导致主进程 `for await events.ndjson` 永远阻塞 → 飞书卡片冻在 "running · 00:00".
 *
 * 因此 claude-code 路径下, 除 `consentLevel === 'plan-only'` 之外, 一律附加
 * `--dangerously-skip-permissions` 屏蔽所有 startup-phase prompt. consent gating
 * 由 wb-bot 自身的 `ConsentLevel` contract 统一管 (per `AgentAdapter`), 不依赖
 * claude 自身的 trust/permission UI.
 *
 * 例外 `plan-only`: 该模式 claude 仅产 plan 不执行任何工具, trust 风险 = 0, 保留
 * `--permission-mode plan` 即足够.
 *
 * `strict` consent (core ConsentLevel 5 档之一) 在 wb-bot 入口 (config/bot-env.ts
 * normalizeBotConsentLevel) 已 alias 为 `plan-only` — 因为 strict 语义 = "ask me
 * for everything" 在无 TTY 环境无法兑现. 这里 buildAgentArgs 只看到 4 档,
 * 不需要单独处理 strict. 完整 contract 说明: docs/product-strategy.md
 * "Consent contract in wb-bot (no-TTY invariant)".
 *
 * 测试见 `tests/wb-bot/build-agent-args.test.ts`.
 */
export function buildAgentArgs(
  agentId: string,
  prompt: string,
  cwd: string,
  continuationToken?: string,
  consentLevel?: string,
  model?: string,
  images: readonly string[] = [],
  extras: { effort?: string; systemNote?: string; fork?: string } = {},
): string[] {
  void cwd;
  if (agentId === 'claude-code') {
    const args = ['--print', '--output-format', 'stream-json', '--verbose', CLAUDE_PARTIAL_MESSAGES_FLAG];
    if (continuationToken) args.push('--resume', continuationToken);
    // /fork, /rewind and /btw: run on a copy of the session (cut after a message), leaving it as it was.
    if (continuationToken && extras.fork) {
      args.push('--fork-session');
      if (extras.fork !== 'tip') args.push('--resume-session-at', extras.fork);
    }
    args.push(...claudeLaunchArgs(consentLevel, model, extras), prompt);
    return args;
  }
  // codex: mirror core CodexAgent.buildProcessSpec (packages/core/src/agent/codex.ts:186-196).
  // 1. argv 形态: `exec [--model M] --json --skip-git-repo-check -`
  //    或 resume: `exec resume --json [--model M] --skip-git-repo-check <token> -`
  // 2. prompt **不在 argv**, 由 caller 通过 stdin pipe 写给 grandchild
  //    (RunSpec.stdinInput → wb-runner stdio[0]='pipe' + child.stdin.end(prompt+'\n')).
  // 3. trailing `-` 是 codex 约定: read prompt from stdin.
  // 之前 `--quiet -p <prompt>` argv 是 latent bug — codex 在该模式不吐 JSON stream,
  // wb-runner 的 events.ndjson 永远拿不到 done event, 卡片冻在 running.
  // 不要在此 build prompt; prompt 由 handleMessageViaWbRunner 走 stdinInput.
  void prompt;
  if (agentId === 'codex') {
    const args = continuationToken
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', continuationToken, '-']
      : ['exec', '--json', '--skip-git-repo-check', '-'];
    if (model) args.splice(continuationToken ? 3 : 2, 0, '--model', model);
    // `--image <FILE>...` 是变长参数, 必须紧跟子命令、后面接 `--json` 之类的 flag 截断,
    // 否则会吞掉末尾的 `-`. 图片路径同时已写进 prompt 正文.
    if (images.length > 0) args.splice(continuationToken ? 2 : 1, 0, ...images.flatMap((path) => ['--image', path]));
    if (consentLevel === 'plan-only') args.splice(continuationToken ? 2 : 1, 0, ...CODEX_READ_ONLY_ARGS);
    return args;
  }
  // unknown agent: fallback to legacy form so 测试/未来 agents 不会无 args 卡住
  return ['--quiet', '-p', prompt];
}

const LOOSENING_FLAGS = new Set([
  '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--yolo',
]);
const LOOSENING_FLAGS_WITH_VALUE = new Set(['--permission-mode', '--sandbox', '-s']);

/**
 * Drops what in WB_CLAUDE_COMMAND / WB_CODEX_COMMAND would undo a read-only run: permission
 * bypasses, and permission mode or sandbox choices (the run sets its own).
 */
export function withoutLooseningFlags(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (LOOSENING_FLAGS.has(arg)) continue;
    const name = arg.split('=')[0]!;
    if (LOOSENING_FLAGS_WITH_VALUE.has(name)) {
      if (!arg.includes('=')) i++;
      continue;
    }
    kept.push(arg);
  }
  return kept;
}

export function injectCodexExecArgs(args: string[], extraArgs: string[]): string[] {
  if (extraArgs.length === 0) return args;
  if (args[0] !== 'exec') return [...extraArgs, ...args];
  return [args[0], ...extraArgs, ...args.slice(1)];
}
