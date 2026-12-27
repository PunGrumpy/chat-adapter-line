import {
  assert,
  constantFrom,
  integer,
  jsonValue,
  oneof,
  property,
  record,
  string,
  tuple,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAudioMessage,
  buildMediaMessage,
  parseInboundMedia,
} from "../../src/lib/media.js";
import type { LineMessageEvent } from "../../src/types.js";
import { hostileValue, shortText, unlessRejected } from "./builder-inputs.js";

const MAX_URL_LENGTH = 2000;
const ENCODED_HTTPS_URL = /^https:\/\/[\u0021-\u007E]+$/u;

const SHORT_ORIGIN = "https://a.b/";

const httpsUrl = oneof(
  {
    arbitrary: tuple(
      constantFrom(
        "https://example.com/",
        "HTTPS://ไทย.example/?q=",
        "https:a.b/#"
      ),
      oneof(shortText, constantFrom("%E0%B8%81", "%zz", "a b"))
    ).map((parts) => parts.join("")),
    weight: 3,
  },
  {
    arbitrary: integer({
      max: MAX_URL_LENGTH + 2,
      min: MAX_URL_LENGTH - 2,
    }).map((length) => SHORT_ORIGIN.padEnd(length, "a")),
    weight: 1,
  }
);

const url = oneof(
  { arbitrary: httpsUrl, weight: 4 },
  { arbitrary: hostileValue, weight: 1 },
  {
    arbitrary: constantFrom(
      "http://example.com/a.png",
      "data:,a",
      "",
      "https://"
    ),
    weight: 1,
  }
);

const duration = oneof(integer(), hostileValue);

const expectSendableUrl = (value: string): void => {
  expect(value).toMatch(ENCODED_HTTPS_URL);
  expect(value.length).toBeLessThanOrEqual(MAX_URL_LENGTH);
};

const mediaUrls = oneof(
  record({ originalContentUrl: url, previewImageUrl: url }),
  hostileValue
);

const audio = oneof(
  record({ duration, originalContentUrl: url }),
  hostileValue
);

const field = oneof(
  { arbitrary: jsonValue(), weight: 1 },
  {
    arbitrary: constantFrom<unknown>(-1, 0, 1, 1.5, "", "photo.jpg"),
    weight: 3,
  }
);

const providerUrl = oneof(
  httpsUrl,
  constantFrom("http://example.com/a.png", "data:,a"),
  field
);

const inboundMessage = record(
  {
    contentProvider: oneof(
      {
        arbitrary: record({
          originalContentUrl: providerUrl,
          previewImageUrl: providerUrl,
          type: constantFrom("line", "external", "other"),
        }),
        weight: 5,
      },
      jsonValue()
    ),
    duration: field,
    fileName: field,
    fileSize: field,
    id: oneof({ arbitrary: string({ minLength: 1 }), weight: 4 }, field),
    imageSet: oneof(
      {
        arbitrary: record({
          id: constantFrom("set-1", "set-2", ""),
          index: field,
          total: field,
        }),
        weight: 5,
      },
      jsonValue()
    ),
    type: oneof(
      {
        arbitrary: constantFrom("image", "video", "audio", "file"),
        weight: 4,
      },
      constantFrom("text", "sticker"),
      jsonValue()
    ),
  },
  { requiredKeys: ["contentProvider", "id", "imageSet", "type"] }
).map((message) => message as unknown as LineMessageEvent["message"]);

const isPositive = (value: unknown): boolean =>
  Number.isInteger(value) && Number(value) >= 1;

describe("outbound media properties", () => {
  it("sends only encoded HTTPS URLs inside LINE's limit or throws ValidationError", async () => {
    await assert(
      property(mediaUrls, constantFrom("image", "video"), (media, type) => {
        const message = unlessRejected(() => buildMediaMessage(media, type));
        if (message === undefined) {
          return;
        }
        expect(message.type).toBe(type);
        expectSendableUrl(message.originalContentUrl);
        expectSendableUrl(message.previewImageUrl);
      })
    );
  });

  it("sends audio only with a positive whole duration or throws ValidationError", async () => {
    await assert(
      property(audio, (input) => {
        const message = unlessRejected(() => buildAudioMessage(input));
        if (message === undefined) {
          return;
        }
        expectSendableUrl(message.originalContentUrl);
        expect(message.duration).toSatisfy(isPositive);
      })
    );
  });

  it("accepts every HTTPS URL that fits once encoded and leaves it alone the second time", async () => {
    await assert(
      property(httpsUrl, integer({ min: 1 }), (input, length) => {
        const { href } = new URL(input);
        const send = (originalContentUrl: string) =>
          unlessRejected(() =>
            buildAudioMessage({ duration: length, originalContentUrl })
          );
        const expected =
          href.length <= MAX_URL_LENGTH
            ? { duration: length, originalContentUrl: href, type: "audio" }
            : undefined;

        expect(send(input)).toStrictEqual(expected);
        expect(send(href)).toStrictEqual(expected);
      })
    );
  });
});

describe("parseInboundMedia properties", () => {
  it("reads any JSON message without throwing and only skips one it cannot fetch", async () => {
    await assert(
      property(inboundMessage, (message) => {
        const isMedia = ["image", "video", "audio", "file"].includes(
          message.type
        );
        const hasId = typeof message.id === "string" && message.id !== "";

        expect(parseInboundMedia(message) !== undefined).toBe(isMedia && hasId);
      })
    );
  });

  it("keeps each usable field and drops each unusable one", async () => {
    await assert(
      property(inboundMessage, (message) => {
        const media = parseInboundMedia(message);
        if (media === undefined) {
          return;
        }
        const { duration: length, fileName, fileSize } = message;

        expect(media).toMatchObject({
          kind: message.type,
          providerMessageId: message.id,
        });
        expect(media.duration).toBe(isPositive(length) ? length : undefined);
        expect(media.fileSize).toBe(
          fileSize === 0 || isPositive(fileSize) ? fileSize : undefined
        );
        expect(media.fileName).toBe(
          typeof fileName === "string" && fileName !== "" ? fileName : undefined
        );
      })
    );
  });

  it("reports only HTTPS provider URLs and image positions from 1", async () => {
    await assert(
      property(inboundMessage, (message) => {
        const media = parseInboundMedia(message);
        const { contentProvider, imageSet } = media ?? {};

        for (const value of [
          contentProvider?.originalContentUrl,
          contentProvider?.previewImageUrl,
        ]) {
          expect(value ?? "https://-").toMatch(ENCODED_HTTPS_URL);
        }
        for (const value of [imageSet?.index, imageSet?.total]) {
          expect(value ?? 1).toSatisfy(isPositive);
        }
        expect(imageSet?.id).not.toBe("");
      })
    );
  });
});
