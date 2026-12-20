/* eslint-disable max-classes-per-file */
import crypto from "node:crypto";
import { once } from "node:events";

import { ValidationError } from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import type {
  HTTPFetchError,
  LineBotClient,
  messagingApi,
} from "@line/bot-sdk";
import { Card, CardText, Chat } from "chat";
import type { AdapterPostableMessage, Message, Thread } from "chat";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createLineAdapter, linePostable } from "../src/index.js";
import type {
  LineEvent,
  LineLifecycleRawEvent,
  LineMessageEvent,
  LinePostableMessage,
  LinePostbackEvent,
  LineUnsendEvent,
} from "../src/types.js";
import { installedChatIsAtLeast } from "./chat-version.js";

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
    getBotInfo: vi.fn<LineBotClient["getBotInfo"]>(),
    markMessagesAsReadByToken:
      vi.fn<LineBotClient["markMessagesAsReadByToken"]>(),
    pushMessage: vi.fn<LineBotClient["pushMessage"]>(),
    replyMessage: vi.fn<LineBotClient["replyMessage"]>(),
    showLoadingAnimation: vi.fn<LineBotClient["showLoadingAnimation"]>(),
  };
});

vi.mock(import("@line/bot-sdk"), () => {
  class MockLineBotClient {
    getBotInfo = mocks.getBotInfo;
    markMessagesAsReadByToken = mocks.markMessagesAsReadByToken;
    pushMessage = mocks.pushMessage;
    replyMessage = mocks.replyMessage;
    showLoadingAnimation = mocks.showLoadingAnimation;

    static fromChannelAccessToken = () => new MockLineBotClient();
  }

  return {
    HTTPFetchError: mocks.HTTPFetchError as unknown as typeof HTTPFetchError,
    LineBotClient: MockLineBotClient as unknown as typeof LineBotClient,
  };
});

const CHANNEL_SECRET = "test-secret";
const BOT_USER_ID = "Ubot00000000000000000000000000000";
const GROUP_ID = "Cgroup0000000000000000000000000000";
const SENDER_ID = "Usender000000000000000000000000000";
const DM_USER_ID = "U1234567890abcdef1234567890abcdef";
const BOT_MENTION = "@linebot";

const botMention: NonNullable<LineMessageEvent["message"]["mention"]> = {
  mentionees: [
    {
      index: 0,
      isSelf: true,
      length: BOT_MENTION.length,
      type: "user",
      userId: BOT_USER_ID,
    },
  ],
};

const FIRST_CHAT_VERSION_WITH_HISTORY = { major: 4, minor: 20 };
const FIRST_CHAT_VERSION_WITH_DIRECT_MESSAGES = { major: 4, minor: 20 };
const FIRST_CHAT_VERSION_WITH_CONCURRENCY = { major: 4, minor: 25 };
const FIRST_CHAT_VERSION_WITH_ATTACHMENT_REHYDRATION = { major: 4, minor: 27 };
const FIRST_CHAT_VERSION_WITH_MESSAGE_DELETES = { major: 4, minor: 37 };
const FIRST_CHAT_VERSION_WITH_READ_RECEIPTS = { major: 4, minor: 38 };
const FIRST_CHAT_VERSION_WITH_THREAD_LOOKUP = { major: 4, minor: 27 };
const FIRST_CHAT_VERSION_WITH_REPLIES = { major: 4, minor: 38 };

const chatKeepsThreadHistory = (): boolean =>
  installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_HISTORY);

let eventCount = 0;

const nextEventNumber = (): number => {
  eventCount += 1;
  return eventCount;
};

const makeGroupTextEvent = (
  text: string,
  mention?: LineMessageEvent["message"]["mention"],
  markAsReadToken?: string
): LineMessageEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    message: {
      id: `msg-${number}`,
      markAsReadToken,
      mention,
      quoteToken: `quote-${number}`,
      text,
      type: "text",
    },
    mode: "active",
    replyToken: `reply-token-${number}`,
    source: { groupId: GROUP_ID, type: "group", userId: SENDER_ID },
    timestamp: Date.now(),
    type: "message",
    webhookEventId: `event-${number}`,
  };
};

const makeDmTextEvent = (text: string): LineMessageEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    message: {
      id: `msg-${number}`,
      quoteToken: `quote-${number}`,
      text,
      type: "text",
    },
    mode: "active",
    replyToken: `reply-token-${number}`,
    source: { type: "user", userId: DM_USER_ID },
    timestamp: Date.now(),
    type: "message",
    webhookEventId: `event-${number}`,
  };
};

const makeGroupImageEvent = (): LineMessageEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    message: {
      contentProvider: { type: "line" },
      id: `img-${number}`,
      type: "image",
    },
    mode: "active",
    replyToken: `reply-token-${number}`,
    source: { groupId: GROUP_ID, type: "group", userId: SENDER_ID },
    timestamp: Date.now(),
    type: "message",
    webhookEventId: `event-${number}`,
  };
};

const makePostbackEvent = (data: string): LinePostbackEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    mode: "active",
    postback: { data },
    replyToken: `reply-token-${number}`,
    source: { type: "user", userId: SENDER_ID },
    timestamp: Date.now(),
    type: "postback",
    webhookEventId: `event-${number}`,
  };
};

const GROUP_CHANNEL_ID = `line:${BOT_USER_ID}:group:${GROUP_ID}`;
const NEWCOMER_ID = "Unewcomer000000000000000000000000";
const SECOND_NEWCOMER_ID = "Usecond0000000000000000000000000000";

const makeLifecycleEvent = (
  overrides: Partial<LineLifecycleRawEvent> &
    Pick<LineLifecycleRawEvent, "type">
): LineLifecycleRawEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    mode: "active",
    replyToken: `reply-token-${number}`,
    source: { groupId: GROUP_ID, type: "group" },
    timestamp: Date.now(),
    webhookEventId: `event-${number}`,
    ...overrides,
  };
};

const makeMemberJoinedEvent = (
  userIds: (string | undefined)[],
  overrides: Partial<LineLifecycleRawEvent> = {}
): LineLifecycleRawEvent =>
  makeLifecycleEvent({
    joined: {
      members: userIds.map((userId) => ({ type: "user", userId })),
    },
    type: "memberJoined",
    ...overrides,
  });

const makeUnsendEvent = (
  messageId: string,
  overrides: Partial<LineUnsendEvent> = {}
): LineUnsendEvent => {
  const number = nextEventNumber();
  return {
    deliveryContext: { isRedelivery: false },
    mode: "active",
    source: { groupId: GROUP_ID, type: "group", userId: SENDER_ID },
    timestamp: Date.now(),
    type: "unsend",
    unsend: { messageId },
    webhookEventId: `event-${number}`,
    ...overrides,
  };
};

const createBot = (
  overrides: {
    concurrency?: "queue" | "concurrent";
    state?: ReturnType<typeof createMemoryState>;
  } = {}
) =>
  new Chat({
    adapters: {
      line: createLineAdapter({
        channelAccessToken: "test-token",
        channelSecret: CHANNEL_SECRET,
      }),
    },
    logger: "error",
    state: createMemoryState(),
    userName: "linebot",
    ...overrides,
  });

// Redis and Postgres state adapters store a queued message as JSON; the
// memory adapter keeps the object, so the round trip is made here.
const createQueueingBot = () => {
  const state = createMemoryState();
  const enqueue = state.enqueue.bind(state);
  state.enqueue = (threadId, entry, maxSize) => {
    const serialized = JSON.stringify(entry);
    return enqueue(threadId, JSON.parse(serialized), maxSize);
  };
  return createBot({ concurrency: "queue", state });
};

let bot: ReturnType<typeof createBot>;

interface DeletedMessage {
  adapter: { name: string };
  channelId: string;
  deletedAt?: Date;
  messageId: string;
  raw: unknown;
  threadId: string;
}

/**
 * `chat` 4.17.0 has no `onMessageDeleted`, so the method is declared here and
 * joined to whichever `Chat` the installed `chat` exports.
 */
type ChatWithDeletes = ReturnType<typeof createBot> & {
  onMessageDeleted?: (
    handler: (event: DeletedMessage) => void | Promise<void>
  ) => void;
};

const onMessageDeleted = (
  handler: (event: DeletedMessage) => void | Promise<void>
): void => {
  const chat: ChatWithDeletes = bot;
  chat.onMessageDeleted?.(handler);
};

/**
 * `chat` 4.17.0 has no `Thread.markAsRead`, so the method is declared here and
 * joined to whichever `Thread` the installed `chat` exports.
 */
type ThreadWithReadReceipts = Thread & {
  markAsRead?: (messageId?: string) => Promise<void>;
};

const markAsRead = async (
  thread: Thread,
  messageId?: string
): Promise<void> => {
  const readable: ThreadWithReadReceipts = thread;
  await readable.markAsRead?.(messageId);
};

/**
 * `chat` 4.17.0 has no `onDirectMessage`, so the method is declared here and
 * joined to whichever `Chat` the installed `chat` exports.
 */
type ChatWithDirectMessages = ReturnType<typeof createBot> & {
  onDirectMessage?: (
    handler: (thread: Thread, message: Message) => void | Promise<void>
  ) => void;
};

const onDirectMessage = (
  handler: (thread: Thread, message: Message) => void | Promise<void>
): void => {
  const chat: ChatWithDirectMessages = bot;
  chat.onDirectMessage?.(handler);
};

/**
 * `chat` 4.17.0 has no `Thread.reply`, so the method is declared here and
 * joined to whichever `Thread` the installed `chat` exports.
 */
type ThreadWithReplies = Thread & {
  reply?: (
    target: string | Message,
    message: AdapterPostableMessage | AsyncIterable<string>
  ) => Promise<unknown>;
};

const reply = async (
  thread: Thread,
  target: string | Message,
  message: AdapterPostableMessage | AsyncIterable<string>
): Promise<unknown> => {
  const replying: ThreadWithReplies = thread;
  return await replying.reply?.(target, message);
};

/**
 * `chat` 4.17.0 has no `Chat.thread`, so the method is declared here and
 * joined to whichever `Chat` the installed `chat` exports.
 */
type ChatWithThreadLookup = ReturnType<typeof createBot> & {
  thread?: (threadId: string) => Thread;
};

const sign = (body: string, secret: string): string =>
  crypto.createHmac("SHA256", secret).update(body).digest("base64");

// Chat runs handlers after the webhook has answered, so wait for them before
// the caller asserts on what they did.
const postWebhook = async (
  events: (LineEvent | LineLifecycleRawEvent | LineUnsendEvent)[],
  signingSecret = CHANNEL_SECRET
): Promise<Response> => {
  const body = JSON.stringify({ destination: BOT_USER_ID, events });
  const pending: Promise<unknown>[] = [];

  const response = await bot.webhooks.line(
    new Request("https://example.com/webhook/line", {
      body,
      headers: {
        "content-type": "application/json",
        "x-line-signature": sign(body, signingSecret),
      },
      method: "POST",
    }),
    {
      waitUntil: (task) => {
        pending.push(task);
      },
    }
  );

  await Promise.all(pending);
  return response;
};

const streamOf = async function* streamOf(
  ...texts: string[]
): AsyncGenerator<string> {
  for (const text of texts) {
    yield text;
  }
};

/** Waits on an event nobody dispatches: a chunk that never arrives. */
const stallForever = async (): Promise<never> => {
  await once(new EventTarget(), "chunk");
  throw new Error("A stalled stream never yields another chunk");
};

const failingStreamOf = async function* failingStreamOf(
  error: Error,
  ...texts: string[]
): AsyncGenerator<string> {
  for (const text of texts) {
    yield text;
  }
  throw error;
};

describe("LINE adapter inside a real Chat", () => {
  beforeEach(() => {
    mocks.getBotInfo.mockReset().mockResolvedValue({
      basicId: "@linebot",
      chatMode: "bot",
      displayName: "Bot",
      markAsReadMode: "manual",
      userId: BOT_USER_ID,
    });
    mocks.pushMessage
      .mockReset()
      .mockResolvedValue({ sentMessages: [{ id: "sent-1" }] });
    mocks.replyMessage
      .mockReset()
      .mockResolvedValue({ sentMessages: [{ id: "sent-1" }] });
    mocks.showLoadingAnimation.mockReset().mockResolvedValue({});
    bot = createBot();
  });

  it("replies to a group mention with that event's reply token", async () => {
    const mentioned: string[] = [];
    bot.onNewMention(async (thread, message) => {
      mentioned.push(message.text);
      await thread.post("hi");
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

    const response = await postWebhook([event]);

    expect(response.status).toBe(200);
    expect(mentioned).toStrictEqual([`${BOT_MENTION} hello`]);
    expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "hi", type: "text" }],
      replyToken: event.replyToken,
    });
    expect(mocks.pushMessage).not.toHaveBeenCalled();
  });

  it("routes an unmentioned message in a subscribed group to onSubscribedMessage", async () => {
    const mentioned: string[] = [];
    const subscribed: string[] = [];
    bot.onNewMention(async (thread, message) => {
      mentioned.push(message.text);
      await thread.subscribe();
    });
    bot.onSubscribedMessage((_thread, message) => {
      subscribed.push(message.text);
    });

    await postWebhook([
      makeGroupTextEvent(`${BOT_MENTION} join us`, botMention),
    ]);
    await postWebhook([makeGroupTextEvent("a follow-up with no mention")]);

    expect(mentioned).toStrictEqual([`${BOT_MENTION} join us`]);
    expect(subscribed).toStrictEqual(["a follow-up with no mention"]);
  });

  it("pushes to the group once the reply token is spent", async () => {
    bot.onNewMention(async (thread) => {
      await thread.post("first");
      await thread.post("second");
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

    await postWebhook([event]);

    expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "first", type: "text" }],
      replyToken: event.replyToken,
    });
    expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "second", type: "text" }],
      to: GROUP_ID,
    });
  });

  describe("openDM", () => {
    beforeEach(async () => {
      // A webhook initializes Chat on its own; a bot that only sends gets no
      // webhook, so it connects the state adapter itself.
      await bot.initialize();
    });

    it("pushes a message the bot sends first to the channel openDM names", async () => {
      const threadId = await bot.getAdapter("line").openDM(DM_USER_ID);

      await bot.channel(threadId).post("reminder");

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "reminder", type: "text" }],
        to: DM_USER_ID,
      });
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it.runIf(installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_THREAD_LOOKUP))(
      "pushes a message the bot sends first to the thread openDM returns",
      async () => {
        const threadId = await bot.getAdapter("line").openDM(DM_USER_ID);
        const chat: ChatWithThreadLookup = bot;

        await chat.thread?.(threadId).post("reminder");

        expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [{ text: "reminder", type: "text" }],
          to: DM_USER_ID,
        });
        expect(mocks.replyMessage).not.toHaveBeenCalled();
      }
    );
  });

  it.runIf(installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_CONCURRENCY))(
    "answers two mentions in one webhook with two free replies",
    async () => {
      bot = createBot({ concurrency: "concurrent" });
      bot.onNewMention(async (thread) => {
        await thread.post("hi");
      });
      const first = makeGroupTextEvent(`${BOT_MENTION} one`, botMention);
      const second = makeGroupTextEvent(`${BOT_MENTION} two`, botMention);

      await postWebhook([first, second]);

      const usedTokens = mocks.replyMessage.mock.calls
        .map(([request]) => request.replyToken)
        .toSorted();
      expect(usedTokens).toStrictEqual(
        [first.replyToken, second.replyToken].toSorted()
      );
      expect(mocks.pushMessage).not.toHaveBeenCalled();
    }
  );

  it("routes a postback to onAction with its action ID and value", async () => {
    const actions: {
      actionId: string;
      userId: string;
      value: string | undefined;
    }[] = [];
    bot.onAction("approve", (event) => {
      actions.push({
        actionId: event.actionId,
        userId: event.user.userId,
        value: event.value,
      });
    });

    await postWebhook([makePostbackEvent("id=approve&v=yes")]);

    expect(actions).toStrictEqual([
      { actionId: "approve", userId: SENDER_ID, value: "yes" },
    ]);
  });

  describe("a webhook with a bad signature", () => {
    let mentioned: string[];
    let event: LineMessageEvent;

    beforeEach(() => {
      mentioned = [];
      bot.onNewMention(async (thread, message) => {
        mentioned.push(message.text);
        await thread.post("hi");
      });
      event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);
    });

    it("answers 401 and runs no handler", async () => {
      const rejected = await postWebhook([event], "not-the-channel-secret");

      expect(rejected.status).toBe(401);
      expect(mentioned).toStrictEqual([]);
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });

    it("leaves the same event to be accepted once signed correctly", async () => {
      await postWebhook([event], "not-the-channel-secret");
      const accepted = await postWebhook([event]);

      expect(accepted.status).toBe(200);
      expect(mentioned).toStrictEqual([`${BOT_MENTION} hello`]);
      expect(mocks.replyMessage).toHaveBeenCalledOnce();
    });
  });

  it("sends a post longer than LINE's text limit as several messages in one reply", async () => {
    const words = Array.from({ length: 2400 }, (_, index) => `w${index}`);
    bot.onNewMention(async (thread) => {
      await thread.post({ markdown: words.join(" ") });
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} summarize`, botMention);

    await postWebhook([event]);

    expect(mocks.replyMessage).toHaveBeenCalledOnce();
    const [[{ messages, replyToken }]] = mocks.replyMessage.mock.calls;
    const texts = messages.map(
      (message) => (message as messagingApi.TextMessage).text
    );
    expect(replyToken).toBe(event.replyToken);
    expect(texts.map((text) => text.length <= 5000)).toStrictEqual([
      true,
      true,
      true,
    ]);
    expect(texts.join(" ")).toBe(words.join(" "));
    expect(mocks.pushMessage).not.toHaveBeenCalled();
  });

  it("sends a streamed reply once, through that event's reply token", async () => {
    bot.onNewMention(async (thread) => {
      await thread.post(streamOf("Hello ", "world"));
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

    await postWebhook([event]);

    expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "Hello world", type: "text" }],
      replyToken: event.replyToken,
    });
    expect(mocks.pushMessage).not.toHaveBeenCalled();
  });

  it("sends what a stream produced before it failed, and the handler still sees the failure", async () => {
    const failure = new Error("model stream broke");
    const caught: unknown[] = [];
    bot.onNewMention(async (thread) => {
      try {
        await thread.post(failingStreamOf(failure, "Hello ", "world"));
      } catch (error) {
        caught.push(error);
      }
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

    await postWebhook([event]);

    expect(caught).toHaveLength(1);
    expect(caught[0]).toBe(failure);
    expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "Hello world", type: "text" }],
      replyToken: event.replyToken,
    });
  });

  it("stops a stalled stream when its signal aborts and sends what it had", async () => {
    await bot.initialize();
    const adapter = bot.getAdapter("line");
    const threadId = await adapter.openDM(DM_USER_ID);
    const controller = new AbortController();
    const chunks = ["partial answer"];
    const stalled: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const value = chunks.shift();
          return value === undefined
            ? stallForever()
            : Promise.resolve({ done: false, value });
        },
      }),
    };

    const sent = adapter.stream(threadId, stalled, {
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(chunks).toHaveLength(0);
    });
    controller.abort();
    await sent;

    expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
      messages: [{ text: "partial answer", type: "text" }],
      to: DM_USER_ID,
    });
  });

  it("lets a handler read thread history without an error", async () => {
    const outcomes: string[] = [];
    bot.onNewMention(async (thread) => {
      try {
        await thread.refresh();
        for await (const message of thread.messages) {
          outcomes.push(`saw ${message.id}`);
        }
        outcomes.push("read history");
      } catch (error) {
        outcomes.push(`failed: ${String(error)}`);
      }
    });

    await postWebhook([makeGroupTextEvent(`${BOT_MENTION} hello`, botMention)]);

    expect(outcomes.at(-1)).toBe("read history");
  });

  it.runIf(chatKeepsThreadHistory())(
    "serves earlier group messages, including the bot's own reply, from the history the SDK kept",
    async () => {
      const firstText = `${BOT_MENTION} join us`;
      const followUpText = "a follow-up with no mention";
      const seen: { messages: string[]; recent: string[] }[] = [];
      bot.onNewMention(async (thread) => {
        await thread.subscribe();
        await thread.post("welcome");
      });
      bot.onSubscribedMessage(async (thread) => {
        await thread.refresh();
        const messages: string[] = [];
        for await (const message of thread.messages) {
          messages.push(message.text);
        }
        seen.push({
          messages,
          recent: thread.recentMessages.map((message) => message.text),
        });
      });

      await postWebhook([makeGroupTextEvent(firstText, botMention)]);
      await postWebhook([makeGroupTextEvent(followUpText)]);

      expect(seen).toStrictEqual([
        {
          messages: [followUpText, "welcome", firstText],
          recent: [firstText, "welcome", followUpText],
        },
      ]);
    }
  );

  describe("onMemberJoinedChannel", () => {
    it("fires once per joined member and welcomes them over the free reply", async () => {
      const joined: { channelId: string; userId: string }[] = [];
      bot.onMemberJoinedChannel(async (event) => {
        joined.push({ channelId: event.channelId, userId: event.userId });
        await bot.channel(event.channelId).post("Welcome!");
      });
      const event = makeMemberJoinedEvent([NEWCOMER_ID, SECOND_NEWCOMER_ID]);

      const response = await postWebhook([event]);

      expect(response.status).toBe(200);
      expect(joined).toStrictEqual([
        { channelId: GROUP_CHANNEL_ID, userId: NEWCOMER_ID },
        { channelId: GROUP_CHANNEL_ID, userId: SECOND_NEWCOMER_ID },
      ]);
      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ text: "Welcome!", type: "text" }],
        replyToken: event.replyToken,
      });
      expect(mocks.pushMessage).toHaveBeenCalledOnce();
    });

    it("skips a joined member LINE did not identify", async () => {
      const joined: string[] = [];
      bot.onMemberJoinedChannel((event) => {
        joined.push(event.userId);
      });

      await postWebhook([makeMemberJoinedEvent([undefined, NEWCOMER_ID])]);

      expect(joined).toStrictEqual([NEWCOMER_ID]);
    });

    it("fires once with the bot's own ID when the bot joins a group", async () => {
      const joined: { channelId: string; userId: string }[] = [];
      let inviterId: string | undefined = "unset";
      bot.onMemberJoinedChannel(async (event) => {
        joined.push({ channelId: event.channelId, userId: event.userId });
        ({ inviterId } = event);
        await bot.channel(event.channelId).post("Thanks for adding me");
      });
      const event = makeLifecycleEvent({ type: "join" });

      await postWebhook([event]);

      expect(joined).toStrictEqual([
        { channelId: GROUP_CHANNEL_ID, userId: BOT_USER_ID },
      ]);
      expect(inviterId).toBeUndefined();
      expect(mocks.replyMessage).toHaveBeenCalledWith({
        messages: [{ text: "Thanks for adding me", type: "text" }],
        replyToken: event.replyToken,
      });
    });

    it("lets a handler tell the bot's own join from a person's", async () => {
      const people: string[] = [];
      bot.onMemberJoinedChannel((event) => {
        if (event.userId !== event.adapter.botUserId) {
          people.push(event.userId);
        }
      });

      await postWebhook([
        makeLifecycleEvent({ type: "join" }),
        makeMemberJoinedEvent([NEWCOMER_ID]),
      ]);

      expect(people).toStrictEqual([NEWCOMER_ID]);
    });

    it.each([
      ["a redelivered event", { deliveryContext: { isRedelivery: true } }],
      ["a standby-mode event", { mode: "standby" as const }],
    ])("fires nothing for %s", async (_name, overrides) => {
      const joined: string[] = [];
      bot.onMemberJoinedChannel((event) => {
        joined.push(event.userId);
      });

      await postWebhook([
        makeMemberJoinedEvent([NEWCOMER_ID], overrides),
        makeLifecycleEvent({ type: "join", ...overrides }),
      ]);

      expect(joined).toStrictEqual([]);
    });

    it("fires nothing for LINE's webhook verification token", async () => {
      const joined: string[] = [];
      bot.onMemberJoinedChannel((event) => {
        joined.push(event.userId);
      });

      await postWebhook([
        makeMemberJoinedEvent([NEWCOMER_ID], {
          replyToken: "00000000000000000000000000000000",
        }),
      ]);

      expect(joined).toStrictEqual([]);
    });

    it("fires nothing for events that are not joins", async () => {
      const joined: string[] = [];
      bot.onMemberJoinedChannel((event) => {
        joined.push(event.userId);
      });

      await postWebhook([
        makeLifecycleEvent({ replyToken: undefined, type: "leave" }),
        makeLifecycleEvent({
          left: { members: [{ type: "user", userId: NEWCOMER_ID }] },
          replyToken: undefined,
          type: "memberLeft",
        }),
        makeLifecycleEvent({
          source: { type: "user", userId: SENDER_ID },
          type: "follow",
        }),
      ]);

      expect(joined).toStrictEqual([]);
    });

    it("keeps onLifecycleEvent delivering redelivered and standby events", async () => {
      const seen: string[] = [];
      const adapter = bot.getAdapter("line");
      adapter.onLifecycleEvent((event) => {
        seen.push(`${event.type}:${event.mode}:${event.isRedelivery}`);
      });
      bot.onMemberJoinedChannel(() => {});

      await postWebhook([
        makeMemberJoinedEvent([NEWCOMER_ID]),
        makeMemberJoinedEvent([NEWCOMER_ID], {
          deliveryContext: { isRedelivery: true },
        }),
        makeLifecycleEvent({ mode: "standby", type: "join" }),
      ]);

      expect(seen).toStrictEqual([
        "memberJoined:active:false",
        "memberJoined:active:true",
        "join:standby:false",
      ]);
    });
  });

  describe("thread.reply", () => {
    const repliesRun = installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_REPLIES);

    it.runIf(repliesRun)(
      "quotes the message it answers with that event's reply token",
      async () => {
        bot.onNewMention(async (thread, message) => {
          await reply(thread, message, "got it");
        });
        const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

        await postWebhook([event]);

        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [
            {
              quoteToken: event.message.quoteToken,
              text: "got it",
              type: "text",
            },
          ],
          replyToken: event.replyToken,
        });
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it.runIf(repliesRun)("quotes a streamed reply", async () => {
      bot.onNewMention(async (thread, message) => {
        await reply(thread, message, streamOf("a", "b"));
      });
      const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

      await postWebhook([event]);

      expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          { quoteToken: event.message.quoteToken, text: "ab", type: "text" },
        ],
        replyToken: event.replyToken,
      });
    });

    it.runIf(repliesRun)(
      "quotes a sticker sent through linePostable()",
      async () => {
        const sentIds: string[] = [];
        bot.onNewMention(async (thread, message) => {
          const sent = (await reply(
            thread,
            message,
            linePostable({
              sticker: { packageId: "446", stickerId: "1988" },
            })
          )) as { id: string } | undefined;
          if (sent) {
            sentIds.push(sent.id);
          }
        });
        const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

        await postWebhook([event]);

        expect(sentIds).toStrictEqual(["sent-1"]);
        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [
            {
              packageId: "446",
              quoteToken: event.message.quoteToken,
              stickerId: "1988",
              type: "sticker",
            },
          ],
          replyToken: event.replyToken,
        });
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it.runIf(repliesRun)("quotes a message the bot sent itself", async () => {
      mocks.replyMessage.mockResolvedValueOnce({
        sentMessages: [{ id: "bot-msg-1", quoteToken: "bot-qt-1" }],
      });
      bot.onNewMention(async (thread) => {
        const sent = await thread.post("Working...");
        await reply(thread, sent.id, "Done!");
      });
      const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

      await postWebhook([event]);

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ quoteToken: "bot-qt-1", text: "Done!", type: "text" }],
        to: GROUP_ID,
      });
    });

    it("quotes from another instance that shares the state adapter", async () => {
      const state = createMemoryState();
      bot = createBot({ state });
      const received: { messageId: string; threadId: string }[] = [];
      bot.onNewMention((thread, message) => {
        received.push({ messageId: message.id, threadId: thread.id });
      });
      const event = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);
      await postWebhook([event]);
      const [target] = received;
      if (!target) {
        throw new Error("The mention never reached the handler");
      }

      const other = createBot({ state });
      await other.initialize();
      await other
        .getAdapter("line")
        .reply(target.threadId, target.messageId, "from another instance");

      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [
          {
            quoteToken: event.message.quoteToken,
            text: "from another instance",
            type: "text",
          },
        ],
        to: GROUP_ID,
      });
    });
  });

  describe("markAsRead", () => {
    const readReceiptsRun = installedChatIsAtLeast(
      FIRST_CHAT_VERSION_WITH_READ_RECEIPTS
    );

    beforeEach(() => {
      mocks.markMessagesAsReadByToken.mockReset().mockResolvedValue({});
    });

    it.runIf(readReceiptsRun)(
      "marks the message the handler runs for with its LINE read token",
      async () => {
        bot.onNewMention(async (thread) => {
          await markAsRead(thread);
        });

        await postWebhook([
          makeGroupTextEvent(`${BOT_MENTION} hello`, botMention, "read-1"),
        ]);

        expect(mocks.markMessagesAsReadByToken).toHaveBeenCalledExactlyOnceWith(
          { markAsReadToken: "read-1" }
        );
      }
    );

    it.runIf(readReceiptsRun)(
      "rejects a bare message ID without calling LINE",
      async () => {
        const rejections: unknown[] = [];
        bot.onNewMention(async (thread, message) => {
          await markAsRead(thread, message.id).catch((error: unknown) => {
            rejections.push(error);
          });
        });

        await postWebhook([
          makeGroupTextEvent(`${BOT_MENTION} hello`, botMention, "read-1"),
        ]);

        expect(rejections).toHaveLength(1);
        expect(rejections[0]).toBeInstanceOf(ValidationError);
        expect(mocks.markMessagesAsReadByToken).not.toHaveBeenCalled();
      }
    );
  });

  describe("onMessageDeleted", () => {
    const deletesRun = installedChatIsAtLeast(
      FIRST_CHAT_VERSION_WITH_MESSAGE_DELETES
    );

    it.runIf(deletesRun)(
      "reports an unsent message by LINE's message ID in the thread it was sent to",
      async () => {
        const threads: string[] = [];
        const deleted: DeletedMessage[] = [];
        bot.onNewMention((thread) => {
          threads.push(thread.id);
        });
        onMessageDeleted((event) => {
          deleted.push(event);
        });
        const message = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);
        const unsend = makeUnsendEvent(message.message.id);

        await postWebhook([message]);
        const response = await postWebhook([unsend]);

        expect(response.status).toBe(200);
        expect(threads).toStrictEqual([GROUP_CHANNEL_ID]);
        expect(deleted).toMatchObject([
          {
            adapter: { name: "line" },
            channelId: GROUP_CHANNEL_ID,
            deletedAt: new Date(unsend.timestamp),
            messageId: message.message.id,
            threadId: GROUP_CHANNEL_ID,
          },
        ]);
        expect(deleted[0]?.raw).toStrictEqual(unsend);
      }
    );

    it.runIf(deletesRun)(
      "still reports redelivered and standby-mode unsends",
      async () => {
        const deleted: string[] = [];
        onMessageDeleted((event) => {
          deleted.push(event.messageId);
        });

        await postWebhook([
          makeUnsendEvent("msg-redelivered", {
            deliveryContext: { isRedelivery: true },
          }),
          makeUnsendEvent("msg-standby", { mode: "standby" }),
        ]);

        expect(deleted).toStrictEqual(["msg-redelivered", "msg-standby"]);
      }
    );

    it.runIf(deletesRun)(
      "keeps an unsend away from message and lifecycle handlers and sends nothing",
      async () => {
        const mentions: string[] = [];
        const subscribed: string[] = [];
        const lifecycle: string[] = [];
        const deleted: string[] = [];
        bot.onNewMention(async (thread, message) => {
          mentions.push(message.text);
          await thread.subscribe();
        });
        bot.onSubscribedMessage((_thread, message) => {
          subscribed.push(message.text);
        });
        bot.getAdapter("line").onLifecycleEvent((event) => {
          lifecycle.push(event.type);
        });
        onMessageDeleted((event) => {
          deleted.push(event.messageId);
        });
        const message = makeGroupTextEvent(`${BOT_MENTION} hello`, botMention);

        await postWebhook([message]);
        await postWebhook([makeUnsendEvent(message.message.id)]);

        expect({ deleted, lifecycle, mentions, subscribed }).toStrictEqual({
          deleted: [message.message.id],
          lifecycle: [],
          mentions: [`${BOT_MENTION} hello`],
          subscribed: [],
        });
        expect(mocks.replyMessage).not.toHaveBeenCalled();
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it.runIf(deletesRun)("answers 200 when the handler throws", async () => {
      const attempts: string[] = [];
      onMessageDeleted((event) => {
        attempts.push(event.messageId);
        throw new Error("storage is down");
      });

      const response = await postWebhook([makeUnsendEvent("msg-1")]);

      expect(response.status).toBe(200);
      expect(attempts).toStrictEqual(["msg-1"]);
    });

    it("answers 200 and calls no LINE API when nothing handles deletes", async () => {
      const response = await postWebhook([makeUnsendEvent("msg-1")]);

      expect(response.status).toBe(200);
      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.pushMessage).not.toHaveBeenCalled();
      expect(mocks.showLoadingAnimation).not.toHaveBeenCalled();
    });
  });

  describe("queued messages", () => {
    it.runIf(
      installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_ATTACHMENT_REHYDRATION)
    )(
      "lets a handler download a photo that waited in the queue as JSON",
      async () => {
        bot = createQueueingBot();
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(Buffer.from("photo-bytes"), { status: 200 })
          );
        vi.stubGlobal("fetch", fetchMock);
        try {
          const started = new EventTarget();
          const release = new EventTarget();
          const downloads: string[] = [];
          const reparsedKinds: (string | undefined)[] = [];
          bot.onNewMention(async (thread) => {
            await thread.subscribe();
            started.dispatchEvent(new Event("started"));
            await once(release, "release");
          });
          bot.onSubscribedMessage(async (_thread, message) => {
            const [attachment] = message.attachments;
            const bytes = await attachment?.fetchData?.();
            downloads.push(
              bytes instanceof ArrayBuffer
                ? Buffer.from(bytes).toString()
                : (bytes?.toString() ?? "no fetchData")
            );
            reparsedKinds.push(
              bot
                .getAdapter("line")
                .parseMessage(message.raw as LineMessageEvent).media?.kind
            );
          });
          const firstHandlerStarted = once(started, "started");

          const first = postWebhook([
            makeGroupTextEvent(`${BOT_MENTION} hello`, botMention),
          ]);
          await firstHandlerStarted;
          const image = makeGroupImageEvent();
          await postWebhook([image]);
          release.dispatchEvent(new Event("release"));
          await first;

          expect(downloads).toStrictEqual(["photo-bytes"]);
          expect(reparsedKinds).toStrictEqual(["image"]);
          expect(fetchMock).toHaveBeenCalledWith(
            `https://api-data.line.me/v2/bot/message/${image.message.id}/content`,
            expect.anything()
          );
        } finally {
          vi.unstubAllGlobals();
        }
      }
    );
  });

  describe("linePostable in thread.post() and channel.post()", () => {
    const cases: [string, LinePostableMessage, string, messagingApi.Message][] =
      [
        [
          "text with quoteToken",
          { quoteToken: "qt-explicit", text: "Replying to this one" },
          "Replying to this one",
          {
            quoteToken: "qt-explicit",
            text: "Replying to this one",
            type: "text",
          },
        ],
        [
          "text with mentions",
          {
            mentions: [{ index: 6, length: 6, userId: SENDER_ID }],
            text: "Hello @Alice, please review",
          },
          "Hello @Alice, please review",
          {
            substitution: {
              mention0: {
                mentionee: { type: "user", userId: SENDER_ID },
                type: "mention",
              },
            },
            text: "Hello {mention0}, please review",
            type: "textV2",
          },
        ],
        [
          "text with emojis",
          {
            emojis: [
              {
                emojiId: "001",
                index: 6,
                productId: "5ac1bfd5040ab15980c9b435",
              },
            ],
            text: "Hello $",
          },
          "Hello $",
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
        [
          "flex",
          {
            flex: {
              altText: "Order #42",
              contents: {
                body: {
                  contents: [{ text: "Ready", type: "text" }],
                  layout: "vertical",
                  type: "box",
                },
                type: "bubble",
              },
            },
          },
          "Order #42",
          {
            altText: "Order #42",
            contents: {
              body: {
                contents: [{ text: "Ready", type: "text" }],
                layout: "vertical",
                type: "box",
              },
              type: "bubble",
            },
            type: "flex",
          },
        ],
        [
          "image",
          {
            image: {
              originalContentUrl: "https://example.com/photo.jpg",
              previewImageUrl: "https://example.com/preview.jpg",
            },
          },
          "",
          {
            originalContentUrl: "https://example.com/photo.jpg",
            previewImageUrl: "https://example.com/preview.jpg",
            type: "image",
          },
        ],
        [
          "video",
          {
            video: {
              originalContentUrl: "https://example.com/clip.mp4",
              previewImageUrl: "https://example.com/preview.jpg",
            },
          },
          "",
          {
            originalContentUrl: "https://example.com/clip.mp4",
            previewImageUrl: "https://example.com/preview.jpg",
            type: "video",
          },
        ],
        [
          "audio",
          {
            audio: {
              duration: 5000,
              originalContentUrl: "https://example.com/clip.m4a",
            },
          },
          "",
          {
            duration: 5000,
            originalContentUrl: "https://example.com/clip.m4a",
            type: "audio",
          },
        ],
        [
          "sticker",
          { sticker: { packageId: "446", stickerId: "1988" } },
          "",
          { packageId: "446", stickerId: "1988", type: "sticker" },
        ],
        [
          "location",
          {
            location: {
              address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
              latitude: 35.67966,
              longitude: 139.73669,
              title: "Tokyo Office",
            },
          },
          "Tokyo Office",
          {
            address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
            latitude: 35.67966,
            longitude: 139.73669,
            title: "Tokyo Office",
            type: "location",
          },
        ],
      ];

    it.each(cases)(
      "posts %s through thread.post(linePostable(...)) without throwing",
      async (_label, postable, expectedText, expectedLineMessage) => {
        const posted: string[] = [];
        bot.onNewMention(async (thread) => {
          const sent = await thread.post(linePostable(postable));
          posted.push(sent.text);
        });
        const event = makeGroupTextEvent(`${BOT_MENTION} send`, botMention);

        await postWebhook([event]);

        expect(posted).toStrictEqual([expectedText]);
        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [expectedLineMessage],
          replyToken: event.replyToken,
        });
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it("posts a LINE-native sticker through channel.post(linePostable(...))", async () => {
      await bot.initialize();
      const threadId = await bot.getAdapter("line").openDM(DM_USER_ID);

      const sent = await bot
        .channel(threadId)
        .post(
          linePostable({ sticker: { packageId: "446", stickerId: "1988" } })
        );

      expect(sent.id).toBe("sent-1");
      expect(sent.text).toBe("");
      expect(mocks.pushMessage).toHaveBeenCalledExactlyOnceWith({
        messages: [{ packageId: "446", stickerId: "1988", type: "sticker" }],
        to: DM_USER_ID,
      });
      expect(mocks.replyMessage).not.toHaveBeenCalled();
    });
  });

  it("posts a Card through thread.post(Card(...)) as a LINE Flex Message", async () => {
    const posted: string[] = [];
    bot.onNewMention(async (thread) => {
      const sent = await thread.post(
        Card({
          children: [CardText("Ready for pickup")],
          title: "Order #42",
        })
      );
      posted.push(sent.id);
    });
    const event = makeGroupTextEvent(`${BOT_MENTION} status`, botMention);

    await postWebhook([event]);

    expect(posted).toStrictEqual(["sent-1"]);
    expect(mocks.replyMessage).toHaveBeenCalledOnce();
    const [[{ messages, replyToken }]] = mocks.replyMessage.mock.calls;
    expect(replyToken).toBe(event.replyToken);
    expect(messages).toMatchObject([
      {
        altText: "Order #42\nReady for pickup",
        contents: { type: "bubble" },
        type: "flex",
      },
    ]);
    expect(mocks.pushMessage).not.toHaveBeenCalled();
  });

  describe("direct messages and typing indicator", () => {
    it.runIf(installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_DIRECT_MESSAGES))(
      "routes a 1:1 message to bot.onDirectMessage() and replies with its reply token",
      async () => {
        const received: string[] = [];
        onDirectMessage(async (thread, message) => {
          received.push(message.text);
          await thread.post("hi back");
        });
        const event = makeDmTextEvent("hello dm");

        const response = await postWebhook([event]);

        expect(response.status).toBe(200);
        expect(received).toStrictEqual(["hello dm"]);
        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [{ text: "hi back", type: "text" }],
          replyToken: event.replyToken,
        });
        expect(mocks.pushMessage).not.toHaveBeenCalled();
      }
    );

    it.runIf(installedChatIsAtLeast(FIRST_CHAT_VERSION_WITH_DIRECT_MESSAGES))(
      "shows LINE's loading animation for thread.startTyping() in a DM",
      async () => {
        const posted: string[] = [];
        bot.onNewMention(async (thread) => {
          await thread.startTyping();
          const sent = await thread.post("working on it");
          posted.push(sent.text);
        });
        const event = makeDmTextEvent("please help");

        await postWebhook([event]);

        expect(posted).toStrictEqual(["working on it"]);
        expect(mocks.showLoadingAnimation).toHaveBeenCalledExactlyOnceWith({
          chatId: DM_USER_ID,
          loadingSeconds: 20,
        });
        expect(mocks.replyMessage).toHaveBeenCalledExactlyOnceWith({
          messages: [{ text: "working on it", type: "text" }],
          replyToken: event.replyToken,
        });
      }
    );
  });
});
