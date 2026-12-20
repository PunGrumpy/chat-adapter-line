import { ValidationError } from "@chat-adapter/shared";
import type { messagingApi } from "@line/bot-sdk";
import { emoji, parseMarkdown } from "chat";
import { describe, expect, it } from "vite-plus/test";

import { LineFormatConverter } from "../../src/lib/format-converter.js";
import {
  MAX_MESSAGES_PER_REQUEST,
  MAX_MULTICAST_RECIPIENTS,
  linePostable,
  toBatchLineMessages,
  toLineMessages,
  validateAggregationUnits,
  validateMulticastRecipients,
  validateRetryKey,
} from "../../src/lib/outbound.js";
import { MAX_TEXT_LENGTH } from "../../src/lib/text-v2.js";
import type { LinePostableMessage } from "../../src/types.js";

const converter = new LineFormatConverter();

const textsOf = (messages: messagingApi.Message[]): string[] =>
  messages.flatMap((message) =>
    message.type === "text" ? [message.text] : []
  );

describe(toLineMessages, () => {
  it("converts a string to a text message", () => {
    expect(toLineMessages("hi", converter)).toStrictEqual([
      { text: "hi", type: "text" },
    ]);
  });

  it("converts raw, markdown, and ast postables to text", () => {
    expect(toLineMessages({ raw: "r" }, converter)).toStrictEqual([
      { text: "r", type: "text" },
    ]);
    expect(toLineMessages({ markdown: "**m**" }, converter)).toStrictEqual([
      { text: "m", type: "text" },
    ]);
    expect(
      toLineMessages(
        {
          ast: {
            children: [
              {
                children: [{ type: "text", value: "a" }],
                type: "paragraph",
              },
            ],
            type: "root",
          },
        },
        converter
      )
    ).toStrictEqual([{ text: "a", type: "text" }]);
  });

  it("renders markdown and ast postables without rewriting their text", () => {
    expect(
      toLineMessages(
        { markdown: "Get https://example.com/my_report_2024.pdf now" },
        converter
      )
    ).toStrictEqual([
      { text: "Get https://example.com/my_report_2024.pdf now", type: "text" },
    ]);
    expect(
      toLineMessages({ ast: parseMarkdown("Use `my_var * 2`") }, converter)
    ).toStrictEqual([{ text: "Use my_var * 2", type: "text" }]);
  });

  it("sends the Chat SDK's emoji placeholders to LINE as Unicode emoji", () => {
    expect(
      toLineMessages(`${emoji.thumbs_up} Great job`, converter)
    ).toStrictEqual([{ text: "👍 Great job", type: "text" }]);
    expect(
      toLineMessages({ text: `${emoji.thumbs_up} Great job` }, converter)
    ).toStrictEqual([{ text: "👍 Great job", type: "text" }]);
    expect(
      toLineMessages({ raw: `${emoji.fire} hot` }, converter)
    ).toStrictEqual([{ text: "🔥 hot", type: "text" }]);
    expect(
      toLineMessages({ markdown: `**${emoji.wave}** hi` }, converter)
    ).toStrictEqual([{ text: "👋 hi", type: "text" }]);
    expect(
      toLineMessages(
        { ast: parseMarkdown(`${emoji.wave} _hi_ ${emoji.fire}`) },
        converter
      )
    ).toStrictEqual([{ text: "👋 hi 🔥", type: "text" }]);
  });

  it("converts placeholders when mentions and emojis are empty", () => {
    expect(
      toLineMessages(
        { emojis: [], mentions: [], text: `${emoji.wave} hi` },
        converter
      )
    ).toStrictEqual([{ text: "👋 hi", type: "text" }]);
  });

  it("rejects placeholders next to positioned mentions or LINE emoji", () => {
    expect(() =>
      toLineMessages(
        {
          mentions: [{ index: 3, length: 4, userId: "U-a" }],
          text: `${emoji.wave} @Ann`,
        },
        converter
      )
    ).toThrow(ValidationError);
    expect(() =>
      toLineMessages(
        {
          mentions: [{ index: 3, length: 4, userId: "U-a" }],
          raw: `${emoji.wave} @Ann`,
        },
        converter
      )
    ).toThrow(/Unicode emoji/u);
    expect(() =>
      toLineMessages(
        {
          emojis: [
            { emojiId: "001", index: 0, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          text: `$ ${emoji.wave}`,
        },
        converter
      )
    ).toThrow(ValidationError);
  });

  it("keeps positioned mentions and LINE emoji on text with Unicode emoji", () => {
    expect(
      toLineMessages(
        {
          mentions: [{ index: 3, length: 4, userId: "U-a" }],
          text: "👋 @Ann",
        },
        converter
      )
    ).toMatchObject([{ text: "👋 {mention0}", type: "textV2" }]);
  });

  it("converts a card to a flex message", () => {
    const [message] = toLineMessages(
      { card: { children: [], title: "Card", type: "card" } },
      converter
    );

    expect(message).toMatchObject({ altText: "Card", type: "flex" });
  });

  it("uses a card's fallbackText as the flex altText", () => {
    const messages = toLineMessages(
      {
        card: { children: [], title: "Card", type: "card" },
        fallbackText: "Order #42 is ready",
      },
      converter
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      altText: "Order #42 is ready",
      type: "flex",
    });
  });

  it("builds the altText from the card when fallbackText is blank", () => {
    const [message] = toLineMessages(
      {
        card: { children: [], title: "Card", type: "card" },
        fallbackText: "   ",
      },
      converter
    );

    expect(message).toMatchObject({ altText: "Card", type: "flex" });
  });

  it("ignores a fallbackText that is not a string", () => {
    const [message] = toLineMessages(
      {
        card: { children: [], title: "Card", type: "card" },
        fallbackText: 42,
      } as never,
      converter
    );

    expect(message).toMatchObject({ altText: "Card", type: "flex" });
  });

  it("builds the altText from a bare card", () => {
    const [message] = toLineMessages(
      { children: [], title: "Card", type: "card" },
      converter
    );

    expect(message).toMatchObject({ altText: "Card", type: "flex" });
  });

  it("converts a flex postable to a flex message", () => {
    const contents = {
      body: { contents: [], layout: "vertical", type: "box" },
      type: "bubble",
    };

    expect(
      toLineMessages(
        { flex: { altText: "Bubble", contents } } as never,
        converter
      )
    ).toStrictEqual([{ altText: "Bubble", contents, type: "flex" }]);
  });

  it("rejects quote tokens and mentions on a flex postable", () => {
    const flex = { altText: "Bubble", contents: { type: "bubble" } };

    expect(() =>
      toLineMessages({ flex, quoteToken: "q" } as never, converter)
    ).toThrow(ValidationError);
    expect(() =>
      toLineMessages(
        { flex, mentions: [{ index: 0, length: 1, userId: "u" }] } as never,
        converter
      )
    ).toThrow(ValidationError);
  });

  it("converts audio to a native audio message", () => {
    expect(
      toLineMessages(
        {
          audio: {
            duration: 5000,
            originalContentUrl: "https://cdn.example.com/a.m4a",
          },
        },
        converter
      )
    ).toStrictEqual([
      {
        duration: 5000,
        originalContentUrl: "https://cdn.example.com/a.m4a",
        type: "audio",
      },
    ]);
  });

  it("converts a sticker to a native sticker message", () => {
    expect(
      toLineMessages(
        { sticker: { packageId: "446", stickerId: "1988" } },
        converter
      )
    ).toStrictEqual([{ packageId: "446", stickerId: "1988", type: "sticker" }]);
  });

  it("carries a quote token on a sticker postable", () => {
    expect(
      toLineMessages(
        {
          quoteToken: "qt-1",
          sticker: { packageId: "446", stickerId: "1988" },
        },
        converter
      )
    ).toStrictEqual([
      {
        packageId: "446",
        quoteToken: "qt-1",
        stickerId: "1988",
        type: "sticker",
      },
    ]);
  });

  it("rejects mentions on a sticker postable", () => {
    expect(() =>
      toLineMessages(
        {
          mentions: [{ index: 0, length: 1, userId: "u" }],
          sticker: { packageId: "446", stickerId: "1988" },
        } as never,
        converter
      )
    ).toThrow(ValidationError);
  });

  it("converts a location to a native location message", () => {
    expect(
      toLineMessages(
        {
          location: {
            address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
            latitude: 35.67966,
            longitude: 139.73669,
            title: "my location",
          },
        },
        converter
      )
    ).toStrictEqual([
      {
        address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
        latitude: 35.67966,
        longitude: 139.73669,
        title: "my location",
        type: "location",
      },
    ]);
  });

  it("rejects quote tokens and mentions on a location postable", () => {
    const location = {
      address: "Kioicho",
      latitude: 35.67966,
      longitude: 139.73669,
      title: "my location",
    };

    expect(() =>
      toLineMessages({ location, quoteToken: "q" } as never, converter)
    ).toThrow(ValidationError);
    expect(() =>
      toLineMessages(
        { location, mentions: [{ index: 0, length: 1, userId: "u" }] } as never,
        converter
      )
    ).toThrow(ValidationError);
  });

  it("rejects a location that is not an object", () => {
    expect(() =>
      toLineMessages({ location: "Tokyo" } as never, converter)
    ).toThrow(ValidationError);
  });

  it("encodes emoji on a text postable", () => {
    expect(
      toLineMessages(
        {
          emojis: [
            { emojiId: "001", index: 6, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          text: "Hello $",
        },
        converter
      )
    ).toStrictEqual([
      {
        substitution: {
          emoji0: {
            emojiId: "001",
            productId: "5ac1bfd5040ab15980c9b435",
            type: "emoji",
          },
        },
        text: "Hello {emoji0}",
        type: "textV2",
      },
    ]);
  });

  it("encodes emoji on a raw postable", () => {
    expect(
      toLineMessages(
        {
          emojis: [
            { emojiId: "001", index: 0, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          raw: "$",
        },
        converter
      )
    ).toMatchObject([{ text: "{emoji0}", type: "textV2" }]);
  });

  it("rejects emojis that are not an array", () => {
    expect(() =>
      toLineMessages({ emojis: "001", text: "$" } as never, converter)
    ).toThrow(ValidationError);
  });

  it.each(["markdown", "ast", "card", "flex", "audio", "location", "sticker"])(
    "rejects emoji on a %s postable",
    (kind) => {
      const emojis = [
        { emojiId: "001", index: 0, productId: "5ac1bfd5040ab15980c9b435" },
      ];
      const payloads: Record<string, Record<string, unknown>> = {
        ast: { ast: { children: [], type: "root" } },
        audio: {
          audio: { duration: 1, originalContentUrl: "https://x/a.m4a" },
        },
        card: { card: { children: [], title: "Card", type: "card" } },
        flex: { flex: { altText: "Bubble", contents: { type: "bubble" } } },
        location: {
          location: {
            address: "Kioicho",
            latitude: 35,
            longitude: 139,
            title: "Office",
          },
        },
        markdown: { markdown: "**m**" },
        sticker: { sticker: { packageId: "446", stickerId: "1988" } },
      };

      expect(() =>
        toLineMessages({ ...payloads[kind], emojis } as never, converter)
      ).toThrow(ValidationError);
    }
  );

  it.each(["image", "video"] as const)(
    "converts a %s postable to a native message",
    (type) => {
      expect(
        toLineMessages(
          {
            [type]: {
              originalContentUrl: "https://example.com/original.mp4",
              previewImageUrl: "https://example.com/preview.jpg",
            },
          } as never,
          converter
        )
      ).toStrictEqual([
        {
          originalContentUrl: "https://example.com/original.mp4",
          previewImageUrl: "https://example.com/preview.jpg",
          type,
        },
      ]);
    }
  );

  it.each(["image", "video"] as const)(
    "rejects quote tokens, mentions, and emoji on a %s postable",
    (type) => {
      const media = {
        originalContentUrl: "https://example.com/original.mp4",
        previewImageUrl: "https://example.com/preview.jpg",
      };

      expect(() =>
        toLineMessages({ [type]: media, quoteToken: "q" } as never, converter)
      ).toThrow(ValidationError);
      expect(() =>
        toLineMessages(
          {
            [type]: media,
            mentions: [{ index: 0, length: 1, userId: "u" }],
          } as never,
          converter
        )
      ).toThrow(ValidationError);
      expect(() =>
        toLineMessages(
          {
            [type]: media,
            emojis: [{ emojiId: "001", index: 0, productId: "p" }],
          } as never,
          converter
        )
      ).toThrow(ValidationError);
    }
  );

  it("rejects an audio URL longer than 2000 characters", () => {
    const originalContentUrl = `https://example.com/${"a".repeat(2000)}`;

    expect(() =>
      toLineMessages({ audio: { duration: 1, originalContentUrl } }, converter)
    ).toThrow(/2000 characters/u);
  });

  it("rejects audio that is not an object", () => {
    expect(() =>
      toLineMessages({ audio: "https://x" } as never, converter)
    ).toThrow(ValidationError);
  });

  it("carries a quote token on text-rendering postables", () => {
    expect(
      toLineMessages({ markdown: "hi", quoteToken: "qt" }, converter)
    ).toStrictEqual([{ quoteToken: "qt", text: "hi", type: "text" }]);
  });

  it("rejects a non-string quote token", () => {
    expect(() =>
      toLineMessages({ quoteToken: 1, text: "hi" } as never, converter)
    ).toThrow(ValidationError);
  });

  it("rejects mentions that are not an array", () => {
    expect(() =>
      toLineMessages({ mentions: "U", text: "hi" } as never, converter)
    ).toThrow(ValidationError);
  });

  it("rejects mentions on ast postables", () => {
    expect(() =>
      toLineMessages(
        {
          ast: { children: [], type: "root" },
          mentions: [{ index: 0, length: 1, userId: "U" }],
        } as never,
        converter
      )
    ).toThrow(/cannot encode mentions/u);
  });

  it("throws when there is no content", () => {
    expect(() => toLineMessages({} as never, converter)).toThrow(
      ValidationError
    );
    expect(() => toLineMessages(null as never, converter)).toThrow(
      ValidationError
    );
  });

  it("splits text over the LINE limit into several text messages", () => {
    const words = Array.from({ length: 2400 }, (_, index) => `w${index}`);
    const messages = toLineMessages(words.join(" "), converter);
    const texts = textsOf(messages);

    expect(messages).toHaveLength(3);
    expect(texts).toHaveLength(3);
    expect(texts.every((text) => text.length <= MAX_TEXT_LENGTH)).toBeTruthy();
    expect(texts.join(" ").split(" ")).toStrictEqual(words);
  });

  it.each(["text", "raw", "markdown"] as const)(
    "puts the quote token of a long %s postable on the first part only",
    (kind) => {
      const messages = toLineMessages(
        { [kind]: `${"a ".repeat(5999)}a`, quoteToken: "qt" } as never,
        converter
      );

      expect(messages).toHaveLength(3);
      expect(messages[0]).toMatchObject({ quoteToken: "qt", type: "text" });
      expect(messages[1]).not.toHaveProperty("quoteToken");
      expect(messages[2]).not.toHaveProperty("quoteToken");
    }
  );

  it("splits long text rendered from an AST", () => {
    const messages = toLineMessages(
      {
        ast: {
          children: [
            {
              children: [{ type: "text", value: "a ".repeat(6000) }],
              type: "paragraph",
            },
          ],
          type: "root",
        },
      },
      converter
    );

    expect(messages).toHaveLength(3);
  });

  it("still rejects long text that carries mentions", () => {
    expect(() =>
      toLineMessages(
        {
          mentions: [{ index: 3, length: 6, userId: "U-alice" }],
          text: `Hi @Alice ${"a ".repeat(3000)}`,
        },
        converter
      )
    ).toThrow(/at most 5000 characters/u);
  });

  it("still rejects long text that carries LINE emoji", () => {
    expect(() =>
      toLineMessages(
        {
          emojis: [
            { emojiId: "001", index: 0, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          text: `$ ${"a ".repeat(3000)}`,
        },
        converter
      )
    ).toThrow(/at most 5000 characters/u);
  });

  it.each([
    ["an empty string", ""],
    ["an empty text postable", { text: "" }],
    ["Markdown that renders to nothing", { markdown: "---" }],
    [
      "an empty Markdown post that only carries files",
      { files: [{ data: Buffer.from("x"), filename: "a.txt" }], markdown: "" },
    ],
  ])("rejects %s instead of sending an empty text", (_name, message) => {
    expect(() => toLineMessages(message as never, converter)).toThrow(
      ValidationError
    );
  });
});

describe(toBatchLineMessages, () => {
  it("wraps a single postable", () => {
    expect(toBatchLineMessages("hi", converter)).toStrictEqual([
      { text: "hi", type: "text" },
    ]);
  });

  it("flattens several postables in order", () => {
    expect(toBatchLineMessages(["a", { raw: "b" }], converter)).toStrictEqual([
      { text: "a", type: "text" },
      { text: "b", type: "text" },
    ]);
  });

  it("accepts exactly the per-request limit", () => {
    const postables = Array.from(
      { length: MAX_MESSAGES_PER_REQUEST },
      () => "x"
    );

    expect(toBatchLineMessages(postables, converter)).toHaveLength(
      MAX_MESSAGES_PER_REQUEST
    );
  });

  it("rejects more than the per-request limit", () => {
    const postables = Array.from(
      { length: MAX_MESSAGES_PER_REQUEST + 1 },
      () => "x"
    );

    expect(() => toBatchLineMessages(postables, converter)).toThrow(
      ValidationError
    );
  });

  it("rejects an empty list", () => {
    expect(() => toBatchLineMessages([], converter)).toThrow(ValidationError);
  });

  it("rejects messages carrying mention substitutions", () => {
    expect(() =>
      toBatchLineMessages(
        { mentions: [{ index: 0, length: 2, userId: "U-a" }], text: "@A" },
        converter
      )
    ).toThrow(/not broadcast or multicast/u);
  });

  it.each([
    ["a text postable", { quoteToken: "qt-1", text: "Got it" }],
    [
      "a sticker postable",
      { quoteToken: "qt-1", sticker: { packageId: "446", stickerId: "1988" } },
    ],
  ])("rejects a quote token on %s", (_label, message) => {
    expect(() => toBatchLineMessages(message as never, converter)).toThrow(
      /quoting on reply and push messages, not broadcast or multicast/u
    );
  });
});

describe(validateAggregationUnits, () => {
  it("accepts undefined, an empty list, and one short unit", () => {
    expect(() => validateAggregationUnits()).not.toThrow();
    expect(() => validateAggregationUnits([])).not.toThrow();
    expect(() => validateAggregationUnits(["promo_a"])).not.toThrow();
    expect(() => validateAggregationUnits(["x".repeat(30)])).not.toThrow();
  });

  it("rejects more than one unit or an invalid name", () => {
    expect(() => validateAggregationUnits(["a", "b"])).toThrow(ValidationError);
    expect(() => validateAggregationUnits(["x".repeat(31)])).toThrow(
      ValidationError
    );
    expect(() => validateAggregationUnits([""])).toThrow(ValidationError);
    expect(() => validateAggregationUnits(["promo-a"])).toThrow(
      ValidationError
    );
  });
});

describe(validateRetryKey, () => {
  it("accepts undefined and UUIDs", () => {
    expect(() => validateRetryKey()).not.toThrow();
    expect(() =>
      validateRetryKey("123E4567-E89B-12D3-A456-426614174000")
    ).not.toThrow();
  });

  it("rejects non-UUID strings", () => {
    expect(() => validateRetryKey("")).toThrow(ValidationError);
    expect(() => validateRetryKey("abc")).toThrow(ValidationError);
    expect(() => validateRetryKey("123e4567e89b12d3a456426614174000")).toThrow(
      ValidationError
    );
  });
});

describe(validateMulticastRecipients, () => {
  const userId = `U${"0".repeat(32)}`;

  it("accepts well-formed user IDs up to the limit", () => {
    expect(() => validateMulticastRecipients([userId])).not.toThrow();
    expect(() =>
      validateMulticastRecipients(
        Array.from({ length: MAX_MULTICAST_RECIPIENTS }, () => userId)
      )
    ).not.toThrow();
  });

  it("rejects empty, oversized, and malformed lists", () => {
    expect(() => validateMulticastRecipients([])).toThrow(ValidationError);
    expect(() =>
      validateMulticastRecipients(
        Array.from({ length: MAX_MULTICAST_RECIPIENTS + 1 }, () => userId)
      )
    ).toThrow(ValidationError);
    expect(() => validateMulticastRecipients(["U123"])).toThrow(
      ValidationError
    );
    expect(() => validateMulticastRecipients([`u${"0".repeat(32)}`])).toThrow(
      ValidationError
    );
    expect(() => validateMulticastRecipients([userId, "" as never])).toThrow(
      ValidationError
    );
  });
});

describe(linePostable, () => {
  const unchangedCases: [string, LinePostableMessage][] = [
    ["string", "hello"],
    ["raw", { raw: "hello" }],
    ["markdown", { markdown: "**hello**" }],
    ["ast", { ast: parseMarkdown("hello") }],
    ["card", { card: { children: [], title: "Card", type: "card" } }],
    ["CardElement", { children: [], title: "Card", type: "card" }],
  ];

  it.each(unchangedCases)(
    "returns a %s postable unchanged",
    (_label, input) => {
      expect(linePostable(input)).toBe(input);
    }
  );

  const lineNativeCases: [
    string,
    Exclude<LinePostableMessage, string>,
    string,
    messagingApi.Message[],
  ][] = [
    [
      "text with quoteToken",
      { quoteToken: "qt-1", text: "Got it" },
      "Got it",
      [{ quoteToken: "qt-1", text: "Got it", type: "text" }],
    ],
    [
      "text with mentions",
      {
        mentions: [{ index: 3, length: 6, userId: "U-alice" }],
        text: "Hi @Alice",
      },
      "Hi @Alice",
      [
        {
          substitution: {
            mention0: {
              mentionee: { type: "user", userId: "U-alice" },
              type: "mention",
            },
          },
          text: "Hi {mention0}",
          type: "textV2",
        },
      ],
    ],
    [
      "text with emojis",
      {
        emojis: [
          { emojiId: "001", index: 6, productId: "5ac1bfd5040ab15980c9b435" },
        ],
        text: "Hello $",
      },
      "Hello $",
      [
        {
          substitution: {
            emoji0: {
              emojiId: "001",
              productId: "5ac1bfd5040ab15980c9b435",
              type: "emoji",
            },
          },
          text: "Hello {emoji0}",
          type: "textV2",
        },
      ],
    ],
    [
      "flex",
      {
        flex: {
          altText: "Order summary",
          contents: {
            body: { contents: [], layout: "vertical", type: "box" },
            type: "bubble",
          },
        },
      },
      "Order summary",
      [
        {
          altText: "Order summary",
          contents: {
            body: { contents: [], layout: "vertical", type: "box" },
            type: "bubble",
          },
          type: "flex",
        },
      ],
    ],
    [
      "location",
      {
        location: {
          address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
          latitude: 35.67966,
          longitude: 139.73669,
          title: "Tokyo Office",
        },
      },
      "Tokyo Office",
      [
        {
          address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
          latitude: 35.67966,
          longitude: 139.73669,
          title: "Tokyo Office",
          type: "location",
        },
      ],
    ],
    [
      "image",
      {
        image: {
          originalContentUrl: "https://example.com/photo.jpg",
          previewImageUrl: "https://example.com/preview.jpg",
        },
      },
      "",
      [
        {
          originalContentUrl: "https://example.com/photo.jpg",
          previewImageUrl: "https://example.com/preview.jpg",
          type: "image",
        },
      ],
    ],
    [
      "video",
      {
        video: {
          originalContentUrl: "https://example.com/clip.mp4",
          previewImageUrl: "https://example.com/preview.jpg",
        },
      },
      "",
      [
        {
          originalContentUrl: "https://example.com/clip.mp4",
          previewImageUrl: "https://example.com/preview.jpg",
          type: "video",
        },
      ],
    ],
    [
      "audio",
      {
        audio: {
          duration: 5000,
          originalContentUrl: "https://example.com/clip.m4a",
        },
      },
      "",
      [
        {
          duration: 5000,
          originalContentUrl: "https://example.com/clip.m4a",
          type: "audio",
        },
      ],
    ],
    [
      "sticker",
      {
        quoteToken: "qt-2",
        sticker: { packageId: "446", stickerId: "1988" },
      },
      "",
      [
        {
          packageId: "446",
          quoteToken: "qt-2",
          stickerId: "1988",
          type: "sticker",
        },
      ],
    ],
  ];

  it.each(lineNativeCases)(
    "attaches a fallback raw field for %s without mutating the input",
    (_label, input, expectedRaw, expectedLineMessages) => {
      const original = structuredClone(input);
      const wrapped = linePostable(original);

      expect(wrapped).not.toBe(original);
      expect("raw" in original).toBeFalsy();
      expect(wrapped).toStrictEqual({ ...original, raw: expectedRaw });
      expect(toLineMessages(wrapped, converter)).toStrictEqual(
        expectedLineMessages
      );
    }
  );
});
