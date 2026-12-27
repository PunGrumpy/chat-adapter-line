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

import { ExpiringMap } from "../../src/lib/expiring-map.js";

const TTL_MS = 10;
const KEYS = ["a", "b", "c", "d", "e", "__proto__"];

const key = constantFrom(...KEYS);

const operation = oneof(
  { arbitrary: record({ key, kind: constantFrom("set" as const) }), weight: 4 },
  record({ key, kind: constantFrom("delete" as const) }),
  record({
    kind: constantFrom("wait" as const),
    ms: integer({ max: TTL_MS + 1, min: 1 }),
  })
);

const operations = array(operation, { maxLength: 40 });
const capacity = integer({ max: 5, min: 1 });

interface Written {
  key: string;
  value: number;
  writtenAt: number;
}

const without = (model: Written[], name: string): Written[] =>
  model.filter((entry) => entry.key !== name);

const unexpired = (model: Written[]): Written[] =>
  model.filter((entry) => Date.now() - entry.writtenAt < TTL_MS);

const inKeyOrder = (model: Written[]): [string, number][] =>
  model
    .toSorted((a, b) => KEYS.indexOf(a.key) - KEYS.indexOf(b.key))
    .map((entry) => [entry.key, entry.value]);

describe("ExpiringMap properties", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds exactly the newest unexpired writes up to its capacity", async () => {
    await assert(
      property(operations, capacity, (steps, maxEntries) => {
        const map = new ExpiringMap<number>(TTL_MS, maxEntries);
        let model: Written[] = [];

        for (const [value, step] of steps.entries()) {
          if (step.kind === "wait") {
            vi.advanceTimersByTime(step.ms);
          } else if (step.kind === "delete") {
            map.delete(step.key);
            model = without(model, step.key);
          } else {
            map.set(step.key, value);
            model = [
              ...without(model, step.key),
              { key: step.key, value, writtenAt: Date.now() },
            ].slice(-maxEntries);
          }
          model = unexpired(model);

          expect(
            KEYS.map((name) => [name, map.get(name)] as const).filter(
              ([, held]) => held !== undefined
            )
          ).toStrictEqual(inKeyOrder(model));
        }
      })
    );
  });
});
