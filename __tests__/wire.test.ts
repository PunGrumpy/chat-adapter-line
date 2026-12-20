import crypto from "node:crypto";

import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import { HTTPFetchError } from "@line/bot-sdk";
import type { ChatInstance, Logger, Message } from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { Mock } from "vite-plus/test";

import type { LineAdapter } from "../src/adapter.js";
import { createLineAdapter } from "../src/index.js";
import { isRecord } from "../src/lib/guards.js";
import type { LineAdapterConfig, LineEvent } from "../src/types.js";

const CHANNEL_ACCESS_TOKEN = "test-token";
const CHANNEL_SECRET = "test-secret";
const BOT_USER_ID = "Ubot";
const USER_ID = `U${"1".repeat(32)}`;
const THREAD_ID = `line:${BOT_USER_ID}:user:${USER_ID}`;
const REPLY_TOKEN = "reply-token-1";
const RETRY_KEY = "123e4567-e89b-12d3-a456-426614174000";
const RECIPIENTS = [`U${"a".repeat(32)}`, `U${"b".repeat(32)}`];

interface RecordedRequest {
  body: unknown;
  headers: Headers;
  method: string;
  url: string;
}

const jsonResponse = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response => Response.json(body, { headers, status });

const sentMessagesResponse = (id: string): Response =>
  jsonResponse({ sentMessages: [{ id, quoteToken: `quote-${id}` }] });

interface TrackedBody {
  cancelled: () => boolean;
  closed: () => boolean;
  pulls: () => number;
  stream: ReadableStream<Uint8Array>;
}

const trackedBody = (chunks: string[]): TrackedBody => {
  const encoder = new TextEncoder();
  let pulls = 0;
  let closed = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      cancel() {
        cancelled = true;
      },
      pull(controller) {
        const chunk = chunks[pulls];
        pulls += 1;
        if (chunk === undefined) {
          closed = true;
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunk));
      },
    },
    // With the default of 1 the stream pulls once before anyone reads it.
    { highWaterMark: 0 }
  );
  return {
    cancelled: () => cancelled,
    closed: () => closed,
    pulls: () => pulls,
    stream,
  };
};

const signedWebhook = (message: Record<string, unknown>): Request => {
  const body = JSON.stringify({
    destination: BOT_USER_ID,
    events: [
      {
        deliveryContext: { isRedelivery: false },
        message,
        mode: "active",
        replyToken: REPLY_TOKEN,
        source: { type: "user", userId: USER_ID },
        timestamp: 1_700_000_000_000,
        type: "message",
        webhookEventId: "evt-1",
      },
    ],
  });
  const signature = crypto
    .createHmac("SHA256", CHANNEL_SECRET)
    .update(body)
    .digest("base64");
  return new Request("https://example.com/webhook", {
    body,
    headers: { "x-line-signature": signature },
    method: "POST",
  });
};

describe("LINE adapter over the real @line/bot-sdk client", () => {
  let fetchMock: Mock<typeof fetch>;
  let adapter: LineAdapter;
  let processMessage: Mock<ChatInstance["processMessage"]>;

  // The SDK calls fetch(url, init) today, but reading each call back through
  // `new Request` keeps these tests valid if it switches to fetch(request).
  const recordedRequests = (): Promise<RecordedRequest[]> =>
    Promise.all(
      fetchMock.mock.calls.map(async ([input, init]) => {
        const request = new Request(input, init);
        const text = await request.text();
        const body: unknown = text ? JSON.parse(text) : undefined;
        return {
          body,
          headers: request.headers,
          method: request.method,
          url: request.url,
        };
      })
    );

  const sendRequests = async (): Promise<RecordedRequest[]> => {
    const [, ...sends] = await recordedRequests();
    return sends;
  };

  const receivedMessage = (): Promise<Message<LineEvent>> => {
    const [call] = processMessage.mock.calls;
    const factory = call?.[2] as () => Promise<Message<LineEvent>>;
    return factory();
  };

  // Runs the factory the Chat SDK would run, which stores the quote token.
  const receiveQuotable = async (): Promise<Message<LineEvent>> => {
    await adapter.handleWebhook(
      signedWebhook({
        id: "msg-1",
        quoteToken: "qt-1",
        text: "hi",
        type: "text",
      })
    );
    return receivedMessage();
  };

  const repliedMessages = async (): Promise<unknown> => {
    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: { replyToken: REPLY_TOKEN },
      method: "POST",
      url: "https://api.line.me/v2/bot/message/reply",
    });
    const body = requests[0]?.body;
    return isRecord(body) ? body.messages : undefined;
  };

  const startAdapter = async (
    config: Partial<LineAdapterConfig> = {}
  ): Promise<void> => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        basicId: "@bot",
        chatMode: "bot",
        displayName: "Bot",
        markAsReadMode: "manual",
        userId: BOT_USER_ID,
      })
    );

    processMessage = vi.fn<ChatInstance["processMessage"]>();
    const state = createMemoryState();
    await state.connect();
    const logger = {
      debug: vi.fn<Logger["debug"]>(),
      error: vi.fn<Logger["error"]>(),
      info: vi.fn<Logger["info"]>(),
      warn: vi.fn<Logger["warn"]>(),
    };
    adapter = createLineAdapter({
      channelAccessToken: CHANNEL_ACCESS_TOKEN,
      channelSecret: CHANNEL_SECRET,
      ...config,
    });
    await adapter.initialize({
      getLogger: () => logger,
      getState: () => state,
      processAction: vi.fn<ChatInstance["processAction"]>(),
      processMessage,
    } as never);
  };

  beforeEach(async () => {
    fetchMock = vi.fn<typeof fetch>((input) =>
      Promise.reject(
        new Error(
          `Unexpected fetch ${input instanceof Request ? input.url : String(input)}`
        )
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    await startAdapter();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fetches bot info with the channel access token", async () => {
    const [botInfo] = await recordedRequests();

    expect(botInfo).toMatchObject({
      method: "GET",
      url: "https://api.line.me/v2/bot/info",
    });
    expect(botInfo?.headers.get("authorization")).toBe(
      `Bearer ${CHANNEL_ACCESS_TOKEN}`
    );
    expect(adapter.botUserId).toBe(BOT_USER_ID);
  });

  it("pushes a message when no reply token is stored", async () => {
    fetchMock.mockResolvedValueOnce(sentMessagesResponse("pushed-1"));

    const result = await adapter.postMessage(THREAD_ID, "Hello");

    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: { messages: [{ text: "Hello", type: "text" }], to: USER_ID },
      method: "POST",
      url: "https://api.line.me/v2/bot/message/push",
    });
    expect(requests[0]?.headers.get("authorization")).toBe(
      `Bearer ${CHANNEL_ACCESS_TOKEN}`
    );
    expect(requests[0]?.headers.get("content-type")).toMatch(
      /^application\/json/u
    );
    expect(result.id).toBe("pushed-1");
  });

  it("replies with the reply token from a signed webhook", async () => {
    const webhook = await adapter.handleWebhook(
      signedWebhook({
        id: "msg-1",
        quoteToken: "qt-1",
        text: "hi",
        type: "text",
      })
    );
    expect(webhook.status).toBe(200);
    fetchMock.mockResolvedValueOnce(sentMessagesResponse("replied-1"));

    const result = await adapter.postMessage(THREAD_ID, "Hello");

    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: {
        messages: [{ text: "Hello", type: "text" }],
        replyToken: REPLY_TOKEN,
      },
      method: "POST",
      url: "https://api.line.me/v2/bot/message/reply",
    });
    expect(result.id).toBe("replied-1");
  });

  it("falls back to push when LINE rejects the reply token", async () => {
    await adapter.handleWebhook(
      signedWebhook({
        id: "msg-1",
        quoteToken: "qt-1",
        text: "hi",
        type: "text",
      })
    );
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ message: "Invalid reply token" }, 400)
      )
      .mockResolvedValueOnce(sentMessagesResponse("pushed-2"));

    const result = await adapter.postMessage(THREAD_ID, "Hello");

    const requests = await sendRequests();
    expect(requests.map(({ url }) => url)).toStrictEqual([
      "https://api.line.me/v2/bot/message/reply",
      "https://api.line.me/v2/bot/message/push",
    ]);
    expect(requests[0]?.body).toMatchObject({ replyToken: REPLY_TOKEN });
    expect(requests[1]?.body).toStrictEqual({
      messages: [{ text: "Hello", type: "text" }],
      to: USER_ID,
    });
    expect(result.id).toBe("pushed-2");
  });

  it("rejects a thread ID with no source ID before any request goes out", async () => {
    await expect(
      adapter.postMessage(`line:${BOT_USER_ID}:user:`, "Hello")
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(sendRequests()).resolves.toHaveLength(0);
  });

  it("keeps LINE's reason when a push hits the monthly limit", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ message: "You have reached your monthly limit." }, 429)
    );

    const rejection: unknown = await adapter
      .postMessage(THREAD_ID, "Hello")
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(AdapterRateLimitError);
    const rateLimit = rejection as AdapterRateLimitError;
    expect(rateLimit.message).toMatch(
      /You have reached your monthly limit\.$/u
    );
    expect(rateLimit.retryAfter).toBeUndefined();
    expect(rateLimit.cause).toBeInstanceOf(HTTPFetchError);
    expect((rateLimit.cause as HTTPFetchError).status).toBe(429);
  });

  it("reads Retry-After from a 429 that carries one", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { message: "The API rate limit has been exceeded. Try again later." },
        429,
        { "Retry-After": "30" }
      )
    );

    const rejection: unknown = await adapter
      .postMessage(THREAD_ID, "Hello")
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(AdapterRateLimitError);
    expect((rejection as AdapterRateLimitError).retryAfter).toBe(30);
  });

  it("reads an HTTP-date Retry-After from a 429 as seconds from now", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { message: "The API rate limit has been exceeded. Try again later." },
        429,
        { "Retry-After": "Wed, 21 Oct 2015 07:29:30 GMT" }
      )
    );

    const rejection: unknown = await adapter
      .postMessage(THREAD_ID, "Hello")
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(AdapterRateLimitError);
    expect((rejection as AdapterRateLimitError).retryAfter).toBe(90);
  });

  it.each([
    {
      code: "VALIDATION_ERROR",
      errorClass: ValidationError,
      reason: "The request body has 1 error(s)",
      status: 400,
    },
    {
      code: "AUTH_FAILED",
      errorClass: AuthenticationError,
      reason:
        "Authentication failed due to the following reason: invalid token.",
      status: 401,
    },
    {
      code: "PERMISSION_DENIED",
      errorClass: PermissionError,
      reason: "Access to this API is not available for your account",
      status: 403,
    },
    {
      code: "NOT_FOUND",
      errorClass: ResourceNotFoundError,
      reason: "Not found",
      status: 404,
    },
  ])(
    "turns a $status from LINE into $errorClass.name with LINE's reason",
    async ({ code, errorClass, reason, status }) => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ message: reason }, status)
      );

      const rejection: unknown = await adapter
        .postMessage(THREAD_ID, "Hello")
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(errorClass);
      const mapped = rejection as AdapterError;
      expect(mapped).toMatchObject({ adapter: "line", code });
      expect(mapped.message.endsWith(`: ${reason}`)).toBeTruthy();
      expect(mapped.cause).toBeInstanceOf(HTTPFetchError);
      expect((mapped.cause as HTTPFetchError).status).toBe(status);
    }
  );

  it("broadcasts with the retry key and returns LINE's request ID", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({}, 200, { "x-line-request-id": "req-1" })
    );

    const result = await adapter.broadcastMessages("Hi", {
      retryKey: RETRY_KEY,
    });

    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: { messages: [{ text: "Hi", type: "text" }] },
      method: "POST",
      url: "https://api.line.me/v2/bot/message/broadcast",
    });
    expect(requests[0]?.headers.get("x-line-retry-key")).toBe(RETRY_KEY);
    expect(result).toStrictEqual({ messageCount: 1, requestId: "req-1" });
  });

  it("multicasts to its recipients with the retry key and returns the request ID", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({}, 200, { "x-line-request-id": "req-2" })
    );

    const result = await adapter.multicastMessages(RECIPIENTS, "Hi", {
      retryKey: RETRY_KEY,
    });

    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: { messages: [{ text: "Hi", type: "text" }], to: RECIPIENTS },
      method: "POST",
      url: "https://api.line.me/v2/bot/message/multicast",
    });
    expect(requests[0]?.headers.get("x-line-retry-key")).toBe(RETRY_KEY);
    expect(result).toStrictEqual({
      messageCount: 1,
      recipientCount: 2,
      requestId: "req-2",
    });
  });

  describe("getUser", () => {
    it("reads the user's profile from LINE", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          displayName: "Alice",
          language: "en",
          pictureUrl: "https://profile.line-scdn.net/alice",
          statusMessage: "Hello",
          userId: USER_ID,
        })
      );

      const user = await adapter.getUser(USER_ID);

      const requests = await sendRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        url: `https://api.line.me/v2/bot/profile/${USER_ID}`,
      });
      expect(requests[0]?.headers.get("authorization")).toBe(
        `Bearer ${CHANNEL_ACCESS_TOKEN}`
      );
      expect(user).toStrictEqual({
        avatarUrl: "https://profile.line-scdn.net/alice",
        fullName: "Alice",
        isBot: false,
        userId: USER_ID,
        userName: USER_ID,
      });
    });

    it("returns null when LINE answers 404 for the profile", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ message: "Not found" }, 404)
      );

      await expect(adapter.getUser(USER_ID)).resolves.toBeNull();
    });
  });

  it("starts LINE's loading animation in a 1:1 chat", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 202));

    await adapter.startTyping(THREAD_ID);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    const requests = await sendRequests();
    expect(requests[0]).toMatchObject({
      body: { chatId: USER_ID, loadingSeconds: 20 },
      method: "POST",
      url: "https://api.line.me/v2/bot/chat/loading/start",
    });
    expect(requests[0]?.headers.get("authorization")).toBe(
      `Bearer ${CHANNEL_ACCESS_TOKEN}`
    );
  });

  it("names a group thread from LINE's group summary", async () => {
    const groupId = `C${"2".repeat(32)}`;
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        groupId,
        groupName: "Team Chat",
        pictureUrl: "https://profile.line-scdn.net/group",
      })
    );

    const thread = await adapter.fetchThread(
      `line:${BOT_USER_ID}:group:${groupId}`
    );

    const requests = await sendRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "GET",
      url: `https://api.line.me/v2/bot/group/${groupId}/summary`,
    });
    expect(requests[0]?.headers.get("authorization")).toBe(
      `Bearer ${CHANNEL_ACCESS_TOKEN}`
    );
    expect(thread).toMatchObject({
      channelName: "Team Chat",
      isDM: false,
      metadata: { groupName: "Team Chat" },
    });
  });

  describe("fetchChannelInfo", () => {
    it("describes a group from its summary and member count", async () => {
      const groupId = `C${"2".repeat(32)}`;
      const channelId = `line:${BOT_USER_ID}:group:${groupId}`;
      fetchMock.mockImplementation((input) =>
        Promise.resolve(
          String(input).endsWith("/members/count")
            ? jsonResponse({ count: 12 })
            : jsonResponse({
                groupId,
                groupName: "Team Chat",
                pictureUrl: "https://profile.line-scdn.net/group",
              })
        )
      );

      const info = await adapter.fetchChannelInfo(channelId);

      const requests = await sendRequests();
      expect(
        requests
          .map(({ method, url }) => ({ method, url }))
          .toSorted((a, b) => a.url.localeCompare(b.url))
      ).toStrictEqual([
        {
          method: "GET",
          url: `https://api.line.me/v2/bot/group/${groupId}/members/count`,
        },
        {
          method: "GET",
          url: `https://api.line.me/v2/bot/group/${groupId}/summary`,
        },
      ]);
      for (const request of requests) {
        expect(request.headers.get("authorization")).toBe(
          `Bearer ${CHANNEL_ACCESS_TOKEN}`
        );
      }
      expect(info).toStrictEqual({
        id: channelId,
        isDM: false,
        memberCount: 12,
        metadata: { groupName: "Team Chat" },
        name: "Team Chat",
      });
    });

    it("describes a room from its member count", async () => {
      const roomId = `R${"3".repeat(32)}`;
      const channelId = `line:${BOT_USER_ID}:room:${roomId}`;
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 5 }));

      const info = await adapter.fetchChannelInfo(channelId);

      const requests = await sendRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        url: `https://api.line.me/v2/bot/room/${roomId}/members/count`,
      });
      expect(requests[0]?.headers.get("authorization")).toBe(
        `Bearer ${CHANNEL_ACCESS_TOKEN}`
      );
      expect(info).toStrictEqual({
        id: channelId,
        isDM: false,
        memberCount: 5,
        metadata: { sourceType: "room" },
      });
    });
  });

  describe("reply", () => {
    const media = {
      originalContentUrl: "https://example.com/original.jpg",
      previewImageUrl: "https://example.com/preview.jpg",
    };

    it.each([
      ["text", "Got it", { text: "Got it", type: "text" }],
      [
        "textV2",
        {
          emojis: [
            { emojiId: "001", index: 7, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          text: "Got it $",
        },
        { text: "Got it {emoji0}", type: "textV2" },
      ],
      [
        "sticker",
        { sticker: { packageId: "446", stickerId: "1988" } },
        { packageId: "446", stickerId: "1988", type: "sticker" },
      ],
    ])(
      "sends the quote token on message type %s",
      async (_type, postable, sent) => {
        const message = await receiveQuotable();
        fetchMock.mockResolvedValueOnce(sentMessagesResponse("replied-1"));

        await adapter.reply(THREAD_ID, message.id, postable as never);

        await expect(repliedMessages()).resolves.toStrictEqual([
          expect.objectContaining({ ...sent, quoteToken: "qt-1" }),
        ]);
      }
    );

    it.each([
      ["flex", { card: { children: [], title: "Card", type: "card" } }],
      ["image", { image: media }],
      [
        "video",
        {
          video: { ...media, originalContentUrl: "https://example.com/v.mp4" },
        },
      ],
      [
        "audio",
        {
          audio: {
            duration: 12_000,
            originalContentUrl: "https://example.com/a.m4a",
          },
        },
      ],
      [
        "location",
        {
          location: {
            address: "Bangkok",
            latitude: 13.7,
            longitude: 100.5,
            title: "Office",
          },
        },
      ],
    ])("omits the quote token on message type %s", async (type, postable) => {
      const message = await receiveQuotable();
      fetchMock.mockResolvedValueOnce(sentMessagesResponse("replied-1"));

      await adapter.reply(THREAD_ID, message.id, postable as never);

      const [sent] = (await repliedMessages()) as Record<string, unknown>[];
      expect(sent).toMatchObject({ type });
      expect(sent).not.toHaveProperty("quoteToken");
    });

    it("quotes a message the bot pushed, with the quote token LINE returned", async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            sentMessages: [{ id: "bot-msg-1", quoteToken: "bot-qt-1" }],
          })
        )
        .mockResolvedValueOnce(sentMessagesResponse("pushed-2"));
      await adapter.postMessage(THREAD_ID, "Working...");

      await adapter.reply(THREAD_ID, "bot-msg-1", "Follow-up");

      const requests = await sendRequests();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({
        body: {
          messages: [
            { quoteToken: "bot-qt-1", text: "Follow-up", type: "text" },
          ],
          to: USER_ID,
        },
        url: "https://api.line.me/v2/bot/message/push",
      });
    });
  });

  describe("markAsRead", () => {
    beforeEach(async () => {
      await adapter.handleWebhook(
        signedWebhook({
          id: "msg-1",
          markAsReadToken: "read-1",
          text: "hi",
          type: "text",
        })
      );
    });

    it("posts the message's read token to LINE's mark-as-read endpoint", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({}));
      const message = await receivedMessage();

      await adapter.markAsRead(THREAD_ID, message.id, message);

      const requests = await sendRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        body: { markAsReadToken: "read-1" },
        method: "POST",
        url: "https://api.line.me/v2/bot/chat/markAsRead",
      });
      expect(requests[0]?.headers.get("authorization")).toBe(
        `Bearer ${CHANNEL_ACCESS_TOKEN}`
      );
    });

    it("keeps LINE's reason when it rejects the read token", async () => {
      const reason =
        "Invalid markAsReadToken. Tokens must be used by the bot that received them via Webhook.";
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: reason }, 400));
      const message = await receivedMessage();

      const rejection: unknown = await adapter
        .markAsRead(THREAD_ID, message.id, message)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ValidationError);
      expect(
        (rejection as ValidationError).message.endsWith(`: ${reason}`)
      ).toBeTruthy();
    });
  });

  describe("inbound media", () => {
    beforeEach(async () => {
      await adapter.handleWebhook(
        signedWebhook({
          contentProvider: { type: "line" },
          id: "img1",
          type: "image",
        })
      );
    });

    it("downloads an image's bytes from the data API", async () => {
      const bytes = Buffer.from([255, 216, 255, 224, 0, 16]);
      fetchMock.mockResolvedValueOnce(
        new Response(bytes, {
          headers: { "content-type": "image/jpeg" },
          status: 200,
        })
      );
      const message = await receivedMessage();

      const data = await message.attachments[0]?.fetchData?.();

      const requests = await sendRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        url: "https://api-data.line.me/v2/bot/message/img1/content",
      });
      expect(data).toStrictEqual(bytes);
    });

    it("names the media LINE cannot find", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ message: "Not found" }, 404)
      );
      const message = await receivedMessage();

      const rejection: unknown = await message.attachments[0]
        ?.fetchData?.()
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ResourceNotFoundError);
      expect(rejection).toMatchObject({
        resourceId: "img1",
        resourceType: "image content",
      });
    });

    it("reports CONTENT_NOT_READY while LINE still prepares the file", async () => {
      fetchMock.mockResolvedValueOnce(new Response("", { status: 202 }));
      const message = await receivedMessage();

      const rejection: unknown = await message.attachments[0]
        ?.fetchData?.()
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AdapterError);
      expect((rejection as AdapterError).code).toBe("CONTENT_NOT_READY");
    });

    it("cancels a still-preparing response so fetch can reuse the connection", async () => {
      const body = trackedBody(["preparing"]);
      fetchMock.mockResolvedValueOnce(
        new Response(body.stream, { status: 202 })
      );
      const message = await receivedMessage();

      const rejection: unknown = await message.attachments[0]
        ?.fetchData?.()
        .catch((error: unknown) => error);

      expect((rejection as AdapterError).code).toBe("CONTENT_NOT_READY");
      expect(body.cancelled()).toBeTruthy();
      expect(body.pulls()).toBe(0);
    });

    it("rejects content LINE declares above 200 MB without reading it", async () => {
      const body = trackedBody(["small"]);
      fetchMock.mockResolvedValueOnce(
        new Response(body.stream, {
          headers: { "content-length": String(200 * 1024 * 1024 + 1) },
          status: 200,
        })
      );
      const message = await receivedMessage();

      const rejection: unknown = await message.attachments[0]
        ?.fetchData?.()
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AdapterError);
      expect((rejection as AdapterError).code).toBe("CONTENT_TOO_LARGE");
      expect(body.cancelled()).toBeTruthy();
      expect(body.pulls()).toBe(0);
    });

    describe("with a small maxMediaBytes", () => {
      beforeEach(async () => {
        await startAdapter({ maxMediaBytes: 10 });
        await adapter.handleWebhook(
          signedWebhook({
            contentProvider: { type: "line" },
            id: "img1",
            type: "image",
          })
        );
      });

      it("stops reading and cancels a body that grows past the limit", async () => {
        const chunks = Array.from({ length: 100 }, () => "01234");
        const body = trackedBody(chunks);
        fetchMock.mockResolvedValueOnce(
          new Response(body.stream, { status: 200 })
        );
        const message = await receivedMessage();

        const rejection: unknown = await message.attachments[0]
          ?.fetchData?.()
          .catch((error: unknown) => error);

        expect(rejection).toBeInstanceOf(AdapterError);
        expect((rejection as AdapterError).code).toBe("CONTENT_TOO_LARGE");
        expect(body.cancelled()).toBeTruthy();
        expect(body.pulls()).toBeLessThan(chunks.length);
      });

      it("rejects a declared size over the limit before reading", async () => {
        const body = trackedBody(["01234567890"]);
        fetchMock.mockResolvedValueOnce(
          new Response(body.stream, {
            headers: { "content-length": "11" },
            status: 200,
          })
        );
        const message = await receivedMessage();

        const rejection: unknown = await message.attachments[0]
          ?.fetchData?.()
          .catch((error: unknown) => error);

        expect((rejection as AdapterError).code).toBe("CONTENT_TOO_LARGE");
        expect(body.pulls()).toBe(0);
      });

      it("returns a body exactly at the limit", async () => {
        fetchMock.mockResolvedValueOnce(
          new Response("0123456789", { status: 200 })
        );
        const message = await receivedMessage();

        const data = await message.attachments[0]?.fetchData?.();

        expect(data?.toString()).toBe("0123456789");
      });
    });
  });
});
