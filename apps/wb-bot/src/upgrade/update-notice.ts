import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { updateCheckPath } from '../../../../packages/core/src/paths.js';
import { ownerOpenIds, parseAllowedOpenIds } from '../security/sender-allowlist.js';
import { compareVersions, isValidVersion } from './version.js';

/**
 * New-version notice: at startup (after a delay) and then once a day the bot looks up the latest
 * published version; when it is newer than the running one, the owners get one direct message per
 * version. The version already announced is kept in the data dir so a restart does not announce it
 * again. WB_UPDATE_CHECK=0 turns it off. A failed lookup is only logged at debug level.
 */
export type UpdateCheckState = { latest?: string; checkedAt?: number; announced?: string };

export type UpdateCheckOutcome =
  | 'disabled' | 'busy' | 'failed' | 'up-to-date' | 'already-announced' | 'announced' | 'no-recipients' | 'send-failed';

type NoticeLog = {
  debug: (obj: object, msg: string) => void;
  info: (obj: object, msg: string) => void;
};

const FIRST_CHECK_DELAY_MS = 2 * 60_000;
const CHECK_INTERVAL_MS = 24 * 60 * 60_000;

export const CHANGELOG_URL = 'https://github.com/zyaochen/weaverbird/blob/main/CHANGELOG.md';

export function updateCheckEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = (env['WB_UPDATE_CHECK'] ?? '').trim().toLowerCase();
  return !['0', 'off', 'false', 'no'].includes(value);
}

/**
 * Who gets the notice: the owners (WB_OWNER_OPEN_IDS), or, with no owners set, the one person on
 * WB_ALLOWED_OPEN_IDS. Nobody otherwise: the notice then only shows in /status and doctor.
 */
export function noticeRecipients(env: NodeJS.ProcessEnv): string[] {
  const owners = ownerOpenIds(env);
  if (owners.length > 0) return owners;
  const allowed = parseAllowedOpenIds(env['WB_ALLOWED_OPEN_IDS']);
  return allowed.length === 1 ? allowed : [];
}

export function readUpdateCheckState(dataDir: string, botId: string): UpdateCheckState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(updateCheckPath(dataDir, botId), 'utf8'));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object') return {};
  const { latest, checkedAt, announced } = raw as Record<string, unknown>;
  return {
    ...(typeof latest === 'string' && isValidVersion(latest) ? { latest } : {}),
    ...(typeof checkedAt === 'number' ? { checkedAt } : {}),
    ...(typeof announced === 'string' && isValidVersion(announced) ? { announced } : {}),
  };
}

export function writeUpdateCheckState(dataDir: string, botId: string, state: UpdateCheckState): void {
  const path = updateCheckPath(dataDir, botId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

function isNewer(candidate: string | undefined, current: string): candidate is string {
  return candidate !== undefined && isValidVersion(current) && compareVersions(candidate, current) > 0;
}

export function updateNoticeText(current: string, latest: string): string {
  return [
    `🆕 weaverbird 有新版本 ${latest} (现在是 ${current})`,
    `更新说明: ${CHANGELOG_URL}`,
    '发 /upgrade 看怎么更新; 不想收到这类提醒: 配置文件里加 WB_UPDATE_CHECK=0',
  ].join('\n');
}

/** One line for /status when the last check found a newer version; null otherwise or when checks are off. */
export function pendingUpdateNotice(dataDir: string, botId: string, current: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!updateCheckEnabled(env)) return null;
  const { latest } = readUpdateCheckState(dataDir, botId);
  return isNewer(latest, current) ? `🆕 有新版本 ${latest} (现在是 ${current}), 发 /upgrade 查看` : null;
}

export class UpdateNotifier {
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private checking = false;

  constructor(private readonly opts: {
    dataDir: string;
    botId: string;
    env: NodeJS.ProcessEnv;
    currentVersion: string;
    resolveLatest: () => Promise<string | null>;
    send: (openId: string, text: string) => Promise<void>;
    recipients: string[];
    log: NoticeLog;
    now?: () => number;
  }) {}

  start(firstDelayMs = FIRST_CHECK_DELAY_MS, intervalMs = CHECK_INTERVAL_MS): void {
    if (!updateCheckEnabled(this.opts.env)) {
      this.opts.log.info({}, 'new-version check off (WB_UPDATE_CHECK)');
      return;
    }
    const run = (): void => {
      this.check().catch((error: unknown) => {
        this.opts.log.debug({ error: error instanceof Error ? error.message : String(error) }, 'new-version check failed');
      });
    };
    this.firstTimer = setTimeout(run, firstDelayMs);
    this.firstTimer.unref();
    this.interval = setInterval(run, intervalMs);
    this.interval.unref();
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.interval) clearInterval(this.interval);
    this.firstTimer = null;
    this.interval = null;
  }

  async check(): Promise<UpdateCheckOutcome> {
    const { dataDir, botId, currentVersion, log } = this.opts;
    if (!updateCheckEnabled(this.opts.env)) return 'disabled';
    if (this.checking) return 'busy';
    this.checking = true;
    try {
      let latest: string | null;
      try {
        latest = await this.opts.resolveLatest();
      } catch (error) {
        log.debug({ error: error instanceof Error ? error.message : String(error) }, 'new-version check failed');
        return 'failed';
      }
      if (!latest || !isValidVersion(latest)) {
        log.debug({ latest }, 'new-version check returned no version');
        return 'failed';
      }
      const state = { ...readUpdateCheckState(dataDir, botId), latest, checkedAt: (this.opts.now ?? Date.now)() };
      writeUpdateCheckState(dataDir, botId, state);
      if (!isNewer(latest, currentVersion)) return 'up-to-date';
      if (state.announced && compareVersions(state.announced, latest) >= 0) return 'already-announced';
      if (this.opts.recipients.length === 0) {
        log.info({ latest, current: currentVersion }, 'new version published; no owner to tell (WB_OWNER_OPEN_IDS), shown in /status');
        writeUpdateCheckState(dataDir, botId, { ...state, announced: latest });
        return 'no-recipients';
      }
      const text = updateNoticeText(currentVersion, latest);
      let delivered = 0;
      for (const openId of this.opts.recipients) {
        try {
          await this.opts.send(openId, text);
          delivered += 1;
        } catch (error) {
          log.debug({ openId, error: error instanceof Error ? error.message : String(error) }, 'new-version notice not delivered');
        }
      }
      // Nobody got it: try again at the next check.
      if (delivered === 0) return 'send-failed';
      writeUpdateCheckState(dataDir, botId, { ...state, announced: latest });
      log.info({ latest, current: currentVersion, delivered }, 'told the owners about a new version');
      return 'announced';
    } finally {
      this.checking = false;
    }
  }
}
