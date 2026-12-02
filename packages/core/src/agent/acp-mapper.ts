import type { AgentEvent } from './types.js';

/**
 * Maps ACP `session/update` notifications to weaverbird AgentEvents, and ACP tool calls to the
 * Claude-style tool name and input the approval gate matches on.
 */

type JSONRecord = Record<string, unknown>;

function asRecord(value: unknown): JSONRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JSONRecord) : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const TOOL_OUTPUT_MAX = 4000;

/** Text of an ACP ContentBlock; non-text blocks are named rather than dropped. */
function contentBlockText(block: unknown): string {
  const record = asRecord(block);
  if (!record) return '';
  const type = readString(record['type']);
  if (type === 'text') return readString(record['text']) ?? '';
  if (type === 'resource_link') return readString(record['uri']) ?? '';
  if (type === 'resource') return readString(asRecord(record['resource'])?.['text']) ?? '';
  return type ? `[${type}]` : '';
}

/** Output of a tool call from its `content` (text, diffs) or, failing that, `rawOutput`. */
function toolOutput(update: JSONRecord): string {
  const parts: string[] = [];
  const content = update['content'];
  if (Array.isArray(content)) {
    for (const item of content) {
      const entry = asRecord(item);
      if (!entry) continue;
      if (entry['type'] === 'content') parts.push(contentBlockText(entry['content']));
      else if (entry['type'] === 'diff') parts.push(`diff: ${readString(entry['path']) ?? ''}`);
      else if (entry['type'] === 'terminal') parts.push(`terminal ${readString(entry['terminalId']) ?? ''}`);
    }
  }
  let text = parts.filter(Boolean).join('\n');
  if (!text && update['rawOutput'] !== undefined && update['rawOutput'] !== null) {
    text = typeof update['rawOutput'] === 'string' ? update['rawOutput'] : JSON.stringify(update['rawOutput']);
  }
  return text.length > TOOL_OUTPUT_MAX ? `${text.slice(0, TOOL_OUTPUT_MAX)}…` : text;
}

function toolName(update: JSONRecord): string {
  return readString(update['title']) ?? readString(update['kind']) ?? 'tool';
}

function hasInput(value: unknown): boolean {
  const record = asRecord(value);
  return record ? Object.keys(record).length > 0 : value !== undefined && value !== null;
}

/** Fields of a tool call that later updates may fill in. */
const TOOL_CALL_FIELDS = ['title', 'kind', 'rawInput'] as const;

/**
 * Per-session mapping state. Some agents announce a tool call before its input is known (title
 * "Terminal", rawInput {}) and fill it in with updates; such a call is held back until its input
 * arrives, it starts running or finishes, or the agent asks permission for it (`flush`), so the
 * card shows the command rather than an empty placeholder.
 */
export class AcpUpdateMapper {
  private readonly held = new Map<string, JSONRecord>();
  private readonly announced = new Set<string>();
  private readonly finished = new Set<string>();

  map(update: unknown): AgentEvent[] {
    const record = asRecord(update);
    if (!record) return [];
    switch (readString(record['sessionUpdate'])) {
      case 'agent_message_chunk': {
        const text = contentBlockText(record['content']);
        return text ? [{ type: 'text', delta: text }] : [];
      }
      case 'agent_thought_chunk': {
        const text = contentBlockText(record['content']);
        return text ? [{ type: 'thinking', delta: text }] : [];
      }
      case 'plan': {
        const entries = Array.isArray(record['entries']) ? record['entries'] : [];
        const lines = entries
          .map((entry) => asRecord(entry))
          .filter((entry): entry is JSONRecord => entry !== null)
          .map((entry) => `${entry['status'] === 'completed' ? '☑' : '☐'} ${readString(entry['content']) ?? ''}`);
        return lines.length > 0 ? [{ type: 'thinking', delta: `计划:\n${lines.join('\n')}\n` }] : [];
      }
      case 'tool_call':
      case 'tool_call_update':
        return this.mapToolCall(record, false);
      case 'usage_update': {
        const cost = asRecord(record['cost']);
        const amount = cost?.['amount'];
        if (typeof amount === 'number' && readString(cost?.['currency'])?.toUpperCase() === 'USD') {
          return [{ type: 'usage', costUsd: amount }];
        }
        return [];
      }
      default:
        return [];
    }
  }

  /** Announces a held-back tool call now, e.g. when the agent asks permission for it. */
  flush(toolCall: unknown): AgentEvent[] {
    const record = asRecord(toolCall);
    return record ? this.mapToolCall(record, true) : [];
  }

  private mapToolCall(update: JSONRecord, force: boolean): AgentEvent[] {
    const id = readString(update['toolCallId']);
    if (!id || this.finished.has(id)) return [];
    const events: AgentEvent[] = [];
    const status = readString(update['status']);
    if (!this.announced.has(id)) {
      const call: JSONRecord = { ...this.held.get(id) };
      for (const field of TOOL_CALL_FIELDS) if (update[field] !== undefined) call[field] = update[field];
      if (!force && !hasInput(call['rawInput']) && (status === undefined || status === 'pending')) {
        this.held.set(id, call);
        return [];
      }
      this.held.delete(id);
      this.announced.add(id);
      events.push({ type: 'tool_use', id, name: toolName(call), input: call['rawInput'] ?? {} });
    }
    if (status === 'in_progress') {
      events.push({ type: 'tool_progress', id });
    } else if (status === 'completed' || status === 'failed') {
      this.finished.add(id);
      events.push({ type: 'tool_result', id, output: toolOutput(update), isError: status === 'failed' });
    }
    return events;
  }
}

/** Text content of a tool call (diffs and terminals left out), e.g. the plan of a switch_mode request. */
export function acpToolCallText(toolCall: unknown): string {
  const content = asRecord(toolCall)?.['content'];
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => asRecord(item))
    .filter((entry): entry is JSONRecord => entry?.['type'] === 'content')
    .map((entry) => contentBlockText(entry['content']))
    .filter(Boolean)
    .join('\n');
}

/** ACP tool kinds that only look; plan-only runs allow these and nothing else. */
export const ACP_READ_ONLY_KINDS: ReadonlySet<string> = new Set(['read', 'search', 'fetch', 'think']);

/**
 * The approval-gate view of an ACP tool call: `Bash {command}` for commands, `Write {file_path}`
 * for edits, deletes and moves, null for kinds the gate has no rule for.
 */
export function acpToolForApproval(toolCall: unknown): { toolName: string; toolInput: JSONRecord } | null {
  const call = asRecord(toolCall);
  if (!call) return null;
  const kind = readString(call['kind']);
  const raw = asRecord(call['rawInput']) ?? {};
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const locations = Array.isArray(call['locations']) ? call['locations'] : [];
    const filePath = readString(raw['file_path']) ?? readString(raw['path']) ?? readString(asRecord(locations[0])?.['path']) ?? '';
    return { toolName: 'Write', toolInput: { ...raw, file_path: filePath } };
  }
  // Some agents file shell commands under `other`; a command in the input is enough.
  const value = raw['command'] ?? raw['cmd'];
  if (kind === 'execute' || value !== undefined) {
    const command = Array.isArray(value)
      ? value.map(String).join(' ')
      : readString(value) ?? (readString(call['title']) ?? '').replace(/`/g, '');
    return { toolName: 'Bash', toolInput: { ...raw, command } };
  }
  return null;
}
