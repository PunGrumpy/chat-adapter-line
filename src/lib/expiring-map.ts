/**
 * A string-keyed map whose entries all live for the same time, holding at
 * most `maxEntries` and dropping the oldest write first. Because every entry
 * shares one lifetime, write order is expiry order, so expired entries are
 * always at the front.
 */
export class ExpiringMap<V> {
  private readonly entries = new Map<string, { expiresAt: number; value: V }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.expiresAt <= Date.now()) {
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.dropExpired();
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, value });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  private dropExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) {
        return;
      }
      this.entries.delete(key);
    }
  }
}
