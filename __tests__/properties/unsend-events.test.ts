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
import { hostile, source, timestamp } from "./line-webhook.js";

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
