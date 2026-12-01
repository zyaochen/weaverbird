import { describe, expect, it } from 'vitest';
import { DenialThrottle, denialNotice, parseAllowedOpenIds, senderAllowlistFromEnv } from '../../apps/wb-bot/src/security/sender-allowlist.js';
import { runCommand } from '../../apps/wb-bot/src/commands/router.js';
import type { CommandContext } from '../../apps/wb-bot/src/commands/router.js';

describe('sender allowlist', () => {
  it('allows everyone when WB_ALLOWED_OPEN_IDS is unset or blank', () => {
    for (const value of [undefined, '', '  ']) {
      const list = senderAllowlistFromEnv({ WB_ALLOWED_OPEN_IDS: value });
      expect(list.enabled).toBe(false);
      expect(list.allows('ou_anyone')).toBe(true);
    }
  });

  it('only allows listed open_ids once set', () => {
    const list = senderAllowlistFromEnv({ WB_ALLOWED_OPEN_IDS: 'ou_me, ou_friend,' });
    expect(list.enabled).toBe(true);
    expect(list.allows('ou_me')).toBe(true);
    expect(list.allows('ou_friend')).toBe(true);
    expect(list.allows('ou_stranger')).toBe(false);
    expect(list.allows(undefined)).toBe(false);
  });

  it('rejects entries that are not open_ids', () => {
    expect(() => parseAllowedOpenIds('ou_me,alice')).toThrow(/invalid: alice/);
  });

  it('tells a denied sender their open_id, at most once per interval', () => {
    let now = 0;
    const throttle = new DenialThrottle(1000, () => now);
    expect(throttle.shouldNotify('ou_x')).toBe(true);
    now = 999;
    expect(throttle.shouldNotify('ou_x')).toBe(false);
    expect(throttle.shouldNotify('ou_y')).toBe(true);
    now = 1000;
    expect(throttle.shouldNotify('ou_x')).toBe(true);
    expect(denialNotice('ou_x')).toContain('ou_x');
  });

  it('/whoami returns the sender open_id', async () => {
    const ctx = { userOpenId: 'ou_me', threadId: 't' } as CommandContext;
    expect(await runCommand('/whoami', ctx)).toBe('你的 open_id: ou_me');
  });
});
