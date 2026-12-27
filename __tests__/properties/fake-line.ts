import crypto from "node:crypto";

import { createMemoryState } from "@chat-adapter/state-memory";
import { array, integer } from "fast-check";
import type { Arbitrary } from "fast-check";
import { vi } from "vite-plus/test";

import { LineAdapter } from "../../src/adapter.js";

const BOT_USER_ID = "Ubot";
const CHANNEL_SECRET = "test-secret";

export const USER_ID = `U${"1".repeat(32)}`;
export const DM_THREAD = `line:${BOT_USER_ID}:user:${USER_ID}`;
export const GROUP_THREAD = `line:${BOT_USER_ID}:group:C${"2".repeat(32)}`;
export const MAX_PER_REQUEST = 5;

const LINE_TEXT_LIMIT = 5000;

export interface LineRequest {
  body: {
    messages: { quoteToken?: string; text?: string; type: string }[];
    replyToken?: string;
    to?: string | string[];
  };
  headers: Headers;
  path: string;
}

export type Answer = (request: LineRequest) => Promise<Response> | Response;

export interface FakeLine {
  adapter: LineAdapter;
  requests: LineRequest[];
}

const ignore = (): undefined => undefined;

export const accepted = (id = "sent-1"): Response =>
  Response.json({ sentMessages: [{ id, quoteToken: `quote-${id}` }] });

export const refused = (
  status: number,
  message: string,
  headers: Record<string, string> = {}
): Response => Response.json({ message }, { headers, status });

export const invalidReplyToken = (): Response =>
  refused(400, "Invalid reply token");

export const startFakeLine = async (
  answer: Answer = () => accepted()
): Promise<FakeLine> => {
  const requests: LineRequest[] = [];
  vi.stubGlobal("fetch", (url: URL, init: RequestInit = {}) => {
    if (url.pathname === "/v2/bot/info") {
      return Promise.resolve(Response.json({ userId: BOT_USER_ID }));
    }
    const request: LineRequest = {
      body: JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
      path: url.pathname,
    };
    requests.push(request);
    return Promise.resolve(request).then(answer);
  });

  const state = createMemoryState();
  await state.connect();
  const logger = { debug: ignore, error: ignore, info: ignore, warn: ignore };
  const adapter = new LineAdapter({
    channelAccessToken: "test-token",
    channelSecret: CHANNEL_SECRET,
  });
  await adapter.initialize({
    getLogger: () => logger,
    getState: () => state,
    processMessage: ignore,
  } as never);
  return { adapter, requests };
};

export const receive = async (
  adapter: LineAdapter,
  replyTokens: string[]
): Promise<void> => {
  const body = JSON.stringify({
    destination: BOT_USER_ID,
    events: replyTokens.map((replyToken) => ({
      deliveryContext: { isRedelivery: false },
      message: { id: replyToken, text: "hi", type: "text" },
      mode: "active",
      replyToken,
      source: { type: "user", userId: USER_ID },
      timestamp: Date.now(),
      type: "message",
      webhookEventId: `event-${replyToken}`,
    })),
  });
  const signature = crypto
    .createHmac("SHA256", CHANNEL_SECRET)
    .update(body)
    .digest("base64");
  await adapter.handleWebhook(
    new Request("https://example.com/webhook", {
      body,
      headers: { "x-line-signature": signature },
      method: "POST",
    })
  );
};

export const settle = async (task: Promise<unknown>): Promise<unknown> => {
  try {
    await task;
    return undefined;
  } catch (error) {
    return error;
  }
};

export const inOrder = async <T>(
  items: readonly T[],
  visit: (item: T) => Promise<unknown>
): Promise<void> => {
  const [item, ...rest] = items;
  if (item === undefined) {
    return;
  }
  await visit(item);
  await inOrder(rest, visit);
};

/**
 * Paragraphs of at least half the text limit, so no two fit in one LINE
 * message and a post of N paragraphs is exactly N messages.
 */
export const paragraphs = (maxLength: number): Arbitrary<string[]> =>
  array(integer({ max: LINE_TEXT_LIMIT, min: LINE_TEXT_LIMIT / 2 }), {
    maxLength,
    minLength: 1,
  }).map((lengths) =>
    lengths.map((length, index) => `${index}:`.padEnd(length, "x"))
  );

export const inBatches = <T>(items: readonly T[]): T[][] =>
  Array.from(
    { length: Math.ceil(items.length / MAX_PER_REQUEST) },
    (_, index) =>
      items.slice(index * MAX_PER_REQUEST, (index + 1) * MAX_PER_REQUEST)
  );

export const textsOf = (request: LineRequest): (string | undefined)[] =>
  request.body.messages.map(({ text }) => text);
