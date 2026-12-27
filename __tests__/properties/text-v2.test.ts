import type { messagingApi } from "@line/bot-sdk";
import type { Arbitrary } from "fast-check";
import {
  array,
  assert,
  boolean,
  constant,
  constantFrom,
  integer,
  nat,
  oneof,
  option,
  property,
  record,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { buildTextMessage, buildTextMessages } from "../../src/lib/text-v2.js";
import type { LineEmojiSegment, LineMentionSegment } from "../../src/types.js";
import { attempt, REJECTED } from "./attempt.js";

const LINE_TEXT_LIMIT = 5000;
const LINE_SUBSTITUTION_LIMIT = 20;
const WHITESPACE = /\s/gu;
const ENCODED_EMOJI = "{emoji0}";
const LINE_KEY = /^\w{1,20}$/u;
const TOKEN = /\{\{|\}\}|\{(?<key>\w+)\}|[^{}]/gsu;

type Piece =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string; userId?: string }
  | { kind: "emoji"; text: "$"; emojiId: string; productId: string };

const literal = string({
  maxLength: 8,
  unit: constantFrom("{", "}", "$", "a", "😀", " ", "{mention0}", "{emoji0}"),
});

const piece: Arbitrary<Piece> = oneof(
  record({ kind: constant("text" as const), text: literal }),
  record(
    {
      kind: constant("mention" as const),
      text: string({ maxLength: 6, minLength: 1 }),
      userId: constantFrom("U1", "U2"),
    },
    { requiredKeys: ["kind", "text"] }
  ),
  record({
    emojiId: constantFrom("001", "002"),
    kind: constant("emoji" as const),
    productId: constantFrom("p1", "p2"),
    text: constant("$" as const),
  })
);

const compose = (
  pieces: Piece[]
): {
  emojis: LineEmojiSegment[];
  mentions: LineMentionSegment[];
  text: string;
} => {
  const emojis: LineEmojiSegment[] = [];
  const mentions: LineMentionSegment[] = [];
  let text = "";

  for (const entry of pieces) {
    const index = text.length;
    if (entry.kind === "emoji") {
      const { emojiId, productId } = entry;
      emojis.push({ emojiId, index, productId });
    }
    if (entry.kind === "mention") {
      const { length } = entry.text;
      mentions.push(
        entry.userId === undefined
          ? { all: true, index, length }
          : { index, length, userId: entry.userId }
      );
    }
    text += entry.text;
  }

  return { emojis, mentions, text };
};

type Rendered = messagingApi.SubstitutionObject | string;

const appendRendered = (output: Rendered[], next: Rendered): void => {
  const last = output.at(-1);
  if (typeof next === "string" && typeof last === "string") {
    output[output.length - 1] = last + next;
    return;
  }
  if (next !== "") {
    output.push(next);
  }
};

const expectedRendering = (pieces: Piece[]): Rendered[] => {
  const output: Rendered[] = [];
  for (const entry of pieces) {
    if (entry.kind === "text") {
      appendRendered(output, entry.text);
    } else if (entry.kind === "emoji") {
      const { emojiId, productId } = entry;
      appendRendered(output, { emojiId, productId, type: "emoji" });
    } else {
      appendRendered(output, {
        mentionee:
          entry.userId === undefined
            ? { type: "all" }
            : { type: "user", userId: entry.userId },
        type: "mention",
      });
    }
  }
  return output;
};

const renderLikeLine = (
  message: messagingApi.TextMessage | messagingApi.TextMessageV2
): Rendered[] => {
  if (message.type === "text") {
    return message.text === "" ? [] : [message.text];
  }

  const output: Rendered[] = [];
  const unused = new Set(Object.keys(message.substitution ?? {}));
  let consumed = 0;

  for (const token of message.text.matchAll(TOKEN)) {
    consumed += token[0].length;
    const key = token.groups?.key;
    if (key === undefined) {
      const isEscape = token[0] === "{{" || token[0] === "}}";
      appendRendered(output, isEscape ? token[0].slice(1) : token[0]);
      continue;
    }

    expect(key).toMatch(LINE_KEY);
    const substitution = message.substitution?.[key];
    if (substitution === undefined) {
      throw new Error(`No substitution for ${key}`);
    }
    unused.delete(key);
    appendRendered(output, substitution);
  }

  expect(consumed).toBe(message.text.length);
  expect([...unused]).toStrictEqual([]);
  return output;
};

const paragraph = `${"a".repeat(120)}\n`;

const isVisible = (text: string): boolean => text.trim() !== "";

const longText = record({
  chunk: string({
    maxLength: 40,
    minLength: 1,
    unit: constantFrom("a", " ", "\n", "กี่", "漢", "👨‍👩‍👧", "🇹🇭", "{", "$"),
  }),
  length: integer({ max: 3 * LINE_TEXT_LIMIT, min: 1 }),
}).map(({ chunk, length }) =>
  chunk.repeat(Math.ceil(length / chunk.length)).slice(0, length)
);

const textOf = (message: messagingApi.Message): string =>
  "text" in message && typeof message.text === "string" ? message.text : "";

describe("buildTextMessage properties", () => {
  it("keeps every mention and emoji at its own place in the text", async () => {
    await assert(
      property(
        array(piece, { maxLength: 12 }),
        boolean(),
        (pieces, reversed) => {
          const { emojis, mentions, text } = compose(pieces);
          const message = buildTextMessage(text, {
            emojis: reversed ? emojis.toReversed() : emojis,
            mentions: reversed ? mentions.toReversed() : mentions,
          });

          expect(renderLikeLine(message)).toStrictEqual(
            expectedRendering(pieces)
          );
        }
      )
    );
  });

  it("rejects a message exactly when it passes 20 mentions or 20 emoji", async () => {
    const count = nat({ max: LINE_SUBSTITUTION_LIMIT + 5 });

    await assert(
      property(count, count, (mentionCount, emojiCount) => {
        const { emojis, mentions, text } = compose([
          ...Array.from({ length: mentionCount }, (): Piece => ({
            kind: "mention",
            text: "@a",
            userId: "U1",
          })),
          ...Array.from({ length: emojiCount }, (): Piece => ({
            emojiId: "001",
            kind: "emoji",
            productId: "p1",
            text: "$",
          })),
        ]);
        const message = attempt(() =>
          buildTextMessage(text, { emojis, mentions })
        );

        expect(message === REJECTED).toBe(
          mentionCount > LINE_SUBSTITUTION_LIMIT ||
            emojiCount > LINE_SUBSTITUTION_LIMIT
        );
      })
    );
  });

  it("rejects a mention over a claimed emoji and accepts one beside it", async () => {
    await assert(
      property(
        nat({ max: 9 }),
        nat({ max: 9 }),
        integer({ max: 10, min: 1 }),
        (emojiIndex, index, length) => {
          const message = attempt(() =>
            buildTextMessage("$".repeat(20), {
              emojis: [{ emojiId: "001", index: emojiIndex, productId: "p1" }],
              mentions: [{ index, length, userId: "U1" }],
            })
          );

          expect(message === REJECTED).toBe(
            emojiIndex >= index && emojiIndex < index + length
          );
        }
      )
    );
  });

  it("accepts plain text only up to 5000 UTF-16 code units", async () => {
    await assert(
      property(
        integer({ max: LINE_TEXT_LIMIT + 10, min: LINE_TEXT_LIMIT - 10 }),
        constantFrom("a", "{", "😀"),
        (length, unit) => {
          const text = unit.repeat(length).slice(0, length);

          expect(attempt(() => buildTextMessage(text))).toStrictEqual(
            length > LINE_TEXT_LIMIT ? REJECTED : { text, type: "text" }
          );
        }
      )
    );
  });

  it("sends a textV2 within 5000 characters after escaping or throws", async () => {
    await assert(
      property(
        nat({ max: LINE_TEXT_LIMIT }),
        nat({ max: LINE_TEXT_LIMIT }),
        (letters, braces) => {
          const text = `$${"a".repeat(letters)}${"{".repeat(braces)}`;
          const message = attempt(() =>
            buildTextMessage(text, {
              emojis: [{ emojiId: "001", index: 0, productId: "p1" }],
            })
          );
          const escaped = letters + 2 * braces;
          const sentLength = message === REJECTED ? 0 : message.text.length;

          expect(sentLength).toBeLessThanOrEqual(LINE_TEXT_LIMIT);
          expect(message === REJECTED).toBe(
            escaped + ENCODED_EMOJI.length > LINE_TEXT_LIMIT
          );
        }
      )
    );
  });
});

describe("buildTextMessages properties", () => {
  it("fits every part, loses no visible text, and quotes only from the first", async () => {
    await assert(
      property(
        longText.filter(isVisible),
        option(string({ minLength: 1 }), { nil: undefined }),
        (text, quoteToken) => {
          const messages = buildTextMessages(text, { quoteToken });

          expect(
            Math.max(...messages.map((message) => textOf(message).length))
          ).toBeLessThanOrEqual(LINE_TEXT_LIMIT);
          expect(messages.map(textOf).join("").replaceAll(WHITESPACE, "")).toBe(
            text.replaceAll(WHITESPACE, "")
          );
          expect(
            messages.map((message) =>
              "quoteToken" in message ? message.quoteToken : undefined
            )
          ).toStrictEqual(messages.map((_, i) => (i ? undefined : quoteToken)));
        }
      )
    );
  });

  it("rejects blank text instead of sending an empty message", async () => {
    await assert(
      property(
        string({ maxLength: 20, unit: constantFrom(" ", "\n", "\t", "a") }),
        (text) => {
          expect(attempt(() => buildTextMessages(text)) === REJECTED).toBe(
            !isVisible(text)
          );
        }
      )
    );
  });

  it("never splits text that carries a mention or an emoji", async () => {
    await assert(
      property(
        array(piece, { maxLength: 6 }),
        nat({ max: 2 * LINE_TEXT_LIMIT }),
        (pieces, padding) => {
          const { emojis, mentions, text } = compose([
            { emojiId: "001", kind: "emoji", productId: "p1", text: "$" },
            ...pieces,
            { kind: "text", text: paragraph.repeat(100).slice(0, padding) },
          ]);
          const messages = attempt(() =>
            buildTextMessages(text, { emojis, mentions })
          );
          const single = attempt(() => [
            buildTextMessage(text, { emojis, mentions }),
          ]);

          expect(messages).toStrictEqual(single);
          expect(
            messages === REJECTED || padding <= LINE_TEXT_LIMIT
          ).toBeTruthy();
        }
      )
    );
  });
});
