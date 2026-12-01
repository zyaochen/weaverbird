/** Fills in names for open_ids in forwarded chat bundles; needs the optional contact:user.base:readonly scope. */
export interface UserNameResolver {
  resolveUserName(openId: string): string | undefined;
  batchResolveNames(openIds: string[]): Promise<void>;
}

const BATCH_SIZE = 50;
const MAX_CACHED = 2000;
/** After a failed lookup (usually the scope is missing) stop asking for a while; names fall back to open_id. */
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;

export class UserNameCache implements UserNameResolver {
  private readonly names = new Map<string, string>();
  private pausedUntil = 0;

  constructor(
    private readonly fetchNames: (openIds: string[]) => Promise<Map<string, string>>,
    private readonly onFailure: (error: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {}

  resolveUserName(openId: string): string | undefined {
    return this.names.get(openId);
  }

  async batchResolveNames(openIds: string[]): Promise<void> {
    if (this.now() < this.pausedUntil) return;
    const missing = [...new Set(openIds)].filter((id) => id.startsWith('ou_') && !this.names.has(id));
    for (let start = 0; start < missing.length; start += BATCH_SIZE) {
      try {
        for (const [id, name] of await this.fetchNames(missing.slice(start, start + BATCH_SIZE))) this.remember(id, name);
      } catch (error) {
        this.pausedUntil = this.now() + RETRY_AFTER_FAILURE_MS;
        this.onFailure(error);
        return;
      }
    }
  }

  private remember(openId: string, name: string): void {
    this.names.delete(openId);
    this.names.set(openId, name);
    if (this.names.size > MAX_CACHED) {
      const oldest = this.names.keys().next().value;
      if (oldest !== undefined) this.names.delete(oldest);
    }
  }
}
