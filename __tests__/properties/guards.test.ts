import {
  anything,
  assert,
  constantFrom,
  double,
  integer,
  oneof,
  property,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "../../src/lib/guards.js";

const value = oneof(
  anything({ withBoxedValues: true, withNullPrototype: true }),
  string(),
  integer(),
  double(),
  constantFrom<unknown>("", null, undefined, 0, -0, 1, -1, 0.5, "1", 1n)
);

const WHOLE_NUMBER = /^\d+$/u;

const isWholeNumber = (input: unknown): boolean =>
  typeof input === "number" &&
  Number.isFinite(input) &&
  WHOLE_NUMBER.test(BigInt(Math.trunc(input)).toString()) &&
  input % 1 === 0;

describe("guard properties", () => {
  it("accepts only strings with at least one character", async () => {
    await assert(
      property(value, (input) => {
        expect(isNonEmptyString(input)).toBe(
          typeof input === "string" && input.length > 0
        );
      })
    );
  });

  it("accepts only whole numbers from zero up", async () => {
    await assert(
      property(value, (input) => {
        expect(isNonNegativeInteger(input)).toBe(isWholeNumber(input));
      })
    );
  });

  it("accepts only whole numbers above zero", async () => {
    await assert(
      property(value, (input) => {
        expect(isPositiveInteger(input)).toBe(
          isWholeNumber(input) && input !== 0
        );
      })
    );
  });

  it("accepts only values whose fields can be read", async () => {
    await assert(
      property(value, (input) => {
        expect(isRecord(input)).toBe(
          input !== null && typeof input === "object"
        );
      })
    );
  });
});
