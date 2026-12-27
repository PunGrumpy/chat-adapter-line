import type { messagingApi } from "@line/bot-sdk";
import type { CardElement } from "chat";
import {
  array,
  assert,
  constant,
  constantFrom,
  integer,
  jsonValue,
  oneof,
  option,
  property,
  record,
  shuffledSubarray,
  string,
  tuple,
  uniqueArray,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFlexMessage,
  buildNativeFlexMessage,
  deserializePostbackData,
  serializePostbackData,
} from "../../src/lib/flex-messages.js";
import {
  anyLengthText,
  hostileValue,
  unlessRejected,
} from "./builder-inputs.js";
import { anyCard } from "./card-inputs.js";
import {
  MAX_ALT_TEXT,
  MAX_BOX_DEPTH,
  MAX_BUBBLE_BYTES,
  MAX_POSTBACK_DATA,
  expectAltText,
  expectCardWithinLimits,
  graphemesIn,
  jsonBytes,
} from "./flex-limits.js";

const MAX_CAROUSEL_BYTES = 50 * 1024;
const MAX_CAROUSEL_BUBBLES = 12;
const UNESCAPED_IN_FORM_DATA = /^[\w*\-. ]$/u;

const wellFormedText = oneof(
  string({ minLength: 1, unit: "grapheme" }),
  string({ maxLength: 110, minLength: 80, unit: "grapheme-ascii" }),
  integer({ max: 299, min: 295 }).map((length) => "a".repeat(length)),
  constantFrom("&v=", "id=1&v=2", "%26", "+", "a b", "กำ", "👨‍👩‍👧")
);

const formDataLength = (text: string): number => {
  let length = 0;
  for (const character of text) {
    length += UNESCAPED_IN_FORM_DATA.test(character)
      ? 1
      : Buffer.byteLength(character) * 3;
  }
  return length;
};

const postbackPart = constantFrom("", "a", "%E0", "&", "+");

describe("postback data properties", () => {
  it("round-trips every ID and value that fits LINE's limit and rejects the rest", async () => {
    await assert(
      property(
        wellFormedText,
        option(wellFormedText, { nil: undefined }),
        (id, value) => {
          const length =
            "id=".length +
            formDataLength(id) +
            (value === undefined ? 0 : "&v=".length + formDataLength(value));
          const data = unlessRejected(() => serializePostbackData(id, value));

          expect(data?.length).toBe(
            length <= MAX_POSTBACK_DATA ? length : undefined
          );
          expect(deserializePostbackData(data ?? "")).toStrictEqual(
            data === undefined ? null : { id, value }
          );
        }
      )
    );
  });

  it("reads any postback string without throwing and never returns an empty ID", async () => {
    await assert(
      property(
        oneof(
          string({ unit: "binary" }),
          tuple(postbackPart, postbackPart).map(
            ([id, value]) => `id=${id}&v=${value}`
          ),
          array(constantFrom("id=", "v=", "&", "%", "+", "%E0", "a"), {
            maxLength: 12,
          }).map((parts) => parts.join(""))
        ),
        (data) => {
          const postback = deserializePostbackData(data);

          expect(postback?.id).not.toBe("");
          expect(postback?.value).not.toBe("");
        }
      )
    );
  });
});

const cardOf = (...children: unknown[]): CardElement =>
  ({ children, type: "card" }) as unknown as CardElement;

const tableOf = (count: number): unknown => ({
  headers: [],
  rows: Array.from({ length: count }, () => [""]),
  type: "table",
});

const selectOf = (count: number): unknown => ({
  children: [
    {
      id: "a",
      label: "",
      options: Array.from({ length: count }, () => ({
        label: "x",
        value: "x",
      })),
      type: "select",
    },
  ],
  type: "actions",
});

const fieldsOf = (count: number): unknown => ({
  children: Array.from({ length: count }, () => ({
    label: "a",
    type: "field",
    value: "b",
  })),
  type: "fields",
});

const PAST_ARGUMENT_LIMIT = 130_000;
const LARGE_CARD_TIMEOUT_MS = 600_000;

const plainText = string({ minLength: 1, unit: "grapheme" }).filter(
  (text) => !text.includes("{{")
);

const contentCase = oneof(
  plainText.map((content) => ({
    child: { content, type: "text" },
    texts: [content],
  })),
  plainText.map((label) => ({
    child: { label, type: "link", url: "https://example.com" },
    texts: [label],
  })),
  tuple(plainText, plainText).map(([label, value]) => ({
    child: { children: [{ label, type: "field", value }], type: "fields" },
    texts: [label, value],
  })),
  tuple(
    plainText,
    array(array(plainText, { maxLength: 4 }), { maxLength: 4 })
  ).map(([header, rows]) => ({
    child: { headers: [header], rows, type: "table" },
    texts: [header, ...rows.flat()],
  }))
);

const textsIn = (node: messagingApi.FlexComponent): string[] => {
  if (node.type === "text") {
    return [(node as messagingApi.FlexText).text ?? ""];
  }
  return node.type === "box"
    ? (node as messagingApi.FlexBox).contents.flatMap(textsIn)
    : [];
};

const bubbleOf = (message: messagingApi.FlexMessage): messagingApi.FlexBubble =>
  message.contents as messagingApi.FlexBubble;

const choice = record(
  {
    id: string({ maxLength: 5, unit: "grapheme-ascii" }),
    value: string({ maxLength: 5, minLength: 1, unit: "grapheme-ascii" }),
  },
  { noNullPrototype: true }
);

describe("buildFlexMessage properties", () => {
  it("builds a message inside every LINE limit or throws ValidationError", async () => {
    await assert(
      property(
        anyCard,
        option(anyLengthText, { nil: undefined }),
        (card, fallbackText) => {
          const message = unlessRejected(() =>
            buildFlexMessage(card, fallbackText)
          );
          if (message !== undefined) {
            expectCardWithinLimits(message);
          }
        }
      ),
      {
        examples: [
          [
            cardOf({ label: "", type: "link", url: "tel:+66 2 123 4567" }),
            undefined,
          ],
        ],
      }
    );
  });

  it(
    "throws only ValidationError however many rows, options, or fields a card has",
    async () => {
      await assert(
        property(
          constantFrom(tableOf, selectOf, fieldsOf),
          integer({ max: 400, min: 0 }),
          (repeat, count) => {
            const message = unlessRejected(() =>
              buildFlexMessage(cardOf(repeat(count)))
            );
            if (message !== undefined) {
              expectCardWithinLimits(message);
            }
          }
        ),
        {
          examples: [
            [tableOf, PAST_ARGUMENT_LIMIT],
            [selectOf, PAST_ARGUMENT_LIMIT],
          ],
        }
      );
    },
    LARGE_CARD_TIMEOUT_MS
  );

  it("shows every text of a card once, in order, however its sections nest", async () => {
    await assert(
      property(
        array(tuple(contentCase, integer({ max: 3, min: 0 })), {
          maxLength: 5,
          minLength: 1,
        }),
        (cases) => {
          const children = cases.map(([{ child }, depth]) => {
            let node: unknown = child;
            for (let level = 0; level < depth; level += 1) {
              node = { children: [node], type: "section" };
            }
            return node;
          });
          const { body } = bubbleOf(buildFlexMessage(cardOf(...children)));

          expect(body?.contents.flatMap(textsIn)).toStrictEqual(
            cases.flatMap(([{ texts }]) => texts)
          );
        }
      )
    );
  });

  it("shows each category's own value whatever order its points come in", async () => {
    await assert(
      property(
        uniqueArray(plainText, { maxLength: 6, minLength: 1 }).chain(
          (categories) =>
            tuple(
              constant(categories),
              shuffledSubarray(categories.map((_, index) => index))
            )
        ),
        ([categories, order]) => {
          const { body } = bubbleOf(
            buildFlexMessage(
              cardOf({
                chart: {
                  categories,
                  series: [
                    {
                      data: [
                        ...order.map((value) => ({
                          label: categories[value],
                          value,
                        })),
                        ...categories.map(() => ({ label: "", value: -1 })),
                        ...categories
                          .filter((_, index) => order.includes(index))
                          .map((label) => ({ label, value: -1 })),
                      ],
                      name: "s",
                    },
                  ],
                  type: "bar",
                },
                title: "",
                type: "chart",
              })
            )
          );

          expect(body?.contents.flatMap(textsIn)).toStrictEqual([
            "s",
            ...categories.flatMap((category, index) =>
              order.includes(index) ? [category, String(index)] : [category]
            ),
          ]);
        }
      )
    );
  });

  it("gives every enabled button and select option one button that returns its ID and value", async () => {
    await assert(
      property(
        array(choice, { maxLength: 4 }),
        array(choice, { maxLength: 4 }),
        (buttons, options) => {
          const { footer } = bubbleOf(
            buildFlexMessage(
              cardOf({
                children: [
                  ...buttons.map((button) => ({
                    ...button,
                    label: "x",
                    type: "button",
                  })),
                  { disabled: true, id: "off", label: "x", type: "button" },
                  {
                    id: "pick",
                    label: "",
                    options: options.map(({ value }) => ({ label: "", value })),
                    type: "select",
                  },
                ],
                type: "actions",
              })
            )
          );
          const taps = (footer?.contents ?? []).map((node) => {
            const { action } = node as messagingApi.FlexButton;
            const { data = "" } = action as messagingApi.PostbackAction;
            return deserializePostbackData(data);
          });

          expect(taps).toStrictEqual([
            ...buttons.filter(({ id }) => id !== ""),
            ...options.map(({ value }) => ({ id: "pick", value })),
          ]);
        }
      )
    );
  });

  it("cuts a long alt text at the last whole character that fits", async () => {
    await assert(
      property(
        string({ maxLength: 40, minLength: 1, unit: "grapheme" }).filter(
          (text) => text.trim() !== "" && !text.includes("{")
        ),
        integer({ max: 400, min: 1 }),
        (unit, count) => {
          const text = unit.repeat(count).trim();
          const { altText } = buildFlexMessage(cardOf(), text);
          let expected = "";
          for (const grapheme of graphemesIn(text)) {
            if (expected.length + grapheme.length > MAX_ALT_TEXT) {
              break;
            }
            expected += grapheme;
          }

          expect(altText).toBe(expected || "Flex Message");
        }
      )
    );
  });
});

const textBubble = (text: string): Record<string, unknown> => ({
  body: { contents: [{ text, type: "text" }], layout: "vertical", type: "box" },
  type: "bubble",
});

const EMPTY_BUBBLE_BYTES = jsonBytes(textBubble(""));

const EMPTY_CAROUSEL_BYTES = jsonBytes({ contents: [], type: "carousel" });

const bubbleOfBytes = (bytes: number): Record<string, unknown> =>
  textBubble("a".repeat(bytes - EMPTY_BUBBLE_BYTES));

const carouselSizes = oneof(
  array(integer({ max: MAX_BUBBLE_BYTES + 100, min: 200 }), { maxLength: 4 }),
  array(constant(200), {
    maxLength: MAX_CAROUSEL_BUBBLES + 2,
    minLength: MAX_CAROUSEL_BUBBLES - 2,
    size: "max",
  }),
  integer({ max: 20, min: -20 }).map((offset) => {
    const last = MAX_CAROUSEL_BYTES - EMPTY_CAROUSEL_BYTES - MAX_BUBBLE_BYTES;
    return [MAX_BUBBLE_BYTES, last - ",".length + offset];
  })
);

const nestedBoxes = (depth: number): unknown => {
  let node: unknown = { text: "x", type: "text" };
  for (let level = 0; level < depth; level += 1) {
    node = { contents: [node], layout: "vertical", type: "box" };
  }
  return node;
};

const native = (contents: unknown): messagingApi.FlexMessage | undefined =>
  unlessRejected(() => buildNativeFlexMessage({ altText: "Flex", contents }));

describe("buildNativeFlexMessage properties", () => {
  it("accepts a bubble up to exactly 30 KB", async () => {
    await assert(
      property(
        integer({ max: MAX_BUBBLE_BYTES + 20, min: MAX_BUBBLE_BYTES - 20 }),
        (bytes) => {
          expect(native(bubbleOfBytes(bytes)) !== undefined).toBe(
            bytes <= MAX_BUBBLE_BYTES
          );
        }
      )
    );
  });

  it("accepts a carousel only when its count and size, and each bubble's size, fit", async () => {
    await assert(
      property(carouselSizes, (sizes) => {
        const carousel = {
          contents: sizes.map(bubbleOfBytes),
          type: "carousel",
        };
        const fits =
          sizes.length >= 1 &&
          sizes.length <= MAX_CAROUSEL_BUBBLES &&
          sizes.every((bytes) => bytes <= MAX_BUBBLE_BYTES) &&
          jsonBytes(carousel) <= MAX_CAROUSEL_BYTES;

        expect(native(carousel) !== undefined).toBe(fits);
      })
    );
  });

  it("accepts up to 20 nested boxes in any block, alone or in a carousel", async () => {
    await assert(
      property(
        integer({ max: MAX_BOX_DEPTH + 5, min: 1 }),
        constantFrom("header", "hero", "body", "footer"),
        constantFrom("bubble", "carousel", "video"),
        (depth, block, shape) => {
          const boxes = nestedBoxes(depth);
          const bubble =
            shape === "video"
              ? { hero: { altContent: boxes, type: "video" }, type: "bubble" }
              : { [block]: boxes, type: "bubble" };
          const contents =
            shape === "carousel"
              ? { contents: [{ type: "bubble" }, bubble], type: "carousel" }
              : bubble;

          expect(native(contents) !== undefined).toBe(depth <= MAX_BOX_DEPTH);
        }
      )
    );
  });

  it("passes contents through untouched or throws ValidationError for any payload", async () => {
    const component = oneof(hostileValue, jsonValue());
    await assert(
      property(
        oneof(
          hostileValue,
          record({
            altText: oneof(
              anyLengthText,
              constantFrom(" ", " Flex "),
              hostileValue
            ),
            contents: oneof(
              constant(textBubble("x")),
              hostileValue,
              record({
                body: component,
                hero: component,
                type: constantFrom("bubble", "carousel"),
              }),
              record({
                contents: oneof(array(component), hostileValue),
                type: constantFrom("bubble", "carousel"),
              })
            ),
          })
        ),
        (flex) => {
          const message = unlessRejected(() => buildNativeFlexMessage(flex));
          if (message === undefined) {
            return;
          }
          expectAltText(message.altText);
          expect(message).toStrictEqual({
            ...(flex as messagingApi.FlexMessage),
            type: "flex",
          });
        }
      )
    );
  });
});
