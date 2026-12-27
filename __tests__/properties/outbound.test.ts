import { ValidationError } from "@chat-adapter/shared";
import type { messagingApi } from "@line/bot-sdk";
import { isCardElement, parseMarkdown } from "chat";
import type { Arbitrary } from "fast-check";
import {
  array,
  assert,
  constant,
  constantFrom,
  integer,
  nat,
  oneof,
  option,
  property,
  record,
  string,
  tuple,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { LineFormatConverter } from "../../src/lib/format-converter.js";
import {
  linePostable,
  toBatchLineMessages,
  toLineMessages,
  validateAggregationUnits,
  validateMulticastRecipients,
  validateRetryKey,
} from "../../src/lib/outbound.js";
import type { LinePostableMessage } from "../../src/types.js";
import {
  anyLengthText,
  hostileValue,
  shortText,
  unlessRejected,
  unprintable,
} from "./builder-inputs.js";
import { anyCard } from "./card-inputs.js";
import { expectAltText, expectCardWithinLimits } from "./flex-limits.js";

const MAX_TEXT = 5000;
const MAX_BATCH = 5;
const MAX_SUBSTITUTIONS = 40;
const MAX_RECIPIENTS = 500;

const converter = new LineFormatConverter();

const loose = (value: unknown): LinePostableMessage =>
  value as LinePostableMessage;

const quoteToken = string({ maxLength: 8, minLength: 1 });

const text = oneof(
  { arbitrary: anyLengthText, weight: 4 },
  {
    arbitrary: integer({ max: MAX_TEXT + 2, min: MAX_TEXT - 2 }).map((length) =>
      "a".repeat(length)
    ),
    weight: 3,
  },
  {
    arbitrary: integer({ max: 12_000, min: 4990 }).map((length) =>
      "word ".repeat(length / 5)
    ),
    weight: 1,
  }
);

const mention = oneof(
  record({ all: constant(true), index: nat(6), length: nat(3) }),
  record({ index: nat(6), length: nat(3), userId: string() }),
  hostileValue
);

const emoji = oneof(
  record({ emojiId: string(), index: nat(6), productId: string() }),
  hostileValue
);

const url = oneof(
  { arbitrary: constant("https://example.com/ก a.png"), weight: 6 },
  { arbitrary: hostileValue, weight: 1 }
);

const quote = option(quoteToken, { nil: undefined });

const bubble = {
  body: { contents: [], layout: "vertical", type: "box" },
  type: "bubble",
};

const quotable: Arbitrary<Record<string, unknown>> = oneof(
  text.map((value) => ({ text: value })),
  text.map((value) => ({ raw: value })),
  shortText.map((value) => ({ markdown: value })),
  shortText.map((value) => ({ ast: parseMarkdown(value) })),
  constant({ sticker: { packageId: "446", stickerId: "1988" } })
);

const unquotable: Arbitrary<Record<string, unknown>> = oneof(
  anyCard.map((card) => ({ ...card })),
  record({ card: anyCard, fallbackText: oneof(shortText, hostileValue) }),
  constant({ flex: { altText: "Flex", contents: bubble } }),
  constantFrom("image", "video").map((type) => ({
    [type]: {
      originalContentUrl: "https://example.com/a",
      previewImageUrl: "https://example.com/b",
    },
  })),
  constant({
    audio: { duration: 1, originalContentUrl: "https://example.com/a" },
  }),
  constant({
    location: { address: "a", latitude: 0, longitude: 0, title: "t" },
  })
);

const substituted: Arbitrary<Record<string, unknown>> = oneof(
  record(
    {
      emojis: oneof(array(emoji, { maxLength: 22 }), hostileValue),
      mentions: oneof(array(mention, { maxLength: 22 }), hostileValue),
      text: constantFrom("$$$$$$", "@a $ @b", "{$}", "$"),
    },
    { requiredKeys: ["text"] }
  ),
  constantFrom(
    { mentions: [{ all: true, index: 0, length: 2 }], text: "@a hi" },
    { emojis: [{ emojiId: "1", index: 0, productId: "1" }], text: "$ hi" }
  )
);

const malformed: Arbitrary<unknown> = oneof(
  hostileValue.filter((value) => !isCardElement(value)),
  tuple(
    constantFrom(
      "audio",
      "flex",
      "image",
      "location",
      "markdown",
      "raw",
      "sticker",
      "text",
      "video"
    ),
    hostileValue
  ).map(([key, value]) => ({ [key]: value })),
  record({
    audio: record({ duration: hostileValue, originalContentUrl: url }),
  }),
  record({
    image: record({ originalContentUrl: url, previewImageUrl: url }),
  }),
  record({
    sticker: record({ packageId: hostileValue, stickerId: constant("1") }),
  })
);

const postable: Arbitrary<LinePostableMessage> = oneof(
  text,
  tuple(quotable, quote).map(([message, token]) => ({
    ...message,
    quoteToken: token,
  })),
  tuple(
    unquotable,
    option(oneof(quoteToken, hostileValue), { freq: 5, nil: undefined })
  ).map(([message, token]) => ({ ...message, quoteToken: token })),
  substituted,
  malformed
).map(loose);

const expectTextWithinLimits = (value: string): void => {
  expect(value.trim()).not.toBe("");
  expect(value.length).toBeLessThanOrEqual(MAX_TEXT);
};

const expectMessage = (message: messagingApi.Message): void => {
  switch (message.type) {
    case "text": {
      expectTextWithinLimits((message as messagingApi.TextMessage).text);
      return;
    }
    case "textV2": {
      const v2 = message as messagingApi.TextMessageV2;
      expectTextWithinLimits(v2.text);
      expect(Object.keys(v2.substitution ?? {}).length).toBeLessThanOrEqual(
        MAX_SUBSTITUTIONS
      );
      return;
    }
    case "flex": {
      expectAltText((message as messagingApi.FlexMessage).altText);
      return;
    }
    default: {
      expect(message.type).toMatch(/^(?:audio|image|location|sticker|video)$/u);
    }
  }
};

const quoteTokensOf = (messages: messagingApi.Message[]): unknown[] =>
  messages.map((message) =>
    "quoteToken" in message ? message.quoteToken : undefined
  );

describe("toLineMessages properties", () => {
  it("returns messages inside LINE's limits or throws ValidationError for any postable", async () => {
    await assert(
      property(postable, (message) => {
        const messages = unlessRejected(() =>
          toLineMessages(message, converter)
        );
        expect(messages).not.toStrictEqual([]);
        for (const lineMessage of messages ?? []) {
          expectMessage(lineMessage);
        }
      }),
      {
        examples: [
          [loose({ mentions: [null], text: "$" })],
          [loose({ emojis: [null], text: "$" })],
          [
            loose({
              mentions: [{ all: true, index: Object.create(null), length: 1 }],
              text: "$",
            }),
          ],
          [
            loose({
              emojis: [
                { emojiId: "1", index: Object.create(null), productId: "1" },
              ],
              text: "$",
            }),
          ],
        ],
      }
    );
  });

  it("builds a card the same way bare or wrapped, inside LINE's limits", async () => {
    await assert(
      property(anyCard, (card) => {
        const bare = unlessRejected(() => toLineMessages(card, converter));
        const wrapped = unlessRejected(() =>
          toLineMessages({ card }, converter)
        );

        expect(bare).toStrictEqual(wrapped);
        for (const message of bare ?? []) {
          expectCardWithinLimits(message as messagingApi.FlexMessage);
        }
      })
    );
  });

  it("quotes once, on the first message, or refuses to drop the quote", async () => {
    await assert(
      property(
        oneof(
          tuple(quotable, constant(true)),
          tuple(unquotable, constant(false))
        ),
        quoteToken,
        ([message, canQuote], token) => {
          const plain = unlessRejected(() =>
            toLineMessages(loose(message), converter)
          );
          const quoted = unlessRejected(() =>
            toLineMessages(loose({ ...message, quoteToken: token }), converter)
          );
          const expected = plain?.map((_, index) =>
            index === 0 ? token : undefined
          );

          expect(quoted && quoteTokensOf(quoted)).toStrictEqual(
            canQuote ? expected : undefined
          );
        }
      )
    );
  });
});

describe("linePostable properties", () => {
  it("sends the same messages as the postable it wraps and carries a Chat SDK key", async () => {
    await assert(
      property(
        oneof(quotable, unquotable, substituted).map(loose),
        (message) => {
          const wrapped = linePostable(message);
          const direct = unlessRejected(() =>
            toLineMessages(message, converter)
          );

          expect(
            unlessRejected(() => toLineMessages(wrapped, converter))
          ).toStrictEqual(direct);
          expect(
            typeof wrapped === "string" ||
              ["raw", "markdown", "ast", "card", "children"].some(
                (key) => key in wrapped
              )
          ).toBeTruthy();
        }
      )
    );
  });
});

const isMention = (message: messagingApi.Message): boolean =>
  message.type === "textV2" && JSON.stringify(message).includes('"mention"');

const batch = oneof(
  array(postable, { maxLength: 3 }),
  array(oneof(text, substituted).map(loose), {
    maxLength: MAX_BATCH + 2,
    minLength: 1,
    size: "max",
  }),
  array(constant("hi"), { maxLength: MAX_BATCH + 1, minLength: MAX_BATCH })
);

describe("toBatchLineMessages properties", () => {
  it("sends every message in order, or nothing when one cannot go in a batch", async () => {
    await assert(
      property(batch, (postables) => {
        const singles = postables.map((message) =>
          unlessRejected(() => toLineMessages(message, converter))
        );
        const flat = singles.flatMap((messages) => messages ?? []);
        const isSendable =
          !singles.includes(undefined) &&
          flat.length >= 1 &&
          flat.length <= MAX_BATCH &&
          quoteTokensOf(flat).every((token) => token === undefined) &&
          !flat.some(isMention);

        expect(
          unlessRejected(() => toBatchLineMessages(postables, converter))
        ).toStrictEqual(isSendable ? flat : undefined);
      })
    );
  });

  it("never lets a quote token reach a batch endpoint", async () => {
    await assert(
      property(
        array(quotable, { maxLength: 3 }),
        quotable,
        quoteToken,
        array(quotable, { maxLength: 3 }),
        (before, message, token, after) => {
          expect(() =>
            toBatchLineMessages(
              [...before, { ...message, quoteToken: token }, ...after].map(
                loose
              ),
              converter
            )
          ).toThrow(ValidationError);
        }
      )
    );
  });
});

const fromAlphabet = (
  alphabet: string,
  range: { max: number; min: number }
): Arbitrary<string> =>
  array(constantFrom(...alphabet), {
    maxLength: range.max,
    minLength: range.min,
    size: "max",
  }).map((characters) => characters.join(""));

const nearly = (valid: Arbitrary<string>): Arbitrary<unknown> =>
  oneof(
    { arbitrary: valid, weight: 6 },
    {
      arbitrary: tuple(
        valid,
        nat(),
        constantFrom("", "g", "-", "F", "_", "\n", " ", "é", "０", "K"),
        nat(1)
      ).map(([value, position, inserted, removed]) => {
        const index = position % (value.length + 1);
        return value.slice(0, index) + inserted + value.slice(index + removed);
      }),
      weight: 3,
    },
    {
      arbitrary: tuple(valid, constantFrom("a", "0", "\n")).map((parts) =>
        parts.join("")
      ),
      weight: 3,
    },
    { arbitrary: hostileValue, weight: 1 },
    { arbitrary: unprintable, weight: 1 },
    { arbitrary: valid.map((value) => [value]), weight: 1 }
  );

const isMadeOf = (value: string, alphabet: string): boolean =>
  [...value].every((character) => alphabet.includes(character));

const LOWER_HEX = "0123456789abcdef";
const ANY_HEX = "0123456789abcdefABCDEF";
const UNIT_ALPHABET =
  "0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const UUID_GROUPS = [8, 4, 4, 4, 12];
const USER_ID_DIGITS = 32;
const MAX_UNIT_LENGTH = 30;

const isUuid = (value: unknown): boolean => {
  if (typeof value !== "string") {
    return false;
  }
  const groups = value.split("-");
  return (
    groups.length === UUID_GROUPS.length &&
    groups.every(
      (group, index) =>
        group.length === UUID_GROUPS[index] && isMadeOf(group, ANY_HEX)
    )
  );
};

const isUserId = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length === USER_ID_DIGITS + 1 &&
  value.startsWith("U") &&
  isMadeOf(value.slice(1), LOWER_HEX);

const isUnit = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= MAX_UNIT_LENGTH &&
  isMadeOf(value, UNIT_ALPHABET);

const uuid = tuple(
  ...UUID_GROUPS.map((length) =>
    fromAlphabet(ANY_HEX, { max: length, min: length })
  )
).map((groups) => groups.join("-"));

const userId = fromAlphabet(LOWER_HEX, {
  max: USER_ID_DIGITS,
  min: USER_ID_DIGITS,
}).map((digits) => `U${digits}`);

const unit = oneof(
  fromAlphabet(UNIT_ALPHABET, { max: MAX_UNIT_LENGTH, min: 1 }),
  constant("a".repeat(MAX_UNIT_LENGTH))
);

const accepts = (validate: () => void): boolean =>
  unlessRejected(() => {
    validate();
    return true;
  }) ?? false;

describe("batch option validator properties", () => {
  it("accepts exactly the retry keys that are hexadecimal UUIDs", async () => {
    await assert(
      property(nearly(uuid), (key) => {
        expect(accepts(() => validateRetryKey(key as string))).toBe(
          key === undefined || isUuid(key)
        );
      }),
      {
        examples: [
          [["123e4567-e89b-12d3-a456-426614174000"]],
          [Object.create(null)],
        ],
      }
    );
  });

  it("accepts at most one aggregation unit of 1 to 30 word characters", async () => {
    await assert(
      property(
        oneof(
          array(nearly(unit), { maxLength: 2 }),
          integer({ max: MAX_UNIT_LENGTH + 1, min: 1 }).map((length) => [
            "a".repeat(length),
          ]),
          constant(["a".repeat(MAX_UNIT_LENGTH + 1)]),
          hostileValue
        ),
        (units) => {
          const isValid =
            units === undefined ||
            (Array.isArray(units) && units.length <= 1 && units.every(isUnit));

          expect(
            accepts(() => validateAggregationUnits(units as string[]))
          ).toBe(isValid);
        }
      ),
      { examples: [[[Object.create(null)]]] }
    );
  });

  it("accepts exactly 1 to 500 LINE user IDs", async () => {
    await assert(
      property(
        oneof(
          array(nearly(userId), { maxLength: 3 }),
          tuple(userId, integer({ max: 505, min: 495 })).map(([id, count]) =>
            Array.from({ length: count }, () => id)
          ),
          hostileValue
        ),
        (userIds) => {
          const isValid =
            Array.isArray(userIds) &&
            userIds.length >= 1 &&
            userIds.length <= MAX_RECIPIENTS &&
            userIds.every(isUserId);

          expect(
            accepts(() => validateMulticastRecipients(userIds as string[]))
          ).toBe(isValid);
        }
      ),
      { examples: [[[Object.create(null)]]] }
    );
  });
});
