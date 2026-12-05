import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  APPROVAL_GATE_ANCHORS,
  APPROVAL_GATE_APPROVER_POLICY,
  APPROVAL_GATE_TIMEOUT_MS,
  type ApprovalGateMatch,
} from './contracts.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function shellCommand(input: unknown): string | undefined {
  return normalizeWhitespace(readString(asRecord(input)?.['command']) ?? '');
}

function filePath(input: unknown): string | undefined {
  return normalizeWhitespace(readString(asRecord(input)?.['file_path']) ?? '');
}

function lower(value: string | undefined): string {
  return (value ?? '').toLowerCase();
}

function looksLikeMainBranchWrite(command: string): boolean {
  const normalized = lower(command);
  if (!normalized.startsWith('git push')) return false;
  return [
    /\bmain\b/,
    /head:main\b/,
    /refs\/heads\/main\b/,
    /origin\/main\b/,
  ].some((pattern) => pattern.test(normalized));
}

function looksLikeEnvVarChange(toolName: string, input: unknown): boolean {
  if (toolName === 'Write' || toolName === 'Edit') {
    const path = lower(filePath(input));
    return /(^|\/)\.env(\.|$)|\.env$/.test(path);
  }
  if (toolName !== 'Bash') return false;
  const command = lower(shellCommand(input));
  return /(^| )(export|unset) [a-z_][a-z0-9_]*=?/i.test(command)
    || /(^| )env [a-z_][a-z0-9_]*=/i.test(command);
}

function looksLikeDependencyManifest(path: string): boolean {
  return /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|pyproject\.toml|requirements(\.[a-z0-9_-]+)?\.txt)$/i.test(path);
}

function looksLikeExternalDepUpgrade(toolName: string, input: unknown): boolean {
  if (toolName === 'Write' || toolName === 'Edit') {
    return looksLikeDependencyManifest(lower(filePath(input)));
  }
  if (toolName !== 'Bash') return false;
  const command = lower(shellCommand(input));
  return /(npm|pnpm|yarn|uv|pip) (install|add|update|upgrade)\b/.test(command);
}

const SHELL_SEPARATORS = /;|&&|\|\||\||\n|\$\(|`/;

function unquote(token: string): string {
  return token.replace(/^(['"])(.*)\1$/, '$2');
}

/** Paths that `rm` would delete; `undefined` when the command has no rm segment. */
export function rmTargets(command: string): string[] | undefined {
  let found: string[] | undefined;
  for (const segment of command.split(SHELL_SEPARATORS)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean).map(unquote);
    while (tokens[0] === 'sudo' || tokens[0] === 'command' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? '')) tokens.shift();
    if (!/(^|\/)rm$/.test(tokens[0] ?? '')) continue;
    let endOfFlags = false;
    const targets = tokens.slice(1).filter((token) => {
      if (!endOfFlags && token === '--') {
        endOfFlags = true;
        return false;
      }
      return endOfFlags || !token.startsWith('-');
    });
    found = [...(found ?? []), ...targets];
  }
  return found;
}

function expandHome(target: string, home: string): string | undefined {
  const match = /^(~|\$HOME|\$\{HOME\})(\/.*)?$/.exec(target);
  if (match) return `${home}${match[2] ?? ''}`;
  // Any other variable or command substitution: we cannot tell where it points.
  if (target.includes('$')) return undefined;
  return target;
}

function isStrictlyInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function looksLikeDeleteOutsideCwd(toolName: string, input: unknown, cwd: string | undefined, home: string): boolean {
  if (toolName !== 'Bash') return false;
  const targets = rmTargets(readString(asRecord(input)?.['command']) ?? '');
  if (!targets || targets.length === 0) return false;
  return targets.some((target) => {
    const expanded = expandHome(target, home);
    if (expanded === undefined) return true;
    if (!cwd) return isAbsolute(expanded) || expanded.split('/').includes('..');
    return !isStrictlyInside(resolve(cwd, expanded), resolve(cwd));
  });
}

function summarize(toolName: string, input: unknown): string {
  const record = asRecord(input) ?? {};
  const command = readString(record['command']);
  if (command) return normalizeWhitespace(command).slice(0, 200);
  const path = readString(record['file_path']) ?? readString(record['pattern']);
  if (path) return normalizeWhitespace(path).slice(0, 200);
  return JSON.stringify(input).slice(0, 200);
}

function resource(toolName: string, input: unknown): string {
  const record = asRecord(input) ?? {};
  const command = readString(record['command']);
  if (command) return normalizeWhitespace(command).slice(0, 500);
  const path = readString(record['file_path']) ?? readString(record['pattern']);
  if (path) return normalizeWhitespace(path).slice(0, 500);
  return `${toolName}:${JSON.stringify(input).slice(0, 400)}`;
}

/** A permission prompt of claude's own: every one is asked, whatever the tool. */
export function matchToolPermission(toolName: string, input: unknown): ApprovalGateMatch {
  // ExitPlanMode asks to start on a plan; the plan is what there is to approve.
  const plan = toolName === 'ExitPlanMode' ? readString(asRecord(input)?.['plan']) : undefined;
  return {
    anchor: APPROVAL_GATE_ANCHORS.TOOL_PERMISSION,
    approverPolicy: APPROVAL_GATE_APPROVER_POLICY.OWNER,
    timeoutMs: APPROVAL_GATE_TIMEOUT_MS.toolPermission,
    toolName,
    toolInput: input,
    summary: plan ? plan.trim().slice(0, 3000) : summarize(toolName, input),
    resource: resource(toolName, input),
  };
}

export function matchApprovalGate(
  toolName: string,
  input: unknown,
  context: { cwd?: string; home?: string } = {},
): ApprovalGateMatch | null {
  if (toolName === 'Bash') {
    const command = shellCommand(input);
    if (command && looksLikeMainBranchWrite(command)) {
      return {
        anchor: APPROVAL_GATE_ANCHORS.WRITE_TO_MAIN_BRANCH,
        approverPolicy: APPROVAL_GATE_APPROVER_POLICY.OWNER_AND_CODE_OWNER,
        timeoutMs: APPROVAL_GATE_TIMEOUT_MS.writeToMainBranch,
        toolName,
        toolInput: input,
        summary: summarize(toolName, input),
        resource: resource(toolName, input),
      };
    }
  }

  if (looksLikeEnvVarChange(toolName, input)) {
    return {
      anchor: APPROVAL_GATE_ANCHORS.ENV_VAR_CHANGE,
      approverPolicy: APPROVAL_GATE_APPROVER_POLICY.OWNER,
      timeoutMs: APPROVAL_GATE_TIMEOUT_MS.envVarChange,
      toolName,
      toolInput: input,
      summary: summarize(toolName, input),
      resource: resource(toolName, input),
    };
  }

  if (looksLikeExternalDepUpgrade(toolName, input)) {
    return {
      anchor: APPROVAL_GATE_ANCHORS.EXTERNAL_DEP_UPGRADE,
      approverPolicy: APPROVAL_GATE_APPROVER_POLICY.OWNER,
      timeoutMs: APPROVAL_GATE_TIMEOUT_MS.externalDepUpgrade,
      toolName,
      toolInput: input,
      summary: summarize(toolName, input),
      resource: resource(toolName, input),
    };
  }

  if (looksLikeDeleteOutsideCwd(toolName, input, context.cwd, context.home ?? homedir())) {
    return {
      anchor: APPROVAL_GATE_ANCHORS.DELETE_OUTSIDE_CWD,
      approverPolicy: APPROVAL_GATE_APPROVER_POLICY.OWNER,
      timeoutMs: APPROVAL_GATE_TIMEOUT_MS.deleteOutsideCwd,
      toolName,
      toolInput: input,
      summary: summarize(toolName, input),
      resource: resource(toolName, input),
    };
  }

  return null;
}
