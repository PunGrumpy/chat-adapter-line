import {
  array,
  assert,
  asyncProperty,
  boolean,
  constant,
  constantFrom,
  integer,
  jsonValue,
  oneof,
  record,
  string,
  tuple,
  uint8Array,
} from "fast-check";
import type { Arbitrary } from "fast-check";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import { serializePostbackData } from "../../src/index.js";
import { decodeThreadId } from "../../src/lib/thread-id.js";
import type { LineEventSource } from "../../src/types.js";
import {
  BOT_USER_ID,
  createHarness,
  deliver,
  hostile,
  hostileEvent,
  inOrder,
  LIFECYCLE_TYPES,
  maybe,
  sign,
  source,
  threadIdOf,
  timestamp,
  webhookRequest,
} from "./line-webhook.js";
import type { Dispatch, Harness } from "./line-webhook.js";

const MAX_EVENTS = 12;
const OTHER_THREAD_ID = `line:${BOT_USER_ID}:group:Cother`;
const UTF8_BOM = [0xef, 0xbb, 0xbf];
const MAX_POSTBACK_DATA_LENGTH = 300;
const MAX_POSTBACK_PART = 20;

const settledMessages = (harness: Harness) =>
  Promise.all(
    harness.dispatched.flatMap((entry) =>
      entry.kind === "message" ? [entry.message] : []
    )
  );

const threadOf = (entry: Dispatch): string => {
  if (entry.kind === "message") {
    return entry.threadId;
  }
  return String(
    entry.kind === "joined" ? entry.event.channelId : entry.event.threadId
  );
};

const summarize = async (entry: Dispatch): Promise<unknown[]> => {
  if (entry.kind === "message") {
    const { id, threadId } = await entry.message;
    return ["message", id, entry.threadId, threadId];
  }
  if (entry.kind === "lifecycle") {
    const { isRedelivery, mode, threadId, webhookEventId } = entry.event;
    return ["lifecycle", webhookEventId, threadId, mode, isRedelivery];
  }
  if (entry.kind === "joined") {
    return ["joined", entry.event.channelId, entry.event.userId];
  }
  return [entry.kind, entry.event.messageId, entry.event.threadId];
};

interface Delivery {
  event: unknown;
  expected: unknown[][];
  storedReplyToken?: string;
  threadId?: string;
}

const VERIFICATION_TOKENS = [
  "0".repeat(32),
  "f".repeat(32),
  "F".repeat(32),
] as const;

const validDelivery = record({
  isRedelivery: boolean(),
  members: array(maybe(constantFrom("U1", "U2")), { maxLength: 3 }),
  mode: constantFrom("active", "active", "standby"),
  source,
  timestamp,
  type: constantFrom(
    "message",
    "message",
    "postback",
    "unsend",
    ...LIFECYCLE_TYPES
  ),
  verificationToken: maybe(constantFrom(...VERIFICATION_TOKENS)),
}).map((spec) => (index: number): Delivery => {
  const id = `event-${index}`;
  const token = spec.verificationToken ?? `token-${index}`;
  const threadId = threadIdOf(spec.source);
  const isFresh =
    spec.mode === "active" &&
    !spec.isRedelivery &&
    spec.verificationToken === undefined;
  const base = {
    deliveryContext: { isRedelivery: spec.isRedelivery },
    mode: spec.mode,
    source: spec.source,
    timestamp: spec.timestamp,
    type: spec.type,
    webhookEventId: id,
  };

  if (spec.type === "message") {
    return {
      event: {
        ...base,
        message: { id: `line-${index}`, text: `text ${index}`, type: "text" },
        replyToken: token,
      },
      expected: isFresh ? [["message", id, threadId, threadId]] : [],
      threadId,
      storedReplyToken: isFresh ? token : undefined,
    };
  }
  if (spec.type === "postback") {
    return {
      event: { ...base, postback: { data: "id=button" }, replyToken: token },
      expected: isFresh ? [["action", id, threadId]] : [],
      threadId,
      storedReplyToken: isFresh ? token : undefined,
    };
  }
  if (spec.type === "unsend") {
    return {
      event: { ...base, unsend: { messageId: `line-${index}` } },
      expected: [["deleted", `line-${index}`, threadId]],
    };
  }

  const lifecycle = ["lifecycle", id, threadId, spec.mode, spec.isRedelivery];
  const members = spec.members.map((userId) => ({ type: "user", userId }));
  const issuesToken = ["follow", "join", "memberJoined"].includes(spec.type);
  let welcomed: (string | undefined)[] = [];
  if (isFresh && spec.type === "join") {
    welcomed = [BOT_USER_ID];
  } else if (isFresh && spec.type === "memberJoined") {
    welcomed = spec.members.filter((userId) => userId !== undefined);
  }
  return {
    event: {
      ...base,
      ...(issuesToken && { replyToken: token }),
      ...(spec.type === "memberJoined" && { joined: { members } }),
      ...(spec.type === "memberLeft" && { left: { members } }),
    },
    expected: [
      lifecycle,
      ...welcomed.map((userId) => ["joined", threadId, userId]),
    ],
    threadId,
    storedReplyToken: issuesToken && isFresh ? token : undefined,
  };
});

const malformedDelivery = tuple(
  constantFrom("message", "postback", "unsend", ...LIFECYCLE_TYPES),
  oneof(
    record({
      source: oneof(
        constantFrom<unknown[]>(
          null,
          "user",
          {},
          { type: "channel", userId: "U1" },
          { type: "user" },
          { type: "group", userId: "U1" },
          { type: "user", userId: "" }
        ),
        constantFrom("user", "group", "room").chain((type) =>
          hostile
            .filter((id) => typeof id !== "string")
            .map((id) => ({ groupId: id, roomId: id, type, userId: id }))
        )
      ),
    }),
    record({
      timestamp: constantFrom<unknown[]>(null, "1700000000000", {}, 1e300),
    }),
    record({
      webhookEventId: hostile.filter((id) => typeof id !== "string"),
    }),
    record({ type: constantFrom<unknown[]>("beacon", "module", null, 1) })
  )
).map(([type, broken]) => (index: number): Delivery => ({
  event: {
    deliveryContext: { isRedelivery: false },
    message: { id: "line-1", text: "text", type: "text" },
    mode: "active",
    postback: { data: "id=button" },
    replyToken: `broken-token-${index}`,
    source: { type: "user", userId: "U1" },
    timestamp: 1_700_000_000_000,
    type,
    unsend: { messageId: "line-1" },
    webhookEventId: `broken-${index}`,
    ...broken,
  },
  expected: [],
}));

const junkDelivery = hostile.map((event) => (): Delivery => ({
  event,
  expected: [],
}));

const numbered = (
  delivery: Arbitrary<(index: number) => Delivery>
): Arbitrary<Delivery[]> =>
  array(delivery, { maxLength: MAX_EVENTS }).map((builders) =>
    builders.map((build, index) => build(index))
  );

const fuzzedPayload = record(
  {
    destination: oneof(constant(BOT_USER_ID), hostile),
    events: oneof(array(hostileEvent(), { maxLength: 5 }), hostile),
  },
  { requiredKeys: [] }
);

const signedBytes = oneof(
  uint8Array(),
  jsonValue().map((value) => Buffer.from(JSON.stringify(value))),
  jsonValue().map((value) =>
    Buffer.from([...UTF8_BOM, ...Buffer.from(JSON.stringify(value))])
  ),
  uint8Array().map((bytes) =>
    Buffer.concat([Buffer.from('{"events":[],"x":"'), bytes, Buffer.from('"}')])
  )
).map((bytes) => Uint8Array.from(bytes));

const postbackEvent = (
  data: string,
  from: LineEventSource,
  params?: Record<string, unknown>
) => ({
  deliveryContext: { isRedelivery: false },
  mode: "active",
  postback: { data, params },
  replyToken: "token",
  source: from,
  timestamp: 1,
  type: "postback",
  webhookEventId: "event",
});

const isJson = (bytes: Uint8Array): boolean => {
  try {
    JSON.parse(new TextDecoder().decode(bytes));
    return true;
  } catch {
    return false;
  }
};

describe("handleWebhook properties", () => {
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("answers 401 to a body its signature does not cover, and acts on none of it", async () => {
    const event = {
      deliveryContext: { isRedelivery: false },
      message: { id: "m", quoteToken: "q", text: "x", type: "text" },
      mode: "active",
      replyToken: "token",
      source: { type: "user", userId: "U1" },
      timestamp: 1,
      type: "message",
      webhookEventId: "e",
    };
    const text = (value: string) =>
      JSON.stringify({
        destination: BOT_USER_ID,
        events: [
          { ...event, message: { ...event.message, text: value } },
          { ...event, type: "follow" },
        ],
      });

    await assert(
      asyncProperty(
        string({ unit: "binary" }).map(text),
        oneof(
          constant<string | undefined>(undefined),
          string({ unit: "grapheme-ascii" }),
          string({ unit: "binary-ascii" }).map(sign),
          uint8Array({ maxLength: 32, minLength: 32 }).map((mac) =>
            Buffer.from(mac).toString("base64")
          ),
          integer({ max: 43, min: 0 })
        ),
        async (body, forged) => {
          const genuine = sign(body);
          const signature =
            typeof forged === "number"
              ? `${genuine.slice(0, forged)}!${genuine.slice(forged + 1)}`
              : forged;
          const harness = await createHarness();
          const request = new Request("https://example.com/webhook", {
            body,
            headers:
              signature === undefined ? {} : { "x-line-signature": signature },
            method: "POST",
          });

          const response = await harness.adapter.handleWebhook(request);
          await harness.adapter.postMessage(`line:${BOT_USER_ID}:user:U1`, "x");

          expect(response.status).toBe(401);
          expect(harness.dispatched).toStrictEqual([]);
          expect([...harness.state]).toStrictEqual([]);
          expect(harness.sent.map(({ path }) => path)).toStrictEqual([
            "/v2/bot/message/push",
          ]);
        }
      )
    );
  });

  it("verifies the signature over the exact bytes LINE sent", async () => {
    await assert(
      asyncProperty(signedBytes, async (bytes) => {
        const { adapter } = await createHarness();

        const response = await adapter.handleWebhook(webhookRequest(bytes));

        expect(response.status).toBe(isJson(bytes) ? 200 : 400);
      }),
      { examples: [[Uint8Array.from([...UTF8_BOM, 0x7b, 0x7d])]] }
    );
  });

  it("refuses the signature of bytes that only decode to the same text", async () => {
    await assert(
      asyncProperty(signedBytes, async (bytes) => {
        const { adapter } = await createHarness();
        const signature = sign(new TextDecoder().decode(bytes));
        const isSameBody = signature === sign(bytes);

        const response = await adapter.handleWebhook(
          webhookRequest(bytes, signature)
        );

        expect(response.status === 401).toBe(!isSameBody);
      }),
      { examples: [[Uint8Array.from([...UTF8_BOM, 0x7b, 0x7d])]] }
    );
  });

  it("answers 200 to any signed JSON", async () => {
    await assert(
      asyncProperty(
        oneof({ arbitrary: fuzzedPayload, weight: 4 }, jsonValue()),
        boolean(),
        async (payload, knowsBotId) => {
          const harness = await createHarness({ knowsBotId });

          const response = await harness.adapter.handleWebhook(
            webhookRequest(JSON.stringify(payload))
          );

          expect(response.status).toBe(200);
        }
      ),
      {
        examples: [
          [
            {
              events: [
                {
                  source: {
                    type: "user",
                    userId: { toString: null, valueOf: null },
                  },
                  timestamp: 1,
                  type: "unsend",
                  unsend: { messageId: "line-1" },
                  webhookEventId: "event",
                },
              ],
            },
            true,
          ],
        ],
      }
    );
  });

  it("dispatches exactly the deliverable events, in order, past any malformed one", async () => {
    await assert(
      asyncProperty(
        numbered(
          oneof(validDelivery, validDelivery, malformedDelivery, junkDelivery)
        ),
        async (deliveries) => {
          const harness = await createHarness();

          const response = await deliver(
            harness,
            deliveries.map(({ event }) => event)
          );

          expect(response.status).toBe(200);
          await expect(
            Promise.all(harness.dispatched.map(summarize))
          ).resolves.toStrictEqual(
            deliveries.flatMap(({ expected }) => expected)
          );
        }
      )
    );
  });

  it("answers 200 and dispatches everything when the host's waitUntil throws", async () => {
    await assert(
      asyncProperty(
        numbered(validDelivery),
        array(boolean(), { minLength: 1 }),
        async (deliveries, throws) => {
          const harness = await createHarness();
          const alsoSeen: string[] = [];
          harness.adapter.onLifecycleEvent(({ webhookEventId }) => {
            alsoSeen.push(webhookEventId);
          });
          let calls = 0;

          const response = await deliver(
            harness,
            deliveries.map(({ event }) => event),
            {
              waitUntil: () => {
                calls += 1;
                if (throws[calls % throws.length]) {
                  throw new Error("called outside a request scope");
                }
              },
            }
          );

          const expected = deliveries.flatMap((delivery) => delivery.expected);
          expect(response.status).toBe(200);
          await expect(
            Promise.all(harness.dispatched.map(summarize))
          ).resolves.toStrictEqual(expected);
          expect(alsoSeen).toStrictEqual(
            expected
              .filter(([kind]) => kind === "lifecycle")
              .map(([, id]) => id)
          );
        }
      ),
      {
        examples: [
          [
            [
              {
                event: {
                  deliveryContext: { isRedelivery: false },
                  mode: "active",
                  source: { roomId: "R1", type: "room" },
                  timestamp: 1,
                  type: "memberLeft",
                  webhookEventId: "event-0",
                },
                expected: [
                  [
                    "lifecycle",
                    "event-0",
                    `line:${BOT_USER_ID}:room:R1`,
                    "active",
                    false,
                  ],
                ],
              },
            ],
            [true],
          ],
        ],
      }
    );
  });

  it("stores each fresh reply token once and spends the newest first", async () => {
    await assert(
      asyncProperty(numbered(validDelivery), async (deliveries) => {
        const harness = await createHarness();
        await deliver(
          harness,
          deliveries.map(({ event }) => event)
        );
        const threads = new Map<string, string[]>();
        for (const { threadId, storedReplyToken } of deliveries) {
          if (threadId !== undefined) {
            const tokens = threads.get(threadId) ?? [];
            threads.set(
              threadId,
              storedReplyToken === undefined
                ? tokens
                : [storedReplyToken, ...tokens]
            );
          }
        }

        await inOrder([...threads], async ([threadId, tokens]) => {
          harness.sent.length = 0;
          await inOrder([...tokens, undefined], () =>
            harness.adapter.postMessage(threadId, "x")
          );
          expect(harness.sent.map(({ body }) => body.replyToken)).toStrictEqual(
            [...tokens, undefined]
          );
        });
      })
    );
  });

  it("parses every dispatched message into well-typed fields on its own thread", async () => {
    await assert(
      asyncProperty(
        array(hostileEvent(["message"]), { maxLength: 4, minLength: 1 }),
        async (events) => {
          const harness = await createHarness();
          await deliver(harness, events);

          const messages = await settledMessages(harness);

          for (const message of messages) {
            const { source: from } = message.raw;
            expect(message.threadId).toBe(threadIdOf(from));
            expect({
              id: typeof message.id,
              text: typeof message.text,
              userId: typeof message.author.userId,
            }).toStrictEqual({
              id: "string",
              text: "string",
              userId: "string",
            });
            expect(() => message.metadata.dateSent.toISOString()).not.toThrow();
          }
        }
      ),
      {
        examples: [
          [
            [
              {
                mode: "active",
                replyToken: "token",
                source: { type: "user", userId: "U1" },
                timestamp: 1,
                webhookEventId: "event",
                message: { text: 0, type: "text" },
                type: "message",
              },
            ],
          ],
        ],
      }
    );
  });

  it("quotes each message with its own token, and only in its own thread", async () => {
    const quotable = record({
      quoteToken: maybe(string({ maxLength: 3, unit: "grapheme-ascii" })),
      source,
    });
    await assert(
      asyncProperty(
        array(quotable, { maxLength: 5, minLength: 1 }),
        async (specs) => {
          const harness = await createHarness();
          await deliver(
            harness,
            specs.map(({ quoteToken, source: from }, index) => ({
              deliveryContext: { isRedelivery: false },
              message: {
                id: `m-${index}`,
                quoteToken,
                text: "x",
                type: "text",
              },
              mode: "active",
              replyToken: `token-${index}`,
              source: from,
              timestamp: 1,
              type: "message",
              webhookEventId: `event-${index}`,
            }))
          );
          const messages = await settledMessages(harness);
          expect(harness.state.size).toBe(
            specs.filter(({ quoteToken }) => quoteToken).length
          );

          await inOrder(messages, async (message, index) => {
            const { id, quoteToken, threadId } = message;
            const own = specs[index].quoteToken || undefined;
            harness.sent.length = 0;

            await harness.adapter.postMessage(threadId, {
              quoteToken,
              text: "x",
            });
            await harness.adapter.reply(threadId, id, "x");
            await harness.adapter.reply(OTHER_THREAD_ID, id, "x");

            expect(
              harness.sent.map(({ body }) => body.messages[0].quoteToken)
            ).toStrictEqual([own, own, undefined]);
          });
        }
      ),
      {
        examples: [
          [[{ quoteToken: "", source: { type: "user", userId: "U1" } }]],
        ],
      }
    );
  });

  describe("postbacks", () => {
    const text = string({ maxLength: MAX_POSTBACK_PART, unit: "grapheme" });

    it("reads back the ID and value a button was encoded with", async () => {
      await assert(
        asyncProperty(
          tuple(
            text.filter((id) => id !== ""),
            maybe(text)
          ).filter(
            ([id, value]) =>
              new URLSearchParams({ id, v: value ?? "" }).toString().length <=
              MAX_POSTBACK_DATA_LENGTH
          ),
          source,
          async ([id, value], from) => {
            const harness = await createHarness();
            await deliver(harness, [
              postbackEvent(serializePostbackData(id, value), from),
            ]);

            expect(harness.dispatched).toMatchObject([
              { event: { actionId: id, value: value || undefined } },
            ]);
          }
        )
      );
    });

    it("passes any other data through unchanged as the action ID", async () => {
      const pair = tuple(constantFrom("id", "v", "action", "x"), text).map(
        ([key, value]) => new URLSearchParams([[key, value]]).toString()
      );
      const buttonForm = /^id=[^&]+(?:&v=[^&]*)?$/u;
      await assert(
        asyncProperty(
          oneof(
            text,
            array(pair, { maxLength: 4 }).map((pairs) => pairs.join("&"))
          ).filter((data) => !buttonForm.test(data)),
          source,
          async (data, from) => {
            const harness = await createHarness();
            await deliver(harness, [postbackEvent(data, from)]);

            expect(harness.dispatched).toMatchObject([
              { event: { actionId: data, value: undefined } },
            ]);
          }
        ),
        {
          examples: [
            ["id=+&id=", { type: "user", userId: "U1" }],
            ["action=buy&id=5", { type: "user", userId: "U1" }],
          ],
        }
      );
    });

    it("never hands an action a value that is not a string", async () => {
      await assert(
        asyncProperty(
          array(hostileEvent(["postback"]), { maxLength: 4, minLength: 1 }),
          async (events) => {
            const harness = await createHarness();
            await deliver(harness, events);

            const types = harness.dispatched.flatMap((entry) =>
              entry.kind === "action"
                ? [
                    typeof entry.event.actionId,
                    typeof (entry.event.value ?? ""),
                  ]
                : []
            );
            expect(types.filter((type) => type !== "string")).toStrictEqual([]);
          }
        ),
        {
          examples: [
            [
              [
                {
                  mode: "active",
                  replyToken: "token",
                  source: { type: "user", userId: "U1" },
                  timestamp: 1,
                  webhookEventId: "event",
                  postback: { data: "", params: { date: [] } },
                  type: "postback",
                },
              ],
            ],
          ],
        }
      );
    });
  });

  it("names a decodable thread even before LINE has told it the bot's ID", async () => {
    await assert(
      asyncProperty(
        array(hostileEvent(), { maxLength: 4, minLength: 1 }),
        oneof(
          constantFrom<unknown[]>(BOT_USER_ID, undefined, ""),
          hostile.filter((value) => typeof value !== "string")
        ),
        async (events, destination) => {
          const harness = await createHarness({ knowsBotId: false });
          await harness.adapter.handleWebhook(
            webhookRequest(JSON.stringify({ destination, events }))
          );
          await settledMessages(harness);

          for (const entry of harness.dispatched) {
            expect(() => decodeThreadId(threadOf(entry))).not.toThrow();
          }
        }
      ),
      {
        examples: [
          [
            [
              {
                source: { groupId: "C1", type: "group" },
                timestamp: 1,
                type: "join",
                webhookEventId: "event",
              },
            ],
            undefined,
          ],
        ],
      }
    );
  });
});
