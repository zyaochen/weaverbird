import { dropSpool, takeSpoolFiles, writeSpoolFile } from '../agent-send/spool.js';
import type { TaskSpec } from '../commands/cron.js';

/**
 * Scheduled tasks an agent adds or removes from inside a run (`wb-bot cron add|once|remove`).
 * Like `wb-bot send`, the command queues a request under `<dataDir>/agent-cron/<runId>/` and the
 * bot carries it out for the run's conversation and owner, then says so in the conversation.
 * `wb-bot cron list` reads the database directly instead (see cli/cron.ts).
 */

/** Per run, so a looping agent cannot pile up tasks or notices. */
export const CRON_REQUESTS_PER_RUN = 10;

export type CronRequest = { op: 'add'; spec: TaskSpec } | { op: 'remove'; id: number };

export function writeCronRequest(dataDir: string, runId: string, request: CronRequest): void {
  writeSpoolFile(dataDir, 'agent-cron', runId, request);
}

function toSpec(value: unknown): TaskSpec | null {
  if (!value || typeof value !== 'object') return null;
  const spec = value as Record<string, unknown>;
  if (typeof spec['prompt'] !== 'string') return null;
  const condition = typeof spec['condition'] === 'string' ? { condition: spec['condition'] } : {};
  if (typeof spec['schedule'] === 'string') return { schedule: spec['schedule'], prompt: spec['prompt'], ...condition };
  if (typeof spec['runAt'] === 'number') return { runAt: spec['runAt'], prompt: spec['prompt'], ...condition };
  return null;
}

/** The run's queued requests, oldest first, removed from the spool. Malformed ones are dropped. */
export function takeCronRequests(dataDir: string, runId: string): CronRequest[] {
  const out: CronRequest[] = [];
  for (const parsed of takeSpoolFiles(dataDir, 'agent-cron', runId)) {
    if (parsed['op'] === 'remove' && Number.isInteger(parsed['id'])) {
      out.push({ op: 'remove', id: parsed['id'] as number });
      continue;
    }
    const spec = parsed['op'] === 'add' ? toSpec(parsed['spec']) : null;
    if (spec) out.push({ op: 'add', spec });
  }
  return out;
}

/** Requests queued after the run ended are dropped. */
export function dropCronRequests(dataDir: string, runId: string): void {
  dropSpool(dataDir, 'agent-cron', runId);
}
