import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ExpiringMap } from "../../src/lib/expiring-map.js";

const TTL_MS = 1000;

describe("ExpiringMap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a value before its lifetime ends", () => {
    const map = new ExpiringMap<string>(TTL_MS, 10);
    map.set("a", "value-a");

    vi.advanceTimersByTime(TTL_MS - 1);

    expect(map.get("a")).toBe("value-a");
  });

  it("returns undefined once its lifetime ends", () => {
    const map = new ExpiringMap<string>(TTL_MS, 10);
    map.set("a", "value-a");

    vi.advanceTimersByTime(TTL_MS);

    expect(map.get("a")).toBeUndefined();
  });

  it("drops the oldest write when full", () => {
    const map = new ExpiringMap<string>(TTL_MS, 2);
    map.set("a", "value-a");
    map.set("b", "value-b");
    map.set("c", "value-c");

    expect(map.get("a")).toBeUndefined();
    expect(map.get("b")).toBe("value-b");
    expect(map.get("c")).toBe("value-c");
  });

  it("moves a rewritten key to the back", () => {
    const map = new ExpiringMap<string>(TTL_MS, 2);
    map.set("a", "value-a");
    map.set("b", "value-b");
    map.set("a", "value-a2");
    map.set("c", "value-c");

    expect(map.get("b")).toBeUndefined();
    expect(map.get("a")).toBe("value-a2");
    expect(map.get("c")).toBe("value-c");
  });

  it("removes a deleted key", () => {
    const map = new ExpiringMap<string>(TTL_MS, 10);
    map.set("a", "value-a");

    map.delete("a");

    expect(map.get("a")).toBeUndefined();
  });
});
