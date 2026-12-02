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

/** Per-session mapping state: which tool calls were announced and finished. */
export class AcpUpdateMapper {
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
        return this.mapToolCall(record);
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

  private mapToolCall(update: JSONRecord): AgentEvent[] {
    const id = readString(update['toolCallId']);
    if (!id || this.finished.has(id)) return [];
    const events: AgentEvent[] = [];
    if (!this.announced.has(id)) {
      this.announced.add(id);
      events.push({ type: 'tool_use', id, name: toolName(update), input: update['rawInput'] ?? {} });
    }
    const status = readString(update['status']);
    if (status === 'in_progress') {
      events.push({ type: 'tool_progress', id });
    } else if (status === 'completed' || status === 'failed') {
      this.finished.add(id);
      events.push({ type: 'tool_result', id, output: toolOutput(update), isError: status === 'failed' });
    }
    return events;
  }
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
