import type { TranscriptRecord } from './transcript.js';
import { promptOf } from './transcript.js';

/** A turn of a resident claude that no run of the bot started: typed in the terminal, or a background task reporting back. */
export type SideTurn = { kind: 'typed' | 'task'; prompt: string; text: string };

/** claude may write the turn's last text just after turn_duration. */
const END_GRACE_MS = 1000;

const TASK_NOTIFICATION = /^<task-notification>/;
// Slash commands and their output are wrapped like this; they are not a conversation turn.
const COMMAND_WRAPPER = /^<(?:command-|local-command)/;
const INTERRUPTED = /^\[Request interrupted by user/;

function texts(record: TranscriptRecord): string[] {
  const content = (record['message'] as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string);
}

/**
 * Collects such turns from the transcript records read while no run of the bot is going: a
 * prompt opens one, assistant text fills it, turn_duration closes it. Records with no prompt
 * before them (the tail of a run that just ended) are ignored.
 */
export class SideTurnCollector {
  private current: (SideTurn & { endedAt: number | null }) | null = null;
  private readonly finished: SideTurn[] = [];

  push(record: TranscriptRecord, now: number): void {
    if (record['isSidechain'] === true) return;
    const prompt = promptOf(record);
    if (prompt !== null && !INTERRUPTED.test(prompt)) {
      this.close();
      if (!prompt.trim() || COMMAND_WRAPPER.test(prompt.trim())) return;
      this.current = { kind: TASK_NOTIFICATION.test(prompt.trim()) ? 'task' : 'typed', prompt: prompt.trim(), text: '', endedAt: null };
      return;
    }
    if (!this.current) return;
    if (record['type'] === 'assistant' && record['isApiErrorMessage'] !== true) {
      for (const text of texts(record)) this.current.text = this.current.text ? `${this.current.text}\n\n${text}` : text;
    } else if (record['type'] === 'system' && record['subtype'] === 'turn_duration') {
      this.current.endedAt ??= now;
    }
  }

  /** The turns over by now; a turn that just ended waits a moment for its last text. */
  take(now: number): SideTurn[] {
    if (this.current?.endedAt !== null && this.current !== null && now - this.current.endedAt >= END_GRACE_MS) this.close();
    return this.finished.splice(0);
  }

  /** Drops what is half collected: a run of the bot has started. */
  reset(): void {
    this.current = null;
  }

  private close(): void {
    if (this.current?.endedAt !== null && this.current) {
      const { endedAt: _endedAt, ...turn } = this.current;
      this.finished.push(turn);
    }
    this.current = null;
  }
}
