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

import { splitText } from "../../src/lib/split-text.js";

const WHITESPACE = /\s/gu;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const MAX_LIMIT = 40;

const fragment = oneof(
  string({ unit: "grapheme" }),
  string({ unit: "binary" }),
  constantFrom(
    " ",
    "\n",
    "\n\n",
    "\t",
    "👨‍👩‍👧",
    "🇹🇭",
    "é",
    "กำ",
    "😀",
    "\u0301",
    "\u0600",
    "\r\n"
  )
);

const text = array(fragment, { maxLength: 30 }).map((parts) => parts.join(""));

const limit = integer({ max: MAX_LIMIT, min: 1 });

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const graphemesOf = (input: string): string[] =>
  Array.from(segmenter.segment(input), ({ segment }) => segment);

const visibleGraphemesOf = (input: string): string[] =>
  graphemesOf(input).filter((grapheme) => grapheme.trim() !== "");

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

  it("keeps every grapheme whole and in order when the limit can hold each one", async () => {
    await assert(
      property(text, nat({ max: MAX_LIMIT }), (input, slack) => {
        const longest = Math.max(
          1,
          ...graphemesOf(input).map((grapheme) => grapheme.length)
        );

        expect(
          splitText(input, longest + slack).flatMap(visibleGraphemesOf)
        ).toStrictEqual(visibleGraphemesOf(input));
      }),
      {
        examples: [
          ["👨‍👩‍👧 \u0301", 0],
          ["\u{10000} \u0600\u{16FE2}", 2],
        ],
      }
    );
  });

  it("returns text that fits the limit as it is", async () => {
    await assert(
      property(
        text.filter((input) => input.trim() !== ""),
        nat({ max: MAX_LIMIT }),
        (input, slack) => {
          expect(splitText(input, input.length + slack)).toStrictEqual([input]);
        }
      )
    );
  });
});
