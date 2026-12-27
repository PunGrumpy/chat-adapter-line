import {
  assert,
  boolean,
  constantFrom,
  oneof,
  property,
  record,
  string,
  tuple,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { isUnsendEvent } from "../../src/lib/unsend-events.js";
import { hostile, hostileEvent, source, timestamp } from "./line-webhook.js";

const documentedEvent = record({
  deliveryContext: record({ isRedelivery: boolean() }),
  mode: constantFrom("active", "standby"),
  source,
  timestamp,
  type: constantFrom("unsend"),
  unsend: record({ messageId: string({ minLength: 1 }) }),
  webhookEventId: string({ minLength: 1 }),
});

describe("isUnsendEvent properties", () => {
  it("recognizes every documented event, redelivered and standby ones too", async () => {
    await assert(
      property(documentedEvent, (event) => {
        expect(isUnsendEvent(event)).toBeTruthy();
      })
    );
  });

  it("only recognizes an event that names a message and a real date", async () => {
    await assert(
      property(oneof(hostileEvent(["unsend"]), hostile), (event) => {
        if (!isUnsendEvent(event)) {
          return;
        }

        expect(event.unsend.messageId).toBeTypeOf("string");
        expect(event.unsend.messageId).not.toBe("");
        expect(event.webhookEventId).toBeTypeOf("string");
        expect(() => new Date(event.timestamp).toISOString()).not.toThrow();
      }),
      {
        examples: [
          [
            {
              source: { groupId: "C1", type: "group" },
              timestamp: 1e300,
              type: "unsend",
              unsend: { messageId: "line-1" },
              webhookEventId: "event",
            },
          ],
        ],
      }
    );
  });

  it("rejects a documented event once any field it needs is broken", async () => {
    const notText = hostile.filter((value) => typeof value !== "string");
    const broken = oneof(
      tuple(constantFrom("source", "unsend", "webhookEventId"), notText),
      tuple(
        constantFrom("timestamp"),
        hostile.filter((value) => typeof value !== "number")
      ),
      tuple(
        constantFrom("unsend"),
        oneof(constantFrom(""), notText).map((messageId) => ({ messageId }))
      ),
      tuple(
        constantFrom("type"),
        hostile.filter((value) => value !== "unsend")
      )
    );
    await assert(
      property(documentedEvent, broken, (event, [field, value]) => {
        expect(isUnsendEvent({ ...event, [field]: value })).toBeFalsy();
      })
    );
  });
});
