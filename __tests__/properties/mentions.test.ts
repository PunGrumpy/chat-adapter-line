import {
  array,
  assert,
  boolean,
  constant,
  constantFrom,
  integer,
  jsonValue,
  nat,
  oneof,
  property,
  record,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeMentionSegments,
  parseInboundMentions,
  toMentionee,
} from "../../src/lib/mentions.js";
import type { LineMentionSegment, LineMessageEvent } from "../../src/types.js";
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

const looseMentionee = record(
  {
    index: offset,
    isSelf: oneof(boolean(), jsonValue()),
    length: offset,
    type: constantFrom("user", "all", "channel"),
    userId: oneof(string(), jsonValue()),
  },
  { requiredKeys: ["index", "length", "type"] }
);

const looseMessage = record(
  {
    mention: oneof(
      record({
        mentionees: oneof(
          {
            arbitrary: array(oneof(looseMentionee, jsonValue()), {
              minLength: 1,
            }),
            weight: 4,
          },
          { arbitrary: jsonValue(), weight: 1 }
        ),
      }),
      jsonValue()
    ),
    text: looseText,
  },
  { requiredKeys: [] }
).map((message) => message as unknown as InboundMessage);

const inbound = (mentionee: unknown, text: string): InboundMessage =>
  ({ mention: { mentionees: [mentionee] }, text }) as unknown as InboundMessage;

const isInside = (index: number, length: number, text: unknown): boolean =>
  typeof text === "string" &&
  Number.isInteger(index) &&
  Number.isInteger(length) &&
  index >= 0 &&
  length > 0 &&
  index + length <= text.length;

const validMentionee = oneof(
  record({ isSelf: boolean(), type: constant("user"), userId: string() }),
  record({ type: constant("user") }),
  record({ type: constant("all") })
);

const segment = record(
  {
    all: boolean(),
    index: integer({ max: MAX_OFFSET, min: -1 }),
    length: integer({ max: 4, min: -1 }),
    userId: constantFrom("", "U1", "U2"),
  },
  { requiredKeys: ["index", "length"] }
);

const validSegment = record({
  index: nat({ max: 8 }),
  length: integer({ max: 3, min: 1 }),
  userId: constantFrom("U1", "U2"),
});

const hasOneTarget = ({ all, userId }: LineMentionSegment): boolean =>
  (all === true) !== (userId !== undefined && userId !== "");

const overlaps = (segments: LineMentionSegment[]): boolean =>
  segments.some((left, position) =>
    segments
      .slice(position + 1)
      .some(
        (right) =>
          left.index < right.index + right.length &&
          right.index < left.index + left.length
      )
  );

describe("parseInboundMentions properties", () => {
  it("returns only spans inside the text for any JSON message", async () => {
    await assert(
      property(looseMessage, (message) => {
        for (const mention of parseInboundMentions(message)) {
          expect(
            isInside(mention.index, mention.length, message.text)
          ).toBeTruthy();
          expect(["user", "all"]).toContain(mention.type);
          expect(["string", "undefined"]).toContain(typeof mention.userId);
          expect(["boolean", "undefined"]).toContain(typeof mention.isSelf);
        }
      }),
      {
        examples: [
          [inbound({ index: 0.5, length: 0, type: "user" }, "")],
          [inbound({ index: 0, length: 3, type: "user" }, "@a")],
        ],
      }
    );
  });

  it("keeps every valid mentionee in order next to malformed ones", async () => {
    await assert(
      property(
        array(
          record({
            junk: constantFrom<unknown>(null, 7, "@a", {}, { type: "user" }),
            valid: validMentionee,
          }),
          { maxLength: 8 }
        ),
        (pairs) => {
          const expected = pairs.map(({ valid }, index) => ({
            ...valid,
            index: index * 2,
            length: 2,
          }));
          const message = {
            mention: {
              mentionees: pairs.flatMap(({ junk }, index) => [
                junk,
                expected[index],
              ]),
            },
            text: "@a".repeat(pairs.length),
          } as unknown as InboundMessage;

          expect(parseInboundMentions(message)).toStrictEqual(expected);
        }
      )
    );
  });
});

describe("normalizeMentionSegments properties", () => {
  it("sorts valid segments and rejects every other list with a ValidationError", async () => {
    await assert(
      property(
        oneof(
          array(segment, { maxLength: 4 }),
          array(validSegment, { maxLength: 3 })
        ),
        nat({ max: MAX_OFFSET }),
        (segments, textLength) => {
          const text = "@".repeat(textLength);
          const isValid =
            segments.every(
              (entry) =>
                isInside(entry.index, entry.length, text) && hasOneTarget(entry)
            ) && !overlaps(segments);

          expect(
            attempt(() => normalizeMentionSegments(text, segments))
          ).toStrictEqual(
            isValid
              ? segments.toSorted((left, right) => left.index - right.index)
              : REJECTED
          );
        }
      )
    );
  });

  it("accepts a list of mentions only up to LINE's cap", async () => {
    await assert(
      property(integer({ max: 25, min: 15 }), (count) => {
        const text = "@".repeat(count);
        const segments = Array.from({ length: count }, (_, index) => ({
          index,
          length: 1,
          userId: "U1",
        }));

        expect(
          attempt(() => normalizeMentionSegments(text, segments))
        ).toStrictEqual(count > 20 ? REJECTED : segments);
      })
    );
  });
});

describe("toMentionee properties", () => {
  it("targets everyone or the one user the segment names", async () => {
    await assert(
      property(segment.filter(hasOneTarget), (entry) => {
        expect(toMentionee(entry)).toStrictEqual(
          entry.all === true
            ? { type: "all" }
            : { type: "user", userId: entry.userId }
        );
      })
    );
  });
});
