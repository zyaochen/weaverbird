import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Requests an agent leaves for the bot while it runs (`wb-bot send`, `wb-bot cron`): one JSON
 * file per request under `<dataDir>/<kind>/<runId>/`. The command runs inside the agent's process
 * tree without the bot's credentials; the bot, which knows the run's conversation, reads the files
 * in order and deletes them, so a run can only act on its own conversation.
 */

export type SpoolKind = 'agent-send' | 'agent-cron';

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

let sequence = 0;

function spoolDir(dataDir: string, kind: SpoolKind, runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error(`invalid run id: ${runId}`);
  return join(dataDir, kind, runId);
}

/** Queues one request; the file appears atomically, so the bot never reads half of it. */
export function writeSpoolFile(dataDir: string, kind: SpoolKind, runId: string, payload: unknown): void {
  const dir = spoolDir(dataDir, kind, runId);
  mkdirSync(dir, { recursive: true });
  // Sorted by name: time, then the order within this process, so one command keeps its order.
  sequence += 1;
  const name = `${Date.now().toString().padStart(15, '0')}-${sequence.toString().padStart(6, '0')}-${randomUUID()}`;
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(payload));
  renameSync(tmp, join(dir, `${name}.json`));
}

/** The run's queued requests, oldest first, removed from the spool. Unreadable files are dropped. */
export function takeSpoolFiles(dataDir: string, kind: SpoolKind, runId: string): Array<Record<string, unknown>> {
  const dir = spoolDir(dataDir, kind, runId);
  if (!existsSync(dir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.json')).sort()) {
    const path = join(dir, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as Record<string, unknown>);
    } catch {
      // A file that is not a request is dropped below like a handled one.
    }
    rmSync(path, { force: true });
  }
  return out;
}

/** Requests queued after the run ended are not handled. */
export function dropSpool(dataDir: string, kind: SpoolKind, runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) return;
  rmSync(join(dataDir, kind, runId), { recursive: true, force: true });
}
