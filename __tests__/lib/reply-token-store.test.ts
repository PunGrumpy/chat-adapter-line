import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ReplyTokenStore } from "../../src/lib/reply-token-store.js";

describe(ReplyTokenStore, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns undefined when no token is stored", () => {
    const store = new ReplyTokenStore();
    expect(store.take("thread-1")).toBeUndefined();
  });

  it("stores and takes a token", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "token-1");

    expect(store.take("thread-1")?.token).toBe("token-1");
  });

  it("consumes the token on take (single use)", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "token-1");

    expect(store.take("thread-1")?.token).toBe("token-1");
    expect(store.take("thread-1")).toBeUndefined();
  });

  it("keeps tokens scoped per thread", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "token-1");
    store.add("thread-2", "token-2");

    expect(store.take("thread-1")?.token).toBe("token-1");
    expect(store.take("thread-2")?.token).toBe("token-2");
  });

  it("hands out a thread's tokens newest first", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "old");
    store.add("thread-1", "new");

    expect(store.take("thread-1")?.token).toBe("new");
    expect(store.take("thread-1")?.token).toBe("old");
    expect(store.take("thread-1")).toBeUndefined();
  });

  it("skips a token that expired behind a newer one", () => {
    const store = new ReplyTokenStore(55_000);
    store.add("thread-1", "t1");
    vi.advanceTimersByTime(30_000);
    store.add("thread-1", "t2");
    vi.advanceTimersByTime(30_000);

    expect(store.take("thread-1")?.token).toBe("t2");
  });

  it("puts a restored token back with its own deadline", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "a");
    store.add("thread-1", "b");
    const entry = store.take("thread-1");
    if (!entry) {
      throw new Error("expected a token");
    }

    vi.advanceTimersByTime(1000);
    store.restore("thread-1", entry);

    expect(store.take("thread-1")).toStrictEqual({
      expiresAt: entry.expiresAt,
      token: "b",
    });
    expect(store.take("thread-1")?.token).toBe("a");
  });

  it("hands out a newer token before one restored with an earlier deadline", () => {
    const store = new ReplyTokenStore();
    store.add("thread-1", "a");
    const entry = store.take("thread-1");
    if (!entry) {
      throw new Error("expected a token");
    }

    vi.advanceTimersByTime(1000);
    store.add("thread-1", "b");
    store.restore("thread-1", entry);

    expect(store.take("thread-1")?.token).toBe("b");
    expect(store.take("thread-1")?.token).toBe("a");
  });

  it("keeps the per-thread cap when a token is restored into a full queue", () => {
    const store = new ReplyTokenStore(55_000, 500, 2);
    store.add("thread-1", "t1");
    vi.advanceTimersByTime(1000);
    store.add("thread-1", "t2");
    const entry = store.take("thread-1");
    if (!entry) {
      throw new Error("expected a token");
    }

    vi.advanceTimersByTime(1000);
    store.add("thread-1", "t3");
    vi.advanceTimersByTime(1000);
    store.add("thread-1", "t4");
    store.restore("thread-1", entry);

    expect(store.take("thread-1")?.token).toBe("t4");
    expect(store.take("thread-1")?.token).toBe("t3");
    expect(store.take("thread-1")).toBeUndefined();
  });

  it("keeps only the newest tokens past the per-thread cap", () => {
    const store = new ReplyTokenStore(55_000, 500, 2);
    store.add("thread-1", "t1");
    store.add("thread-1", "t2");
    store.add("thread-1", "t3");

    expect(store.take("thread-1")?.token).toBe("t3");
    expect(store.take("thread-1")?.token).toBe("t2");
    expect(store.take("thread-1")).toBeUndefined();
  });

  it("drops a restored token whose deadline has passed", () => {
    const store = new ReplyTokenStore(55_000);
    store.add("thread-1", "a");
    vi.advanceTimersByTime(50_000);
    const entry = store.take("thread-1");
    if (!entry) {
      throw new Error("expected a token");
    }

    vi.advanceTimersByTime(10_000);
    store.restore("thread-1", entry);

    expect(store.take("thread-1")).toBeUndefined();
  });

  it("expires tokens after the configured TTL", () => {
    const store = new ReplyTokenStore(55_000);
    store.add("thread-1", "token-1");

    vi.advanceTimersByTime(55_001);

    expect(store.take("thread-1")).toBeUndefined();
  });

  it("prunes an expired thread before evicting a live thread", () => {
    const store = new ReplyTokenStore(55_000, 2);
    store.add("expired-back", "old");
    vi.advanceTimersByTime(10_000);
    store.add("live-front", "live");
    vi.advanceTimersByTime(10_000);
    store.add("expired-back", "newer");
    store.take("expired-back");
    vi.advanceTimersByTime(35_500);
    store.add("new-third", "new");

    expect(store.take("expired-back")).toBeUndefined();
    expect(store.take("live-front")?.token).toBe("live");
    expect(store.take("new-third")?.token).toBe("new");
  });

  it("returns the token before the TTL elapses", () => {
    const store = new ReplyTokenStore(55_000);
    store.add("thread-1", "token-1");

    vi.advanceTimersByTime(54_999);

    expect(store.take("thread-1")?.token).toBe("token-1");
  });

  it("evicts the oldest entry when the bound is exceeded", () => {
    const store = new ReplyTokenStore(60_000, 2);
    store.add("thread-1", "token-1");
    store.add("thread-2", "token-2");
    store.add("thread-3", "token-3");

    expect(store.take("thread-1")).toBeUndefined();
    expect(store.take("thread-2")?.token).toBe("token-2");
    expect(store.take("thread-3")?.token).toBe("token-3");
  });
});
