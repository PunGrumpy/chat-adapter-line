import { ValidationError } from "@chat-adapter/shared";
import {
  array,
  assert,
  constantFrom,
  oneof,
  property,
  string,
  tuple,
} from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeThreadId,
  encodeThreadId,
  isDM,
  sourceIdFrom,
} from "../../src/lib/thread-id.js";
import type { LineEventSource } from "../../src/types.js";

const THREAD_ID_SHAPE = /^line:[^:]+:(?:user|group|room):[\s\S]+$/u;

const sourceType = constantFrom(
  "user" as const,
  "group" as const,
  "room" as const
);

const channelId = string({ minLength: 1, unit: "binary" }).filter(
  (id) => !id.includes(":")
);

const sourceId = oneof(
  string({ minLength: 1, unit: "binary" }),
  array(constantFrom(":", "user", "group", "line:", " ", "\n", "U1"), {
    minLength: 1,
  }).map((parts) => parts.join(""))
);

const mostly = <T>(common: Arbitrary<T>, rare: Arbitrary<T>): Arbitrary<T> =>
  oneof({ arbitrary: common, weight: 4 }, rare);

const idPart = mostly(
  constantFrom("", "U1"),
  constantFrom(":", " ", "\n", "user", "a:b")
);

const threadIdLike = mostly(
  tuple(
    mostly(constantFrom("line:"), constantFrom("line", "LINE:", " line:", "")),
    idPart,
    mostly(
      constantFrom(":user:", ":group:", ":room:"),
      constantFrom(":User:", ":constructor:", "::", ":user", "")
    ),
    idPart
  ).map((parts) => parts.join("")),
  string({ unit: "binary" })
);

const sourceFor = (
  type: LineEventSource["type"],
  id: string
): LineEventSource => {
  if (type === "user") {
    return { type, userId: id };
  }
  if (type === "group") {
    return { groupId: id, type, userId: "member" };
  }
  return { roomId: id, type, userId: "member" };
};

const reencode = (threadId: string): unknown => {
  try {
    const {
      channelId: channel,
      sourceType: type,
      sourceId: source,
    } = decodeThreadId(threadId);
    return `line:${channel}:${type}:${source}`;
  } catch (error) {
    return error instanceof ValidationError ? ValidationError : error;
  }
};

describe("thread ID properties", () => {
  it("decodes every encoded thread ID back to its parts", async () => {
    await assert(
      property(sourceType, channelId, sourceId, (type, channel, source) => {
        expect(
          decodeThreadId(encodeThreadId(type, channel, source))
        ).toStrictEqual({
          channelId: channel,
          sourceId: source,
          sourceType: type,
        });
      })
    );
  });

  it("decodes the documented form and rejects anything else with a ValidationError", async () => {
    await assert(
      property(threadIdLike, (threadId) => {
        expect(reencode(threadId)).toStrictEqual(
          THREAD_ID_SHAPE.test(threadId) ? threadId : ValidationError
        );
      })
    );
  });

  it("reports a DM only for a thread ID that names a user", async () => {
    await assert(
      property(threadIdLike, (threadId) => {
        expect(isDM(threadId)).toBe(
          THREAD_ID_SHAPE.test(threadId) && threadId.split(":")[2] === "user"
        );
      })
    );
  });

  it("reads the conversation's ID, never the acting member's", async () => {
    await assert(
      property(sourceType, sourceId, (type, id) => {
        expect(sourceIdFrom(sourceFor(type, id))).toBe(id);
      })
    );
  });
});
