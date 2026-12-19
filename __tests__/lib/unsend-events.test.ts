import { describe, expect, it } from "vite-plus/test";

import { isUnsendEvent } from "../../src/lib/unsend-events.js";

// The example from LINE's Messaging API reference for the unsend event.
const lineDocExample = {
  deliveryContext: { isRedelivery: false },
  mode: "active",
  source: {
    groupId: "Ca56f94637c...",
    type: "group",
    userId: "U4af4980629...",
  },
  timestamp: 1_462_629_479_859,
  type: "unsend",
  unsend: { messageId: "325708" },
  webhookEventId: "01FZ74A0TDDPYRVKNK77XKC3ZR",
};

describe(isUnsendEvent, () => {
  it("accepts the example from LINE's reference", () => {
    expect(isUnsendEvent(lineDocExample)).toBeTruthy();
  });

  it.each([
    ["a missing unsend", { unsend: undefined }],
    ["an empty unsend.messageId", { unsend: { messageId: "" } }],
    ["a source that is not an object", { source: "group" }],
    ["a non-finite timestamp", { timestamp: Number.NaN }],
    ["a message event", { type: "message" }],
  ])("rejects %s", (_label, overrides) => {
    expect(isUnsendEvent({ ...lineDocExample, ...overrides })).toBeFalsy();
  });
});
