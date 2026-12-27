import {
  array,
  assert,
  constantFrom,
  integer,
  oneof,
  property,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { splitText } from "../../src/lib/split-text.js";

const WHITESPACE = /\s/gu;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const MAX_LIMIT = 40;

const fragment = oneof(
  string({ unit: "grapheme" }),
  string({ unit: "binary" }),
  constantFrom(" ", "\n", "\n\n", "\t", "👨‍👩‍👧", "🇹🇭", "é", "กำ", "😀")
);

const text = array(fragment, { maxLength: 30 }).map((parts) => parts.join(""));

const limit = integer({ max: MAX_LIMIT, min: 1 });

describe("splitText properties", () => {
  it("never returns a part longer than the limit", async () => {
    await assert(
      property(text, limit, (input, max) => {
        for (const part of splitText(input, max)) {
          expect(part.length).toBeLessThanOrEqual(max);
        }
      })
    );
  });

  it("never returns a blank part", async () => {
    await assert(
      property(text, limit, (input, max) => {
        for (const part of splitText(input, max)) {
          expect(part.trim()).not.toBe("");
        }
      })
    );
  });

  it("drops nothing but whitespace", async () => {
    await assert(
      property(text, limit, (input, max) => {
        expect(splitText(input, max).join("").replaceAll(WHITESPACE, "")).toBe(
          input.replaceAll(WHITESPACE, "")
        );
      })
    );
  });

  it("never cuts a surrogate pair when the limit can hold one", async () => {
    await assert(
      property(
        text.filter((input) => !LONE_SURROGATE.test(input)),
        integer({ max: MAX_LIMIT, min: 2 }),
        (input, max) => {
          for (const part of splitText(input, max)) {
            expect(part).not.toMatch(LONE_SURROGATE);
          }
        }
      )
    );
  });
});
