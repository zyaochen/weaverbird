import { isDeepStrictEqual } from 'node:util';
import { TranscriptReader, type TranscriptRecord } from './transcript.js';

/** How far back the tool call a permission prompt is about is looked for. */
const LOOK_BACK_BYTES = 1024 * 1024;

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown };

function blocksOf(record: TranscriptRecord): Block[] {
  const content = (record['message'] as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

/**
 * Tells when a permission prompt was answered somewhere else. claude shows the prompt in its
 * terminal while the PermissionRequest hook runs, and does not stop the hook when someone answers
 * there; the tool call then gets its result (or its refusal) in the transcript, which is what
 * this watches for. The hook's input carries no tool call id, so the call is the latest one
 * still open with the same tool and input (the same tool, failing that).
 */
export class PermissionPromptWatch {
  private readonly reader: TranscriptReader;
  private readonly open: Array<{ id: string; name: string; input: unknown }> = [];
  private readonly results = new Set<string>();
  private target: string | null = null;

  constructor(transcriptPath: string, private readonly toolName: string, private readonly toolInput: unknown) {
    this.reader = new TranscriptReader(transcriptPath, Math.max(0, TranscriptReader.sizeOf(transcriptPath) - LOOK_BACK_BYTES));
  }

  answered(): boolean {
    for (const record of this.reader.read()) {
      for (const block of blocksOf(record)) {
        if (record['type'] === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
          this.open.push({ id: block.id, name: String(block.name ?? ''), input: block.input });
        } else if (record['type'] === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          this.results.add(block.tool_use_id);
        }
      }
    }
    if (!this.target) {
      const candidates = this.open.filter((call) => call.name === this.toolName && !this.results.has(call.id));
      this.target = (candidates.filter((call) => isDeepStrictEqual(call.input, this.toolInput)).at(-1) ?? candidates.at(-1))?.id ?? null;
    }
    return this.target !== null && this.results.has(this.target);
  }
}
