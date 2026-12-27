import {
  array,
  assert,
  constant,
  integer,
  property,
  record,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { LineFormatConverter } from "../../src/adapter.js";
import { LineMessage } from "../../src/message.js";
import type { LineMessageEvent } from "../../src/types.js";
import { maybe, source, threadIdOf, timestamp } from "./line-webhook.js";

const nativeFields = record({
  emojis: array(
    record({
      emojiId: string(),
      index: integer(),
      length: integer(),
      productId: string(),
    }),
    { maxLength: 3 }
  ),
  location: maybe(record({ latitude: integer(), longitude: integer() })),
  markAsReadToken: maybe(string()),
  media: maybe(
    record({ kind: constant("image" as const), providerMessageId: string() })
  ),
  mentions: array(
    record({
      index: integer(),
      length: integer(),
      type: constant("all" as const),
    }),
    { maxLength: 3 }
  ),
  quoteToken: maybe(string()),
  quotedMessageId: maybe(string()),
  sticker: maybe(record({ packageId: string(), stickerId: string() })),
});

describe("LineMessage properties", () => {
  it("exposes every LINE-native field beside the Chat SDK's own", async () => {
    await assert(
      property(
        nativeFields,
        source,
        timestamp,
        string(),
        (native, from, sentAt, text) => {
          const raw: LineMessageEvent = {
            deliveryContext: { isRedelivery: false },
            message: { id: "line-1", text, type: "text" },
            mode: "active",
            replyToken: "token",
            source: from,
            timestamp: sentAt,
            type: "message",
            webhookEventId: "event",
          };
          const shared = {
            attachments: [],
            author: {
              fullName: "",
              isBot: false,
              isMe: false,
              userId: "U1",
              userName: "U1",
            },
            formatted: new LineFormatConverter().toAst(text),
            id: raw.webhookEventId,
            metadata: { dateSent: new Date(sentAt), edited: false },
            raw,
            text,
            threadId: threadIdOf(from),
          };

          expect(new LineMessage({ ...shared, ...native })).toMatchObject({
            ...shared,
            ...native,
          });
        }
      )
    );
  });
});
