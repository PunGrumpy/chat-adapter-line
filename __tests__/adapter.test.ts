/* eslint-disable max-classes-per-file */
import crypto from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import { LineBotClient } from "@line/bot-sdk";
import type { HTTPFetchError, messagingApi } from "@line/bot-sdk";
import { deriveChannelId, NotImplementedError, parseMarkdown } from "chat";
import type {
  Attachment,
  ChatInstance,
  ConsoleLogger,
  Logger,
  Message,
  WebhookOptions,
} from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { Mock } from "vite-plus/test";

import { LineAdapter, LineFormatConverter } from "../src/adapter.js";
import { LineMessage } from "../src/message.js";
import type {
  LineEventSource,
  LineLifecycleHandler,
  LineMessageEvent,
  LinePostbackEvent,
} from "../src/types.js";

type StoredAttachment = Attachment & {
  fetchMetadata?: Record<string, string>;
};

const mocks = vi.hoisted(() => {
  class HTTPFetchError extends Error {
    status: number;
    statusText: string;
    body: string;
    headers: Headers;

    constructor(
      message: string,
      options: {
        body: string;
        headers?: Headers;
        status: number;
        statusText?: string;
      }
    ) {
      super(message);
      this.name = "HTTPFetchError";
      this.status = options.status;
      this.statusText = options.statusText ?? "";
      this.body = options.body;
      this.headers = options.headers ?? new Headers();
    }
  }

  return {
    HTTPFetchError,
    broadcastWithHttpInfo: vi.fn<LineBotClient["broadcastWithHttpInfo"]>(),
    getBotInfo: vi.fn<LineBotClient["getBotInfo"]>(),
    getGroupMemberCount: vi.fn<LineBotClient["getGroupMemberCount"]>(),
    getGroupSummary: vi.fn<LineBotClient["getGroupSummary"]>(),
    getProfile: vi.fn<LineBotClient["getProfile"]>(),
    getRoomMemberCount: vi.fn<LineBotClient["getRoomMemberCount"]>(),
    markMessagesAsReadByToken:
      vi.fn<LineBotClient["markMessagesAsReadByToken"]>(),
    multicastWithHttpInfo: vi.fn<LineBotClient["multicastWithHttpInfo"]>(),
    pushMessage: vi.fn<LineBotClient["pushMessage"]>(),
    replyMessage: vi.fn<LineBotClient["replyMessage"]>(),
    showLoadingAnimation: vi.fn<LineBotClient["showLoadingAnimation"]>(),
  };
});

vi.mock(import("@line/bot-sdk"), () => {
  class MockLineBotClient {
    broadcastWithHttpInfo = mocks.broadcastWithHttpInfo;
    getBotInfo = mocks.getBotInfo;
    getGroupMemberCount = mocks.getGroupMemberCount;
    getGroupSummary = mocks.getGroupSummary;
    getProfile = mocks.getProfile;
    getRoomMemberCount = mocks.getRoomMemberCount;
    markMessagesAsReadByToken = mocks.markMessagesAsReadByToken;
    multicastWithHttpInfo = mocks.multicastWithHttpInfo;
    pushMessage = mocks.pushMessage;
    replyMessage = mocks.replyMessage;
    showLoadingAnimation = mocks.showLoadingAnimation;

    static fromChannelAccessToken = vi.fn<() => MockLineBotClient>(
      () => new MockLineBotClient()
    );
  }

  return {
    HTTPFetchError: mocks.HTTPFetchError as unknown as typeof HTTPFetchError,
    LineBotClient: MockLineBotClient as unknown as typeof LineBotClient,
  };
});

vi.mock(import("chat"), async (importOriginal) => {
  const actual = await importOriginal();

  const MockConsoleLogger = class ConsoleLogger {
    debug = vi.fn<Logger["debug"]>();
    error = vi.fn<Logger["error"]>();
    info = vi.fn<Logger["info"]>();
    warn = vi.fn<Logger["warn"]>();
  };

  const MockMessage = class Message {
    text: string;
    threadId: string;
    id: string;
    attachments: unknown[];
    formatted: unknown;
    raw: unknown;
    metadata: unknown;
    author: unknown;
    isMention?: boolean;

    constructor(data: Record<string, unknown>) {
      this.text = data.text as string;
      this.threadId = data.threadId as string;
      this.id = data.id as string;
      this.attachments = data.attachments as unknown[];
      this.formatted = data.formatted;
      this.raw = data.raw;
      this.metadata = data.metadata;
      this.author = data.author;
      this.isMention = data.isMention as boolean | undefined;
    }
  };

  return {
    ...actual,
    ConsoleLogger: MockConsoleLogger as unknown as typeof ConsoleLogger,
    Message: MockMessage as unknown as typeof Message,
  };
});

const validConfig = {
  channelAccessToken: "test-token",
  channelSecret: "test-secret",
};

const generateSignature = (body: string, channelSecret: string): string =>
  crypto.createHmac("SHA256", channelSecret).update(body).digest("base64");

const makeEvent = (
  overrides: Partial<LineMessageEvent> = {}
): LineMessageEvent => ({
  deliveryContext: { isRedelivery: false },
  message: { id: "msg-1", quoteToken: "qt-1", text: "hello", type: "text" },
  mode: "active",
  replyToken: "reply-1",
  source: { type: "user", userId: "u-123" },
  timestamp: Date.now(),
  type: "message",
  webhookEventId: "evt-1",
  ...overrides,
});

const makePostbackEvent = (
  overrides: Partial<LinePostbackEvent> = {}
): LinePostbackEvent => ({
  deliveryContext: { isRedelivery: false },
  mode: "active",
  postback: { data: "id=btn-1&v=order-42" },
  replyToken: "reply-1",
  source: { type: "user", userId: "u-123" },
  timestamp: Date.now(),
  type: "postback",
  webhookEventId: "evt-pb-1",
  ...overrides,
});

const makeLifecycleEvent = (
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  deliveryContext: { isRedelivery: false },
  mode: "active",
  source: { type: "user", userId: "u-123" },
  timestamp: 1_700_000_000_000,
  type: "follow",
  webhookEventId: "evt-lc-1",
  ...overrides,
});

const makeRequest = (body: string, signature?: string | null): Request =>
  new Request("https://example.com/webhook", {
    body,
    headers: signature ? { "x-line-signature": signature } : {},
    method: "POST",
  });

const signedRequest = (payload: unknown): Request => {
  const body = JSON.stringify(payload);
  return makeRequest(body, generateSignature(body, validConfig.channelSecret));
};

const helloWorldChunks = async function* helloWorldChunks() {
  yield "Hello ";
  yield "world";
};

const failingChunks = async function* failingChunks(
  error: Error,
  ...texts: string[]
): AsyncGenerator<string> {
  for (const text of texts) {
    yield text;
  }
  throw error;
};

const emptyChunks = async function* emptyChunks() {
  yield "";
};

const markdownTextChunk = async function* markdownTextChunk() {
  yield { text: "Hello", type: "markdown_text" as const };
};

const createRepeatedChunks = async function* createRepeatedChunks(
  text: string,
  count: number
): AsyncGenerator<string> {
  for (let i = 0; i < count; i += 1) {
    yield text;
  }
};

const gatedChunks = async function* gatedChunks(
  gate: EventTarget
): AsyncGenerator<string> {
  yield "Hello";
  await once(gate, "release");
  yield " world";
};

/** Waits on an event nobody dispatches: a chunk that never arrives. */
const stallForever = async (): Promise<never> => {
  await once(new EventTarget(), "chunk");
  throw new Error("A stalled stream never yields another chunk");
};

/**
 * A source that hands out `texts`, then stalls on a chunk that never comes,
 * the way a hung model stream does.
 */
const createStalledChunks = (...texts: string[]) => {
  const pending = [...texts];
  const next = vi.fn<() => Promise<IteratorResult<string>>>(() => {
    const text = pending.shift();
    if (text === undefined) {
      return stallForever();
    }
    return Promise.resolve({ done: false, value: text });
  });
  const close = vi.fn<() => Promise<IteratorResult<string>>>(() =>
    Promise.resolve({ done: true, value: undefined })
  );
  const stream: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({ next, return: close }),
  };
  return { close, next, stream };
};

const createSingleChunk = async function* createSingleChunk(
  text: string
): AsyncGenerator<string> {
  yield text;
};

const createChunks = async function* createChunks(
  ...texts: string[]
): AsyncGenerator<string> {
  for (const text of texts) {
    yield text;
  }
};

const createNonTextChunk = async function* createNonTextChunk<T>(
  chunk: T
): AsyncGenerator<T> {
  yield chunk;
};

const makeReplyTokenError = (): Error =>
  new mocks.HTTPFetchError("400 - Bad Request", {
    body: JSON.stringify({ message: "Invalid reply token" }),
    status: 400,
  });

const makeRateLimitError = (
  retryAfter?: number | string,
  reason?: string
): Error => {
  const headers = new Headers(
    retryAfter === undefined ? undefined : { "retry-after": String(retryAfter) }
  );
  return new mocks.HTTPFetchError("429 - Too Many Requests", {
    body: reason === undefined ? "" : JSON.stringify({ message: reason }),
    headers,
    status: 429,
  });
};

const makeLineError = (status: number, body?: Record<string, unknown>): Error =>
  new mocks.HTTPFetchError(`${status} - LINE error`, {
    body: body === undefined ? "" : JSON.stringify(body),
    status,
  });

const acceptedResponse = (requestId?: string) => ({
  body: {},
  httpResponse: new Response(null, {
    headers: requestId ? { "x-line-request-id": requestId } : {},
    status: 200,
  }),
});

const seedReplyToken = async (
  adapter: LineAdapter,
  overrides: Partial<LineMessageEvent> = {}
): Promise<void> => {
  await adapter.handleWebhook(
    signedRequest({ destination: "ch-123", events: [makeEvent(overrides)] })
  );
};

const limitedAdapter = async (maxMediaBytes?: number): Promise<LineAdapter> => {
  const limited = new LineAdapter({ ...validConfig, maxMediaBytes });
  await limited.initialize({
    getLogger: vi.fn<() => Partial<Logger>>(() => ({
      debug: vi.fn<Logger["debug"]>(),
      error: vi.fn<Logger["error"]>(),
      info: vi.fn<Logger["info"]>(),
      warn: vi.fn<Logger["warn"]>(),
    })),
  } as never);
  return limited;
};

const fetchImage = (limited: LineAdapter): Promise<unknown> => {
  const event = makeEvent({
    message: { id: "img-big", type: "image" },
  } as never);
  const [attachment] = limited.parseMessage(event).attachments;
  return attachment.fetchData?.() ?? Promise.resolve();
};

const twoEventWebhook = (): Request =>
  signedRequest({
    destination: "ch-123",
    events: [
      makeEvent({ replyToken: "reply-1", webhookEventId: "evt-1" }),
      makeEvent({ replyToken: "reply-2", webhookEventId: "evt-2" }),
    ],
  });

const repliedMessages = (): unknown[] => {
  const [[{ messages }]] = mocks.replyMessage.mock.calls;
  return messages;
};

const newerUserThreads = (count: number): string[] =>
  Array.from(
    { length: count },
    (_, index) => `line:bot-123:user:u-${index + 1}`
  );

// Awaits each visit before starting the next, so the adapter sees the
// threads in order.
const inOrder = async (
  threadIds: string[],
  visit: (threadId: string) => Promise<unknown>
): Promise<void> => {
  const [threadId, ...rest] = threadIds;
  if (threadId === undefined) {
    return;
  }
  await visit(threadId);
  await inOrder(rest, visit);
};

describe(LineFormatConverter, () => {
  it("reads LINE text literally instead of as Markdown", () => {
    const converter = new LineFormatConverter();

    expect(converter.toAst("__init__.py and *b*")).toStrictEqual({
      children: [
        {
          children: [{ type: "text", value: "__init__.py and *b*" }],
          type: "paragraph",
        },
      ],
      type: "root",
    });
  });

  it("renders an AST as plain text", () => {
    const converter = new LineFormatConverter();

    expect(converter.fromAst(parseMarkdown("hello **world**"))).toBe(
      "hello world"
    );
  });

  it("renders a markdown postable and passes a string through", () => {
    const converter = new LineFormatConverter();

    expect(converter.renderPostable({ markdown: "hello **world**" })).toBe(
      "hello world"
    );
    expect(converter.renderPostable("hello **world**")).toBe("hello **world**");
  });
});

const streamResponse = (
  chunks: (Uint8Array | string)[],
  init?: ResponseInit
): { cancelled: () => boolean; response: Response } => {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(
        typeof chunk === "string" ? encoder.encode(chunk) : chunk
      );
    },
  });
  return {
    cancelled: () => cancelled,
    response: new Response(stream, init ?? { status: 200 }),
  };
};

describe(LineAdapter, () => {
  let adapter: LineAdapter;
  let fetchMock: Mock<typeof fetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    mocks.getBotInfo.mockResolvedValue({
      basicId: "@linebot",
      chatMode: "bot",
      displayName: "Bot",
      markAsReadMode: "manual",
      userId: "bot-123",
    });
    adapter = new LineAdapter(validConfig);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const deliverEvent = async (
    ...events: Record<string, unknown>[]
  ): Promise<Response> =>
    await adapter.handleWebhook(
      signedRequest({ destination: "ch-123", events })
    );

  const deliverWith = async (
    options: { waitUntil: (task: Promise<unknown>) => void },
    ...events: Record<string, unknown>[]
  ): Promise<Response> =>
    await adapter.handleWebhook(
      signedRequest({ destination: "ch-123", events }),
      options
    );

  const withReadToken = (markAsReadToken?: string): LineMessage =>
    adapter.parseMessage(
      makeEvent({
        message: {
          id: "msg-1",
          markAsReadToken,
          text: "hello",
          type: "text",
        },
      })
    );

  const initialize = (): Promise<void> =>
    adapter.initialize({
      getLogger: vi.fn<() => Partial<Logger>>(() => ({
        debug: vi.fn<Logger["debug"]>(),
        error: vi.fn<Logger["error"]>(),
        info: vi.fn<Logger["info"]>(),
        warn: vi.fn<Logger["warn"]>(),
      })),
    } as never);

  describe("constructor", () => {
    it("sets name to line", () => {
      expect(adapter.name).toBe("line");
    });

    it("uses default userName", () => {
      expect(adapter.userName).toBe("line-bot");
    });

    it("uses custom userName", () => {
      const customAdapter = new LineAdapter({
        ...validConfig,
        userName: "my-bot",
      });
      expect(customAdapter.userName).toBe("my-bot");
    });

    it.each([
      ["an empty channel secret", { ...validConfig, channelSecret: "" }],
      ["a blank channel secret", { ...validConfig, channelSecret: "   " }],
      ["an empty access token", { ...validConfig, channelAccessToken: "" }],
      ["a blank access token", { ...validConfig, channelAccessToken: " \n" }],
    ])("refuses %s at construction", (_label, config) => {
      expect(() => new LineAdapter(config)).toThrow(ValidationError);
    });
  });

  describe("padded credentials", () => {
    it("accepts a webhook signed with the channel secret without its surrounding whitespace", async () => {
      const paddedAdapter = new LineAdapter({
        channelAccessToken: " test-token\n",
        channelSecret: "test-secret\n",
      });
      const body = JSON.stringify({ destination: "ch-123", events: [] });

      const response = await paddedAdapter.handleWebhook(
        makeRequest(body, generateSignature(body, "test-secret"))
      );

      expect(response.status).toBe(200);
    });

    it("sends the access token to LINE without its surrounding whitespace", () => {
      const fromChannelAccessToken = vi.mocked(
        LineBotClient.fromChannelAccessToken
      );
      fromChannelAccessToken.mockClear();

      const paddedAdapter = new LineAdapter({
        channelAccessToken: " test-token\n",
        channelSecret: "test-secret",
      });

      expect(paddedAdapter.name).toBe("line");
      expect(fromChannelAccessToken).toHaveBeenCalledWith({
        channelAccessToken: "test-token",
      });
    });
  });

  describe("initialize", () => {
    it("fetches bot info and sets channelId", async () => {
      const mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      };

      await adapter.initialize(mockChat as never);

      expect(mocks.getBotInfo).toHaveBeenCalledOnce();
      expect(
        adapter.encodeThreadId({
          channelId: "",
          sourceId: "u-1",
          sourceType: "user",
        })
      ).toBe("line:bot-123:user:u-1");
    });

    it("leaves the channel ID unset when bot info fails", async () => {
      mocks.getBotInfo.mockRejectedValue(new Error("API error"));
      const mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      };

      await adapter.initialize(mockChat as never);

      expect(() =>
        adapter.encodeThreadId({
          channelId: "",
          sourceId: "u-1",
          sourceType: "user",
        })
      ).toThrow(ValidationError);
    });

    it("does not throw when bot info is rate limited", async () => {
      mocks.getBotInfo.mockRejectedValue(makeRateLimitError(10));
      const mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      };

      await expect(
        adapter.initialize(mockChat as never)
      ).resolves.toBeUndefined();
    });

    it("takes the channel ID from the first webhook when bot info fails", async () => {
      mocks.getBotInfo.mockRejectedValue(new Error("API error"));
      const mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      };
      await adapter.initialize(mockChat as never);

      await adapter.handleWebhook(
        signedRequest({ destination: "Ubot-dest", events: [makeEvent()] })
      );

      const [[, threadId, factory]] = mockChat.processMessage.mock.calls;
      expect(threadId).toBe("line:Ubot-dest:user:u-123");
      await expect(
        (factory as () => Promise<Message>)()
      ).resolves.toMatchObject({
        threadId: "line:Ubot-dest:user:u-123",
      });
      expect(
        adapter.encodeThreadId({
          channelId: "",
          sourceId: "u-9",
          sourceType: "user",
        })
      ).toBe("line:Ubot-dest:user:u-9");
    });
  });

  describe("disconnect", () => {
    it("resolves successfully", async () => {
      await expect(adapter.disconnect()).resolves.toBeUndefined();
    });
  });

  describe("encodeThreadId", () => {
    it("throws when adapter not initialized", () => {
      expect(() =>
        adapter.encodeThreadId({
          channelId: "ch-1",
          sourceId: "u-1",
          sourceType: "user",
        })
      ).toThrow(ValidationError);
    });

    it("encodes thread ID after initialization", async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);

      const encoded = adapter.encodeThreadId({
        channelId: "ch-1",
        sourceId: "u-1",
        sourceType: "user",
      });

      expect(encoded).toBe("line:bot-123:user:u-1");
    });
  });

  describe("channelIdFromThreadId", () => {
    it.each([
      "line:bot-123:user:u-1",
      "line:bot-123:group:g-1",
      "line:bot-123:room:r-1",
    ])("makes the conversation %s its own channel", (threadId) => {
      expect(adapter.channelIdFromThreadId(threadId)).toBe(threadId);
    });

    it("gives two conversations of one bot different channels", () => {
      expect(adapter.channelIdFromThreadId("line:bot-123:user:u-1")).not.toBe(
        adapter.channelIdFromThreadId("line:bot-123:user:u-2")
      );
    });

    it("throws on a malformed thread ID", () => {
      expect(() => adapter.channelIdFromThreadId("slack:C1:T1")).toThrow(
        /Invalid LINE thread ID/u
      );
    });

    it("does not recurse when the SDK derives the channel ID", () => {
      expect(deriveChannelId(adapter, "line:bot-123:user:u-1")).toBe(
        "line:bot-123:user:u-1"
      );
    });

    it("names a channel that postMessage can send to", async () => {
      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });

      await adapter.postMessage(
        adapter.channelIdFromThreadId("line:bot-123:group:g-1"),
        "Hello group"
      );

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "Hello group", type: "text" }],
        to: "g-1",
      });
    });
  });

  describe("isDM", () => {
    it.each([
      ["line:bot-123:user:u-1", true],
      ["line:bot-123:group:g-1", false],
      ["line:bot-123:room:r-1", false],
      ["not-a-thread-id", false],
    ])("isDM(%s) is %s", (threadId, expected) => {
      expect(adapter.isDM(threadId)).toBe(expected);
    });
  });

  describe("decodeThreadId", () => {
    it("decodes a valid thread ID", () => {
      const result = adapter.decodeThreadId("line:ch-123:user:u-abc");
      expect(result).toStrictEqual({
        channelId: "ch-123",
        sourceId: "u-abc",
        sourceType: "user",
      });
    });

    it("throws on invalid thread ID", () => {
      expect(() => adapter.decodeThreadId("invalid")).toThrow(
        "Invalid LINE thread ID: invalid"
      );
    });
  });

  describe("handleWebhook", () => {
    let mockChat: {
      processMessage: Mock<ChatInstance["processMessage"]>;
      processAction: Mock<ChatInstance["processAction"]>;
      getLogger: Mock;
    };

    beforeEach(async () => {
      mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      };

      await adapter.initialize(mockChat as never);
    });

    it("returns 401 for invalid signature", async () => {
      const body = JSON.stringify({
        destination: "ch-123",
        events: [],
      });
      const wrongSig = generateSignature(body, "wrong-secret");
      const request = makeRequest(body, wrongSig);

      const response = await adapter.handleWebhook(request);

      expect(response.status).toBe(401);
    });

    it("warns once about the channel secret and keeps the secret, signature, and body out of the log", async () => {
      const logger = {
        child: vi.fn<Logger["child"]>(),
        debug: vi.fn<Logger["debug"]>(),
        error: vi.fn<Logger["error"]>(),
        info: vi.fn<Logger["info"]>(),
        warn: vi.fn<Logger["warn"]>(),
      };
      const loggedAdapter = new LineAdapter({ ...validConfig, logger });
      const body = JSON.stringify({ destination: "ch-123", events: [] });
      const wrongSig = generateSignature(body, "wrong-secret");

      const response = await loggedAdapter.handleWebhook(
        makeRequest(body, wrongSig)
      );

      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe("Invalid signature");
      expect(logger.warn).toHaveBeenCalledOnce();
      const logged = JSON.stringify(logger.warn.mock.calls);
      expect(logged).toContain("channelSecret");
      expect(
        [validConfig.channelSecret, wrongSig, "ch-123"].filter((leak) =>
          logged.includes(leak)
        )
      ).toStrictEqual([]);
    });

    it.each([
      ["a short signature", "abc"],
      ["a long signature", "a".repeat(100)],
      ["a signature of multibyte characters", "ü".repeat(44)],
    ])("returns 401 for %s instead of throwing", async (_label, signature) => {
      const body = JSON.stringify({ destination: "ch-123", events: [] });

      const response = await adapter.handleWebhook(
        makeRequest(body, signature)
      );

      expect(response.status).toBe(401);
    });

    it("returns 401 when the signature header is missing", async () => {
      const body = JSON.stringify({ destination: "ch-123", events: [] });

      const response = await adapter.handleWebhook(makeRequest(body, null));

      expect(response.status).toBe(401);
    });

    it("returns 400 for invalid JSON with valid signature", async () => {
      const body = "not-json";
      const sig = generateSignature(body, validConfig.channelSecret);
      const request = makeRequest(body, sig);

      const response = await adapter.handleWebhook(request);

      expect(response.status).toBe(400);
    });

    it("returns 200 for empty events", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [] })
      );

      expect(response.status).toBe(200);
    });

    it("processes valid message events", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [makeEvent()] })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).toHaveBeenCalledOnce();

      const [chatAdapter, threadId, factory] = mockChat.processMessage.mock
        .calls[0] as [unknown, string, () => Promise<LineMessage>];
      expect(chatAdapter).toBe(adapter);
      expect(threadId).toBe("line:bot-123:user:u-123");
      await expect(factory()).resolves.toMatchObject({
        text: "hello",
        threadId: "line:bot-123:user:u-123",
      });
    });

    it("passes the webhook options to processMessage", async () => {
      const options = {
        waitUntil: vi.fn<NonNullable<WebhookOptions["waitUntil"]>>(),
      };

      await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [makeEvent()] }),
        options
      );

      expect(mockChat.processMessage.mock.calls[0][3]).toBe(options);
    });

    it("passes the webhook options to processAction", async () => {
      const options = {
        waitUntil: vi.fn<NonNullable<WebhookOptions["waitUntil"]>>(),
      };

      await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [makePostbackEvent()] }),
        options
      );

      expect(mockChat.processAction.mock.calls[0][1]).toBe(options);
    });

    it("dispatches postback events as actions", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [makePostbackEvent()] })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processAction).toHaveBeenCalledOnce();
      expect(mockChat.processMessage).not.toHaveBeenCalled();

      const [[actionEvent]] = mockChat.processAction.mock.calls;
      expect(actionEvent).toMatchObject({
        actionId: "btn-1",
        messageId: "evt-pb-1",
        threadId: "line:bot-123:user:u-123",
        user: { userId: "u-123" },
        value: "order-42",
      });
      expect(actionEvent.adapter).toBe(adapter);
    });

    it.each(["garbage", "action=buy&itemid=123"])(
      "dispatches postback data %s without the adapter's encoding as the action ID",
      async (data) => {
        const response = await adapter.handleWebhook(
          signedRequest({
            destination: "ch-123",
            events: [makePostbackEvent({ postback: { data } })],
          })
        );

        expect(response.status).toBe(200);
        expect(mockChat.processMessage).not.toHaveBeenCalled();
        const [[actionEvent]] = mockChat.processAction.mock.calls;
        expect(actionEvent.actionId).toBe(data);
        expect(actionEvent.value).toBeUndefined();
      }
    );

    it.each([
      ["date", { date: "2026-10-18" }, "2026-10-18"],
      ["time", { time: "09:30" }, "09:30"],
      ["datetime", { datetime: "2026-10-18T09:30" }, "2026-10-18T09:30"],
    ])(
      "delivers a %s picker's choice as the value",
      async (_label, params, expected) => {
        await adapter.handleWebhook(
          signedRequest({
            destination: "ch-123",
            events: [
              makePostbackEvent({ postback: { data: "id=pick", params } }),
            ],
          })
        );

        const [[actionEvent]] = mockChat.processAction.mock.calls;
        expect(actionEvent.actionId).toBe("pick");
        expect(actionEvent.value).toBe(expected);
      }
    );

    it("prefers a picker's choice over an encoded value", async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [
            makePostbackEvent({
              postback: {
                data: "id=pick&v=default",
                params: { datetime: "2026-10-18T09:30" },
              },
            }),
          ],
        })
      );

      const [[actionEvent]] = mockChat.processAction.mock.calls;
      expect(actionEvent.value).toBe("2026-10-18T09:30");
    });

    it("delivers a picker's choice with unencoded data", async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [
            makePostbackEvent({
              postback: { data: "pick-time", params: { time: "21:00" } },
            }),
          ],
        })
      );

      const [[actionEvent]] = mockChat.processAction.mock.calls;
      expect(actionEvent).toMatchObject({
        actionId: "pick-time",
        value: "21:00",
      });
    });

    it("passes a rich menu switch's result through on the raw event", async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [
            makePostbackEvent({
              postback: {
                data: "richmenu-changed-to-b",
                params: {
                  newRichMenuAliasId: "richmenu-alias-b",
                  status: "SUCCESS",
                },
              },
            }),
          ],
        })
      );

      const [[actionEvent]] = mockChat.processAction.mock.calls;
      expect(actionEvent.actionId).toBe("richmenu-changed-to-b");
      const { raw } = actionEvent as { raw: LinePostbackEvent };
      expect(raw.postback.params?.status).toBe("SUCCESS");
    });

    it("dispatches postback without value as action without value", async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makePostbackEvent({ postback: { data: "id=btn-2" } })],
        })
      );

      const [[actionEvent]] = mockChat.processAction.mock.calls;
      expect(actionEvent.actionId).toBe("btn-2");
      expect(actionEvent.value).toBeUndefined();
    });

    it.each([
      [
        "an unsend event",
        {
          deliveryContext: { isRedelivery: false },
          mode: "active",
          source: { type: "user", userId: "u-123" },
          timestamp: Date.now(),
          type: "unsend",
          unsend: { messageId: "msg-1" },
          webhookEventId: "evt-unsend-1",
        },
      ],
      [
        "a beacon event",
        {
          beacon: { hwid: "d41d8cd98f", type: "enter" },
          deliveryContext: { isRedelivery: false },
          mode: "active",
          replyToken: "reply-beacon",
          source: { type: "user", userId: "u-123" },
          timestamp: Date.now(),
          type: "beacon",
          webhookEventId: "evt-beacon-1",
        },
      ],
      ["a null event", null],
      [
        "a message event with no message object",
        makeEvent({ message: null as never }),
      ],
      [
        "a postback event with no string data",
        makePostbackEvent({ postback: { data: 123 as never } }),
      ],
      [
        "an event with an unknown source type",
        makeEvent({ source: { type: "channel" as never, userId: "u-123" } }),
      ],
      ["an event with an empty reply token", makeEvent({ replyToken: "" })],
    ])("skips %s it does not handle", async (_label, event) => {
      const response = await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [event] })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
      expect(mockChat.processAction).not.toHaveBeenCalled();
    });

    it("skips standby mode events", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makeEvent({ mode: "standby" })],
        })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
    });

    it("skips redelivery events", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makeEvent({ deliveryContext: { isRedelivery: true } })],
        })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
    });

    it("answers 200 and dispatches nothing when the payload has no events", async () => {
      const response = await adapter.handleWebhook(
        signedRequest({ destination: "ch-123" })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
      expect(mockChat.processAction).not.toHaveBeenCalled();
    });

    it.each<[string, LineEventSource]>([
      ["a user event with no user ID", { type: "user" }],
      ["a group event with no group ID", { type: "group", userId: "u-123" }],
    ])("skips %s", async (_label, source) => {
      const response = await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makeEvent({ source })],
        })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
    });

    it("skips message and postback events once the adapter is disconnected", async () => {
      await adapter.disconnect();

      const response = await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makeEvent(), makePostbackEvent()],
        })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
      expect(mockChat.processAction).not.toHaveBeenCalled();

      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });
      await adapter.postMessage("line:bot-123:user:u-123", "hi");

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("dispatches the next event and answers 200 when dispatching one throws", async () => {
      mockChat.processMessage.mockImplementationOnce(() => {
        throw new Error("dispatch failed");
      });

      const response = await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [
            makeEvent({ webhookEventId: "evt-1" }),
            makeEvent({
              replyToken: "reply-2",
              source: { type: "user", userId: "u-456" },
              webhookEventId: "evt-2",
            }),
          ],
        })
      );

      expect(response.status).toBe(200);
      expect(mockChat.processMessage).toHaveBeenCalledTimes(2);
      expect(mockChat.processMessage.mock.calls[1][1]).toBe(
        "line:bot-123:user:u-456"
      );
      expect(
        mockChat.getLogger.mock.results[0].value.error
      ).toHaveBeenCalledOnce();
    });

    it('names a group sender who shares no profile "unknown"', async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makeEvent({ source: { groupId: "g-1", type: "group" } })],
        })
      );

      const factory = mockChat.processMessage.mock
        .calls[0][2] as () => Promise<LineMessage>;
      await expect(factory()).resolves.toMatchObject({
        author: { userId: "unknown", userName: "unknown" },
        threadId: "line:bot-123:group:g-1",
      });
    });

    it('names a group postback sender who shares no profile "unknown"', async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [
            makePostbackEvent({ source: { groupId: "g-1", type: "group" } }),
          ],
        })
      );

      expect(mockChat.processAction.mock.calls[0][0]).toMatchObject({
        threadId: "line:bot-123:group:g-1",
        user: { userId: "unknown", userName: "unknown" },
      });
    });

    it("uses destination as channelId when bot info not fetched", async () => {
      mocks.getBotInfo.mockRejectedValueOnce(new Error("API error"));
      const adapter2 = new LineAdapter(validConfig);
      const mockChat2 = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      };

      await adapter2.initialize(mockChat2 as never);

      const response = await adapter2.handleWebhook(
        signedRequest({ destination: "ch-dest", events: [makeEvent()] })
      );

      expect(response.status).toBe(200);
      expect(mockChat2.processMessage).toHaveBeenCalledOnce();
      const [, threadId] = (mockChat2.processMessage as Mock).mock.calls[0] as [
        unknown,
        string,
      ];
      expect(threadId).toContain("ch-dest");
    });
  });

  describe("onLifecycleEvent", () => {
    let mockChat: {
      processMessage: Mock<ChatInstance["processMessage"]>;
      processAction: Mock<ChatInstance["processAction"]>;
      processMemberJoinedChannel: Mock;
      getLogger: Mock;
    };

    beforeEach(async () => {
      mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMemberJoinedChannel:
          vi.fn<ChatInstance["processMemberJoinedChannel"]>(),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      };

      await adapter.initialize(mockChat as never);
    });

    it.each([
      ["follow", { replyToken: "rt-1", type: "follow" }],
      ["unfollow", { type: "unfollow" }],
      ["join", { replyToken: "rt-1", type: "join" }],
      ["leave", { type: "leave" }],
      [
        "memberJoined",
        {
          joined: { members: [{ type: "user", userId: "u-9" }] },
          replyToken: "rt-1",
          type: "memberJoined",
        },
      ],
      [
        "memberLeft",
        {
          left: { members: [{ type: "user", userId: "u-9" }] },
          type: "memberLeft",
        },
      ],
    ])("delivers a %s event", async (type, overrides) => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      const response = await deliverEvent(makeLifecycleEvent(overrides));

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0]).toMatchObject({
        sourceId: "u-123",
        threadId: "line:bot-123:user:u-123",
        type,
        webhookEventId: "evt-lc-1",
      });
    });

    it.each([
      ["user", { type: "user", userId: "u-123" }, "line:bot-123:user:u-123"],
      ["group", { groupId: "g-1", type: "group" }, "line:bot-123:group:g-1"],
      ["room", { roomId: "r-1", type: "room" }, "line:bot-123:room:r-1"],
    ])("resolves a %s source to its thread", async (_l, source, threadId) => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      await deliverEvent(makeLifecycleEvent({ source }));

      expect(handler.mock.calls[0][0]).toMatchObject({ threadId });
    });

    it("delivers an event that carries no reply token", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      await deliverEvent(makeLifecycleEvent({ type: "unfollow" }));

      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0].replyToken).toBeUndefined();
    });

    it("delivers a redelivered event with the flag set", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      await deliverEvent(
        makeLifecycleEvent({ deliveryContext: { isRedelivery: true } })
      );

      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0].isRedelivery).toBeTruthy();
    });

    it("delivers a standby-mode event with the mode set", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      await deliverEvent(makeLifecycleEvent({ mode: "standby" }));

      expect(handler.mock.calls[0][0].mode).toBe("standby");
    });

    it("never routes a lifecycle event to the message handlers", async () => {
      adapter.onLifecycleEvent(vi.fn());

      await deliverEvent(makeLifecycleEvent({ type: "unfollow" }));

      expect(mockChat.processMessage).not.toHaveBeenCalled();
      expect(mockChat.processAction).not.toHaveBeenCalled();
    });

    it("delivers lifecycle and message events from one payload", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      const response = await deliverEvent(
        makeLifecycleEvent({ type: "follow" }),
        makeEvent() as never
      );

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
      expect(mockChat.processMessage).toHaveBeenCalledOnce();
    });

    it("gives the follow reply token to the reply-first path", async () => {
      adapter.onLifecycleEvent(vi.fn());
      mocks.replyMessage.mockResolvedValue({
        sentMessages: [{ id: "replied-1" }],
      });

      await deliverEvent(makeLifecycleEvent({ replyToken: "follow-token" }));
      await adapter.postMessage("line:bot-123:user:u-123", "Welcome");

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Welcome", type: "text" }],
        replyToken: "follow-token",
      });
    });

    it("keeps the follow reply token even with nothing listening", async () => {
      mocks.replyMessage.mockResolvedValue({
        sentMessages: [{ id: "replied-1" }],
      });

      await deliverEvent(makeLifecycleEvent({ replyToken: "follow-token" }));
      await adapter.postMessage("line:bot-123:user:u-123", "Welcome");

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Welcome", type: "text" }],
        replyToken: "follow-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("does not store reply tokens from redelivered or standby lifecycle events", async () => {
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "pushed-1" }],
      });

      await deliverEvent(
        makeLifecycleEvent({
          deliveryContext: { isRedelivery: true },
          replyToken: "redelivered-token",
        })
      );
      await deliverEvent(
        makeLifecycleEvent({
          mode: "standby",
          replyToken: "standby-token",
        })
      );
      await adapter.postMessage("line:bot-123:user:u-123", "Welcome");

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it.each([
      ["null", null],
      ["a string", "hello"],
      ["a non-array events field", { destination: "ch-123", events: {} }],
    ])("ignores a malformed webhook envelope (%s)", async (_label, body) => {
      const response = await adapter.handleWebhook(signedRequest(body));
      expect(response.status).toBe(200);
      expect(mockChat.processMessage).not.toHaveBeenCalled();
    });

    it("ignores a dummy reply token from the LINE console verifier", async () => {
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "pushed-1" }],
      });

      await deliverEvent(
        makeLifecycleEvent({ replyToken: "00000000000000000000000000000000" })
      );
      await adapter.postMessage("line:bot-123:user:u-123", "Welcome");

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("reaches every registered handler", async () => {
      const first = vi.fn<LineLifecycleHandler>();
      const second = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(first);
      adapter.onLifecycleEvent(second);

      await deliverEvent(makeLifecycleEvent());

      expect(first).toHaveBeenCalledOnce();
      expect(second).toHaveBeenCalledOnce();
    });

    it("stops delivering once a handler unsubscribes", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      const stop = adapter.onLifecycleEvent(handler);

      await deliverEvent(makeLifecycleEvent());
      stop();
      await deliverEvent(makeLifecycleEvent());

      expect(handler).toHaveBeenCalledOnce();
    });

    it("keeps answering 200 when a handler throws", async () => {
      const failing = vi.fn<LineLifecycleHandler>(() => {
        throw new Error("handler exploded");
      });
      const healthy = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(failing);
      adapter.onLifecycleEvent(healthy);

      const response = await deliverEvent(makeLifecycleEvent());

      expect(response.status).toBe(200);
      expect(healthy).toHaveBeenCalledOnce();
    });

    it("keeps answering 200 when a handler rejects", async () => {
      adapter.onLifecycleEvent(() => Promise.reject(new Error("nope")));

      const response = await deliverEvent(makeLifecycleEvent());

      expect(response.status).toBe(200);
    });

    it.each([
      ["an unknown event type", { type: "videoPlayComplete" }],
      ["a missing source", { source: undefined }],
      ["a source with no ID", { source: { type: "user" } }],
      ["a missing webhookEventId", { webhookEventId: undefined }],
    ])("ignores a malformed event with %s", async (_label, overrides) => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      const response = await deliverEvent(makeLifecycleEvent(overrides));

      expect(response.status).toBe(200);
      expect(handler).not.toHaveBeenCalled();
    });

    it("delivers to a handler on an adapter with no Chat instance", async () => {
      const standalone = new LineAdapter(validConfig);
      const handler = vi.fn<LineLifecycleHandler>();
      standalone.onLifecycleEvent(handler);

      const response = await standalone.handleWebhook(
        signedRequest({
          destination: "ch-dest",
          events: [makeLifecycleEvent({ type: "unfollow" })],
        })
      );

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0].threadId).toBe("line:ch-dest:user:u-123");
    });

    it("still verifies the signature", async () => {
      const handler = vi.fn<LineLifecycleHandler>();
      adapter.onLifecycleEvent(handler);

      const body = JSON.stringify({
        destination: "ch-123",
        events: [makeLifecycleEvent()],
      });
      const response = await adapter.handleWebhook(
        makeRequest(body, generateSignature(body, "wrong-secret"))
      );

      expect(response.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    it("hands each handler's task to waitUntil", async () => {
      const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
      adapter.onLifecycleEvent(vi.fn());
      adapter.onLifecycleEvent(vi.fn());

      const response = await deliverWith({ waitUntil }, makeLifecycleEvent());

      expect(response.status).toBe(200);
      expect(waitUntil).toHaveBeenCalledTimes(2);
    });

    it("gives waitUntil a task that settles when the handler does", async () => {
      const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
      let finished = false;
      adapter.onLifecycleEvent(async () => {
        await delay(10);
        finished = true;
      });

      await deliverWith({ waitUntil }, makeLifecycleEvent());
      const [[task]] = waitUntil.mock.calls;

      expect(finished).toBeFalsy();
      await task;
      expect(finished).toBeTruthy();
    });

    it("gives waitUntil a task that resolves even when the handler rejects", async () => {
      const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
      adapter.onLifecycleEvent(() => Promise.reject(new Error("nope")));

      await deliverWith({ waitUntil }, makeLifecycleEvent());
      const [[task]] = waitUntil.mock.calls;

      await expect(task).resolves.toBeUndefined();
    });

    it("does not call waitUntil when no handler is registered", async () => {
      const waitUntil = vi.fn<(task: Promise<unknown>) => void>();

      await deliverWith({ waitUntil }, makeLifecycleEvent());

      expect(waitUntil).not.toHaveBeenCalled();
    });
  });

  describe("parseMessage", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
    });

    it("parses a text message", () => {
      const event = makeEvent();
      const message = adapter.parseMessage(event);

      expect(message.text).toBe("hello");
      expect(message.threadId).toBe("line:bot-123:user:u-123");
      expect(message.id).toBe("evt-1");
    });

    it("throws when adapter not initialized", () => {
      const uninitAdapter = new LineAdapter(validConfig);
      expect(() => uninitAdapter.parseMessage(makeEvent())).toThrow(
        ValidationError
      );
    });

    it("handles non-text messages with empty text", () => {
      const event = makeEvent({
        message: { id: "img-1", type: "image" },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.text).toBe("");
      expect(message.attachments).toHaveLength(1);
    });

    it("creates attachment for image messages", () => {
      const event = makeEvent({
        message: { id: "img-1", type: "image" },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.attachments[0]).toMatchObject({
        mimeType: "image/jpeg",
        name: "image-img-1",
        type: "image",
      });
    });

    it("creates attachment for video messages", () => {
      const event = makeEvent({
        message: { id: "vid-1", type: "video" },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.attachments[0]).toMatchObject({
        mimeType: "video/mp4",
        type: "video",
      });
    });

    it("creates attachment for audio messages", () => {
      const event = makeEvent({
        message: { id: "aud-1", type: "audio" },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.attachments[0]).toMatchObject({
        mimeType: "audio/mp4",
        type: "audio",
      });
    });

    it("exposes the sticker on a sticker message", () => {
      const event = makeEvent({
        message: {
          id: "stk-1",
          keywords: ["thanks"],
          packageId: "446",
          quoteToken: "qt-stk",
          stickerId: "1988",
          stickerResourceType: "STATIC",
          type: "sticker",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.sticker).toStrictEqual({
        keywords: ["thanks"],
        packageId: "446",
        resourceType: "STATIC",
        stickerId: "1988",
      });
      expect(message.quoteToken).toBe("qt-stk");
      expect(message.id).toBe("evt-1");
      expect(message.text).toBe("");
      expect(message.attachments).toHaveLength(0);
    });

    it("leaves the sticker unset on a malformed sticker event", () => {
      const event = makeEvent({
        message: { id: "stk-1", packageId: "446", type: "sticker" },
      } as never);

      expect(adapter.parseMessage(event).sticker).toBeUndefined();
    });

    it("leaves the sticker unset on a text message", () => {
      expect(adapter.parseMessage(makeEvent()).sticker).toBeUndefined();
    });

    it.each([
      ["group", { source: { groupId: "g-123", type: "group" as const } }],
      ["room", { source: { roomId: "r-123", type: "room" as const } }],
    ])("reads a sticker from a %s source", (_label, overrides) => {
      const event = makeEvent({
        message: {
          id: "stk-1",
          packageId: "446",
          stickerId: "1988",
          type: "sticker",
        },
        ...overrides,
      } as never);

      expect(adapter.parseMessage(event).sticker).toMatchObject({
        packageId: "446",
        stickerId: "1988",
      });
    });

    it("exposes the place on a location message", () => {
      const event = makeEvent({
        message: {
          address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
          id: "loc-1",
          latitude: 35.67966,
          longitude: 139.73669,
          title: "my location",
          type: "location",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.location).toStrictEqual({
        address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
        latitude: 35.67966,
        longitude: 139.73669,
        title: "my location",
      });
      expect(message.id).toBe("evt-1");
      expect(message.text).toBe("");
      expect(message.attachments).toHaveLength(0);
    });

    it("leaves the location unset on out-of-range coordinates", () => {
      const event = makeEvent({
        message: {
          id: "loc-1",
          latitude: 91,
          longitude: 139.73669,
          type: "location",
        },
      } as never);

      expect(adapter.parseMessage(event).location).toBeUndefined();
    });

    it("leaves the location unset on a text message", () => {
      expect(adapter.parseMessage(makeEvent()).location).toBeUndefined();
    });

    it.each([
      ["group", { source: { groupId: "g-123", type: "group" as const } }],
      ["room", { source: { roomId: "r-123", type: "room" as const } }],
    ])("reads a location from a %s source", (_label, overrides) => {
      const event = makeEvent({
        message: {
          id: "loc-1",
          latitude: 35.67966,
          longitude: 139.73669,
          type: "location",
        },
        ...overrides,
      } as never);

      expect(adapter.parseMessage(event).location).toStrictEqual({
        latitude: 35.67966,
        longitude: 139.73669,
      });
    });

    it("exposes native emoji on a text message", () => {
      const event = makeEvent({
        message: {
          emojis: [
            {
              emojiId: "001",
              index: 13,
              length: 6,
              productId: "5ac1bfd5040ab15980c9b435",
            },
          ],
          id: "msg-1",
          text: "Good morning (love)",
          type: "text",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.emojis).toStrictEqual([
        {
          emojiId: "001",
          index: 13,
          length: 6,
          productId: "5ac1bfd5040ab15980c9b435",
        },
      ]);
      expect(message.text).toBe("Good morning (love)");
    });

    it("drops a malformed emoji entry without losing the message", () => {
      const event = makeEvent({
        message: {
          emojis: [{ emojiId: "001", index: -1, length: 6, productId: "p" }],
          id: "msg-1",
          text: "Good morning (love)",
          type: "text",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.emojis).toStrictEqual([]);
      expect(message.text).toBe("Good morning (love)");
    });

    it("reports no emoji on a plain text message", () => {
      expect(adapter.parseMessage(makeEvent()).emojis).toStrictEqual([]);
    });

    const kindsWithQuoteToken = [
      ["text", { id: "msg-1", text: "hello", type: "text" }],
      ["image", { id: "img-1", type: "image" }],
      ["video", { id: "vid-1", type: "video" }],
      [
        "sticker",
        { id: "stk-1", packageId: "446", stickerId: "1988", type: "sticker" },
      ],
    ] as const;

    it.each(kindsWithQuoteToken)(
      "exposes the quoted message ID on a %s message",
      (_label, message) => {
        const event = makeEvent({
          message: {
            ...message,
            quoteToken: "qt-1",
            quotedMessageId: "468789532432007169",
          },
        } as never);
        const parsed = adapter.parseMessage(event);

        expect(parsed.quotedMessageId).toBe("468789532432007169");
        expect(parsed.quoteToken).toBe("qt-1");
      }
    );

    it.each(kindsWithQuoteToken)(
      "leaves it unset on an unquoted %s message",
      (_label, message) => {
        const event = makeEvent({
          message: { ...message, quoteToken: "qt-1" },
        } as never);
        const parsed = adapter.parseMessage(event);

        expect(parsed.quotedMessageId).toBeUndefined();
        expect(parsed.quoteToken).toBe("qt-1");
      }
    );

    it.each([
      ["an empty string", ""],
      ["a number", 468_789_532_432_007_200],
      ["null", null],
      ["an object", { id: "468789532432007169" }],
    ])("omits a quoted message ID that is %s", (_label, quotedMessageId) => {
      const event = makeEvent({
        message: {
          id: "msg-1",
          quoteToken: "qt-1",
          quotedMessageId,
          text: "hello",
          type: "text",
        },
      } as never);
      const parsed = adapter.parseMessage(event);

      expect(parsed.quotedMessageId).toBeUndefined();
      expect(parsed.text).toBe("hello");
      expect(parsed.id).toBe("evt-1");
    });

    it("keeps a quoted message ID on a message with no quote token", () => {
      const event = makeEvent({
        message: {
          id: "msg-1",
          quotedMessageId: "468789532432007169",
          text: "hello",
          type: "text",
        },
      } as never);
      const parsed = adapter.parseMessage(event);

      expect(parsed.quotedMessageId).toBe("468789532432007169");
      expect(parsed.quoteToken).toBeUndefined();
    });

    it("exposes media metadata alongside the attachment", () => {
      const event = makeEvent({
        message: {
          contentProvider: { type: "line" },
          duration: 60_000,
          id: "vid-1",
          type: "video",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.media).toStrictEqual({
        contentProvider: { type: "line" },
        duration: 60_000,
        kind: "video",
        providerMessageId: "vid-1",
      });
      expect(message.attachments).toHaveLength(1);
      expect(message.attachments[0]).toMatchObject({
        mimeType: "video/mp4",
        type: "video",
      });
    });

    it("names the attachment after the file LINE reported", () => {
      const event = makeEvent({
        message: {
          fileName: "report.pdf",
          fileSize: 138_024,
          id: "file-1",
          type: "file",
        },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.attachments[0]).toMatchObject({
        name: "report.pdf",
        size: 138_024,
        type: "file",
      });
    });

    it("falls back to a synthetic name when LINE reports none", () => {
      const event = makeEvent({
        message: { id: "img-1", type: "image" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      expect(attachment.name).toBe("image-img-1");
      expect(attachment.size).toBeUndefined();
      expect(attachment.url).toBeUndefined();
    });

    it("links the attachment to an externally hosted file", () => {
      const event = makeEvent({
        message: {
          contentProvider: {
            originalContentUrl: "https://example.com/original.jpg",
            previewImageUrl: "https://example.com/preview.jpg",
            type: "external",
          },
          id: "img-1",
          type: "image",
        },
      } as never);

      expect(adapter.parseMessage(event).attachments[0].url).toBe(
        "https://example.com/original.jpg"
      );
    });

    it("leaves the URL unset when LINE hosts the file itself", () => {
      const event = makeEvent({
        message: {
          contentProvider: { type: "line" },
          id: "img-1",
          type: "image",
        },
      } as never);

      expect(adapter.parseMessage(event).attachments[0].url).toBeUndefined();
    });

    it("still fetches content lazily through the LINE data API", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(Buffer.from("file-bytes"), { status: 200 })
      );
      const event = makeEvent({
        message: { fileName: "report.pdf", id: "file-1", type: "file" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      expect(fetchMock).not.toHaveBeenCalled();

      const data = await attachment.fetchData?.();

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api-data.line.me/v2/bot/message/file-1/content",
        expect.objectContaining({
          headers: {
            Authorization: `Bearer ${validConfig.channelAccessToken}`,
          },
        })
      );
      expect(data?.toString()).toBe("file-bytes");
    });

    it("joins content that arrives in several chunks", async () => {
      fetchMock.mockResolvedValueOnce(
        streamResponse([
          Buffer.from("part-1|"),
          Buffer.from("part-2|"),
          "part-3",
        ]).response
      );
      const event = makeEvent({
        message: { id: "img-9", type: "image" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      const data = await attachment.fetchData?.();

      expect(data?.toString()).toBe("part-1|part-2|part-3");
    });

    it("maps a rate-limited content download to AdapterRateLimitError", async () => {
      fetchMock.mockResolvedValueOnce(
        Response.json(
          { message: "Too many requests" },
          {
            headers: { "Retry-After": "7" },
            status: 429,
          }
        )
      );
      const event = makeEvent({
        message: { id: "img-429", type: "image" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      await expect(attachment.fetchData?.()).rejects.toBeInstanceOf(
        AdapterRateLimitError
      );
    });

    it("rejects with CONTENT_NOT_READY while LINE is still preparing the content", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
      const event = makeEvent({
        message: { id: "vid-202", type: "video" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      const rejection = await attachment
        .fetchData?.()
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AdapterError);
      expect(rejection).toMatchObject({
        adapter: "line",
        code: "CONTENT_NOT_READY",
        message: expect.stringContaining("video"),
      });
    });

    it("resolves with the bytes once LINE has finished preparing the content", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(Buffer.from("video-bytes"), { status: 200 })
      );
      const event = makeEvent({
        message: { id: "vid-200", type: "video" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      const data = await attachment.fetchData?.();

      expect(data?.toString()).toBe("video-bytes");
    });

    it("leaves fetchData unset for a file the sender's app hosts", () => {
      const event = makeEvent({
        message: {
          contentProvider: {
            originalContentUrl: "https://example.com/original.jpg",
            previewImageUrl: "https://example.com/preview.jpg",
            type: "external",
          },
          id: "img-ext",
          type: "image",
        },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      expect(attachment.fetchData).toBeUndefined();
      expect(attachment.url).toBe("https://example.com/original.jpg");
    });

    it("names the LINE message on the attachment so a stored copy can be fetched again", () => {
      const event = makeEvent({
        message: {
          contentProvider: { type: "line" },
          id: "img-1",
          type: "image",
        },
      } as never);

      const [attachment]: StoredAttachment[] =
        adapter.parseMessage(event).attachments;

      expect(attachment.fetchMetadata).toStrictEqual({ messageId: "img-1" });
    });

    it("leaves fetchMetadata unset for a file the sender's app hosts", () => {
      const event = makeEvent({
        message: {
          contentProvider: {
            originalContentUrl: "https://example.com/original.jpg",
            previewImageUrl: "https://example.com/preview.jpg",
            type: "external",
          },
          id: "img-ext",
          type: "image",
        },
      } as never);

      const [attachment]: StoredAttachment[] =
        adapter.parseMessage(event).attachments;

      expect(attachment.fetchMetadata).toBeUndefined();
    });

    it("restores fetchData on an attachment that came back from JSON", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(Buffer.from("image-bytes"), { status: 200 })
      );
      const event = makeEvent({
        message: {
          contentProvider: { type: "line" },
          id: "img-1",
          type: "image",
        },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;
      const serialized = JSON.stringify(attachment);
      const stored: Attachment = JSON.parse(serialized);

      const restored = adapter.rehydrateAttachment(stored);
      const data = await restored.fetchData?.();

      expect(stored.fetchData).toBeUndefined();
      expect(data?.toString()).toBe("image-bytes");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api-data.line.me/v2/bot/message/img-1/content",
        expect.anything()
      );
    });

    it("reports CONTENT_NOT_READY from a restored attachment LINE is still preparing", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
      const event = makeEvent({
        message: {
          contentProvider: { type: "line" },
          id: "img-1",
          type: "image",
        },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;
      const serialized = JSON.stringify(attachment);
      const stored: Attachment = JSON.parse(serialized);

      await expect(
        adapter.rehydrateAttachment(stored).fetchData?.()
      ).rejects.toMatchObject({ code: "CONTENT_NOT_READY" });
    });

    it("returns an attachment with no LINE message to fetch unchanged", () => {
      const external = {
        type: "image" as const,
        url: "https://example.com/a.jpg",
      };

      expect(adapter.rehydrateAttachment(external)).toBe(external);
    });

    it("drops the attachment when a media message carries no ID", () => {
      const event = makeEvent({
        message: { id: "", type: "image" },
      } as never);
      const message = adapter.parseMessage(event);

      expect(message.attachments).toHaveLength(0);
      expect(message.media).toBeUndefined();
    });

    it("reports no media on a text message", () => {
      expect(adapter.parseMessage(makeEvent()).media).toBeUndefined();
    });

    it("handles group source type", () => {
      const event = makeEvent({
        source: { groupId: "g-123", type: "group" },
      });
      const message = adapter.parseMessage(event);

      expect(message.threadId).toBe("line:bot-123:group:g-123");
    });

    it("handles room source type", () => {
      const event = makeEvent({
        source: { roomId: "r-123", type: "room" },
      });
      const message = adapter.parseMessage(event);

      expect(message.threadId).toBe("line:bot-123:room:r-123");
    });
  });

  describe("maxMediaBytes", () => {
    const DEFAULT_LIMIT = 200 * 1024 * 1024;

    const tooLarge = { adapter: "line", code: "CONTENT_TOO_LARGE" };

    it("rejects before reading when LINE declares more than the limit", async () => {
      const { cancelled, response } = streamResponse(
        [Buffer.from("01234567890")],
        { headers: { "content-length": "11" }, status: 200 }
      );
      fetchMock.mockResolvedValueOnce(response);

      const rejection = await fetchImage(await limitedAdapter(10)).catch(
        (error: unknown) => error
      );

      expect(rejection).toBeInstanceOf(AdapterError);
      expect(rejection).toMatchObject(tooLarge);
      expect(cancelled()).toBeTruthy();
    });

    it("stops reading once the content passes the limit", async () => {
      const { cancelled, response } = streamResponse([
        "01234",
        "56789",
        "X",
        "never read",
      ]);
      fetchMock.mockResolvedValueOnce(response);

      const rejection = await fetchImage(await limitedAdapter(10)).catch(
        (error: unknown) => error
      );

      expect(rejection).toBeInstanceOf(AdapterError);
      expect(rejection).toMatchObject(tooLarge);
      expect(cancelled()).toBeTruthy();
    });

    it("returns content exactly at the limit", async () => {
      fetchMock.mockResolvedValueOnce(
        streamResponse(["01234", "56789"]).response
      );

      const data = await fetchImage(await limitedAdapter(10));

      expect(String(data)).toBe("0123456789");
    });

    it("rejects content LINE declares above 200 MB by default", async () => {
      fetchMock.mockResolvedValueOnce(
        streamResponse(["small"], {
          headers: { "content-length": String(DEFAULT_LIMIT + 1) },
          status: 200,
        }).response
      );

      const rejection = await fetchImage(await limitedAdapter()).catch(
        (error: unknown) => error
      );

      expect(rejection).toMatchObject(tooLarge);
    });

    it("accepts content LINE declares at exactly 200 MB by default", async () => {
      fetchMock.mockResolvedValueOnce(
        streamResponse(["ok"], {
          headers: { "content-length": String(DEFAULT_LIMIT) },
          status: 200,
        }).response
      );

      const data = await fetchImage(await limitedAdapter());

      expect(String(data)).toBe("ok");
    });

    it("cancels a still-preparing response so its connection is released", async () => {
      const { cancelled, response } = streamResponse(["partial"], {
        status: 202,
      });
      fetchMock.mockResolvedValueOnce(response);

      const rejection = await fetchImage(await limitedAdapter()).catch(
        (error: unknown) => error
      );

      expect(rejection).toMatchObject({ code: "CONTENT_NOT_READY" });
      expect(cancelled()).toBeTruthy();
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      "rejects maxMediaBytes %s",
      (value) => {
        expect(
          () => new LineAdapter({ ...validConfig, maxMediaBytes: value })
        ).toThrow(ValidationError);
      }
    );
  });

  describe("postMessage", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "sent-1" }],
      });
    });

    it("sends a text string message", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", "Hello");

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        to: "u-123",
      });
    });

    it("sends a message object with text", async () => {
      const message = { text: "Hi" } as never;
      await adapter.postMessage("line:bot-123:user:u-123", message);

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hi", type: "text" }],
        to: "u-123",
      });
    });

    it("sends a markdown message as plain text", async () => {
      const message = {
        markdown: "# Hello **world**",
      } as never;
      await adapter.postMessage("line:bot-123:user:u-123", message);

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello world", type: "text" }],
        to: "u-123",
      });
    });

    it("sends an AST message as plain text", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        ast: parseMarkdown("**hello**"),
      } as never);

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "hello", type: "text" }],
        to: "u-123",
      });
    });

    it("throws when no message content", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {} as never)
      ).rejects.toThrow(ValidationError);
    });

    it("sends a raw postable as text", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", { raw: "as-is" });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "as-is", type: "text" }],
        to: "u-123",
      });
    });

    it("returns RawMessage with sent message ID", async () => {
      const result = await adapter.postMessage(
        "line:bot-123:user:u-123",
        "Hello"
      );

      expect(result.id).toBe("sent-1");
      expect(result.threadId).toBe("line:bot-123:user:u-123");
    });

    it("pushes a flex postable verbatim and returns the sent ID", async () => {
      const contents = {
        body: {
          contents: [{ text: "Hi", type: "text" }],
          layout: "vertical",
          type: "box",
        },
        type: "bubble",
      };

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        flex: { altText: "Bubble", contents },
      } as never);

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ altText: "Bubble", contents, type: "flex" }],
        to: "u-123",
      });
      expect(result.id).toBe("sent-1");
    });

    it("rejects a flex postable with a blank altText before calling LINE", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          flex: { altText: "  ", contents: { type: "bubble" } },
        } as never)
      ).rejects.toThrow(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("propagates a provider failure on a flex send", async () => {
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          flex: { altText: "Bubble", contents: { type: "bubble" } },
        } as never)
      ).rejects.toThrow("LINE is down");
    });
  });

  describe("reply-first sending", () => {
    let mockChat: {
      processMessage: Mock<ChatInstance["processMessage"]>;
      processAction: Mock<ChatInstance["processAction"]>;
      getLogger: Mock;
    };

    beforeEach(async () => {
      mockChat = {
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      };

      await adapter.initialize(mockChat as never);
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "pushed-1" }],
      });
      mocks.replyMessage.mockResolvedValue({
        sentMessages: [{ id: "replied-1" }],
      });
    });

    it("uses reply API when a webhook reply token is available", async () => {
      await seedReplyToken(adapter, {
        replyToken: "fresh-reply-token",
        webhookEventId: "evt-seed",
      });

      const result = await adapter.postMessage(
        "line:bot-123:user:u-123",
        "Hello"
      );

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("replies with a flex postable when a reply token is available", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });
      const contents = { contents: [{ type: "bubble" }], type: "carousel" };

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        flex: { altText: "Carousel", contents },
      } as never);

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ altText: "Carousel", contents, type: "flex" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("falls back to push for a flex postable when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());
      const contents = { type: "bubble" };

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        flex: { altText: "Bubble", contents },
      } as never);

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ altText: "Bubble", contents, type: "flex" }],
        to: "u-123",
      });
      expect(result.id).toBe("pushed-1");
    });

    it("consumes the reply token after one send", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      await adapter.postMessage("line:bot-123:user:u-123", "first");
      await adapter.postMessage("line:bot-123:user:u-123", "second");

      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "second", type: "text" }],
        to: "u-123",
      });
    });

    it("falls back to push when no reply token is stored", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", "Hello");

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        to: "u-123",
      });
    });

    it("falls back to push when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      const result = await adapter.postMessage(
        "line:bot-123:user:u-123",
        "Hello"
      );

      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        to: "u-123",
      });
      expect(result.id).toBe("pushed-1");
    });

    it("does not retry push when a 400 has another error message", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(
        new mocks.HTTPFetchError("400 - Bad Request", {
          body: JSON.stringify({ message: "The request body has 2 error(s)" }),
          status: 400,
        })
      );

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "Hello")
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("keeps reply tokens scoped per thread", async () => {
      await seedReplyToken(adapter, {
        replyToken: "token-user-a",
        source: { type: "user", userId: "u-a" },
        webhookEventId: "evt-a",
      });
      await seedReplyToken(adapter, {
        replyToken: "token-user-b",
        source: { type: "user", userId: "u-b" },
        webhookEventId: "evt-b",
      });

      await adapter.postMessage("line:bot-123:user:u-a", "Hello A");

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello A", type: "text" }],
        replyToken: "token-user-a",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("sends a streamed reply through the reply token in one request", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        createRepeatedChunks("a".repeat(501), 2)
      );

      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "a".repeat(1002), type: "text" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("sends a streamed reply over five messages in several requests", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        createRepeatedChunks("a".repeat(5000), 6)
      );

      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: Array.from({ length: 5 }, () => ({
          text: "a".repeat(5000),
          type: "text",
        })),
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "a".repeat(5000), type: "text" }],
        to: "u-123",
      });
      expect(result.id).toBe("replied-1");
    });

    it("seeds the reply token from postback events too", async () => {
      await adapter.handleWebhook(
        signedRequest({
          destination: "ch-123",
          events: [makePostbackEvent({ replyToken: "postback-reply-token" })],
        })
      );

      await adapter.postMessage("line:bot-123:user:u-123", "Hello");

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        replyToken: "postback-reply-token",
      });
    });

    it.each([
      ["all-zero", "00000000000000000000000000000000"],
      ["all-f", "ffffffffffffffffffffffffffffffff"],
    ])("skips LINE's %s verification dummy events", async (_label, token) => {
      await seedReplyToken(adapter, {
        replyToken: token,
        webhookEventId: "evt-verify",
      });

      expect(mockChat.processMessage).not.toHaveBeenCalled();

      await adapter.postMessage("line:bot-123:user:u-123", "Hello");

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it.each([
      ["with Retry-After", 30, 30],
      ["without Retry-After", undefined, undefined],
    ])(
      "maps a 429 push %s to AdapterRateLimitError",
      async (_label, retryAfterHeader, expectedRetryAfter) => {
        mocks.pushMessage.mockRejectedValueOnce(
          makeRateLimitError(retryAfterHeader)
        );

        const promise = adapter.postMessage("line:bot-123:user:u-123", "Hello");

        await expect(promise).rejects.toBeInstanceOf(AdapterRateLimitError);
        await expect(promise).rejects.toMatchObject({
          retryAfter: expectedRetryAfter,
        });
      }
    );

    it.each([
      ["zero seconds", "0"],
      ["negative seconds", "-5"],
      ["a number with trailing text", "10abc"],
      ["a blank value", "   "],
      ["a non-date string", "soon"],
    ])("ignores a Retry-After of %s", async (_label, retryAfterHeader) => {
      mocks.pushMessage.mockRejectedValueOnce(
        makeRateLimitError(retryAfterHeader)
      );

      const rejection: unknown = await adapter
        .postMessage("line:bot-123:user:u-123", "Hello")
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AdapterRateLimitError);
      expect((rejection as AdapterRateLimitError).retryAfter).toBeUndefined();
    });

    it("reads Retry-After delay-seconds with surrounding whitespace", async () => {
      mocks.pushMessage.mockRejectedValueOnce(makeRateLimitError(" 30 "));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "Hello")
      ).rejects.toMatchObject({ retryAfter: 30 });
    });

    describe("with an HTTP-date Retry-After", () => {
      const NOW = Date.parse("Sun, 06 Nov 1994 08:49:37 GMT");

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(NOW);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ["IMF-fixdate", "Sun, 06 Nov 1994 08:50:37 GMT", NOW, 60],
        ["RFC 850", "Sunday, 06-Nov-94 08:50:37 GMT", NOW, 60],
        ["asctime", "Sun Nov  6 08:50:37 1994", NOW, 60],
        [
          "IMF-fixdate a fraction of a second ahead",
          "Sun, 06 Nov 1994 08:49:38 GMT",
          NOW + 250,
          1,
        ],
        [
          "IMF-fixdate in the past",
          "Sun, 06 Nov 1994 08:48:37 GMT",
          NOW,
          undefined,
        ],
        [
          "IMF-fixdate equal to now",
          "Sun, 06 Nov 1994 08:49:37 GMT",
          NOW,
          undefined,
        ],
        ["a lowercase date", "sun, 06 nov 1994 08:50:37 gmt", NOW, undefined],
        [
          "an impossible calendar date (31 Feb)",
          "Sun, 31 Feb 1995 08:50:37 GMT",
          NOW,
          undefined,
        ],
        [
          "an invalid clock hour (24:00:00)",
          "Sun, 06 Nov 1994 24:00:00 GMT",
          NOW,
          undefined,
        ],
        [
          "an invalid clock second (08:59:60)",
          "Sun, 06 Nov 1994 08:59:60 GMT",
          NOW,
          undefined,
        ],
        [
          "a 4-digit year under 100",
          "Sun, 06 Nov 0030 08:50:37 GMT",
          NOW,
          undefined,
        ],
        [
          "an RFC 850 year more than 50 years ahead (resolved to past)",
          "Sunday, 06-Nov-45 08:50:37 GMT",
          NOW,
          undefined,
        ],
        [
          "an overflowing delay-seconds header",
          "9".repeat(400),
          NOW,
          undefined,
        ],
      ])(
        "maps a Retry-After in %s form to the seconds left",
        async (_label, retryAfterHeader, nowMs, expectedRetryAfter) => {
          vi.setSystemTime(nowMs);
          mocks.pushMessage.mockRejectedValueOnce(
            makeRateLimitError(retryAfterHeader)
          );

          const rejection: unknown = await adapter
            .postMessage("line:bot-123:user:u-123", "Hello")
            .catch((error: unknown) => error);

          expect(rejection).toBeInstanceOf(AdapterRateLimitError);
          expect((rejection as AdapterRateLimitError).retryAfter).toBe(
            expectedRetryAfter
          );
        }
      );
    });

    it("says why LINE answered 429", async () => {
      const failure = makeRateLimitError(
        undefined,
        "You have reached your monthly limit."
      );
      mocks.pushMessage.mockRejectedValueOnce(failure);

      const promise = adapter.postMessage("line:bot-123:user:u-123", "Hello");

      await expect(promise).rejects.toBeInstanceOf(AdapterRateLimitError);
      await expect(promise).rejects.toMatchObject({
        cause: failure,
        message: "Rate limited by line: You have reached your monthly limit.",
      });
    });

    it("keeps the retry delay next to LINE's reason", async () => {
      mocks.pushMessage.mockRejectedValueOnce(
        makeRateLimitError(
          30,
          "The API rate limit has been exceeded. Try again later."
        )
      );

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "Hello")
      ).rejects.toMatchObject({
        message:
          "Rate limited by line, retry after 30s: The API rate limit has been exceeded. Try again later.",
        retryAfter: 30,
      });
    });

    it("keeps the plain message when LINE sends no reason", async () => {
      const failure = makeRateLimitError();
      mocks.pushMessage.mockRejectedValueOnce(failure);

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "Hello")
      ).rejects.toMatchObject({
        cause: failure,
        message: "Rate limited by line",
      });
    });

    it("does not fall back to push when the reply attempt is rate limited", async () => {
      await seedReplyToken(adapter, {
        replyToken: "fresh-reply-token",
        webhookEventId: "evt-seed-429",
      });
      mocks.replyMessage.mockRejectedValueOnce(makeRateLimitError(7));

      const promise = adapter.postMessage("line:bot-123:user:u-123", "Hello");

      await expect(promise).rejects.toBeInstanceOf(AdapterRateLimitError);
      await expect(promise).rejects.toMatchObject({ retryAfter: 7 });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("keeps the reply token when the reply attempt is rate limited", async () => {
      await seedReplyToken(adapter, {
        replyToken: "fresh-reply-token",
        webhookEventId: "evt-seed-keep",
      });
      mocks.replyMessage.mockRejectedValueOnce(makeRateLimitError(7));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "Hello")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      await adapter.postMessage("line:bot-123:user:u-123", "Hello");

      expect(mocks.replyMessage).toHaveBeenLastCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("replies to each event of one webhook with that event's own token", async () => {
      await adapter.handleWebhook(twoEventWebhook());

      await adapter.postMessage("line:bot-123:user:u-123", "first");
      await adapter.postMessage("line:bot-123:user:u-123", "second");

      expect(
        mocks.replyMessage.mock.calls.map(([request]) => request.replyToken)
      ).toStrictEqual(["reply-2", "reply-1"]);
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("spends a token put back after a 429 on the next send", async () => {
      await adapter.handleWebhook(twoEventWebhook());
      mocks.replyMessage.mockRejectedValueOnce(makeRateLimitError(7));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", "first")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
      await adapter.postMessage("line:bot-123:user:u-123", "second");

      expect(mocks.replyMessage).toHaveBeenLastCalledWith({
        messages: [{ text: "second", type: "text" }],
        replyToken: "reply-2",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("drops a token put back after a 429 once its original minute is up", async () => {
      vi.useFakeTimers();
      try {
        await seedReplyToken(adapter, { replyToken: "reply-1" });
        vi.advanceTimersByTime(50_000);
        mocks.replyMessage.mockRejectedValueOnce(makeRateLimitError(7));
        await expect(
          adapter.postMessage("line:bot-123:user:u-123", "first")
        ).rejects.toBeInstanceOf(AdapterRateLimitError);

        vi.advanceTimersByTime(10_000);
        await adapter.postMessage("line:bot-123:user:u-123", "second");
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.replyMessage).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });
  });

  describe("LINE errors", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMessage: vi.fn<ChatInstance["processMessage"]>(),
      } as never);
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
          "Authentication failed. Confirm that the access token in the authorization header is valid.",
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
      "turns a $status into $errorClass.name with LINE's reason",
      async ({ code, errorClass, reason, status }) => {
        const failure = makeLineError(status, { message: reason });
        mocks.pushMessage.mockRejectedValueOnce(failure);

        const rejection: unknown = await adapter
          .postMessage("line:bot-123:user:u-123", "Hello")
          .catch((error: unknown) => error);

        expect(rejection).toBeInstanceOf(errorClass);
        expect(rejection).toMatchObject({
          adapter: "line",
          cause: failure,
          code,
        });
        expect(
          (rejection as Error).message.endsWith(`: ${reason}`)
        ).toBeTruthy();
      }
    );

    it("names each field LINE flagged in a 400", async () => {
      mocks.pushMessage.mockRejectedValueOnce(
        makeLineError(400, {
          details: [
            { message: "May not be empty", property: "messages[0].text" },
            {
              message:
                "Must be one of the following values: [text, image, video, audio, location, sticker, template, imagemap]",
              property: "messages[1].type",
            },
          ],
          message: "The request body has 2 error(s)",
        })
      );

      const rejection: unknown = await adapter
        .postMessage("line:bot-123:user:u-123", "Hello")
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ValidationError);
      const { message } = rejection as ValidationError;
      expect(message).toContain("The request body has 2 error(s)");
      expect(message).toContain("messages[0].text: May not be empty");
      expect(message).toContain("messages[1].type: Must be one of");
    });

    it("keeps the class's own message when LINE sends no reason", async () => {
      mocks.pushMessage.mockRejectedValueOnce(makeLineError(401));

      const rejection: unknown = await adapter
        .postMessage("line:bot-123:user:u-123", "Hello")
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(AuthenticationError);
      expect((rejection as AuthenticationError).message).toBe(
        "Authentication failed for line"
      );
    });

    it("passes any other status through untouched", async () => {
      const failure = makeLineError(500, { message: "Internal error" });
      mocks.pushMessage.mockRejectedValueOnce(failure);

      const promise = adapter.postMessage("line:bot-123:user:u-123", "Hello");

      await expect(promise).rejects.toBe(failure);
    });

    it("says which media could not be found", async () => {
      fetchMock.mockResolvedValueOnce(
        Response.json({ message: "not found" }, { status: 404 })
      );
      const event = makeEvent({
        message: { id: "img-404", type: "image" },
      } as never);
      const [attachment] = adapter.parseMessage(event).attachments;

      const promise = attachment.fetchData?.();

      await expect(promise).rejects.toBeInstanceOf(ResourceNotFoundError);
      await expect(promise).rejects.toMatchObject({
        resourceId: "img-404",
        resourceType: "image content",
      });
    });

    it("maps a refused broadcast to PermissionError", async () => {
      mocks.broadcastWithHttpInfo.mockRejectedValueOnce(
        makeLineError(403, {
          message: "Access to this API is not available for your account",
        })
      );

      await expect(adapter.broadcastMessages("hi")).rejects.toBeInstanceOf(
        PermissionError
      );
    });

    it("still falls back to push when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());
      mocks.pushMessage.mockResolvedValueOnce({
        sentMessages: [{ id: "pushed-1" }],
      });

      const result = await adapter.postMessage(
        "line:bot-123:user:u-123",
        "Hello"
      );

      expect(result.id).toBe("pushed-1");
    });
  });

  describe("stream", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "sent-1" }],
      });
    });

    afterEach(() => {
      mocks.showLoadingAnimation.mockReset();
    });

    it("sends buffered text when stream ends", async () => {
      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        helloWorldChunks()
      );

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello world", type: "text" }],
        to: "u-123",
      });
      expect(result.id).toBe("sent-1");
    });

    it("sends a long reply as one message", async () => {
      await adapter.stream(
        "line:bot-123:user:u-123",
        createRepeatedChunks("a".repeat(501), 2)
      );

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "a".repeat(1002), type: "text" }],
        to: "u-123",
      });
    });

    it("splits a reply over 5000 characters instead of dropping text", async () => {
      await adapter.stream(
        "line:bot-123:user:u-123",
        createRepeatedChunks("a".repeat(501), 10)
      );

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          { text: "a".repeat(5000), type: "text" },
          { text: "a".repeat(10), type: "text" },
        ],
        to: "u-123",
      });
    });

    it("sends the text a stream produced before it failed, then rejects with the stream's error", async () => {
      const failure = new Error("model stream broke");

      const sent = adapter.stream(
        "line:bot-123:user:u-123",
        failingChunks(failure, "Hello ", "world")
      );

      await expect(sent).rejects.toBe(failure);
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "Hello world", type: "text" }],
        to: "u-123",
      });
    });

    it("reads nothing and sends nothing when the signal is already aborted", async () => {
      const { next, stream } = createStalledChunks("Hello");

      const result = await adapter.stream("line:bot-123:user:u-123", stream, {
        signal: AbortSignal.abort(),
      });

      expect(next).not.toHaveBeenCalled();
      expect(mocks.showLoadingAnimation).not.toHaveBeenCalled();
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("");
    });

    it("stops reading a stalled stream on abort and sends the text it had", async () => {
      mocks.showLoadingAnimation.mockResolvedValue({});
      const { close, stream } = createStalledChunks("part 1");
      const controller = new AbortController();

      vi.useFakeTimers();
      try {
        const sent = adapter.stream("line:bot-123:user:u-123", stream, {
          signal: controller.signal,
        });
        await vi.advanceTimersByTimeAsync(0);

        controller.abort();
        const result = await sent;
        expect(result.id).toBe("sent-1");
        await vi.advanceTimersByTimeAsync(60_000);
      } finally {
        vi.useRealTimers();
      }

      expect(close).toHaveBeenCalledOnce();
      expect(mocks.showLoadingAnimation).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "part 1", type: "text" }],
        to: "u-123",
      });
    });

    it("sends nothing when the signal aborts before the first chunk", async () => {
      const { close, stream } = createStalledChunks();
      const controller = new AbortController();

      const sent = adapter.stream("line:bot-123:group:g-123", stream, {
        signal: controller.signal,
      });
      controller.abort();
      const result = await sent;

      expect(close).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("");
    });

    it("keeps partial text when iterator.return() throws synchronously on abort", async () => {
      const { close, stream } = createStalledChunks("saved text");
      close.mockImplementation(() => {
        throw new Error("sync close failure");
      });
      const controller = new AbortController();

      const sent = adapter.stream("line:bot-123:group:g-123", stream, {
        signal: controller.signal,
      });
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      const result = await sent;

      expect(close).toHaveBeenCalledOnce();
      expect(result.id).toBe("sent-1");
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "saved text", type: "text" }],
        to: "g-123",
      });
    });

    it("does not call iterator.return() when a stream finishes naturally with a signal", async () => {
      const close = vi.fn<() => Promise<IteratorReturnResult<undefined>>>(() =>
        Promise.resolve({ done: true as const, value: undefined })
      );
      let index = 0;
      const values = ["done"];
      const stream: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (index < values.length) {
              const value = values[index];
              index += 1;
              return Promise.resolve({ done: false as const, value });
            }
            return Promise.resolve({ done: true as const, value: undefined });
          },
          return: close,
        }),
      };

      const controller = new AbortController();
      const result = await adapter.stream("line:bot-123:group:g-123", stream, {
        signal: controller.signal,
      });

      expect(result.id).toBe("sent-1");
      expect(close).not.toHaveBeenCalled();
    });

    it("sends nothing when a stream fails before producing any text", async () => {
      const failure = new Error("model stream broke");

      await expect(
        adapter.stream("line:bot-123:user:u-123", failingChunks(failure))
      ).rejects.toBe(failure);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects with the stream's error when sending the buffered text fails too", async () => {
      const failure = new Error("model stream broke");
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.stream(
          "line:bot-123:user:u-123",
          failingChunks(failure, "Hello")
        )
      ).rejects.toBe(failure);

      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("stops renewing the loading animation once a stream has failed", async () => {
      const failure = new Error("model stream broke");
      mocks.showLoadingAnimation.mockResolvedValue({});

      vi.useFakeTimers();
      try {
        const sent = adapter.stream(
          "line:bot-123:user:u-123",
          failingChunks(failure, "Hello")
        );
        const settled = Promise.allSettled([sent]);

        await vi.advanceTimersByTimeAsync(0);
        const [outcome] = await settled;
        expect((outcome as PromiseRejectedResult).reason).toBe(failure);
        await vi.advanceTimersByTimeAsync(60_000);
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.showLoadingAnimation).toHaveBeenCalledOnce();
    });

    it("keeps the loading animation up until a slow stream ends", async () => {
      mocks.showLoadingAnimation.mockResolvedValue({});
      const gate = new EventTarget();

      vi.useFakeTimers();
      try {
        const sent = adapter.stream(
          "line:bot-123:user:u-123",
          gatedChunks(gate)
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.showLoadingAnimation).toHaveBeenCalledExactlyOnceWith({
          chatId: "u-123",
          loadingSeconds: 20,
        });

        await vi.advanceTimersByTimeAsync(15_000);
        expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(15_000);
        expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(3);

        gate.dispatchEvent(new Event("release"));
        await sent;
        await vi.advanceTimersByTimeAsync(60_000);
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(3);
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "Hello world", type: "text" }],
        to: "u-123",
      });
    });

    it("waits for a loading animation request in flight before sending", async () => {
      const renewal = new EventTarget();
      mocks.showLoadingAnimation
        .mockResolvedValueOnce({})
        .mockReturnValueOnce(once(renewal, "done"));
      const gate = new EventTarget();

      vi.useFakeTimers();
      try {
        const sent = adapter.stream(
          "line:bot-123:user:u-123",
          gatedChunks(gate)
        );
        await vi.advanceTimersByTimeAsync(15_000);
        expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(2);

        gate.dispatchEvent(new Event("release"));
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.pushMessage).not.toHaveBeenCalled();

        renewal.dispatchEvent(new Event("done"));
        await sent;
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("sends the reply when the loading animation request fails", async () => {
      mocks.showLoadingAnimation.mockRejectedValueOnce(new Error("down"));

      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        helloWorldChunks()
      );

      expect(result.id).toBe("sent-1");
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("shows no loading animation while a group stream is read", async () => {
      await adapter.stream("line:bot-123:group:g-123", helloWorldChunks());

      expect(mocks.showLoadingAnimation).not.toHaveBeenCalled();
      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello world", type: "text" }],
        to: "g-123",
      });
    });

    it("returns empty raw message when stream has no content", async () => {
      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        emptyChunks()
      );

      expect(result.id).toBe("");
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("handles StreamChunk objects", async () => {
      await adapter.stream("line:bot-123:user:u-123", markdownTextChunk());

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "Hello", type: "text" }],
        to: "u-123",
      });
    });

    it("ignores non-text StreamChunk types", async () => {
      const nonTextChunk = {
        id: "task-1",
        status: "in_progress" as const,
        title: "thinking",
        type: "task_update" as const,
      };

      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        createNonTextChunk(nonTextChunk) as AsyncIterable<string>
      );

      expect(result.id).toBe("");
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("renders streamed Markdown like a markdown postable", async () => {
      await adapter.stream(
        "line:bot-123:user:u-123",
        createChunks(
          "## Summary\n\n",
          "This is **important**.\n\n",
          "- one\n- two"
        )
      );

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          {
            text: "Summary\n\nThis is important.\n\n- one\n- two",
            type: "text",
          },
        ],
        to: "u-123",
      });
    });

    it("splits a long reply at a paragraph break", async () => {
      await adapter.stream(
        "line:bot-123:user:u-123",
        createSingleChunk(`${"a".repeat(3000)}\n\n${"b".repeat(3000)}`)
      );

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          { text: "a".repeat(3000), type: "text" },
          { text: "b".repeat(3000), type: "text" },
        ],
        to: "u-123",
      });
    });

    it("sends more than five messages over several requests", async () => {
      await adapter.stream(
        "line:bot-123:user:u-123",
        createRepeatedChunks("a".repeat(5000), 6)
      );

      expect(mocks.pushMessage).toHaveBeenCalledTimes(2);
      expect(mocks.pushMessage.mock.calls[0][0].messages).toHaveLength(5);
      expect(mocks.pushMessage.mock.calls[1][0].messages).toHaveLength(1);
    });

    it("skips a stream that renders to nothing", async () => {
      const result = await adapter.stream(
        "line:bot-123:user:u-123",
        createSingleChunk("---")
      );

      expect(result.id).toBe("");
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });
  });

  describe("editMessage", () => {
    it("rejects with NotImplementedError", async () => {
      await expect(
        adapter.editMessage("line:bot-123:user:u-123", "msg-1", "new text")
      ).rejects.toBeInstanceOf(NotImplementedError);
    });
  });

  describe("deleteMessage", () => {
    it("rejects with NotImplementedError", async () => {
      await expect(
        adapter.deleteMessage("line:bot-123:user:u-123", "msg-1")
      ).rejects.toBeInstanceOf(NotImplementedError);
    });
  });

  describe("addReaction", () => {
    it("rejects with NotImplementedError", async () => {
      await expect(
        adapter.addReaction("line:bot-123:user:u-123", "msg-1", "👍")
      ).rejects.toBeInstanceOf(NotImplementedError);
    });
  });

  describe("removeReaction", () => {
    it("rejects with NotImplementedError", async () => {
      await expect(
        adapter.removeReaction("line:bot-123:user:u-123", "msg-1", "👍")
      ).rejects.toBeInstanceOf(NotImplementedError);
    });
  });

  describe("fetchMessages", () => {
    it("resolves to an empty page", async () => {
      await expect(
        adapter.fetchMessages("line:bot-123:user:u-123")
      ).resolves.toStrictEqual({ messages: [] });
    });
  });

  describe("fetchThread", () => {
    let logger: {
      debug: Mock<Logger["debug"]>;
      error: Mock<Logger["error"]>;
      info: Mock<Logger["info"]>;
      warn: Mock<Logger["warn"]>;
    };

    beforeEach(async () => {
      logger = {
        debug: vi.fn<Logger["debug"]>(),
        error: vi.fn<Logger["error"]>(),
        info: vi.fn<Logger["info"]>(),
        warn: vi.fn<Logger["warn"]>(),
      };
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => logger),
      } as never);
    });

    it("fetches user thread info", async () => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John Doe",
        userId: "u-123",
      });

      const result = await adapter.fetchThread("line:bot-123:user:u-123");

      expect(mocks.getProfile).toHaveBeenCalledExactlyOnceWith("u-123");
      expect(result.isDM).toBeTruthy();
      expect(result.metadata).toStrictEqual({ displayName: "John Doe" });
    });

    it("handles user fetch failure gracefully", async () => {
      mocks.getProfile.mockRejectedValue(new Error("Not found"));

      const result = await adapter.fetchThread("line:bot-123:user:u-123");

      expect(result.isDM).toBeTruthy();
      expect(result.metadata).toStrictEqual({});
    });

    it.each([
      { error: () => makeLineError(500, { message: "boom" }), kind: "a 500" },
      { error: () => new TypeError("fetch failed"), kind: "a network error" },
    ])(
      "retries a user thread after $kind and caches the recovered profile",
      async ({ error }) => {
        mocks.getProfile
          .mockRejectedValueOnce(error())
          .mockResolvedValueOnce({ displayName: "Recovered", userId: "u-123" });

        const first = await adapter.fetchThread("line:bot-123:user:u-123");
        const second = await adapter.fetchThread("line:bot-123:user:u-123");
        const third = await adapter.fetchThread("line:bot-123:user:u-123");

        expect(first.metadata).toStrictEqual({});
        expect(second.metadata).toStrictEqual({ displayName: "Recovered" });
        expect(third.metadata).toStrictEqual({ displayName: "Recovered" });
        expect(mocks.getProfile).toHaveBeenCalledTimes(2);
        expect(logger.debug).toHaveBeenCalledExactlyOnceWith(
          "Failed to fetch the LINE profile for a thread",
          expect.objectContaining({ threadId: "line:bot-123:user:u-123" })
        );
      }
    );

    it("caches a 404 user lookup fallback", async () => {
      mocks.getProfile.mockRejectedValue(
        makeLineError(404, { message: "Not found" })
      );

      await adapter.fetchThread("line:bot-123:user:u-404");
      await adapter.fetchThread("line:bot-123:user:u-404");

      expect(mocks.getProfile).toHaveBeenCalledOnce();
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it.each([
      { error: () => makeLineError(500, { message: "boom" }), kind: "a 500" },
      { error: () => new TypeError("fetch failed"), kind: "a network error" },
    ])(
      "retries a group thread after $kind and caches the recovered summary",
      async ({ error }) => {
        mocks.getGroupSummary
          .mockRejectedValueOnce(error())
          .mockResolvedValueOnce({
            groupId: "g-123",
            groupName: "Recovered Group",
          });

        const first = await adapter.fetchThread("line:bot-123:group:g-123");
        const second = await adapter.fetchThread("line:bot-123:group:g-123");
        const third = await adapter.fetchThread("line:bot-123:group:g-123");

        const recovered = {
          channelName: "Recovered Group",
          metadata: { groupName: "Recovered Group" },
        };
        expect(
          [first, second, third].map(({ channelName, metadata }) => ({
            channelName,
            metadata,
          }))
        ).toStrictEqual([
          { channelName: undefined, metadata: {} },
          recovered,
          recovered,
        ]);
        expect(mocks.getGroupSummary).toHaveBeenCalledTimes(2);
        expect(logger.debug).toHaveBeenCalledExactlyOnceWith(
          "Failed to fetch the LINE group summary for a thread",
          expect.objectContaining({ threadId: "line:bot-123:group:g-123" })
        );
      }
    );

    it("caches a 404 group lookup fallback", async () => {
      mocks.getGroupSummary.mockRejectedValue(
        makeLineError(404, { message: "Not found" })
      );

      await adapter.fetchThread("line:bot-123:group:g-404");
      await adapter.fetchThread("line:bot-123:group:g-404");

      expect(mocks.getGroupSummary).toHaveBeenCalledOnce();
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it("fetches group thread info", async () => {
      mocks.getGroupSummary.mockResolvedValue({
        groupId: "g-123",
        groupName: "My Group",
      });

      const result = await adapter.fetchThread("line:bot-123:group:g-123");

      expect(mocks.getGroupSummary).toHaveBeenCalledExactlyOnceWith("g-123");
      expect(result.isDM).toBeFalsy();
      expect(result.channelName).toBe("My Group");
      expect(result.metadata).toStrictEqual({ groupName: "My Group" });
    });

    it("degrades a user thread LINE cannot find instead of throwing", async () => {
      mocks.getProfile.mockRejectedValueOnce(
        makeLineError(404, { message: "Not found" })
      );

      const result = await adapter.fetchThread("line:bot-123:user:u-404");

      expect(result.isDM).toBeTruthy();
      expect(result.metadata).toStrictEqual({});
    });

    it("handles group fetch failure gracefully", async () => {
      mocks.getGroupSummary.mockRejectedValue(new Error("Not found"));

      const result = await adapter.fetchThread("line:bot-123:group:g-123");

      expect(result.isDM).toBeFalsy();
      expect(result.channelName).toBeUndefined();
    });

    it("rethrows a 429 instead of caching a degraded user thread", async () => {
      mocks.getProfile.mockRejectedValueOnce(makeRateLimitError(5));

      await expect(
        adapter.fetchThread("line:bot-123:user:u-429")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      mocks.getProfile.mockResolvedValue({
        displayName: "John Doe",
        userId: "u-123",
      });
      const result = await adapter.fetchThread("line:bot-123:user:u-429");

      expect(result.metadata).toStrictEqual({ displayName: "John Doe" });
    });

    it("rethrows a 429 instead of caching a degraded group thread", async () => {
      mocks.getGroupSummary.mockRejectedValueOnce(makeRateLimitError(5));

      await expect(
        adapter.fetchThread("line:bot-123:group:g-429")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    it("handles room thread without API call", async () => {
      const result = await adapter.fetchThread("line:bot-123:room:r-123");

      expect(result.isDM).toBeFalsy();
      expect(result.metadata).toStrictEqual({ sourceType: "room" });
      expect(mocks.getProfile).not.toHaveBeenCalled();
      expect(mocks.getGroupSummary).not.toHaveBeenCalled();
    });

    it.each([
      "line:bot-123:user:u-123",
      "line:bot-123:group:g-123",
      "line:bot-123:room:r-123",
    ])("reports %s as its own channel", async (threadId) => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John Doe",
        userId: "u-123",
      });
      mocks.getGroupSummary.mockResolvedValue({
        groupId: "g-123",
        groupName: "My Group",
      });

      const result = await adapter.fetchThread(threadId);

      expect(result.channelId).toBe(threadId);
    });

    it("caches thread info for 5 minutes", async () => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John",
        userId: "u-123",
      });

      const result1 = await adapter.fetchThread("line:bot-123:user:u-123");
      const result2 = await adapter.fetchThread("line:bot-123:user:u-123");

      expect(result1).toBe(result2);
      expect(mocks.getProfile).toHaveBeenCalledOnce();
    });

    it("looks the thread up again once 5 minutes have passed", async () => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John",
        userId: "u-123",
      });

      vi.useFakeTimers();
      try {
        await adapter.fetchThread("line:bot-123:user:u-123");
        vi.advanceTimersByTime(5 * 60 * 1000 - 1);
        await adapter.fetchThread("line:bot-123:user:u-123");
        expect(mocks.getProfile).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(2);
        await adapter.fetchThread("line:bot-123:user:u-123");
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.getProfile).toHaveBeenCalledTimes(2);
    });

    it("looks a thread up again once 500 newer threads are cached", async () => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John",
        userId: "u-123",
      });

      await adapter.fetchThread("line:bot-123:user:u-0");
      await inOrder(newerUserThreads(500), (threadId) =>
        adapter.fetchThread(threadId)
      );
      await adapter.fetchThread("line:bot-123:user:u-0");

      expect(mocks.getProfile).toHaveBeenCalledTimes(502);
    });

    it("keeps a thread cached while 499 newer threads are", async () => {
      mocks.getProfile.mockResolvedValue({
        displayName: "John",
        userId: "u-123",
      });

      await adapter.fetchThread("line:bot-123:user:u-0");
      await inOrder(newerUserThreads(499), (threadId) =>
        adapter.fetchThread(threadId)
      );
      await adapter.fetchThread("line:bot-123:user:u-0");

      expect(mocks.getProfile).toHaveBeenCalledTimes(500);
    });
  });

  describe("fetchChannelInfo", () => {
    const USER_CHANNEL = "line:bot-123:user:u-123";
    const GROUP_CHANNEL = "line:bot-123:group:g-123";
    const ROOM_CHANNEL = "line:bot-123:room:r-123";

    let logger: {
      debug: Mock<Logger["debug"]>;
      error: Mock<Logger["error"]>;
      info: Mock<Logger["info"]>;
      warn: Mock<Logger["warn"]>;
    };

    beforeEach(async () => {
      logger = {
        debug: vi.fn<Logger["debug"]>(),
        error: vi.fn<Logger["error"]>(),
        info: vi.fn<Logger["info"]>(),
        warn: vi.fn<Logger["warn"]>(),
      };
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => logger),
      } as never);
    });

    it("names a 1:1 chat after the user's display name", async () => {
      mocks.getProfile.mockResolvedValueOnce({
        displayName: "John Doe",
        userId: "u-123",
      });

      const info = await adapter.fetchChannelInfo(USER_CHANNEL);

      expect(mocks.getProfile).toHaveBeenCalledExactlyOnceWith("u-123");
      expect(info).toStrictEqual({
        id: USER_CHANNEL,
        isDM: true,
        metadata: { displayName: "John Doe" },
        name: "John Doe",
      });
    });

    it.each([
      {
        error: () => makeLineError(404, { message: "Not found" }),
        kind: "a 404",
        logged: false,
      },
      {
        error: () => makeLineError(500, { message: "boom" }),
        kind: "a 500",
        logged: true,
      },
      {
        error: () => new TypeError("fetch failed"),
        kind: "a network error",
        logged: true,
      },
    ])(
      "describes a 1:1 chat without a name after $kind",
      async ({ error, logged }) => {
        mocks.getProfile.mockRejectedValueOnce(error());

        const info = await adapter.fetchChannelInfo(USER_CHANNEL);

        expect(info).toStrictEqual({
          id: USER_CHANNEL,
          isDM: true,
          metadata: {},
        });
        expect(logger.debug).toHaveBeenCalledTimes(logged ? 1 : 0);
      }
    );

    it("rethrows a 429 from the profile lookup", async () => {
      mocks.getProfile.mockRejectedValueOnce(makeRateLimitError(5));

      await expect(
        adapter.fetchChannelInfo(USER_CHANNEL)
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    it("describes a group with its name and member count", async () => {
      mocks.getGroupSummary.mockResolvedValueOnce({
        groupId: "g-123",
        groupName: "My Group",
      });
      mocks.getGroupMemberCount.mockResolvedValueOnce({ count: 7 });

      const info = await adapter.fetchChannelInfo(GROUP_CHANNEL);

      expect(mocks.getGroupSummary).toHaveBeenCalledExactlyOnceWith("g-123");
      expect(mocks.getGroupMemberCount).toHaveBeenCalledExactlyOnceWith(
        "g-123"
      );
      expect(info).toStrictEqual({
        id: GROUP_CHANNEL,
        isDM: false,
        memberCount: 7,
        metadata: { groupName: "My Group" },
        name: "My Group",
      });
    });

    it("keeps the group name when the member count lookup fails", async () => {
      mocks.getGroupSummary.mockResolvedValueOnce({
        groupId: "g-123",
        groupName: "My Group",
      });
      mocks.getGroupMemberCount.mockRejectedValueOnce(
        makeLineError(500, { message: "boom" })
      );

      const info = await adapter.fetchChannelInfo(GROUP_CHANNEL);

      expect(info).toStrictEqual({
        id: GROUP_CHANNEL,
        isDM: false,
        metadata: { groupName: "My Group" },
        name: "My Group",
      });
      expect(logger.debug).toHaveBeenCalledExactlyOnceWith(
        "Failed to fetch the LINE group member count for a channel",
        expect.objectContaining({ channelId: GROUP_CHANNEL })
      );
    });

    it("keeps the member count when the group summary lookup fails", async () => {
      mocks.getGroupSummary.mockRejectedValueOnce(
        makeLineError(404, { message: "Not found" })
      );
      mocks.getGroupMemberCount.mockResolvedValueOnce({ count: 3 });

      const info = await adapter.fetchChannelInfo(GROUP_CHANNEL);

      expect(info).toStrictEqual({
        id: GROUP_CHANNEL,
        isDM: false,
        memberCount: 3,
        metadata: {},
      });
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it.each(["getGroupSummary", "getGroupMemberCount"] as const)(
      "rethrows a 429 from %s",
      async (failing) => {
        mocks.getGroupSummary.mockResolvedValueOnce({
          groupId: "g-123",
          groupName: "My Group",
        });
        mocks.getGroupMemberCount.mockResolvedValueOnce({ count: 7 });
        mocks[failing].mockReset();
        mocks[failing].mockRejectedValueOnce(makeRateLimitError(5));

        await expect(
          adapter.fetchChannelInfo(GROUP_CHANNEL)
        ).rejects.toBeInstanceOf(AdapterRateLimitError);
      }
    );

    it("describes a room with its member count", async () => {
      mocks.getRoomMemberCount.mockResolvedValueOnce({ count: 4 });

      const info = await adapter.fetchChannelInfo(ROOM_CHANNEL);

      expect(mocks.getRoomMemberCount).toHaveBeenCalledExactlyOnceWith("r-123");
      expect(info).toStrictEqual({
        id: ROOM_CHANNEL,
        isDM: false,
        memberCount: 4,
        metadata: { sourceType: "room" },
      });
    });

    it("describes a room without a member count when the lookup fails", async () => {
      mocks.getRoomMemberCount.mockRejectedValueOnce(
        new TypeError("fetch failed")
      );

      const info = await adapter.fetchChannelInfo(ROOM_CHANNEL);

      expect(info).toStrictEqual({
        id: ROOM_CHANNEL,
        isDM: false,
        metadata: { sourceType: "room" },
      });
      expect(logger.debug).toHaveBeenCalledExactlyOnceWith(
        "Failed to fetch the LINE room member count for a channel",
        expect.objectContaining({ channelId: ROOM_CHANNEL })
      );
    });

    it("rethrows a 429 from the room member count lookup", async () => {
      mocks.getRoomMemberCount.mockRejectedValueOnce(makeRateLimitError(5));

      await expect(
        adapter.fetchChannelInfo(ROOM_CHANNEL)
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    it("does not cache the result", async () => {
      mocks.getRoomMemberCount
        .mockResolvedValueOnce({ count: 4 })
        .mockResolvedValueOnce({ count: 5 });

      const first = await adapter.fetchChannelInfo(ROOM_CHANNEL);
      const second = await adapter.fetchChannelInfo(ROOM_CHANNEL);

      expect([first.memberCount, second.memberCount]).toStrictEqual([4, 5]);
    });

    it("rejects an ID that is not a LINE channel ID", async () => {
      await expect(adapter.fetchChannelInfo("slack:C123")).rejects.toThrow(
        ValidationError
      );
      expect(mocks.getProfile).not.toHaveBeenCalled();
    });
  });

  describe("startTyping", () => {
    const DM_THREAD = "line:bot-123:user:u-123";

    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.showLoadingAnimation.mockResolvedValue({});
    });

    it("shows the loading animation in a 1:1 chat", async () => {
      await adapter.startTyping(DM_THREAD);

      expect(mocks.showLoadingAnimation).toHaveBeenCalledExactlyOnceWith({
        chatId: "u-123",
        loadingSeconds: 20,
      });
    });

    it.each([
      ["group", "line:bot-123:group:g-123"],
      ["room", "line:bot-123:room:r-123"],
    ])("skips the loading animation in a %s", async (_label, threadId) => {
      await adapter.startTyping(threadId);

      expect(mocks.showLoadingAnimation).not.toHaveBeenCalled();
    });

    it("does not re-request the loading animation while it shows", async () => {
      await adapter.startTyping(DM_THREAD);
      await adapter.startTyping(DM_THREAD);

      expect(mocks.showLoadingAnimation).toHaveBeenCalledOnce();
    });

    it("re-requests the loading animation after the cooldown", async () => {
      vi.useFakeTimers();
      try {
        await adapter.startTyping(DM_THREAD);
        vi.advanceTimersByTime(15_001);
        await adapter.startTyping(DM_THREAD);
      } finally {
        vi.useRealTimers();
      }

      expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(2);
    });

    it("shows the animation again once 500 newer chats have typed", async () => {
      await adapter.startTyping("line:bot-123:user:u-0");
      await inOrder(newerUserThreads(500), (threadId) =>
        adapter.startTyping(threadId)
      );
      await adapter.startTyping("line:bot-123:user:u-0");

      expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(502);
    });

    it("shows the loading animation again after the bot sends", async () => {
      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });

      await adapter.startTyping(DM_THREAD);
      await adapter.postMessage(DM_THREAD, "Done");
      await adapter.startTyping(DM_THREAD);

      expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(2);
    });

    it("swallows a failed loading animation request", async () => {
      mocks.showLoadingAnimation.mockRejectedValueOnce(
        new Error("Rate limited")
      );

      await expect(adapter.startTyping(DM_THREAD)).resolves.toBeUndefined();
      await delay(0);
      await adapter.startTyping(DM_THREAD);

      expect(mocks.showLoadingAnimation).toHaveBeenCalledTimes(2);
    });

    it("returns before LINE answers and holds the next send until it does", async () => {
      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });
      const answer = new EventTarget();
      mocks.showLoadingAnimation.mockReturnValueOnce(once(answer, "done"));

      await adapter.startTyping(DM_THREAD);
      const posted = adapter.postMessage(DM_THREAD, "Done");
      await delay(0);

      expect(mocks.showLoadingAnimation).toHaveBeenCalledOnce();
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();

      answer.dispatchEvent(new Event("done"));
      await posted;

      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });
  });

  describe("markAsRead", () => {
    const DM_THREAD = "line:bot-123:user:u-123";

    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.markMessagesAsReadByToken.mockResolvedValue({});
    });

    it("sends the message's read token to LINE", async () => {
      const message = withReadToken("read-1");

      await adapter.markAsRead(DM_THREAD, message.id, message);

      expect(mocks.markMessagesAsReadByToken).toHaveBeenCalledExactlyOnceWith({
        markAsReadToken: "read-1",
      });
    });

    it("reads the token from a plain copy of the message, as a queue returns it", async () => {
      const queued = structuredClone(withReadToken("read-1"));

      await adapter.markAsRead(DM_THREAD, queued.id, queued);

      expect(mocks.markMessagesAsReadByToken).toHaveBeenCalledExactlyOnceWith({
        markAsReadToken: "read-1",
      });
    });

    it("rejects a bare message ID without calling LINE", async () => {
      const rejection: unknown = await adapter
        .markAsRead(DM_THREAD, "msg-9")
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ValidationError);
      expect((rejection as ValidationError).message).toContain("msg-9");
      expect(mocks.markMessagesAsReadByToken).not.toHaveBeenCalled();
    });

    it("rejects a message LINE sent without a read token", async () => {
      const message = withReadToken();

      await expect(
        adapter.markAsRead(DM_THREAD, message.id, message)
      ).rejects.toBeInstanceOf(ValidationError);
      expect(mocks.markMessagesAsReadByToken).not.toHaveBeenCalled();
    });

    it("rejects a postback, which carries no read token", async () => {
      const postback = {
        id: "evt-pb-1",
        raw: makePostbackEvent(),
      } as unknown as LineMessage;

      await expect(
        adapter.markAsRead(DM_THREAD, postback.id, postback)
      ).rejects.toBeInstanceOf(ValidationError);
      expect(mocks.markMessagesAsReadByToken).not.toHaveBeenCalled();
    });

    it("turns a 429 from LINE into AdapterRateLimitError", async () => {
      mocks.markMessagesAsReadByToken.mockRejectedValueOnce(
        new mocks.HTTPFetchError("429 - Too Many Requests", {
          body: "{}",
          status: 429,
        })
      );
      const message = withReadToken("read-1");

      await expect(
        adapter.markAsRead(DM_THREAD, message.id, message)
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });
  });

  describe("openDM", () => {
    const USER_ID = "U1234567890abcdef1234567890abcdef";

    it("returns the DM thread ID for the user", async () => {
      await initialize();

      const threadId = await adapter.openDM(USER_ID);

      expect(threadId).toBe(`line:bot-123:user:${USER_ID}`);
      expect(adapter.decodeThreadId(threadId)).toMatchObject({
        sourceId: USER_ID,
        sourceType: "user",
      });
      expect(adapter.isDM(threadId)).toBeTruthy();
    });

    it("fetches the bot's ID once when the adapter has not seen it yet", async () => {
      const first = await adapter.openDM(USER_ID);
      const second = await adapter.openDM(USER_ID);

      expect(first).toBe(`line:bot-123:user:${USER_ID}`);
      expect(second).toBe(first);
      expect(mocks.getBotInfo).toHaveBeenCalledOnce();
    });

    it("passes on a rate limit from fetching the bot's ID", async () => {
      mocks.getBotInfo.mockRejectedValueOnce(makeRateLimitError());

      await expect(adapter.openDM(USER_ID)).rejects.toBeInstanceOf(
        AdapterRateLimitError
      );
    });

    it.each(["C1234567890abcdef1234567890abcdef", "", "u-123"])(
      "rejects %j, which is not a LINE user ID, without calling LINE",
      async (userId) => {
        await expect(adapter.openDM(userId)).rejects.toBeInstanceOf(
          ValidationError
        );
        expect(mocks.getBotInfo).not.toHaveBeenCalled();
      }
    );
  });

  describe("getUser", () => {
    const USER_ID = "U1234567890abcdef1234567890abcdef";

    it("returns the user's LINE display name and picture", async () => {
      mocks.getProfile.mockResolvedValueOnce({
        displayName: "Alice",
        pictureUrl: "https://profile.line-scdn.net/alice",
        userId: USER_ID,
      });

      await expect(adapter.getUser(USER_ID)).resolves.toStrictEqual({
        avatarUrl: "https://profile.line-scdn.net/alice",
        fullName: "Alice",
        isBot: false,
        userId: USER_ID,
        userName: USER_ID,
      });
      expect(mocks.getProfile).toHaveBeenCalledExactlyOnceWith(USER_ID);
    });

    it("leaves the avatar unset for a user with no profile picture", async () => {
      mocks.getProfile.mockResolvedValueOnce({
        displayName: "Bob",
        userId: USER_ID,
      });

      const user = await adapter.getUser(USER_ID);

      expect(user?.fullName).toBe("Bob");
      expect(user?.avatarUrl).toBeUndefined();
    });

    it("returns null when LINE will not share the profile", async () => {
      mocks.getProfile.mockRejectedValueOnce(
        makeLineError(404, { message: "Not found" })
      );

      await expect(adapter.getUser(USER_ID)).resolves.toBeNull();
    });

    it.each([
      { error: () => makeRateLimitError(), errorClass: AdapterRateLimitError },
      {
        error: () => makeLineError(400, { message: "Invalid userId" }),
        errorClass: ValidationError,
      },
    ])(
      "passes on $errorClass.name instead of returning null",
      async ({ error, errorClass }) => {
        mocks.getProfile.mockRejectedValueOnce(error());

        await expect(adapter.getUser(USER_ID)).rejects.toBeInstanceOf(
          errorClass
        );
      }
    );

    it.each(["", "unknown", "..", "U123"])(
      "rejects the user ID %j before asking LINE",
      async (userId) => {
        await expect(adapter.getUser(userId)).rejects.toBeInstanceOf(
          ValidationError
        );
        expect(mocks.getProfile).not.toHaveBeenCalled();
      }
    );

    it("asks LINE every time, so a renamed user shows the new name", async () => {
      mocks.getProfile
        .mockResolvedValueOnce({ displayName: "Alice", userId: USER_ID })
        .mockResolvedValueOnce({ displayName: "Alicia", userId: USER_ID });

      const before = await adapter.getUser(USER_ID);
      const after = await adapter.getUser(USER_ID);

      expect(before?.fullName).toBe("Alice");
      expect(after?.fullName).toBe("Alicia");
    });
  });

  describe("getLineClient / getClient", () => {
    it("returns the underlying LINE client", () => {
      const client = adapter.getLineClient();
      expect(client).toBeDefined();
    });

    it("getClient returns same client as getLineClient", () => {
      expect(adapter.getClient()).toBe(adapter.getLineClient());
    });
  });

  describe("renderFormatted", () => {
    it("renders an AST as LINE plain text", () => {
      const result = adapter.renderFormatted(
        parseMarkdown("See [docs](https://example.com)")
      );

      expect(result).toBe("See docs (https://example.com)");
    });
  });

  describe("broadcastMessages / multicastMessages", () => {
    const RETRY_KEY = "123e4567-e89b-12d3-a456-426614174000";
    const USER_A = `U${"a".repeat(32)}`;
    const USER_B = `U${"b".repeat(32)}`;

    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.broadcastWithHttpInfo.mockResolvedValue(acceptedResponse("req-b"));
      mocks.multicastWithHttpInfo.mockResolvedValue(acceptedResponse("req-m"));
      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });
      mocks.replyMessage.mockResolvedValue({ sentMessages: [{ id: "r-1" }] });
    });

    it("broadcasts converted messages and returns the request ID", async () => {
      const result = await adapter.broadcastMessages("Hello everyone", {
        retryKey: RETRY_KEY,
      });

      expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledWith(
        { messages: [{ text: "Hello everyone", type: "text" }] },
        RETRY_KEY
      );
      expect(result).toStrictEqual({ messageCount: 1, requestId: "req-b" });
    });

    it("broadcasts several postables in one request", async () => {
      const result = await adapter.broadcastMessages(
        [
          { markdown: "# Title" },
          { raw: "plain" },
          { card: { children: [], title: "Card", type: "card" } },
        ],
        { notificationDisabled: true }
      );

      expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledWith(
        {
          messages: [
            { text: "Title", type: "text" },
            { text: "plain", type: "text" },
            expect.objectContaining({ type: "flex" }),
          ],
          notificationDisabled: true,
        },
        undefined
      );
      expect(result.messageCount).toBe(3);
    });

    it("returns an undefined request ID when LINE omits the header", async () => {
      mocks.broadcastWithHttpInfo.mockResolvedValueOnce(acceptedResponse());

      const result = await adapter.broadcastMessages("Hi");

      expect(result.requestId).toBeUndefined();
    });

    it("rejects more than five messages instead of truncating", async () => {
      await expect(
        adapter.broadcastMessages(["1", "2", "3", "4", "5", "6"])
      ).rejects.toThrow(/at most 5 messages/u);

      expect(mocks.broadcastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("rejects an empty message list", async () => {
      await expect(adapter.broadcastMessages([])).rejects.toBeInstanceOf(
        ValidationError
      );
    });

    it("rejects a retry key that is not a UUID", async () => {
      await expect(
        adapter.broadcastMessages("Hi", { retryKey: "not-a-uuid" })
      ).rejects.toThrow(/retryKey must be a UUID/u);

      expect(mocks.broadcastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("does not consume a pending reply token", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      await adapter.broadcastMessages("Announcement");
      await adapter.postMessage("line:bot-123:user:u-123", "Reply");

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Reply", type: "text" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("maps a 429 broadcast to AdapterRateLimitError", async () => {
      mocks.broadcastWithHttpInfo.mockRejectedValueOnce(makeRateLimitError(12));

      const promise = adapter.broadcastMessages("Hi");

      await expect(promise).rejects.toBeInstanceOf(AdapterRateLimitError);
      await expect(promise).rejects.toMatchObject({ retryAfter: 12 });
    });

    it("propagates other broadcast failures unchanged", async () => {
      mocks.broadcastWithHttpInfo.mockRejectedValueOnce(new Error("boom"));

      await expect(adapter.broadcastMessages("Hi")).rejects.toThrow("boom");
    });

    it("multicasts to the given user IDs", async () => {
      const result = await adapter.multicastMessages(
        [USER_A, USER_B],
        { text: "Hi both" } as never,
        {
          customAggregationUnits: ["promo_a"],
          notificationDisabled: false,
          retryKey: RETRY_KEY,
        }
      );

      expect(mocks.multicastWithHttpInfo).toHaveBeenCalledWith(
        {
          customAggregationUnits: ["promo_a"],
          messages: [{ text: "Hi both", type: "text" }],
          notificationDisabled: false,
          to: [USER_A, USER_B],
        },
        RETRY_KEY
      );
      expect(result).toStrictEqual({
        messageCount: 1,
        recipientCount: 2,
        requestId: "req-m",
      });
    });

    it.each([
      ["no recipients", []],
      ["a malformed user ID", ["u-123"]],
      ["a non-string entry", [USER_A, 42 as never]],
      ["more than 500 recipients", Array.from({ length: 501 }, () => USER_A)],
    ])("rejects multicast with %s", async (_label, userIds) => {
      await expect(
        adapter.multicastMessages(userIds, "Hi")
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.multicastWithHttpInfo).not.toHaveBeenCalled();
    });

    it.each([
      ["two units", ["a", "b"]],
      ["an empty unit", [""]],
      ["a 31-character unit", ["x".repeat(31)]],
      ["a non-string unit", [7 as never]],
    ])("rejects multicast with %s", async (_label, units) => {
      await expect(
        adapter.multicastMessages([USER_A], "Hi", {
          customAggregationUnits: units,
        })
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.multicastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("accepts exactly 500 recipients", async () => {
      const userIds = Array.from({ length: 500 }, () => USER_A);

      const result = await adapter.multicastMessages(userIds, "Hi");

      expect(result.recipientCount).toBe(500);
    });

    it("rejects a quote token in a broadcast before calling LINE", async () => {
      await expect(
        adapter.broadcastMessages({ quoteToken: "qt-1", text: "Hi" } as never)
      ).rejects.toThrow(/not broadcast or multicast/u);

      expect(mocks.broadcastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("rejects a quote token in a multicast before calling LINE", async () => {
      await expect(
        adapter.multicastMessages([USER_A], {
          quoteToken: "qt-1",
          sticker: { packageId: "446", stickerId: "1988" },
        } as never)
      ).rejects.toThrow(/not broadcast or multicast/u);

      expect(mocks.multicastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("maps a 429 multicast to AdapterRateLimitError", async () => {
      mocks.multicastWithHttpInfo.mockRejectedValueOnce(makeRateLimitError());

      await expect(
        adapter.multicastMessages([USER_A], "Hi")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });
  });

  describe("reply", () => {
    const threadId = "line:bot-123:user:u-123";
    let state: ReturnType<typeof createMemoryState>;
    let processMessage: Mock<ChatInstance["processMessage"]>;
    let logger: { debug: Mock; error: Mock; info: Mock; warn: Mock };

    // Delivers a message event and runs the factory the way the Chat SDK
    // does, so its quote token is stored as in production.
    const deliver = async (
      overrides: Partial<LineMessageEvent> = {}
    ): Promise<LineMessage> => {
      await adapter.handleWebhook(
        signedRequest({ destination: "ch-123", events: [makeEvent(overrides)] })
      );
      const factory = processMessage.mock.calls.at(
        -1
      )?.[2] as () => Promise<LineMessage>;
      return factory();
    };

    beforeEach(async () => {
      state = createMemoryState();
      await state.connect();
      processMessage = vi.fn<ChatInstance["processMessage"]>();
      logger = {
        debug: vi.fn<Logger["debug"]>(),
        error: vi.fn<Logger["error"]>(),
        info: vi.fn<Logger["info"]>(),
        warn: vi.fn<Logger["warn"]>(),
      };
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => logger),
        getState: () => state,
        processAction: vi.fn<ChatInstance["processAction"]>(),
        processMessage,
      } as never);
      mocks.replyMessage.mockResolvedValue({
        sentMessages: [{ id: "replied-1" }],
      });
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "pushed-1" }],
      });
    });

    it("quotes the target message through the Reply API", async () => {
      const message = await deliver();

      const result = await adapter.reply(threadId, message.id, "hi");

      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ quoteToken: "qt-1", text: "hi", type: "text" }],
        replyToken: "reply-1",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("quotes a markdown reply", async () => {
      const message = await deliver();

      await adapter.reply(threadId, message.id, { markdown: "**hi**" });

      expect(repliedMessages()).toStrictEqual([
        { quoteToken: "qt-1", text: "hi", type: "text" },
      ]);
    });

    it("quotes only the first part of a reply split for length", async () => {
      const message = await deliver();

      await adapter.reply(threadId, message.id, "a".repeat(6000));

      expect(repliedMessages()).toStrictEqual([
        { quoteToken: "qt-1", text: "a".repeat(5000), type: "text" },
        { text: "a".repeat(1000), type: "text" },
      ]);
    });

    it("quotes a sticker reply", async () => {
      const message = await deliver();

      await adapter.reply(threadId, message.id, {
        sticker: { packageId: "446", stickerId: "1988" },
      });

      expect(repliedMessages()).toStrictEqual([
        {
          packageId: "446",
          quoteToken: "qt-1",
          stickerId: "1988",
          type: "sticker",
        },
      ]);
    });

    it.each([
      ["a card", { card: { children: [], title: "Card", type: "card" } }],
      [
        "an image",
        {
          image: {
            originalContentUrl: "https://example.com/original.jpg",
            previewImageUrl: "https://example.com/preview.jpg",
          },
        },
      ],
    ])(
      "sends %s unquoted, since LINE cannot quote it",
      async (_label, postable) => {
        const message = await deliver();

        await adapter.reply(threadId, message.id, postable as never);

        const [sent] = repliedMessages();
        expect(sent).toBeDefined();
        expect(sent).not.toHaveProperty("quoteToken");
      }
    );

    it("keeps an explicit quote token over the stored one", async () => {
      const message = await deliver();

      await adapter.reply(threadId, message.id, {
        quoteToken: "explicit",
        text: "hi",
      });

      expect(repliedMessages()).toStrictEqual([
        { quoteToken: "explicit", text: "hi", type: "text" },
      ]);
    });

    it("sends unquoted when the message ID is unknown", async () => {
      await deliver();

      await adapter.reply(threadId, "evt-unknown", "hi");

      expect(repliedMessages()).toStrictEqual([{ text: "hi", type: "text" }]);
    });

    it("does not use a quote token in a chat other than its own", async () => {
      const message = await deliver();

      await adapter.reply("line:bot-123:group:g-1", message.id, "hi");

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "hi", type: "text" }],
        to: "g-1",
      });
    });

    it("sends unquoted when the state adapter cannot be read", async () => {
      const message = await deliver();
      vi.spyOn(state, "get").mockRejectedValue(new Error("state down"));

      await expect(
        adapter.reply(threadId, message.id, "hi")
      ).resolves.toMatchObject({ id: "replied-1" });

      expect(repliedMessages()).toStrictEqual([{ text: "hi", type: "text" }]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Failed to read a quote token",
        expect.objectContaining({ messageId: message.id, threadId })
      );
    });

    it("still hands the message on when the quote token cannot be stored", async () => {
      vi.spyOn(state, "set").mockRejectedValue(new Error("state down"));

      await expect(deliver()).resolves.toMatchObject({
        id: "evt-1",
        quoteToken: "qt-1",
        text: "hello",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        "Failed to store a quote token",
        expect.objectContaining({ messageId: "evt-1", threadId })
      );
    });

    it("writes nothing to state for a message without a quote token", async () => {
      const set = vi.spyOn(state, "set");

      await deliver({ message: { id: "msg-1", text: "hello", type: "text" } });

      expect(set).not.toHaveBeenCalled();
    });

    const sendWorking = {
      postMessage: () => adapter.postMessage(threadId, "Working..."),
      stream: () => adapter.stream(threadId, createSingleChunk("Working...")),
    };

    it.each(Object.entries(sendWorking))(
      "quotes a message the bot sent with %s",
      async (_label, send) => {
        mocks.pushMessage.mockResolvedValueOnce({
          sentMessages: [{ id: "bot-1", quoteToken: "bot-qt" }],
        });
        const sent = await send();

        await adapter.reply(threadId, sent.id, "follow up");

        expect(mocks.pushMessage).toHaveBeenLastCalledWith({
          messages: [{ quoteToken: "bot-qt", text: "follow up", type: "text" }],
          to: "u-123",
        });
      }
    );

    it.each(Object.entries(sendWorking))(
      "still resolves %s when the sent message's quote token cannot be stored",
      async (_label, send) => {
        mocks.pushMessage.mockResolvedValueOnce({
          sentMessages: [{ id: "bot-1", quoteToken: "bot-qt" }],
        });
        vi.spyOn(state, "set").mockRejectedValue(new Error("state down"));

        await expect(send()).resolves.toMatchObject({ id: "bot-1" });
        expect(logger.warn).toHaveBeenCalledWith(
          "Failed to store a quote token",
          expect.objectContaining({ messageId: "bot-1", threadId })
        );
      }
    );

    it.each([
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
        "a location",
        {
          location: {
            address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
            latitude: 35.67966,
            longitude: 139.73669,
            title: "my location",
          },
        },
      ],
    ])(
      "writes nothing to state when LINE returns no quote token for %s",
      async (_label, postable) => {
        mocks.pushMessage.mockResolvedValueOnce({
          sentMessages: [{ id: "bot-1" }],
        });
        const set = vi.spyOn(state, "set");

        await adapter.postMessage(threadId, postable as never);

        expect(set).not.toHaveBeenCalled();
      }
    );
  });

  describe("unsupported uploads", () => {
    const UPLOAD_WARNING =
      "LINE cannot upload files or attachments; they were not sent";
    const USER_A = `U${"a".repeat(32)}`;
    const file = { data: Buffer.from("x"), filename: "a.txt" };
    const attachment = {
      type: "image" as const,
      url: "https://example.com/a.png",
    };
    let warn: Mock<Logger["warn"]>;

    beforeEach(async () => {
      warn = vi.fn<Logger["warn"]>();
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn,
        })),
      } as never);
      mocks.pushMessage.mockResolvedValue({ sentMessages: [{ id: "p-1" }] });
      mocks.broadcastWithHttpInfo.mockResolvedValue(acceptedResponse("req-b"));
      mocks.multicastWithHttpInfo.mockResolvedValue(acceptedResponse("req-m"));
    });

    it.each([
      [
        "attachments",
        { attachments: [attachment] },
        { attachments: 1, files: 0 },
      ],
      ["files", { files: [file, file] }, { attachments: 0, files: 2 }],
      [
        "both",
        { attachments: [attachment], files: [file] },
        { attachments: 1, files: 1 },
      ],
    ])("warns when postMessage drops %s", async (_label, uploads, counts) => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        markdown: "See this",
        ...uploads,
      } as never);

      expect(mocks.pushMessage).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(UPLOAD_WARNING, counts);
    });

    it("does not warn when nothing is dropped", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        attachments: [],
        markdown: "Plain",
      } as never);

      expect(warn).not.toHaveBeenCalled();
    });

    it("warns with the totals across every broadcast postable", async () => {
      await adapter.broadcastMessages([
        { attachments: [attachment], raw: "one" },
        { files: [file], markdown: "two" },
        "three",
      ] as never);

      expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(UPLOAD_WARNING, {
        attachments: 1,
        files: 1,
      });
    });

    it("warns when a multicast drops attachments or files", async () => {
      await adapter.multicastMessages([USER_A], {
        attachments: [attachment, attachment],
        files: [file],
        markdown: "Hi",
      } as never);

      expect(mocks.multicastWithHttpInfo).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(UPLOAD_WARNING, {
        attachments: 2,
        files: 1,
      });
    });
  });

  describe("postMessage LINE-native postables", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
      mocks.pushMessage.mockResolvedValue({
        sentMessages: [{ id: "pushed-1", quoteToken: "sent-qt" }],
      });
      mocks.replyMessage.mockResolvedValue({
        sentMessages: [{ id: "replied-1" }],
      });
    });

    const audio = {
      duration: 12_000,
      originalContentUrl: "https://example.com/audio.m4a",
    };

    it("sends a native audio message via push", async () => {
      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        audio,
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [
          {
            duration: 12_000,
            originalContentUrl: "https://example.com/audio.m4a",
            type: "audio",
          },
        ],
        to: "u-123",
      });
      expect(result.id).toBe("pushed-1");
      expect(result.raw.type === "message" && result.raw.message.type).toBe(
        "audio"
      );
    });

    it("sends a native audio message via reply when a token is available", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        audio,
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ ...audio, type: "audio" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("falls back to push for audio when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      await adapter.postMessage("line:bot-123:user:u-123", { audio });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...audio, type: "audio" }],
        to: "u-123",
      });
    });

    it.each([
      [
        "http URL",
        { ...audio, originalContentUrl: "http://example.com/a.m4a" },
      ],
      ["empty URL", { ...audio, originalContentUrl: "" }],
      ["non-URL", { ...audio, originalContentUrl: "not a url" }],
      ["zero duration", { ...audio, duration: 0 }],
      ["negative duration", { ...audio, duration: -1 }],
      ["fractional duration", { ...audio, duration: 1.5 }],
      ["infinite duration", { ...audio, duration: Number.POSITIVE_INFINITY }],
      ["NaN duration", { ...audio, duration: Number.NaN }],
    ])("rejects audio with %s before calling LINE", async (_label, bad) => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { audio: bad })
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    const sticker = { packageId: "446", stickerId: "1988" };

    it("sends a native sticker message via push", async () => {
      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        sticker,
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ packageId: "446", stickerId: "1988", type: "sticker" }],
        to: "u-123",
      });
      expect(result.id).toBe("pushed-1");
    });

    it("sends a native sticker message via reply when a token is available", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        sticker,
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ ...sticker, type: "sticker" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("falls back to push for a sticker when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      await adapter.postMessage("line:bot-123:user:u-123", { sticker });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...sticker, type: "sticker" }],
        to: "u-123",
      });
    });

    it("quotes an inbound sticker with a sticker", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        quoteToken: "qt-stk",
        sticker,
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...sticker, quoteToken: "qt-stk", type: "sticker" }],
        to: "u-123",
      });
    });

    it.each([
      ["a missing packageId", { stickerId: "1988" }],
      ["a missing stickerId", { packageId: "446" }],
      ["a non-decimal ID", { packageId: "446", stickerId: "cat" }],
      ["a sender-text resource type", { ...sticker, resourceType: "MESSAGE" }],
      ["a non-string resource type", { ...sticker, resourceType: 42 }],
    ])("rejects a sticker with %s before calling LINE", async (_label, bad) => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          sticker: bad,
        } as never)
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it("propagates provider failures for sticker sends", async () => {
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { sticker })
      ).rejects.toThrow("LINE is down");
    });

    const location = {
      address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
      latitude: 35.67966,
      longitude: 139.73669,
      title: "my location",
    };

    it("sends a native location message via push", async () => {
      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        location,
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...location, type: "location" }],
        to: "u-123",
      });
      expect(result.id).toBe("pushed-1");
    });

    it("sends a native location message via reply when a token is available", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        location,
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ ...location, type: "location" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(result.id).toBe("replied-1");
    });

    it("falls back to push for a location when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      await adapter.postMessage("line:bot-123:user:u-123", { location });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...location, type: "location" }],
        to: "u-123",
      });
    });

    it.each([
      ["an empty title", { ...location, title: "" }],
      ["a missing address", { ...location, address: undefined }],
      ["a latitude past the pole", { ...location, latitude: 91 }],
      ["a longitude past the antimeridian", { ...location, longitude: 181 }],
      ["a NaN latitude", { ...location, latitude: Number.NaN }],
    ])(
      "rejects a location with %s before calling LINE",
      async (_label, bad) => {
        await expect(
          adapter.postMessage("line:bot-123:user:u-123", {
            location: bad,
          } as never)
        ).rejects.toBeInstanceOf(ValidationError);

        expect(mocks.pushMessage).not.toHaveBeenCalled();
        expect(mocks.replyMessage).not.toHaveBeenCalled();
      }
    );

    it("rejects a quote token on a location send before calling LINE", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          location,
          quoteToken: "qt-1",
        } as never)
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("propagates provider failures for location sends", async () => {
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { location })
      ).rejects.toThrow("LINE is down");
    });

    it("maps a 429 on a location send to AdapterRateLimitError", async () => {
      mocks.pushMessage.mockRejectedValueOnce(makeRateLimitError(3));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { location })
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    const emojis = [
      { emojiId: "001", index: 6, productId: "5ac1bfd5040ab15980c9b435" },
    ];

    it("sends emoji as a textV2 message via push", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        emojis,
        text: "Hello $",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [
          {
            substitution: {
              emoji0: {
                emojiId: "001",
                productId: "5ac1bfd5040ab15980c9b435",
                type: "emoji",
              },
            },
            text: "Hello {emoji0}",
            type: "textV2",
          },
        ],
        to: "u-123",
      });
    });

    it("sends emoji to a 1:1 chat, where only mentions are barred", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        emojis,
        text: "Hello $",
      });

      expect(mocks.pushMessage).toHaveBeenCalledOnce();

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          emojis: [
            { emojiId: "001", index: 7, productId: "5ac1bfd5040ab15980c9b435" },
          ],
          mentions: [{ index: 0, length: 6, userId: "U1" }],
          text: "@Alice $",
        })
      ).rejects.toThrow(/1:1 chats/u);
    });

    it("sends emoji via reply when a token is available", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      await adapter.postMessage("line:bot-123:user:u-123", {
        emojis,
        text: "Hello $",
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [expect.objectContaining({ type: "textV2" })],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("falls back to push for emoji when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      await adapter.postMessage("line:bot-123:user:u-123", {
        emojis,
        text: "Hello $",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [expect.objectContaining({ type: "textV2" })],
        to: "u-123",
      });
    });

    it("rejects an emoji that does not line up with a $ before calling LINE", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          emojis,
          text: "Hello there",
        })
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it("broadcasts emoji, which LINE renders outside a reply", async () => {
      mocks.broadcastWithHttpInfo.mockResolvedValue(acceptedResponse("req-1"));

      await adapter.broadcastMessages({ emojis, text: "Hello $" });

      expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [expect.objectContaining({ type: "textV2" })],
        }),
        undefined
      );
    });

    const media = {
      originalContentUrl: "https://example.com/original.mp4",
      previewImageUrl: "https://example.com/preview.jpg",
    };

    it.each([
      ["image", "image", { image: media }],
      ["video", "video", { video: media }],
      ["audio", "audio", { audio }],
      ["location", "location", { location }],
      [
        "sticker",
        "sticker",
        { sticker: { packageId: "446", stickerId: "1988" } },
      ],
      ["text", "text", { text: "Hello" }],
      ["markdown", "text", { markdown: "**Hi**" }],
      [
        "flex",
        "text",
        {
          flex: {
            altText: "Card",
            contents: {
              body: { contents: [], layout: "vertical", type: "box" },
              type: "bubble",
            },
          },
        },
      ],
    ])(
      "reports a sent %s postable as raw.message.type %s",
      async (_label, expectedType, postable) => {
        const result = await adapter.postMessage(
          "line:bot-123:user:u-123",
          postable as never
        );

        expect(result.raw.type === "message" && result.raw.message.type).toBe(
          expectedType
        );
      }
    );

    it.each(["image", "video"] as const)(
      "sends a native %s message via push",
      async (type) => {
        const result = await adapter.postMessage("line:bot-123:user:u-123", {
          [type]: media,
        } as never);

        expect(mocks.pushMessage).toHaveBeenCalledWith({
          messages: [{ ...media, type }],
          to: "u-123",
        });
        expect(result.id).toBe("pushed-1");
      }
    );

    it.each(["image", "video"] as const)(
      "sends a native %s message via reply when a token is available",
      async (type) => {
        await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

        await adapter.postMessage("line:bot-123:user:u-123", {
          [type]: media,
        } as never);

        expect(mocks.replyMessage).toHaveBeenCalledWith({
          messages: [{ ...media, type }],
          replyToken: "fresh-reply-token",
        });
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it("falls back to push for an image when the reply token is rejected", async () => {
      await seedReplyToken(adapter, { replyToken: "stale-reply-token" });
      mocks.replyMessage.mockRejectedValueOnce(makeReplyTokenError());

      await adapter.postMessage("line:bot-123:user:u-123", { image: media });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ ...media, type: "image" }],
        to: "u-123",
      });
    });

    it.each([
      [
        "a missing previewImageUrl",
        { originalContentUrl: media.originalContentUrl },
      ],
      [
        "an http URL",
        { ...media, originalContentUrl: "http://example.com/o.mp4" },
      ],
      ["an empty URL", { ...media, previewImageUrl: "" }],
      ["a non-object", "https://example.com/o.mp4"],
    ])("rejects a video with %s before calling LINE", async (_label, bad) => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { video: bad } as never)
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it("propagates provider failures for image sends", async () => {
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { image: media })
      ).rejects.toThrow("LINE is down");
    });

    it("maps a 429 on a video send to AdapterRateLimitError", async () => {
      mocks.pushMessage.mockRejectedValueOnce(makeRateLimitError(3));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { video: media })
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    it.each(["image", "video"] as const)(
      "broadcasts and multicasts a %s postable",
      async (type) => {
        mocks.broadcastWithHttpInfo.mockResolvedValue(
          acceptedResponse("req-1")
        );
        mocks.multicastWithHttpInfo.mockResolvedValue(
          acceptedResponse("req-2")
        );

        await adapter.broadcastMessages({ [type]: media } as never);
        await adapter.multicastMessages(["U1234567890abcdef1234567890abcdef"], {
          [type]: media,
        } as never);

        expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledWith(
          expect.objectContaining({ messages: [{ ...media, type }] }),
          undefined
        );
        expect(mocks.multicastWithHttpInfo).toHaveBeenCalledWith(
          expect.objectContaining({ messages: [{ ...media, type }] }),
          undefined
        );
      }
    );

    it("splits a text over 5000 characters instead of rejecting it", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", "a".repeat(5001));

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          { text: "a".repeat(5000), type: "text" },
          { text: "a", type: "text" },
        ],
        to: "u-123",
      });
    });

    it("sends a long post as a reply of five messages and a push of the rest", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });
      const words = Array.from({ length: 5000 }, (_, index) => `w${index}`);

      const result = await adapter.postMessage("line:bot-123:user:u-123", {
        markdown: words.join(" "),
      });

      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: expect.any(Array),
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: expect.any(Array),
        to: "u-123",
      });
      const [[{ messages: replied }]] = mocks.replyMessage.mock.calls;
      const [[{ messages: pushed }]] = mocks.pushMessage.mock.calls;
      expect(replied).toHaveLength(5);
      expect(pushed).toHaveLength(1);
      expect(result.id).toBe("replied-1");
    });

    it("splits a long post into text messages within LINE's limit, in order", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });
      const words = Array.from({ length: 5000 }, (_, index) => `w${index}`);

      await adapter.postMessage("line:bot-123:user:u-123", {
        markdown: words.join(" "),
      });

      const [[{ messages: replied }]] = mocks.replyMessage.mock.calls;
      const [[{ messages: pushed }]] = mocks.pushMessage.mock.calls;
      const texts = [...replied, ...pushed].map((message) => {
        expect(message.type).toBe("text");
        return (message as messagingApi.TextMessage).text;
      });
      expect(texts.every((text) => text.length <= 5000)).toBeTruthy();
      expect(texts.join(" ").split(" ")).toStrictEqual(words);
    });

    it.each([
      ["an empty string", ""],
      ["Markdown that renders to nothing", { markdown: "---" }],
      [
        "an empty Markdown post that only carries files",
        {
          files: [{ data: Buffer.from("x"), filename: "a.txt" }],
          markdown: "",
        },
      ],
    ])(
      "refuses %s without spending the reply token",
      async (_name, message) => {
        await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

        await expect(
          adapter.postMessage("line:bot-123:user:u-123", message as never)
        ).rejects.toBeInstanceOf(ValidationError);

        expect(mocks.replyMessage).not.toHaveBeenCalled();
        expect(mocks.pushMessage).not.toHaveBeenCalled();

        await adapter.postMessage("line:bot-123:user:u-123", "Hello");

        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [{ text: "Hello", type: "text" }],
          replyToken: "fresh-reply-token",
        });
      }
    );

    it("propagates provider failures for audio sends", async () => {
      mocks.pushMessage.mockRejectedValueOnce(new Error("LINE is down"));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { audio })
      ).rejects.toThrow("LINE is down");
    });

    it("maps a 429 on an audio send to AdapterRateLimitError", async () => {
      mocks.pushMessage.mockRejectedValueOnce(makeRateLimitError(3));

      await expect(
        adapter.postMessage("line:bot-123:user:u-123", { audio })
      ).rejects.toBeInstanceOf(AdapterRateLimitError);
    });

    it("exposes the sent message's quote token on the raw result", async () => {
      const result = await adapter.postMessage(
        "line:bot-123:user:u-123",
        "Hello"
      );

      expect(
        result.raw.type === "message" && result.raw.message.quoteToken
      ).toBe("sent-qt");
    });

    it("carries a quote token on a text send via push", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        quoteToken: "qt-1",
        text: "Quoting you",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ quoteToken: "qt-1", text: "Quoting you", type: "text" }],
        to: "u-123",
      });
    });

    it("carries a quote token on a text send via reply", async () => {
      await seedReplyToken(adapter, { replyToken: "fresh-reply-token" });

      await adapter.postMessage("line:bot-123:user:u-123", {
        quoteToken: "qt-1",
        text: "Quoting you",
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ quoteToken: "qt-1", text: "Quoting you", type: "text" }],
        replyToken: "fresh-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("carries a quote token on markdown and raw sends", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        markdown: "**bold**",
        quoteToken: "qt-md",
      });
      await adapter.postMessage("line:bot-123:user:u-123", {
        quoteToken: "qt-raw",
        raw: "raw",
      });

      expect(mocks.pushMessage).toHaveBeenNthCalledWith(1, {
        messages: [{ quoteToken: "qt-md", text: "bold", type: "text" }],
        to: "u-123",
      });
      expect(mocks.pushMessage).toHaveBeenNthCalledWith(2, {
        messages: [{ quoteToken: "qt-raw", text: "raw", type: "text" }],
        to: "u-123",
      });
    });

    it("rejects a quote token on a card instead of sending unquoted", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          card: { children: [], title: "Card", type: "card" },
          quoteToken: "qt-1",
        } as never)
      ).rejects.toThrow(/cannot quote/u);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects a quote token on audio", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          audio,
          quoteToken: "qt-1",
        } as never)
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects an empty quote token", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          quoteToken: "",
          text: "hi",
        })
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("encodes mentions as a textV2 message via push", async () => {
      await adapter.postMessage("line:bot-123:group:g-1", {
        mentions: [{ index: 6, length: 6, userId: "U-alice" }],
        text: "Hello @Alice!",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [
          {
            substitution: {
              mention0: {
                mentionee: { type: "user", userId: "U-alice" },
                type: "mention",
              },
            },
            text: "Hello {mention0}!",
            type: "textV2",
          },
        ],
        to: "g-1",
      });
    });

    it("encodes mentions via reply and keeps the quote token", async () => {
      await seedReplyToken(adapter, {
        replyToken: "group-reply-token",
        source: { groupId: "g-1", type: "group", userId: "u-123" },
      });

      await adapter.postMessage("line:bot-123:group:g-1", {
        mentions: [{ all: true, index: 0, length: 4 }],
        quoteToken: "qt-1",
        text: "@all look",
      });

      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [
          {
            quoteToken: "qt-1",
            substitution: {
              mention0: { mentionee: { type: "all" }, type: "mention" },
            },
            text: "{mention0} look",
            type: "textV2",
          },
        ],
        replyToken: "group-reply-token",
      });
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects mentions in a 1:1 chat before calling LINE", async () => {
      await expect(
        adapter.postMessage("line:bot-123:user:u-123", {
          mentions: [{ index: 0, length: 2, userId: "U-alice" }],
          text: "@A hi",
        })
      ).rejects.toThrow(/1:1 chats/u);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it("allows mentions in rooms", async () => {
      await adapter.postMessage("line:bot-123:room:r-1", {
        mentions: [{ index: 0, length: 2, userId: "U-alice" }],
        text: "@A hi",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [expect.objectContaining({ type: "textV2" })],
        to: "r-1",
      });
    });

    it("rejects mentions on markdown instead of sending plain text", async () => {
      await expect(
        adapter.postMessage("line:bot-123:group:g-1", {
          markdown: "Hello @Alice",
          mentions: [{ index: 6, length: 6, userId: "U-alice" }],
        } as never)
      ).rejects.toThrow(/cannot encode mentions/u);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects mentions on cards and audio", async () => {
      const mentions = [{ index: 0, length: 1, userId: "U-alice" }];

      await expect(
        adapter.postMessage("line:bot-123:group:g-1", {
          card: { children: [], title: "Card", type: "card" },
          mentions,
        } as never)
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        adapter.postMessage("line:bot-123:group:g-1", {
          audio,
          mentions,
        } as never)
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("rejects a mention that points outside the text", async () => {
      await expect(
        adapter.postMessage("line:bot-123:group:g-1", {
          mentions: [{ index: 10, length: 5, userId: "U-alice" }],
          text: "short",
        })
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.pushMessage).not.toHaveBeenCalled();
    });

    it("still sends plain text when mentions is an empty array", async () => {
      await adapter.postMessage("line:bot-123:user:u-123", {
        mentions: [],
        text: "plain",
      });

      expect(mocks.pushMessage).toHaveBeenCalledWith({
        messages: [{ text: "plain", type: "text" }],
        to: "u-123",
      });
    });

    it("rejects mentions in broadcast and multicast", async () => {
      const postable = {
        mentions: [{ index: 0, length: 2, userId: "U-alice" }],
        text: "@A hi",
      };

      await expect(adapter.broadcastMessages(postable)).rejects.toThrow(
        /not broadcast or multicast/u
      );
      await expect(
        adapter.multicastMessages([`U${"a".repeat(32)}`], ["plain", postable])
      ).rejects.toBeInstanceOf(ValidationError);

      expect(mocks.broadcastWithHttpInfo).not.toHaveBeenCalled();
      expect(mocks.multicastWithHttpInfo).not.toHaveBeenCalled();
    });

    it("broadcasts audio alongside text", async () => {
      mocks.broadcastWithHttpInfo.mockResolvedValue(acceptedResponse("req-a"));

      const result = await adapter.broadcastMessages(["Listen", { audio }]);

      expect(mocks.broadcastWithHttpInfo).toHaveBeenCalledWith(
        {
          messages: [
            { text: "Listen", type: "text" },
            { ...audio, type: "audio" },
          ],
        },
        undefined
      );
      expect(result.messageCount).toBe(2);
    });
  });

  describe("parseMessage LINE-native fields", () => {
    beforeEach(async () => {
      await adapter.initialize({
        getLogger: vi.fn<() => Partial<Logger>>(() => ({
          debug: vi.fn<Logger["debug"]>(),
          error: vi.fn<Logger["error"]>(),
          info: vi.fn<Logger["info"]>(),
          warn: vi.fn<Logger["warn"]>(),
        })),
      } as never);
    });

    it("returns a LineMessage carrying the quote token", () => {
      const message = adapter.parseMessage(makeEvent());

      expect(message).toBeInstanceOf(LineMessage);
      expect(message.quoteToken).toBe("qt-1");
      expect(message.mentions).toStrictEqual([]);
      expect(message).toMatchObject({ isMention: false });
    });

    it("decodes the mentionees array into mentions", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: {
            id: "msg-1",
            mention: {
              mentionees: [
                {
                  index: 0,
                  isSelf: false,
                  length: 6,
                  type: "user",
                  userId: "U-alice",
                },
                { index: 7, length: 4, type: "all" },
                { index: 12, length: 4, type: "user" },
              ],
            },
            quoteToken: "qt-2",
            text: "@Alice @All @Bob hi",
            type: "text",
          },
          source: { groupId: "g-1", type: "group", userId: "u-123" },
        })
      );

      expect(message.mentions).toStrictEqual([
        { index: 0, isSelf: false, length: 6, type: "user", userId: "U-alice" },
        { index: 7, length: 4, type: "all" },
        { index: 12, length: 4, type: "user" },
      ]);
      expect(message).toMatchObject({ isMention: false });
    });

    it("marks the message as a mention when the bot is mentioned", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: {
            id: "msg-1",
            mention: {
              mentionees: [{ index: 0, isSelf: true, length: 4, type: "user" }],
            },
            quoteToken: "qt-3",
            text: "@Bot hello",
            type: "text",
          },
          source: { groupId: "g-1", type: "group", userId: "u-123" },
        })
      );

      expect(message.isMention).toBeTruthy();
      expect(message.mentions[0]?.isSelf).toBeTruthy();
    });

    it("drops malformed mentionees without failing the message", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: {
            id: "msg-1",
            mention: {
              mentionees: [
                { index: "0", length: 4, type: "user" },
                null,
                { index: 5, length: 3, type: "unknown" },
                { index: 9, length: 2, type: "user", userId: "U-ok" },
              ] as never,
            },
            text: "@Bot @x @ok",
            type: "text",
          },
        })
      );

      expect(message.mentions).toStrictEqual([
        { index: 9, length: 2, type: "user", userId: "U-ok" },
      ]);
    });

    it("keeps the quote token on media messages and leaves mentions empty", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: { id: "img-1", quoteToken: "qt-img", type: "image" },
        })
      );

      expect(message.mentions).toStrictEqual([]);
      expect(message.quoteToken).toBe("qt-img");
    });

    it("carries LINE's read token", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: {
            id: "msg-1",
            markAsReadToken: "read-1",
            text: "hello",
            type: "text",
          },
        })
      );

      expect(message.markAsReadToken).toBe("read-1");
    });

    it("leaves markAsReadToken unset when LINE sends an empty one", () => {
      const message = adapter.parseMessage(
        makeEvent({
          message: {
            id: "msg-1",
            markAsReadToken: "",
            text: "hello",
            type: "text",
          },
        })
      );

      expect(message.markAsReadToken).toBeUndefined();
    });

    it("leaves quoteToken unset when LINE sends none", () => {
      const message = adapter.parseMessage(
        makeEvent({ message: { id: "loc-1", type: "location" } })
      );

      expect(message.quoteToken).toBeUndefined();
    });
  });
});
