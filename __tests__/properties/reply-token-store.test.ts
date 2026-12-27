import {
  array,
  assert,
  constantFrom,
  integer,
  oneof,
  property,
  record,
} from "fast-check";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ReplyTokenStore } from "../../src/lib/reply-token-store.js";
import type { ReplyToken } from "../../src/lib/reply-token-store.js";

const LINE_TOKEN_LIFETIME_MS = 60_000;
const EXPIRY_MARGIN_MS = 5000;
const DEFAULT_THREAD_CAP = 500;
const DEFAULT_TOKEN_CAP = 20;
const TTL_MS = 10;
const THREADS = ["t1", "t2", "t3", "t4", "t5"];

const operationsOn = (threads: string[]) => {
  const thread = constantFrom(...threads);
  return array(
    oneof(
      {
        arbitrary: record({ kind: constantFrom("add" as const), thread }),
        weight: 4,
      },
      {
        arbitrary: record({ kind: constantFrom("take" as const), thread }),
        weight: 2,
      },
      {
        arbitrary: record({ kind: constantFrom("restore" as const) }),
        weight: 2,
      },
      record({
        kind: constantFrom("wait" as const),
        ms: integer({ max: TTL_MS + 1, min: 1 }),
      }),
      record({ kind: constantFrom("wait" as const), ms: constantFrom(1, 2) })
    ),
    { maxLength: 60 }
  );
};

const cap = integer({ max: 4, min: 1 });

interface Taken {
  entry: ReplyToken;
  thread: string;
}

const drain = (store: ReplyTokenStore, threadId: string): ReplyToken[] => {
  const taken: ReplyToken[] = [];
  let entry = store.take(threadId);
  while (entry) {
    taken.push(entry);
    entry = store.take(threadId);
  }
  return taken;
};

describe("ReplyTokenStore properties", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("matches a sorted list of unexpired tokens when no thread is evicted", async () => {
    await assert(
      property(
        operationsOn(THREADS.slice(0, 2)),
        cap,
        (steps, maxPerThread) => {
          const store = new ReplyTokenStore(
            TTL_MS,
            THREADS.length,
            maxPerThread
          );
          const model = new Map<string, ReplyToken[]>(
            THREADS.map((name) => [name, []])
          );
          const unused: Taken[] = [];
          const observed: (ReplyToken | undefined)[] = [];
          const expected: (ReplyToken | undefined)[] = [];
          const liveTokens = (name: string): ReplyToken[] =>
            (model.get(name) ?? []).filter(
              (entry) => entry.expiresAt > Date.now()
            );
          const put = (name: string, entry: ReplyToken): void => {
            const live = [...(model.get(name) ?? []), entry]
              .filter((other) => other.expiresAt > Date.now())
              .toSorted((a, b) => a.expiresAt - b.expiresAt);
            model.set(name, live.slice(-maxPerThread));
          };

          for (const [index, step] of steps.entries()) {
            if (step.kind === "wait") {
              vi.advanceTimersByTime(step.ms);
            } else if (step.kind === "add") {
              store.add(step.thread, `token-${index}`);
              put(step.thread, {
                expiresAt: Date.now() + TTL_MS,
                token: `token-${index}`,
              });
            } else if (step.kind === "take") {
              const entry = store.take(step.thread);
              observed.push(entry);
              expected.push(liveTokens(step.thread).at(-1));
              if (entry) {
                model.set(
                  step.thread,
                  (model.get(step.thread) ?? []).filter(
                    (other) => other.token !== entry.token
                  )
                );
                unused.push({ entry, thread: step.thread });
              }
            } else {
              const last = unused.pop();
              if (last) {
                store.restore(last.thread, last.entry);
                put(last.thread, last.entry);
              }
            }
          }

          expect(observed).toStrictEqual(expected);
          for (const name of THREADS) {
            expect(drain(store, name)).toStrictEqual(
              liveTokens(name).toReversed()
            );
          }
        }
      )
    );
  });

  it("never holds more threads than its cap or hands out a used or expired token", async () => {
    await assert(
      property(operationsOn(THREADS), cap, (steps, maxEntries) => {
        const store = new ReplyTokenStore(TTL_MS, maxEntries);
        const addedAt = new Map<string, number>();
        const used = new Set<string>();
        const unused: Taken[] = [];
        const checkUsable = ({ token }: ReplyToken): void => {
          expect(used.has(token)).toBeFalsy();
          expect(Date.now() - (addedAt.get(token) ?? 0)).toBeLessThan(TTL_MS);
          used.add(token);
        };

        for (const [index, step] of steps.entries()) {
          if (step.kind === "wait") {
            vi.advanceTimersByTime(step.ms);
          } else if (step.kind === "add") {
            store.add(step.thread, `token-${index}`);
            addedAt.set(`token-${index}`, Date.now());
          } else if (step.kind === "take") {
            const entry = store.take(step.thread);
            if (entry) {
              checkUsable(entry);
              unused.push({ entry, thread: step.thread });
            }
          } else {
            const last = unused.pop();
            if (last) {
              used.delete(last.entry.token);
              store.restore(last.thread, last.entry);
            }
          }
        }

        const held = THREADS.map((name) => drain(store, name));
        for (const entry of held.flat()) {
          checkUsable(entry);
        }
        expect(
          held.filter((entries) => entries.length > 0).length
        ).toBeLessThanOrEqual(maxEntries);
      })
    );
  });

  it("evicts no unexpired thread while an expired one fills the cap", async () => {
    await assert(
      property(
        integer({ max: 4, min: 1 }),
        integer({ max: 4, min: 1 }),
        integer({ max: TTL_MS - 1, min: 1 }),
        (expired, live, gap) => {
          const store = new ReplyTokenStore(TTL_MS, expired + live);
          for (let index = 0; index < expired; index += 1) {
            store.add(`expired-${index}`, "old");
          }
          vi.advanceTimersByTime(gap);
          for (let index = 0; index < live; index += 1) {
            store.add(`live-${index}`, "live");
          }
          for (let index = 0; index < expired; index += 1) {
            store.add(`expired-${index}`, "newer");
            store.take(`expired-${index}`);
          }
          vi.advanceTimersByTime(TTL_MS - gap);
          store.add("new", "new");

          for (let index = 0; index < live; index += 1) {
            expect(store.take(`live-${index}`)?.token).toBe("live");
          }
        }
      )
    );
  });

  it("evicts no unexpired thread to restore an expired token", async () => {
    await assert(
      property(cap, integer({ max: TTL_MS - 1, min: 1 }), (maxEntries, gap) => {
        const store = new ReplyTokenStore(TTL_MS, maxEntries);
        store.add("expired", "old");
        const [entry] = drain(store, "expired");
        vi.advanceTimersByTime(gap);
        const live = Array.from({ length: maxEntries }, (_, i) => `live-${i}`);
        for (const name of live) {
          store.add(name, name);
        }
        vi.advanceTimersByTime(TTL_MS - gap);
        store.restore("expired", entry);

        expect(store.take("expired")).toBeUndefined();
        expect(live.map((name) => store.take(name)?.token)).toStrictEqual(live);
      })
    );
  });

  it("keeps a whole burst up to the default cap and stops before LINE's deadline", async () => {
    await assert(
      property(
        integer({ max: DEFAULT_TOKEN_CAP + 5, min: 1 }),
        oneof(
          integer({ max: LINE_TOKEN_LIFETIME_MS, min: 0 }),
          integer({ max: 2, min: -2 }).map(
            (offset) => LINE_TOKEN_LIFETIME_MS - EXPIRY_MARGIN_MS + offset
          )
        ),
        (burst, wait) => {
          const store = new ReplyTokenStore();
          const tokens = Array.from({ length: burst }, (_, i) => `token-${i}`);
          for (const token of tokens) {
            store.add("t1", token);
          }
          vi.advanceTimersByTime(wait);

          const isFresh = wait < LINE_TOKEN_LIFETIME_MS - EXPIRY_MARGIN_MS;
          expect(drain(store, "t1").map(({ token }) => token)).toStrictEqual(
            isFresh ? tokens.toReversed().slice(0, DEFAULT_TOKEN_CAP) : []
          );
        }
      )
    );
  });

  it("keeps the newest threads up to the default cap", async () => {
    await assert(
      property(integer({ max: 50, min: 0 }), (extra) => {
        const store = new ReplyTokenStore();
        const threads = Array.from(
          { length: DEFAULT_THREAD_CAP + extra },
          (_, i) => `t${i}`
        );
        for (const name of threads) {
          store.add(name, name);
        }

        expect(threads.filter((name) => store.take(name))).toStrictEqual(
          threads.slice(-DEFAULT_THREAD_CAP)
        );
      })
    );
  });
});
