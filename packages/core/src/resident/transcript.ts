import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { mapClaudeStreamEvent } from '../agent/claude-code.js';
import type { AgentEvent, ErrorCode } from '../agent/types.js';

/**
 * Reads what an interactive claude appends to its transcript and follows one turn of it. The
 * records this relies on (Claude Code 2.1):
 * - `user`: a prompt (string or text blocks), a tool result (tool_result blocks), or
 *   `[Request interrupted by user…]` after Esc.
 * - `assistant`: one record per content block, all of a message sharing `message.id` and usage.
 * - `queue-operation`: `enqueue` (with the text) when a prompt is typed while a turn runs;
 *   `dequeue` / `remove` when claude takes it.
 * - `attachment` of type `queued_command`: a queued prompt claude took in the middle of a turn.
 * - `system` / `turn_duration`: written when a turn ends.
 * - `system` / `local_command`: what a slash command claude ran itself printed, in
 *   `<local-command-stdout>`; such a command writes no assistant record and no turn_duration.
 */

export type TranscriptRecord = Record<string, unknown>;

export class TranscriptReader {
  private carry = Buffer.alloc(0);

  constructor(readonly path: string, public offset = 0) {}

  /** The byte size of a transcript, 0 when it does not exist yet. */
  static sizeOf(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }

  /** Bytes read as complete records; a line still being written is not counted. */
  get consumed(): number {
    return this.offset - this.carry.length;
  }

  /** The complete records appended since the last read; a line still being written waits. */
  read(): TranscriptRecord[] {
    return this.readEntries().map((entry) => entry.record);
  }

  /** read(), with the byte offset each record starts at. */
  readEntries(): Array<{ record: TranscriptRecord; offset: number }> {
    if (!existsSync(this.path)) return [];
    const size = TranscriptReader.sizeOf(this.path);
    if (size < this.offset) {
      // Rewritten from the start; nothing claude does, but do not read past the end.
      this.offset = 0;
      this.carry = Buffer.alloc(0);
    }
    if (size === this.offset) return [];
    const chunk = Buffer.alloc(size - this.offset);
    const fd = openSync(this.path, 'r');
    try {
      readSync(fd, chunk, 0, chunk.length, this.offset);
    } finally {
      closeSync(fd);
    }
    const base = this.offset - this.carry.length;
    this.offset = size;
    const data = Buffer.concat([this.carry, chunk]);
    const entries: Array<{ record: TranscriptRecord; offset: number }> = [];
    let start = 0;
    for (let end = data.indexOf(0x0a, start); end >= 0; end = data.indexOf(0x0a, start)) {
      const line = data.subarray(start, end).toString('utf8');
      if (line.trim()) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed !== null && typeof parsed === 'object') entries.push({ record: parsed as TranscriptRecord, offset: base + start });
        } catch {
          // not a record
        }
      }
      start = end + 1;
    }
    this.carry = data.subarray(start);
    return entries;
  }
}

const INTERRUPTED = /^\[Request interrupted by user/;
const TASK_NOTIFICATION = /^<task-notification>/;

function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.some((block) => block?.type === 'tool_result')) return null;
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text as string).join('\n');
}

/** A prompt record: what someone typed (or a slash command's echo), not a tool result. */
export function promptOf(record: TranscriptRecord): string | null {
  if (record['type'] !== 'user' || record['isMeta'] === true || record['isSidechain'] === true) return null;
  return contentText((record['message'] as { content?: unknown } | undefined)?.content);
}

/** The same prompt, whatever claude did to its whitespace. */
export function sameText(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

/**
 * How much claude's context can hold: 1M tokens for a `[1m]` model (or once it holds more than
 * 200k), 200k for another model named at launch. Not known when claude picked its own default,
 * which may be either.
 */
export function contextWindowOf(model: string | undefined, contextTokens: number): number | undefined {
  if (contextTokens > 200_000 || /\[1m\]$/i.test(model ?? '')) return 1_000_000;
  return model ? 200_000 : undefined;
}

/**
 * What kind of failure an API error message of claude is, from the texts Claude Code 2.1 prints:
 * out of quota or credit, not logged in, or a context that no longer fits.
 */
export function apiErrorCode(message: string): ErrorCode {
  if (/You've hit your .*limit|out of (?:extra )?usage|usage limit reached|credit balance (?:is )?too low/i.test(message)) return 'rate_limit';
  if (/Not logged in|Invalid API key|OAuth token (?:expired|revoked)|Please run \/login/i.test(message)) return 'auth';
  if (/Prompt is too long/i.test(message)) return 'context_length';
  return 'crashed';
}

const LOCAL_OUTPUT = /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/g;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** What a slash command claude ran itself (/cost, /reload-plugins) printed: the whole of its answer. */
export function localCommandOutput(content: unknown): string {
  if (typeof content !== 'string') return '';
  return [...content.matchAll(LOCAL_OUTPUT)].map((match) => match[1]!.replace(ANSI, '').trim()).filter(Boolean).join('\n');
}

export type TurnOutcome =
  | { kind: 'done' }
  | { kind: 'interrupted' }
  | { kind: 'error'; message: string };

/**
 * Follows a turn from the records after the prompt was typed: maps them to AgentEvents, counts
 * prompts typed ahead into it and tells when it is over. With prompts typed ahead, the turn runs
 * on until claude has taken them all.
 */
export class TurnTracker {
  /** Our prompt (or one typed ahead) has reached claude. */
  submitted = false;
  /**
   * turn_duration has been written. claude may write the turn's last assistant record just after
   * it, so the caller reads on a moment before it calls finish().
   */
  ended = false;
  outcome: TurnOutcome | null = null;
  private readonly pending: string[] = [];
  private readonly usage = new Map<string, { input: number; output: number }>();
  /** What the last request of the main conversation read: its context so far. */
  private contextTokens = 0;
  private apiError: string | null = null;
  private sawAssistant = false;
  private readonly openTools = new Set<string>();
  /** Text has gone out: a local command's output after it starts a paragraph of its own. */
  private wroteText = false;

  /** Our prompt queued behind a turn that is not ours; nothing is the turn's until claude takes it. */
  private behind: string | null = null;

  /** The turn ended at a prompt that is not its own: that record starts the next turn. */
  handedOver = false;

  /**
   * A prompt typed ahead while the turn runs: the turn waits for claude to take it. One typed
   * just as turn_duration was written keeps the turn going.
   */
  expect(text: string): void {
    this.pending.push(text);
    if (!this.outcome) this.ended = false;
  }

  /** A prompt announced with expect() that was not typed after all. */
  unexpect(text: string): void {
    this.take(text);
  }

  /** Stops waiting for the prompts typed ahead; returns how many there were. */
  dropPending(): number {
    const count = this.pending.length;
    this.pending.length = 0;
    this.behind = null;
    return count;
  }

  /** Our prompt, typed while claude was busy with something else (a turn typed in the terminal, a /compact). */
  expectBehind(text: string): void {
    this.pending.push(text);
    this.behind = text;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** A tool call has no result yet: claude may be waiting on a permission prompt or a hook. */
  get toolRunning(): boolean {
    return this.openTools.size > 0;
  }

  /** Something of the turn has been written after the prompt. */
  get started(): boolean {
    return this.sawAssistant;
  }

  private take(text: string): void {
    const index = this.pending.findIndex((item) => sameText(item, text));
    if (index >= 0) this.pending.splice(index, 1);
    if (this.behind !== null && sameText(this.behind, text)) this.behind = null;
  }

  push(record: TranscriptRecord): AgentEvent[] {
    if (this.outcome) return [];
    const type = record['type'];
    if (type === 'queue-operation') {
      const content = typeof record['content'] === 'string' ? record['content'] : '';
      if (record['operation'] === 'enqueue' && content && !TASK_NOTIFICATION.test(content)) this.submitted = true;
      return [];
    }
    if (type === 'attachment') {
      const attachment = record['attachment'] as { type?: unknown; prompt?: unknown } | undefined;
      if (attachment?.type === 'queued_command' && typeof attachment.prompt === 'string') this.take(attachment.prompt);
      return [];
    }
    if (type === 'system') {
      if (record['subtype'] === 'turn_duration' && record['isSidechain'] !== true && this.submitted && this.pending.length === 0) {
        this.ended = true;
      }
      if (record['subtype'] === 'local_command' && this.submitted && this.behind === null) {
        const output = localCommandOutput(record['content']);
        if (output) {
          const delta = this.wroteText ? `\n\n${output}` : output;
          this.wroteText = true;
          return [{ type: 'text', delta }];
        }
      }
      return [];
    }
    if (type === 'user') {
      const prompt = promptOf(record);
      // A prompt after the end belongs to the next turn (typed in the terminal).
      if (prompt !== null && this.ended) {
        this.handedOver = true;
        this.finish();
        return [];
      }
      if (prompt !== null) {
        if (INTERRUPTED.test(prompt.trim())) {
          if (this.submitted) this.outcome = { kind: 'interrupted' };
          return [];
        }
        if (!TASK_NOTIFICATION.test(prompt.trim())) {
          this.submitted = true;
          this.take(prompt);
        }
        return [];
      }
      if (!this.submitted || this.behind !== null) return [];
      const events = mapClaudeStreamEvent(record);
      for (const event of events) if (event.type === 'tool_result') this.openTools.delete(event.id);
      return events;
    }
    if (type === 'assistant') {
      if (!this.submitted || this.behind !== null) return [];
      this.sawAssistant = true;
      const message = record['message'] as { id?: unknown; usage?: Record<string, unknown>; content?: unknown } | undefined;
      const id = typeof message?.id === 'string' ? message.id : null;
      const usage = message?.usage;
      if (id && usage) {
        this.usage.set(id, {
          input: typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0,
          output: typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0,
        });
        const read = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
          .reduce((sum, field) => sum + (typeof usage[field] === 'number' ? usage[field] : 0), 0);
        // A subagent has a context of its own; a message claude made up locally read nothing.
        if (read > 0 && record['isSidechain'] !== true) this.contextTokens = read;
      }
      if (record['isApiErrorMessage'] === true) {
        this.apiError = contentText(message?.content) ?? 'claude API error';
        return [];
      }
      const events = mapClaudeStreamEvent(record);
      for (const event of events) {
        if (event.type === 'tool_use' && !event.subagentId) this.openTools.add(event.id);
        if (event.type === 'text') this.wroteText = true;
      }
      return events;
    }
    return [];
  }

  /** Ends the turn now: claude went back to waiting without writing turn_duration (a local slash command). */
  finish(): void {
    if (this.outcome) return;
    this.outcome = this.apiError ? { kind: 'error', message: this.apiError } : { kind: 'done' };
  }

  /** `model`: the model claude was started with, when the bot chose one. */
  usageEvent(model?: string): AgentEvent | null {
    if (this.usage.size === 0) return null;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const entry of this.usage.values()) {
      inputTokens += entry.input;
      outputTokens += entry.output;
    }
    if (this.contextTokens === 0) return { type: 'usage', inputTokens, outputTokens };
    const contextWindow = contextWindowOf(model, this.contextTokens);
    return { type: 'usage', inputTokens, outputTokens, contextTokens: this.contextTokens, ...(contextWindow ? { contextWindow } : {}) };
  }
}
