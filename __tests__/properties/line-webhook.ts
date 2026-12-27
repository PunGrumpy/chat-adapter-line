import crypto from "node:crypto";

import type { ChatInstance, Logger, WebhookOptions } from "chat";
import {
  boolean,
  constant,
  constantFrom,
  date,
  dictionary,
  integer,
  jsonValue,
  oneof,
  option,
  record,
  string,
  uint8Array,
} from "fast-check";
import type { Arbitrary } from "fast-check";
import { vi } from "vite-plus/test";

import { LineAdapter } from "../../src/adapter.js";
import type { LineMessage } from "../../src/message.js";
import type { LineEventSource, LineLifecycleEvent } from "../../src/types.js";

export const CHANNEL_SECRET = "test-secret";
export const BOT_USER_ID = `U${"b".repeat(32)}`;
export const LIFECYCLE_TYPES = [
  "follow",
  "unfollow",
  "join",
  "leave",
  "memberJoined",
  "memberLeft",
] as const;

const THREADS_IN_PLAY = 3;
const LINE_ID_HEX_LENGTH = 32;

export const sign = (body: string | Uint8Array): string =>
  crypto.createHmac("SHA256", CHANNEL_SECRET).update(body).digest("base64");

export const webhookRequest = (
  body: string | Uint8Array<ArrayBuffer>,
  signature: string | undefined = sign(body)
): Request =>
  new Request("https://example.com/webhook", {
    body,
    headers:
      signature === undefined ? undefined : { "x-line-signature": signature },
    method: "POST",
  });

export type Dispatch =
  | { event: Record<string, unknown>; kind: "action" }
  | { event: Record<string, unknown>; kind: "deleted" }
  | { event: Record<string, unknown>; kind: "joined" }
  | { event: LineLifecycleEvent; kind: "lifecycle" }
  | { kind: "message"; message: Promise<LineMessage>; threadId: string };

export interface SentRequest {
  body: {
    messages: Record<string, unknown>[];
    replyToken?: string;
    to?: string;
  };
  path: string;
}

export interface Harness {
  adapter: LineAdapter;
  dispatched: Dispatch[];
  sent: SentRequest[];
  state: Map<string, unknown>;
}

const silentLogger = {
  child: () => silentLogger,
  debug: () => {},
  error: () => {},
  info: () => {},
  warn: () => {},
} as Logger;

/** The real adapter and LINE client, with only `fetch` and the Chat replaced. */
export const createHarness = async (
  options: { knowsBotId?: boolean } = {}
): Promise<Harness> => {
  const dispatched: Dispatch[] = [];
  const sent: SentRequest[] = [];
  const state = new Map<string, unknown>();

  vi.stubGlobal("fetch", ((input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v2/bot/info") {
      return Promise.resolve(
        options.knowsBotId === false
          ? Response.json({}, { status: 500 })
          : Response.json({ userId: BOT_USER_ID })
      );
    }
    sent.push({ body: JSON.parse(String(init?.body)), path });
    return Promise.resolve(
      Response.json({ sentMessages: [{ id: `sent-${sent.length}` }] })
    );
  }) as typeof fetch);

  const dispatch = (entry: Dispatch, webhook?: WebhookOptions): void => {
    dispatched.push(entry);
    webhook?.waitUntil?.(Promise.resolve());
  };

  const adapter = new LineAdapter({
    channelAccessToken: "test-token",
    channelSecret: CHANNEL_SECRET,
    logger: silentLogger,
  });
  adapter.onLifecycleEvent((event) => {
    dispatch({ event, kind: "lifecycle" });
  });
  await adapter.initialize({
    getLogger: () => silentLogger,
    getState: () => ({
      get: (key: string) => Promise.resolve(state.get(key) ?? null),
      set: (key: string, value: unknown) => {
        state.set(key, value);
        return Promise.resolve();
      },
    }),
    processAction: (event: Record<string, unknown>, webhook?: WebhookOptions) =>
      dispatch({ event, kind: "action" }, webhook),
    processMemberJoinedChannel: (
      event: Record<string, unknown>,
      webhook?: WebhookOptions
    ) => dispatch({ event, kind: "joined" }, webhook),
    processMessage: (
      _adapter: unknown,
      threadId: string,
      factory: () => Promise<LineMessage>,
      webhook?: WebhookOptions
    ) => dispatch({ kind: "message", message: factory(), threadId }, webhook),
    processMessageDeleted: (
      event: Record<string, unknown>,
      webhook?: WebhookOptions
    ) => dispatch({ event, kind: "deleted" }, webhook),
  } as unknown as ChatInstance);

  return { adapter, dispatched, sent, state };
};

export const deliver = (
  { adapter }: Harness,
  events: readonly unknown[],
  options?: WebhookOptions
): Promise<Response> =>
  adapter.handleWebhook(
    webhookRequest(JSON.stringify({ destination: BOT_USER_ID, events })),
    options
  );

export const lineId = (prefix: "C" | "R" | "U"): Arbitrary<string> =>
  oneof(
    integer({ max: THREADS_IN_PLAY, min: 1 }).map(
      (digit) => `${prefix}${String(digit).repeat(LINE_ID_HEX_LENGTH)}`
    ),
    uint8Array({
      maxLength: LINE_ID_HEX_LENGTH / 2,
      minLength: LINE_ID_HEX_LENGTH / 2,
    }).map((bytes) => `${prefix}${Buffer.from(bytes).toString("hex")}`)
  );

export const source: Arbitrary<LineEventSource> = oneof(
  record({ type: constant("user" as const), userId: lineId("U") }),
  record(
    {
      groupId: lineId("C"),
      type: constant("group" as const),
      userId: lineId("U"),
    },
    { requiredKeys: ["groupId", "type"] }
  ),
  record(
    {
      roomId: lineId("R"),
      type: constant("room" as const),
      userId: lineId("U"),
    },
    { requiredKeys: ["roomId", "type"] }
  )
);

export const sourceIdOf = (from: LineEventSource): string =>
  String(
    { group: from.groupId, room: from.roomId, user: from.userId }[from.type]
  );

export const threadIdOf = (from: LineEventSource): string =>
  `line:${BOT_USER_ID}:${from.type}:${sourceIdOf(from)}`;

export const timestamp: Arbitrary<number> = date({
  max: new Date("2100-01-01"),
  min: new Date("2011-06-23"),
  noInvalidDate: true,
}).map((sentAt) => sentAt.getTime());

/** Any JSON, weighted towards the values that break naive field reads. */
export const hostile: Arbitrary<unknown> = oneof(
  jsonValue(),
  constantFrom<unknown[]>(
    null,
    "",
    0,
    -1,
    1e300,
    [],
    {},
    { toString: null, valueOf: null },
    { length: 1 }
  )
);

const hostileSource: Arbitrary<unknown> = oneof(
  { arbitrary: source, weight: 3 },
  {
    arbitrary: record(
      {
        groupId: hostile,
        roomId: hostile,
        type: constantFrom("user", "group", "room", "channel"),
        userId: hostile,
      },
      { requiredKeys: ["type"] }
    ),
    weight: 3,
  },
  hostile
);

const mostly = <T>(usual: Arbitrary<T>): Arbitrary<unknown> =>
  oneof({ arbitrary: usual, weight: 4 }, { arbitrary: hostile, weight: 1 });

const hostileMessage: Arbitrary<unknown> = mostly(
  record(
    {
      address: hostile,
      contentProvider: hostile,
      duration: hostile,
      emojis: hostile,
      fileName: hostile,
      fileSize: hostile,
      id: mostly(string()),
      imageSet: hostile,
      keywords: hostile,
      latitude: hostile,
      longitude: hostile,
      markAsReadToken: hostile,
      mention: oneof(record({ mentionees: hostile }), hostile),
      packageId: hostile,
      quoteToken: oneof(string({ maxLength: 2 }), hostile),
      quotedMessageId: hostile,
      stickerId: hostile,
      stickerResourceType: hostile,
      text: mostly(string()),
      title: hostile,
      type: constantFrom(
        "text",
        "image",
        "video",
        "audio",
        "file",
        "location",
        "sticker",
        "future-type"
      ),
    },
    { requiredKeys: ["type"] }
  )
);

/** An event of a known type whose every field may be absent or any JSON. */
export const hostileEvent = (
  types: readonly string[] = [
    "message",
    "postback",
    "unsend",
    ...LIFECYCLE_TYPES,
  ]
): Arbitrary<Record<string, unknown>> =>
  record(
    {
      deliveryContext: mostly(record({ isRedelivery: boolean() })),
      follow: hostile,
      joined: mostly(record({ members: hostile })),
      left: hostile,
      message: hostileMessage,
      mode: mostly(constantFrom("active", "standby")),
      postback: mostly(
        record(
          {
            data: mostly(string()),
            params: mostly(
              dictionary(
                constantFrom("date", "datetime", "time"),
                oneof(string(), hostile)
              )
            ),
          },
          { requiredKeys: ["data"] }
        )
      ),
      replyToken: mostly(string({ minLength: 1 })),
      source: hostileSource,
      timestamp: mostly(timestamp),
      type: constantFrom(...types),
      unsend: mostly(record({ messageId: string({ minLength: 1 }) })),
      webhookEventId: mostly(string({ minLength: 1 })),
    },
    { requiredKeys: ["source", "timestamp", "type", "webhookEventId"] }
  );

export const maybe = <T>(value: Arbitrary<T>): Arbitrary<T | undefined> =>
  option(value, { nil: undefined });

/** Awaits each visit before the next, for sends whose order matters. */
export const inOrder = async <T>(
  items: readonly T[],
  visit: (item: T, index: number) => Promise<unknown>,
  index = 0
): Promise<void> => {
  if (index === items.length) {
    return;
  }
  await visit(items[index], index);
  await inOrder(items, visit, index + 1);
};
