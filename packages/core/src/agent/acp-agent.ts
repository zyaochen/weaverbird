import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isCommandOnPath } from './registry.js';
import { CLISubprocessAgent, type CLIProcessSpec } from './cli-subprocess.js';
import { acpBridgeMainPath, nodeEntryCommand } from './acp-bridge-main.js';
import type { AgentCapabilities, AgentEvent, RunRequest } from './types.js';

/**
 * An agent spoken to over the Agent Client Protocol, e.g. `gemini --acp` or
 * `opencode acp`. Each run spawns the ACP bridge (acp-bridge-main), which starts the agent,
 * runs one prompt turn and prints AgentEvents, so the output is passed through as is.
 */

/** Ids of ACP agents: lowercase, and not one of the built-in adapters. */
export const ACP_AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const RESERVED_AGENT_IDS: ReadonlySet<string> = new Set(['claude-code', 'codex', 'system']);

export type AcpAgentConfig = { id: string; command: string; args: string[] };

/**
 * Env passed to ACP agents on top of the base env: the provider settings the common ACP agents
 * (Gemini CLI, claude-agent-acp, codex-acp, OpenCode) read. Anything else goes through WB_ACP_ENV.
 */
export const ACP_PASSTHROUGH_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CODEX_HOME',
];

/**
 * Parses `WB_ACP_AGENTS`: `id=command args; id2=command args`. Throws on a malformed entry,
 * a bad or reserved id, or a duplicate.
 */
export function parseAcpAgents(value: string | undefined): AcpAgentConfig[] {
  if (!value || !value.trim()) return [];
  const seen = new Set<string>();
  return value.split(';').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const eq = entry.indexOf('=');
    const id = eq > 0 ? entry.slice(0, eq).trim() : '';
    const [command, ...args] = eq > 0 ? entry.slice(eq + 1).trim().split(/\s+/).filter(Boolean) : [];
    if (!id || !command) throw new Error(`WB_ACP_AGENTS: "${entry}" should look like id=command args`);
    if (!ACP_AGENT_ID_PATTERN.test(id)) throw new Error(`WB_ACP_AGENTS: agent id "${id}" must be lowercase letters, digits and dashes, starting with a letter`);
    if (RESERVED_AGENT_IDS.has(id)) throw new Error(`WB_ACP_AGENTS: "${id}" is a built-in agent id, pick another`);
    if (seen.has(id)) throw new Error(`WB_ACP_AGENTS: "${id}" is listed twice`);
    seen.add(id);
    return { id, command, args };
  });
}

/** `gemini` → `Gemini`, `open-code` → `Open Code`. */
function displayNameOf(id: string): string {
  return id.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

const CAPABILITIES: AgentCapabilities = {
  type: 'cli',
  input: { images: false, attachments: false },
  output: { streaming: true, thinking: true, toolUse: true, citations: false },
  context: { window: 200000, costClass: 'standard' },
  skills: { code: 'B', review: 'B', plan: 'B', research: 'B', ops: 'B' },
  tools: { builtin: [], canExtend: false },
  session: { resumable: true, tokenKind: 'opaque' },
  tokenRotation: 'static',
};

export class AcpAgent extends CLISubprocessAgent {
  readonly id: string;
  readonly displayName: string;

  constructor(readonly config: AcpAgentConfig, readonly bridgeMainPath: string = acpBridgeMainPath()) {
    super();
    this.id = config.id;
    this.displayName = displayNameOf(config.id);
  }

  async isAvailable(): Promise<boolean> {
    const { command } = this.config;
    return command.includes('/') ? existsSync(command) : isCommandOnPath(command);
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    return CAPABILITIES;
  }

  /** Bridge argv after `node <entry>`: flags, `--`, then the agent command. */
  bridgeArgs(req: Pick<RunRequest, 'continuationToken' | 'consentLevel'>, approvalHook?: string): string[] {
    return [
      ...(req.continuationToken ? ['--token', req.continuationToken] : []),
      ...(req.consentLevel ? ['--consent', req.consentLevel] : []),
      ...(approvalHook ? ['--approval-hook', approvalHook] : []),
      '--',
      this.config.command,
      ...this.config.args,
    ];
  }

  protected buildProcessSpec(req: RunRequest): CLIProcessSpec {
    const node = nodeEntryCommand(this.bridgeMainPath);
    return { command: node.command, args: [...node.args, ...this.bridgeArgs(req)], cwd: req.cwd };
  }

  protected override async writeStdin(child: ChildProcess, req: RunRequest): Promise<void> {
    child.stdin?.end(`${req.prompt}\n`);
  }

  protected mapOutput(payload: unknown): AgentEvent[] {
    return payload !== null && typeof payload === 'object' && typeof (payload as { type?: unknown }).type === 'string'
      ? [payload as AgentEvent]
      : [];
  }
}
