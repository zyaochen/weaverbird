import { describe, expect, it, vi } from 'vitest';
import { UserNameCache } from '../../apps/wb-bot/src/feishu/user-names.js';

describe('UserNameCache', () => {
  it('looks up only unknown open_ids, in batches of 50', async () => {
    const fetchNames = vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, `name-${id}`] as [string, string])));
    const cache = new UserNameCache(fetchNames, () => {});
    const ids = Array.from({ length: 60 }, (_, i) => `ou_${i}`);
    await cache.batchResolveNames([...ids, 'cli_app', 'ou_0']);
    expect(fetchNames).toHaveBeenCalledTimes(2);
    expect(fetchNames.mock.calls[0]![0]).toHaveLength(50);
    expect(cache.resolveUserName('ou_59')).toBe('name-ou_59');
    await cache.batchResolveNames(['ou_1']);
    expect(fetchNames).toHaveBeenCalledTimes(2);
  });

  it('pauses for an hour after a failure instead of asking on every message', async () => {
    let now = 0;
    const onFailure = vi.fn();
    const fetchNames = vi.fn(async (): Promise<Map<string, string>> => { throw new Error('code 99991672'); });
    const cache = new UserNameCache(fetchNames, onFailure, () => now);
    await cache.batchResolveNames(['ou_a']);
    await cache.batchResolveNames(['ou_b']);
    expect(fetchNames).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(cache.resolveUserName('ou_a')).toBeUndefined();
    now = 60 * 60 * 1000;
    await cache.batchResolveNames(['ou_b']);
    expect(fetchNames).toHaveBeenCalledTimes(2);
  });
});
