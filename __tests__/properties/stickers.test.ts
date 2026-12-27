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
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildStickerMessage,
  parseInboundSticker,
} from "../../src/lib/stickers.js";
import type { LineMessageEvent } from "../../src/types.js";
import { hostileValue, unlessRejected, unprintable } from "./builder-inputs.js";

const MAX_KEYWORDS = 15;
const DECIMAL_ID = /^[0-9]+$/u;
const SENDABLE = [
  "STATIC",
  "ANIMATION",
  "SOUND",
  "ANIMATION_SOUND",
  "POPUP",
  "POPUP_SOUND",
] as const;
const UNSENDABLE = [
  "CUSTOM",
  "MESSAGE",
  "NAME_TEXT",
  "PER_STICKER_TEXT",
] as const;

const decimalId = oneof(nat().map(String), constantFrom("0", "007"));
const id = oneof(
  { arbitrary: decimalId, weight: 6 },
  { arbitrary: hostileValue, weight: 1 },
  { arbitrary: unprintable, weight: 1 },
  { arbitrary: constantFrom("", "1\n", "๑", "-1", "1.0", " 1"), weight: 1 }
);

const inboundMessage = record(
  {
    keywords: oneof(
      jsonValue(),
      array(oneof(string(), jsonValue()), { maxLength: 40 })
    ),
    packageId: id,
    stickerId: id,
    stickerResourceType: oneof(
      constantFrom<unknown>(...SENDABLE, ...UNSENDABLE, "FUTURE"),
      jsonValue()
    ),
    text: jsonValue(),
    type: constantFrom("sticker", "sticker", "sticker", "text"),
  },
  { requiredKeys: [] }
).map((message) => message as unknown as LineMessageEvent["message"]);

const isUsableId = (value: unknown): boolean =>
  typeof value === "string" && value !== "";

describe("parseInboundSticker properties", () => {
  it("reads any JSON message without throwing and only skips one with no identity", async () => {
    await assert(
      property(inboundMessage, (message) => {
        const sticker = parseInboundSticker(message);
        const isIdentified =
          message.type === "sticker" &&
          isUsableId(message.packageId) &&
          isUsableId(message.stickerId);

        expect(sticker !== undefined).toBe(isIdentified);
        expect(sticker?.packageId).toBe(
          isIdentified ? message.packageId : undefined
        );
        expect(sticker?.stickerId).toBe(
          isIdentified ? message.stickerId : undefined
        );
      })
    );
  });

  it("keeps the first 15 string keywords in order", async () => {
    await assert(
      property(
        array(oneof({ arbitrary: string(), weight: 4 }, integer()), {
          maxLength: 40,
          size: "max",
        }),
        (keywords) => {
          const sticker = parseInboundSticker({
            id: "1",
            keywords: keywords as string[],
            packageId: "1",
            stickerId: "1",
            type: "sticker",
          });
          const strings = keywords.filter(
            (keyword) => typeof keyword === "string"
          );

          expect(sticker?.keywords ?? []).toStrictEqual(
            strings.slice(0, MAX_KEYWORDS)
          );
        }
      )
    );
  });

  it("round-trips an inbound sticker unless the sender typed its text", async () => {
    await assert(
      property(
        decimalId,
        decimalId,
        constantFrom(...SENDABLE, ...UNSENDABLE),
        (packageId, stickerId, stickerResourceType) => {
          const sticker = parseInboundSticker({
            id: "1",
            packageId,
            stickerId,
            stickerResourceType,
            type: "sticker",
          });
          const isSendable = SENDABLE.some(
            (type) => type === stickerResourceType
          );

          expect(
            unlessRejected(() => buildStickerMessage(sticker))
          ).toStrictEqual(
            isSendable ? { packageId, stickerId, type: "sticker" } : undefined
          );
        }
      )
    );
  });
});

describe("buildStickerMessage properties", () => {
  it("sends only decimal IDs or throws ValidationError", async () => {
    await assert(
      property(
        oneof(
          record(
            {
              packageId: id,
              resourceType: oneof(
                constantFrom<unknown>("STATIC", "FUTURE", undefined),
                hostileValue
              ),
              stickerId: id,
            },
            { requiredKeys: ["packageId", "stickerId"] }
          ),
          hostileValue
        ),
        (input) => {
          const message = unlessRejected(() => buildStickerMessage(input));

          expect(message?.packageId ?? "0").toMatch(DECIMAL_ID);
          expect(message?.stickerId ?? "0").toMatch(DECIMAL_ID);
        }
      ),
      { examples: [[{ packageId: Object.create(null), stickerId: "0" }]] }
    );
  });
});
