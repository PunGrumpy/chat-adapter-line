/**
 * Keeps every unused reply token for each thread, oldest first, and expires
 * entries before LINE's reply-token deadline. LINE issues one token per
 * webhook event and accepts each token once, so a burst of events from one
 * chat can only get a free reply each if none of their tokens is overwritten.
 */

const REPLY_TOKEN_LIFETIME_MS = 60_000;
const EXPIRY_MARGIN_MS = 5000;
const TOKEN_TTL_MS = REPLY_TOKEN_LIFETIME_MS - EXPIRY_MARGIN_MS;

const MAX_STORED_TOKENS = 500;

export interface ReplyToken {
  readonly expiresAt: number;
  readonly token: string;
}

export class ReplyTokenStore {
  private threads = new Map<string, ReplyToken[]>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(
    ttlMs: number = TOKEN_TTL_MS,
    maxEntries: number = MAX_STORED_TOKENS
  ) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  /** Queues a token behind the thread's earlier unused ones. */
  add(threadId: string, token: string): void {
    const queue = this.unexpired(threadId);
    queue.push({ expiresAt: Date.now() + this.ttlMs, token });
    this.threads.delete(threadId);
    this.store(threadId, queue);
  }

  /** Removes and returns the thread's oldest unexpired token. */
  take(threadId: string): ReplyToken | undefined {
    const queue = this.unexpired(threadId);
    const entry = queue.shift();
    if (queue.length === 0) {
      this.threads.delete(threadId);
    } else {
      this.threads.set(threadId, queue);
    }
    return entry;
  }

  /**
   * Puts a token that was taken but not used back at the front, with the
   * deadline it already had.
   */
  restore(threadId: string, entry: ReplyToken): void {
    if (entry.expiresAt <= Date.now()) {
      return;
    }
    const queue = this.unexpired(threadId);
    queue.unshift(entry);
    this.store(threadId, queue);
  }

  // Every token shares one TTL, so a queue is sorted by expiresAt and the
  // expired ones are always at the front.
  private unexpired(threadId: string): ReplyToken[] {
    const queue = this.threads.get(threadId) ?? [];
    const now = Date.now();
    const firstLive = queue.findIndex((entry) => entry.expiresAt > now);
    return firstLive === -1 ? [] : queue.slice(firstLive);
  }

  private store(threadId: string, queue: ReplyToken[]): void {
    if (this.threads.size >= this.maxEntries && !this.threads.has(threadId)) {
      const oldest = this.threads.keys().next().value;
      if (oldest !== undefined) {
        this.threads.delete(oldest);
      }
    }
    this.threads.set(threadId, queue);
  }
}
