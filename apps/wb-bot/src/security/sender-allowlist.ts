const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;
const DENIAL_NOTICE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Who may drive this bot. Unset `WB_ALLOWED_OPEN_IDS` keeps the old behaviour
 * (everyone who can reach the bot in Feishu); once set, every other sender is ignored.
 */
export interface SenderAllowlist {
  readonly enabled: boolean;
  allows(openId: string | undefined): boolean;
}

export function parseAllowedOpenIds(raw: string | undefined): string[] {
  const ids = (raw ?? '').split(',').map((part) => part.trim()).filter(Boolean);
  const invalid = ids.filter((id) => !OPEN_ID_PATTERN.test(id));
  if (invalid.length > 0) {
    throw new Error(`WB_ALLOWED_OPEN_IDS must be a comma-separated list of open_id values (ou_…); invalid: ${invalid.join(', ')}`);
  }
  return ids;
}

export function senderAllowlistFromEnv(env: NodeJS.ProcessEnv = process.env): SenderAllowlist {
  const ids = new Set(parseAllowedOpenIds(env['WB_ALLOWED_OPEN_IDS']));
  if (ids.size === 0) return { enabled: false, allows: () => true };
  return { enabled: true, allows: (openId) => openId !== undefined && ids.has(openId) };
}

/**
 * Who owns the bot. With `WB_OWNER_OPEN_IDS` set, everyone else the bot answers is a guest: the
 * agent only reads (plan mode; codex in its read-only sandbox) and the commands that reach beyond
 * the guest's own conversation are refused. Unset, everyone the bot answers is an owner, as before.
 */
export interface Owners {
  readonly restricted: boolean;
  isOwner(openId: string): boolean;
}

/** WB_OWNER_OPEN_IDS as a list; throws on a value that is not an open_id. */
export function ownerOpenIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = [...new Set((env['WB_OWNER_OPEN_IDS'] ?? '').split(',').map((part) => part.trim()).filter(Boolean))];
  const invalid = ids.filter((id) => !OPEN_ID_PATTERN.test(id));
  if (invalid.length > 0) {
    throw new Error(`WB_OWNER_OPEN_IDS must be a comma-separated list of open_id values (ou_…); invalid: ${invalid.join(', ')}`);
  }
  return ids;
}

export function ownersFromEnv(env: NodeJS.ProcessEnv = process.env): Owners {
  const ids = new Set(ownerOpenIds(env));
  if (ids.size === 0) return { restricted: false, isOwner: () => true };
  return { restricted: true, isOwner: (openId) => ids.has(openId) };
}

export const GUEST_REFUSAL = '这个命令只有机器人的主人能用';

/**
 * A guest's run is held in plan mode by the bot, and nobody in the chat can approve leaving it.
 * Without this note the agent ends with "approve the plan and I'll do it", which a guest can't.
 */
export function guestPrompt(text: string): string {
  return `[只读访客] 发这条消息的人不是机器人的主人。这一轮只能读, 不能改文件, 也没有人能批准退出 plan 模式。不要请求退出 plan 模式, 直接给出答案或方案。\n\n${text}`;
}

export function denialNotice(openId: string): string {
  return `你不在这个机器人的使用名单里，消息没有处理。需要使用的话，把你的 open_id 发给机器人的主人：${openId}`;
}

/** Tell a denied sender at most once per interval, so a busy group is not flooded. */
export class DenialThrottle {
  private readonly lastNotified = new Map<string, number>();

  constructor(private readonly intervalMs = DENIAL_NOTICE_INTERVAL_MS, private readonly now: () => number = Date.now) {}

  shouldNotify(openId: string): boolean {
    const now = this.now();
    const last = this.lastNotified.get(openId);
    if (last !== undefined && now - last < this.intervalMs) return false;
    this.lastNotified.set(openId, now);
    return true;
  }
}
