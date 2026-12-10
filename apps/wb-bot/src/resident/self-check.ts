import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { residentCheckPath } from '../../../../packages/core/src/paths.js';

/**
 * The resident self-check on a new claude: the resident backend reads claude's screen, state file
 * and transcript, none of which claude promises to keep. So when a claude the bot started reports
 * a version the bot has not checked, the bot runs the check of `wb-bot doctor --resident` once, in
 * its own environment, and tells the owners when it does not come out clean. A check that passes
 * is only logged. WB_RESIDENT_SELFCHECK=0 turns it off.
 */

export type SelfCheckStatus = 'ok' | 'warn' | 'error';

export type SelfCheckResult = {
  status: SelfCheckStatus;
  detail: string;
  notes?: string[];
  /** The version of the claude the check started; absent when it did not start. */
  version?: string;
};

export type ResidentCheckState = {
  /** The claude the last check ran on. */
  version: string;
  status: SelfCheckStatus;
  detail: string;
  notes: string[];
  checkedAt: number;
  /** The version checked before this one. */
  previous?: string;
  /** Versions seen on running claudes that need no check of their own any more. */
  seen: string[];
  /** The owners were told of this result (or there is nobody to tell). */
  told: boolean;
};

export type SelfCheckOutcome = 'disabled' | 'stopped' | 'busy' | 'known' | 'passed' | 'told' | 'not-told';

type CheckLog = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
};

/** A failed check may have been the network; the same version is tried again this much later. */
const RETRY_FAILED_MS = 6 * 60 * 60_000;
/** A notice nobody could be sent is tried again this much later. */
const RETELL_MS = 30 * 60_000;
const SEEN_MAX = 8;

export function residentSelfCheckEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = (env['WB_RESIDENT_SELFCHECK'] ?? '').trim().toLowerCase();
  return !['0', 'off', 'false', 'no'].includes(value);
}

export function readResidentCheckState(dataDir: string, botId: string): ResidentCheckState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(residentCheckPath(dataDir, botId), 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const { version, status, detail, notes, checkedAt, previous, seen, told } = raw as Record<string, unknown>;
  if (typeof version !== 'string' || typeof detail !== 'string' || typeof checkedAt !== 'number') return null;
  if (status !== 'ok' && status !== 'warn' && status !== 'error') return null;
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  return {
    version,
    status,
    detail,
    notes: strings(notes),
    checkedAt,
    ...(typeof previous === 'string' ? { previous } : {}),
    seen: strings(seen),
    told: told === true,
  };
}

export function writeResidentCheckState(dataDir: string, botId: string, state: ResidentCheckState): void {
  const path = residentCheckPath(dataDir, botId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

export function selfCheckNoticeText(botId: string, state: Pick<ResidentCheckState, 'version' | 'status' | 'detail' | 'notes' | 'previous'>): string {
  const before = state.previous ? ` (之前是 ${state.previous})` : '';
  return [
    `⚠️ claude ${state.version} 的常驻自检${state.status === 'error' ? '没有通过' : '有提醒'}${before}`,
    state.detail,
    ...state.notes,
    `这是 bot 第一次见到这个版本的 claude 时自己跑的一轮。在电脑上重跑: wb-bot doctor --bot ${botId} --resident`,
    ...(state.status === 'error' ? ['要先退回每条消息起一次 claude: 配置文件里加 WB_CLAUDE_BACKEND=print 后重启'] : []),
    '不要自动自检: 配置文件里加 WB_RESIDENT_SELFCHECK=0',
  ].join('\n');
}

export function selfCheckRecoveredText(state: Pick<ResidentCheckState, 'version' | 'detail'>): string {
  return `✅ claude ${state.version} 的常驻自检现在通过了: ${state.detail}`;
}

export class ResidentSelfCheck {
  private checking = false;
  private stopped = false;
  private retellAt = 0;

  constructor(private readonly opts: {
    dataDir: string;
    botId: string;
    env: NodeJS.ProcessEnv;
    /** Starts a claude as the bot does and runs one turn on it. */
    probe: () => Promise<SelfCheckResult>;
    /** Stops a probe that is under way. */
    abort?: () => void;
    send: (openId: string, text: string) => Promise<void>;
    recipients: string[];
    log: CheckLog;
    now?: () => number;
  }) {}

  /** `version`: what a running claude of the bot reports. Runs the check when that version is new to the bot. */
  async observe(version: string): Promise<SelfCheckOutcome> {
    const { dataDir, botId, log } = this.opts;
    if (!residentSelfCheckEnabled(this.opts.env)) return 'disabled';
    if (this.stopped) return 'stopped';
    if (this.checking) return 'busy';
    const now = (this.opts.now ?? Date.now)();
    const before = readResidentCheckState(dataDir, botId);
    const known = before !== null && (before.version === version || before.seen.includes(version));
    const retry = before?.status === 'error' && now - before.checkedAt >= RETRY_FAILED_MS;
    if (known && !retry) {
      if (before.status === 'ok' || before.told || now < this.retellAt) return 'known';
      this.retellAt = now + RETELL_MS;
      const told = await this.tell(selfCheckNoticeText(botId, before));
      if (told) writeResidentCheckState(dataDir, botId, { ...before, told });
      return told ? 'told' : 'not-told';
    }
    this.checking = true;
    try {
      let result: SelfCheckResult;
      try {
        result = await this.opts.probe();
      } catch (error) {
        result = { status: 'error', detail: error instanceof Error ? error.message : String(error) };
      }
      // Cut short by the bot shutting down: what it came to says nothing of claude.
      if (this.stopped) return 'stopped';
      // The check starts the claude installed now, which an older claude still running is not.
      const checked = result.version ?? version;
      const sameClaude = before?.version === checked;
      const previous = sameClaude ? before.previous : before?.version;
      const state: ResidentCheckState = {
        version: checked,
        status: result.status,
        detail: result.detail,
        notes: result.notes ?? [],
        checkedAt: now,
        ...(previous ? { previous } : {}),
        seen: [...new Set([...(sameClaude ? before.seen : []), version, checked])].slice(-SEEN_MAX),
        told: false,
      };
      const unchanged = sameClaude && before.status === state.status;
      if (state.status === 'ok') {
        const recovered = sameClaude && before.status !== 'ok' && before.told;
        writeResidentCheckState(dataDir, botId, { ...state, told: true });
        log.info({ version: checked, previous, detail: state.detail }, 'resident self-check passed');
        if (recovered) await this.tell(selfCheckRecoveredText(state));
        return 'passed';
      }
      log.warn({ version: checked, previous, status: state.status, detail: state.detail, notes: state.notes }, 'resident self-check did not come out clean');
      const told = unchanged && before.told ? true : await this.tell(selfCheckNoticeText(botId, state));
      this.retellAt = now + RETELL_MS;
      writeResidentCheckState(dataDir, botId, { ...state, told });
      return told ? 'told' : 'not-told';
    } finally {
      this.checking = false;
    }
  }

  /** At shutdown: no check starts any more, and the one under way is dropped without a result. */
  stop(): void {
    this.stopped = true;
    if (this.checking) this.opts.abort?.();
  }

  /** True when an owner got the text, or when there is nobody to tell: the result then shows in `wb-bot doctor` only. */
  private async tell(text: string): Promise<boolean> {
    if (this.opts.recipients.length === 0) return true;
    let delivered = 0;
    for (const openId of this.opts.recipients) {
      try {
        await this.opts.send(openId, text);
        delivered += 1;
      } catch (error) {
        this.opts.log.warn({ openId, error: error instanceof Error ? error.message : String(error) }, 'resident self-check notice not delivered');
      }
    }
    return delivered > 0;
  }
}
