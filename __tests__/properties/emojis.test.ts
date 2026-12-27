import { convertEmojiPlaceholders } from "chat";
import {
  array,
  assert,
  constantFrom,
  integer,
  jsonValue,
  nat,
  oneof,
  property,
  record,
  string,
  stringMatching,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  hasSdkEmojiPlaceholder,
  normalizeEmojiSegments,
  parseInboundEmojis,
  renderSdkEmoji,
} from "../../src/lib/emojis.js";
import type { LineMessageEvent } from "../../src/types.js";
import { attempt, REJECTED } from "./attempt.js";

type InboundMessage = LineMessageEvent["message"];

const MAX_OFFSET = 12;

const offset = oneof(
  { arbitrary: integer({ max: 4, min: -1 }), weight: 4 },
  {
    arbitrary: constantFrom<unknown>(0.5, Number.MAX_SAFE_INTEGER, "1", null),
    weight: 1,
  }
);

const looseText = oneof(
  { arbitrary: string({ maxLength: MAX_OFFSET, minLength: 4 }), weight: 4 },
  { arbitrary: jsonValue(), weight: 1 }
);

const looseIdentifier = oneof(constantFrom("", "001"), jsonValue());

const looseEmoji = record(
  {
    emojiId: looseIdentifier,
    index: offset,
    length: offset,
    productId: looseIdentifier,
  },
  { requiredKeys: ["index", "length", "productId"] }
);

const looseMessage = record(
  {
    emojis: oneof(
      {
        arbitrary: array(oneof(looseEmoji, jsonValue()), { minLength: 1 }),
        weight: 4,
      },
      { arbitrary: jsonValue(), weight: 1 }
    ),
    text: looseText,
  },
  { requiredKeys: [] }
).map((message) => message as unknown as InboundMessage);

const identifier = string({ maxLength: 8, minLength: 1 });

const placeholderText = array(
  oneof(
    string(),
    stringMatching(/^\{\{emoji:\w{1,8}\}\}$/u),
    constantFrom(
      "{{",
      "}}",
      "{{emoji:",
      "{{EMOJI:fire}}",
      "{{emoji:\u212A}}",
      "{{emoji:\u017F}}",
      "{{emoji:}}",
      "{{emoji:thumbs_up}}"
    )
  ),
  { maxLength: 8 }
).map((parts) => parts.join(""));

describe("parseInboundEmojis properties", () => {
  it("returns only identified spans inside the text for any JSON message", async () => {
    await assert(
      property(looseMessage, (message) => {
        const text: unknown = message.text;
        const length = typeof text === "string" ? text.length : 0;

        for (const emoji of parseInboundEmojis(message)) {
          const span = [emoji.index, emoji.length];
          expect(span.every(Number.isInteger)).toBeTruthy();
          expect(emoji.index).toBeGreaterThanOrEqual(0);
          expect(emoji.length).toBeGreaterThan(0);
          expect(emoji.index + emoji.length).toBeLessThanOrEqual(length);
          expect([emoji.productId, emoji.emojiId]).toStrictEqual([
            expect.stringMatching(/./su),
            expect.stringMatching(/./su),
          ]);
        }
      }),
      {
        examples: [
          [
            {
              emojis: [{ emojiId: " ", index: 0, length: 1, productId: " " }],
              text: false,
            } as unknown as InboundMessage,
          ],
        ],
      }
    );
  });

  it("keeps every valid emoji in order next to malformed ones", async () => {
    await assert(
      property(
        array(
          record({
            emojiId: identifier,
            junk: constantFrom<unknown>(null, 7, "(love)", {}, { index: 0 }),
            productId: identifier,
          }),
          { maxLength: 8 }
        ),
        (entries) => {
          const expected = entries.map(({ emojiId, productId }, index) => ({
            emojiId,
            index: index * 6,
            length: 6,
            productId,
          }));
          const message = {
            emojis: entries.flatMap(({ junk }, index) => [
              junk,
              expected[index],
            ]),
            text: "(love)".repeat(entries.length),
          } as unknown as InboundMessage;

          expect(parseInboundEmojis(message)).toStrictEqual(expected);
        }
      )
    );
  });
});

describe("SDK emoji placeholder properties", () => {
  it("detects a placeholder exactly when the SDK would replace one", async () => {
    await assert(
      property(placeholderText, (text) => {
        expect(hasSdkEmojiPlaceholder(text)).toBe(
          convertEmojiPlaceholders(text, "gchat") !== text
        );
      })
    );
  });

  it("leaves no placeholder behind after rendering a known emoji", async () => {
    await assert(
      property(
        string(),
        string(),
        constantFrom(["thumbs_up", "👍"], ["fire", "🔥"], ["heart", "❤️"]),
        (before, after, [name, unicode]) => {
          expect(renderSdkEmoji(`${before} {{emoji:${name}}} ${after}`)).toBe(
            `${before} ${unicode} ${after}`
          );
        }
      )
    );
  });
});

describe("normalizeEmojiSegments properties", () => {
  it("sorts valid segments and rejects every other list with a ValidationError", async () => {
    await assert(
      property(
        string({
          maxLength: MAX_OFFSET,
          unit: constantFrom("$", "$", "$", "a", "😀"),
        }),
        array(
          record({
            emojiId: constantFrom("001", "001", "002", ""),
            index: oneof(
              { arbitrary: nat({ max: 4 }), weight: 8 },
              { arbitrary: constantFrom(-1, 0.5, MAX_OFFSET), weight: 1 }
            ),
            productId: constantFrom("p1", "p1", "p2", ""),
          }),
          { maxLength: 4 }
        ),
        (text, segments) => {
          const isValid = segments.every(
            ({ emojiId, index, productId }) =>
              text[index] === "$" && emojiId !== "" && productId !== ""
          );

          expect(
            attempt(() => normalizeEmojiSegments(text, segments))
          ).toStrictEqual(
            isValid
              ? segments.toSorted((left, right) => left.index - right.index)
              : REJECTED
          );
        }
      )
    );
  });

  it("accepts a list of emoji only up to LINE's cap", async () => {
    await assert(
      property(integer({ max: 25, min: 15 }), (count) => {
        const text = "$".repeat(count);
        const segments = Array.from({ length: count }, (_, index) => ({
          emojiId: "001",
          index,
          productId: "p1",
        }));

        expect(
          attempt(() => normalizeEmojiSegments(text, segments))
        ).toStrictEqual(count > 20 ? REJECTED : segments);
      })
    );
  });
});
