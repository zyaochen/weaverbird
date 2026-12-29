import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentAskDir, agentAskRequestPath, agentAskResolutionPath } from '../../../../packages/core/src/paths.js';

/**
 * Questions Claude Code asks through its AskUserQuestion tool, answered from Feishu.
 *
 * The approval hook process creates a request file and waits for a resolution file; the bot
 * posts the question card, and writes the resolution when the user answers, when the run ends,
 * or when nobody answers in time. One JSON file per request: only the hook creates it, only the
 * bot changes it afterwards.
 */

export const ASK_TIMEOUT_MS = 30 * 60 * 1000;

export type AskOption = { label: string; description?: string };
export type AskQuestion = { question: string; header?: string; multiSelect: boolean; options: AskOption[] };

export type AskStatus = 'pending_dispatch' | 'pending_answer' | 'answered' | 'expired' | 'cancelled';
export type AskResolutionStatus = Extract<AskStatus, 'answered' | 'expired' | 'cancelled'>;

export type AskRequestRecord = {
  requestId: string;
  runId: string;
  botId: string;
  userOpenId: string;
  threadId: string;
  replyMessageId: string;
  agentId: string;
  createdAt: string;
  deadlineAt: string;
  questions: AskQuestion[];
  status: AskStatus;
  carrierMessageId?: string;
  /** The hook process waiting on it; once it is gone nobody is waiting (answered in the terminal). */
  hookPid?: number;
  /** Question text → answer, as AskUserQuestion takes them: chosen labels joined by ", ". */
  answers?: Record<string, string>;
  answeredBy?: string;
  resolutionReason?: string;
  resolvedAt?: string;
};

export type AskResolution = {
  requestId: string;
  status: AskResolutionStatus;
  answers?: Record<string, string>;
  resolvedAt: string;
};

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The questions of an AskUserQuestion tool input, or null when they are not in the expected shape. */
export function parseAskQuestions(toolInput: unknown): AskQuestion[] | null {
  const raw = (toolInput as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: AskQuestion[] = [];
  for (const item of raw) {
    const record = item as Record<string, unknown> | null;
    const question = asString(record?.['question']);
    if (!question || !Array.isArray(record?.['options'])) return null;
    const options: AskOption[] = [];
    for (const option of record['options'] as unknown[]) {
      const label = asString((option as Record<string, unknown> | null)?.['label']);
      if (!label) return null;
      const description = asString((option as Record<string, unknown>)['description']);
      options.push(description ? { label, description } : { label });
    }
    const header = asString(record['header']);
    questions.push({ question, ...(header ? { header } : {}), multiSelect: record['multiSelect'] === true, options });
  }
  return questions;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2));
  renameSync(temp, path);
}

export type AskRequestCreateInput = Pick<AskRequestRecord, 'runId' | 'botId' | 'userOpenId' | 'threadId' | 'replyMessageId' | 'agentId' | 'questions'> & {
  hookPid?: number;
  nowMs?: number;
  timeoutMs?: number;
};

export class AskRequestStore {
  constructor(private readonly dataDir: string, private readonly nowFn: () => number = Date.now) {}

  create(input: AskRequestCreateInput): AskRequestRecord {
    const now = input.nowMs ?? this.nowFn();
    const request: AskRequestRecord = {
      requestId: randomUUID(),
      runId: input.runId,
      botId: input.botId,
      userOpenId: input.userOpenId,
      threadId: input.threadId,
      replyMessageId: input.replyMessageId,
      agentId: input.agentId,
      createdAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + (input.timeoutMs ?? ASK_TIMEOUT_MS)).toISOString(),
      questions: input.questions,
      status: 'pending_dispatch',
      ...(input.hookPid ? { hookPid: input.hookPid } : {}),
    };
    writeJsonAtomic(agentAskRequestPath(this.dataDir, request.requestId), request);
    return request;
  }

  get(requestId: string): AskRequestRecord | undefined {
    const path = agentAskRequestPath(this.dataDir, requestId);
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, 'utf8')) as AskRequestRecord;
  }

  listPending(): AskRequestRecord[] {
    const dir = join(agentAskDir(this.dataDir), 'requests');
    if (!existsSync(dir)) return [];
    const pending: AskRequestRecord[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const request = this.get(name.slice(0, -'.json'.length));
      if (request && (request.status === 'pending_dispatch' || request.status === 'pending_answer')) pending.push(request);
    }
    return pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** The question the run is waiting on, if any. */
  pendingForRun(runId: string): AskRequestRecord | undefined {
    return this.listPending().find((request) => request.runId === runId);
  }

  markDispatched(requestId: string, carrierMessageId: string): AskRequestRecord {
    const next: AskRequestRecord = { ...this.require(requestId), status: 'pending_answer', carrierMessageId };
    writeJsonAtomic(agentAskRequestPath(this.dataDir, requestId), next);
    return next;
  }

  /** Writes the resolution the hook waits for. Returns null if the request was already resolved. */
  resolve(requestId: string, status: AskResolutionStatus, extra: { answers?: Record<string, string>; answeredBy?: string; reason?: string; nowMs?: number } = {}): AskRequestRecord | null {
    const request = this.require(requestId);
    if (request.status !== 'pending_dispatch' && request.status !== 'pending_answer') return null;
    const resolvedAt = new Date(extra.nowMs ?? this.nowFn()).toISOString();
    const next: AskRequestRecord = {
      ...request,
      status,
      resolvedAt,
      ...(extra.answers ? { answers: extra.answers } : {}),
      ...(extra.answeredBy ? { answeredBy: extra.answeredBy } : {}),
      ...(extra.reason ? { resolutionReason: extra.reason } : {}),
    };
    writeJsonAtomic(agentAskResolutionPath(this.dataDir, requestId), {
      requestId,
      status,
      ...(extra.answers ? { answers: extra.answers } : {}),
      resolvedAt,
    } satisfies AskResolution);
    writeJsonAtomic(agentAskRequestPath(this.dataDir, requestId), next);
    return next;
  }

  /** Pending requests past their deadline, resolved as expired. */
  expireOverdue(nowMs = this.nowFn()): AskRequestRecord[] {
    const expired: AskRequestRecord[] = [];
    for (const request of this.listPending()) {
      if (Date.parse(request.deadlineAt) > nowMs) continue;
      const next = this.resolve(request.requestId, 'expired', { nowMs });
      if (next) expired.push(next);
    }
    return expired;
  }

  private require(requestId: string): AskRequestRecord {
    const request = this.get(requestId);
    if (!request) throw new Error(`ask request not found: ${requestId}`);
    return request;
  }
}

export function readAskResolution(dataDir: string, requestId: string): AskResolution | null {
  const path = agentAskResolutionPath(dataDir, requestId);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as AskResolution;
}
