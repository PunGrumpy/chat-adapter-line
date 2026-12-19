/**
 * Keeps the unused reply tokens for each thread and expires entries before
 * LINE's reply-token deadline. LINE issues one token per
 * webhook event and accepts each token once, so a burst of events from one
 * chat can only get a free reply each if none of their tokens is overwritten.
 */

const REPLY_TOKEN_LIFETIME_MS = 60_000;
const EXPIRY_MARGIN_MS = 5000;
const TOKEN_TTL_MS = REPLY_TOKEN_LIFETIME_MS - EXPIRY_MARGIN_MS;

const MAX_STORED_THREADS = 500;
const MAX_TOKENS_PER_THREAD = 20;

export interface ReplyToken {
  readonly expiresAt: number;
  readonly token: string;
}

export class ReplyTokenStore {
  private threads = new Map<string, ReplyToken[]>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxPerThread: number;

  constructor(
    ttlMs: number = TOKEN_TTL_MS,
    maxEntries: number = MAX_STORED_THREADS,
    maxPerThread: number = MAX_TOKENS_PER_THREAD
  ) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.maxPerThread = maxPerThread;
  }

  /** Keeps a token with the thread's earlier unused ones, dropping the oldest past the per-thread cap. */
  add(threadId: string, token: string): void {
    const queue = this.unexpired(threadId);
    queue.push({ expiresAt: Date.now() + this.ttlMs, token });
    this.threads.delete(threadId);
    this.store(threadId, queue.slice(-this.maxPerThread));
  }

  /**
   * Removes and returns the thread's newest unexpired token, which has the
   * most time left before LINE's deadline.
   */
  take(threadId: string): ReplyToken | undefined {
    const queue = this.unexpired(threadId);
    const entry = queue.pop();
    if (queue.length === 0) {
      this.threads.delete(threadId);
    } else {
      this.threads.set(threadId, queue);
    }
    return entry;
  }

  /**
   * Puts a token that was taken but not used back in deadline order, with the
   * deadline it already had.
   */
  restore(threadId: string, entry: ReplyToken): void {
    if (entry.expiresAt <= Date.now()) {
      return;
    }
    const queue = this.unexpired(threadId);
    const later = queue.findIndex((other) => other.expiresAt > entry.expiresAt);
    queue.splice(later === -1 ? queue.length : later, 0, entry);
    this.store(threadId, queue.slice(-this.maxPerThread));
  }

  // Tokens are added with one TTL and restored in deadline order, so a queue
  // is sorted by expiresAt and the expired ones are always at the front.
  private unexpired(threadId: string): ReplyToken[] {
    const queue = this.threads.get(threadId) ?? [];
    const now = Date.now();
    const firstLive = queue.findIndex((entry) => entry.expiresAt > now);
    return firstLive === -1 ? [] : queue.slice(firstLive);
  }

  private store(threadId: string, queue: ReplyToken[]): void {
    if (this.threads.size >= this.maxEntries && !this.threads.has(threadId)) {
      this.pruneExpired(Date.now());
    }
    if (this.threads.size >= this.maxEntries && !this.threads.has(threadId)) {
      const oldest = this.threads.keys().next().value;
      if (oldest !== undefined) {
        this.threads.delete(oldest);
      }
    }
    this.threads.set(threadId, queue);
  }

  private pruneExpired(now: number): void {
    for (const [key, queue] of this.threads) {
      const newest = queue.at(-1);
      if (!newest || newest.expiresAt <= now) {
        this.threads.delete(key);
      }
    }
  }
}
