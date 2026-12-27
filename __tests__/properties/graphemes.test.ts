import {
  array,
  assert,
  constantFrom,
  integer,
  nat,
  oneof,
  property,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  lastGraphemeBoundary,
  truncateGraphemes,
} from "../../src/lib/graphemes.js";

const MAX_LIMIT = 60;

const fragment = oneof(
  string({ unit: "grapheme" }),
  string({ unit: "binary" }),
  constantFrom("👨‍👩‍👧", "🇹🇭", "é", "กี่", "😀", "\u0301", "\u200D", "\r\n")
);

const text = array(fragment, { maxLength: 20 }).map((parts) => parts.join(""));

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const graphemesOf = (input: string): string[] =>
  Array.from(segmenter.segment(input), ({ segment }) => segment);

const boundariesOf = (input: string): number[] => [
  ...Array.from(segmenter.segment(input), ({ index }) => index),
  input.length,
];

describe("truncateGraphemes properties", () => {
  it("keeps exactly the leading graphemes the limit allows", async () => {
    await assert(
      property(text, nat({ max: MAX_LIMIT }), (input, max) => {
        expect(truncateGraphemes(input, max)).toBe(
          graphemesOf(input).slice(0, max).join("")
        );
      })
    );
  });
});

describe("lastGraphemeBoundary properties", () => {
  it("returns the furthest grapheme boundary within the limit", async () => {
    await assert(
      property(
        text,
        oneof(
          integer({ max: 3, min: -3 }),
          integer({ max: MAX_LIMIT, min: 1 })
        ),
        (input, limit) => {
          const reachable = boundariesOf(input).filter(
            (boundary) => boundary <= limit
          );

          expect(lastGraphemeBoundary(input, limit)).toBe(
            Math.max(0, ...reachable)
          );
        }
      )
    );
  });
});
