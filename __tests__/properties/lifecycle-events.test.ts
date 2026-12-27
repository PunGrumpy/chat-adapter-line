import {
  array,
  assert,
  boolean,
  constantFrom,
  oneof,
  property,
  record,
  string,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  isLifecycleEvent,
  toLifecycleEvent,
} from "../../src/lib/lifecycle-events.js";
import {
  hostile,
  hostileEvent,
  LIFECYCLE_TYPES,
  maybe,
  source,
  sourceIdOf,
  threadIdOf,
  timestamp,
} from "./line-webhook.js";

const member = record({ type: constantFrom("user"), userId: maybe(string()) });

const documentedEvent = record({
  deliveryContext: record({ isRedelivery: boolean() }),
  mode: constantFrom("active", "standby"),
  source,
  timestamp,
  type: constantFrom(...LIFECYCLE_TYPES),
  webhookEventId: string({ minLength: 1 }),
});

describe("lifecycle event properties", () => {
  it("recognizes every documented event, with or without a reply token", async () => {
    await assert(
      property(
        documentedEvent,
        maybe(string({ minLength: 1 })),
        (event, replyToken) => {
          expect(isLifecycleEvent({ ...event, replyToken })).toBeTruthy();
        }
      )
    );
  });

  it("gives every event it recognizes a real date and only string IDs", async () => {
    await assert(
      property(oneof(hostileEvent(LIFECYCLE_TYPES), hostile), (event) => {
        if (!isLifecycleEvent(event)) {
          return;
        }

        const lifecycle = toLifecycleEvent(event, "thread", "source");

        expect(lifecycle.timestamp.getTime()).not.toBeNaN();
        expect(lifecycle.webhookEventId).toBeTypeOf("string");
        for (const id of [
          event.source.userId,
          event.source.groupId,
          event.source.roomId,
        ]) {
          expect(["string", "undefined"]).toContain(typeof (id ?? undefined));
        }
        for (const id of [
          "userId" in lifecycle ? [lifecycle.userId] : [],
          "replyToken" in lifecycle ? [lifecycle.replyToken] : [],
          lifecycle.members ?? [],
        ].flat()) {
          expect(id).toBeTypeOf("string");
          expect(id).not.toBe("");
        }
        expect(lifecycle.members).not.toStrictEqual([]);
      }),
      {
        examples: [
          [
            {
              source: { groupId: "C1", type: "group" },
              timestamp: 1e300,
              type: "follow",
              webhookEventId: "event",
            },
          ],
          [
            {
              source: { type: "user", userId: 0 },
              timestamp: 1,
              type: "follow",
              webhookEventId: "event",
            },
          ],
        ],
      }
    );
  });

  it("flattens a documented event without inventing or dropping a field", async () => {
    await assert(
      property(
        documentedEvent,
        maybe(string({ minLength: 1 })),
        array(member, { maxLength: 4 }),
        maybe(boolean()),
        (base, replyToken, members, isUnblocked) => {
          const event = {
            ...base,
            ...(replyToken !== undefined && { replyToken }),
            ...(base.type === "follow" && { follow: { isUnblocked } }),
            ...(base.type === "memberJoined" && { joined: { members } }),
            ...(base.type === "memberLeft" && { left: { members } }),
          };
          if (!isLifecycleEvent(event)) {
            throw new Error("A documented event was not recognized");
          }
          const identified = members.flatMap(({ userId }) => userId || []);
          const listsMembers =
            base.type === "memberJoined" || base.type === "memberLeft";

          expect(
            toLifecycleEvent(
              event,
              threadIdOf(base.source),
              sourceIdOf(base.source)
            )
          ).toStrictEqual({
            isRedelivery: base.deliveryContext.isRedelivery,
            mode: base.mode,
            raw: event,
            sourceId: sourceIdOf(base.source),
            sourceType: base.source.type,
            threadId: threadIdOf(base.source),
            timestamp: new Date(base.timestamp),
            type: base.type,
            webhookEventId: base.webhookEventId,
            ...(base.source.userId !== undefined && {
              userId: base.source.userId,
            }),
            ...(replyToken !== undefined && { replyToken }),
            ...(listsMembers &&
              identified.length > 0 && { members: identified }),
            ...(base.type === "follow" &&
              isUnblocked !== undefined && { isUnblocked }),
          });
        }
      )
    );
  });
});
