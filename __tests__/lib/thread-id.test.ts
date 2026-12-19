import { ValidationError } from "@chat-adapter/shared";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeThreadId,
  encodeThreadId,
  isDM,
  sourceIdFrom,
} from "../../src/lib/thread-id.js";

describe(encodeThreadId, () => {
  it("encodes a user thread ID", () => {
    const result = encodeThreadId("user", "ch-123", "u-abc");
    expect(result).toBe("line:ch-123:user:u-abc");
  });

  it("encodes a group thread ID", () => {
    const result = encodeThreadId("group", "ch-456", "g-xyz");
    expect(result).toBe("line:ch-456:group:g-xyz");
  });

  it("encodes a room thread ID", () => {
    const result = encodeThreadId("room", "ch-789", "r-111");
    expect(result).toBe("line:ch-789:room:r-111");
  });

  it("preserves colons in sourceId", () => {
    const result = encodeThreadId("user", "ch-1", "u:with:colons");
    expect(result).toBe("line:ch-1:user:u:with:colons");
  });
});

describe(decodeThreadId, () => {
  it("decodes a valid user thread ID", () => {
    const result = decodeThreadId("line:ch-123:user:u-abc");
    expect(result).toStrictEqual({
      channelId: "ch-123",
      sourceId: "u-abc",
      sourceType: "user",
    });
  });

  it("decodes a valid group thread ID", () => {
    const result = decodeThreadId("line:ch-456:group:g-xyz");
    expect(result).toStrictEqual({
      channelId: "ch-456",
      sourceId: "g-xyz",
      sourceType: "group",
    });
  });

  it("decodes a valid room thread ID", () => {
    const result = decodeThreadId("line:ch-789:room:r-111");
    expect(result).toStrictEqual({
      channelId: "ch-789",
      sourceId: "r-111",
      sourceType: "room",
    });
  });

  it("recovers sourceId containing colons", () => {
    const result = decodeThreadId("line:ch-1:user:u:with:colons");
    expect(result).toStrictEqual({
      channelId: "ch-1",
      sourceId: "u:with:colons",
      sourceType: "user",
    });
  });

  it("throws when prefix is missing", () => {
    expect(() => decodeThreadId("ch-123:user:u-abc")).toThrow(
      "Invalid LINE thread ID: ch-123:user:u-abc"
    );
  });

  it("throws when only prefix is present", () => {
    expect(() => decodeThreadId("line:")).toThrow(
      /Invalid LINE thread ID format/u
    );
  });

  it("throws when channelId is present but rest is incomplete", () => {
    expect(() => decodeThreadId("line:ch-123")).toThrow(
      /Invalid LINE thread ID format/u
    );
  });

  it("throws when sourceType is missing", () => {
    expect(() => decodeThreadId("line:ch-123:user")).toThrow(
      /Missing sourceType and sourceId/u
    );
  });

  it("throws on invalid sourceType", () => {
    expect(() => decodeThreadId("line:ch-123:unknown:u-abc")).toThrow(
      /Invalid source type in thread ID/u
    );
  });

  it("throws on empty string", () => {
    expect(() => decodeThreadId("")).toThrow("Invalid LINE thread ID: ");
  });

  it.each(["line:ch-123:user:", "line:ch-123:group:", "line::user:"])(
    "throws a ValidationError for %s, which has an empty source ID",
    (threadId) => {
      expect(() => decodeThreadId(threadId)).toThrow(ValidationError);
      expect(() => decodeThreadId(threadId)).toThrow(
        /Invalid LINE thread ID format/u
      );
    }
  );

  it.each([
    "ch-123:user:u-abc",
    "line:",
    "line:ch-123",
    "line::user:u-abc",
    "line:ch-123:user",
    "line:ch-123:unknown:u-abc",
    "",
  ])("throws a ValidationError from the line adapter for %j", (threadId) => {
    expect(() => decodeThreadId(threadId)).toThrow(
      expect.objectContaining({ adapter: "line" })
    );
    expect(() => decodeThreadId(threadId)).toThrow(ValidationError);
  });
});

describe(isDM, () => {
  it("returns true for user thread ID", () => {
    expect(isDM("line:ch-123:user:u-abc")).toBeTruthy();
  });

  it("returns false for group thread ID", () => {
    expect(isDM("line:ch-123:group:g-xyz")).toBeFalsy();
  });

  it("returns false for room thread ID", () => {
    expect(isDM("line:ch-123:room:r-111")).toBeFalsy();
  });

  it("returns false for malformed thread ID", () => {
    expect(isDM("not-a-thread-id")).toBeFalsy();
  });

  it("returns false for empty string", () => {
    expect(isDM("")).toBeFalsy();
  });

  it("returns false for a user thread ID with an empty source ID", () => {
    expect(isDM("line:ch-123:user:")).toBeFalsy();
  });
});

describe(sourceIdFrom, () => {
  it.each([
    ["a user", { type: "user" as const, userId: "u-1" }, "u-1"],
    ["a group", { groupId: "g-1", type: "group" as const }, "g-1"],
    ["a room", { roomId: "r-1", type: "room" as const }, "r-1"],
  ])("reads the ID of %s source", (_label, source, expected) => {
    expect(sourceIdFrom(source)).toBe(expected);
  });

  it.each([
    ["a user who has not shared their profile", { type: "user" as const }],
    ["a group with no ID", { type: "group" as const }],
    ["a room with no ID", { type: "room" as const }],
  ])("returns undefined for %s", (_label, source) => {
    expect(sourceIdFrom(source)).toBeUndefined();
  });
});
