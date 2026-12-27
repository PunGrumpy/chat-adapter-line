import {
  AdapterRateLimitError,
  PermissionError,
  ValidationError,
} from "@chat-adapter/shared";
import { HTTPFetchError } from "@line/bot-sdk";
import {
  array,
  assert,
  asyncProperty,
  boolean,
  constant,
  constantFrom,
  integer,
  oneof,
  option,
  record,
  scheduler,
  string,
  uuid,
} from "fast-check";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  accepted,
  DM_THREAD,
  GROUP_THREAD,
  inBatches,
  invalidReplyToken,
  unmergeableParagraphs,
  receive,
  refused,
  settle,
  startFakeLine,
  textsOf,
  USER_ID,
} from "./fake-line.js";
import type { LineRequest } from "./fake-line.js";
import { inOrder } from "./line-webhook.js";

const PUSH = "/v2/bot/message/push";
const REPLY = "/v2/bot/message/reply";
const MULTICAST = "/v2/bot/message/multicast";
const BROADCAST = "/v2/bot/message/broadcast";

const TOKENS_KEPT_PER_THREAD = 20;
const TOKEN_USABLE_MS = 55_000;
const MAX_RECIPIENTS = 500;

type Outcome =
  | "accepted"
  | "broken"
  | "forbidden"
  | "invalid"
  | "offline"
  | "rate-limited";

const outcome = constantFrom<Outcome[]>(
  "accepted",
  "accepted",
  "broken",
  "forbidden",
  "invalid",
  "offline",
  "rate-limited"
);

const answerWith = (kind: Outcome, id: string): Response => {
  switch (kind) {
    case "accepted": {
      return accepted(id);
    }
    case "broken": {
      return refused(500, "Internal error");
    }
    case "forbidden": {
      return refused(403, "Forbidden");
    }
    case "invalid": {
      return invalidReplyToken();
    }
    case "offline": {
      throw new TypeError("fetch failed");
    }
    default: {
      return refused(429, "Slow down");
    }
  }
};

const ERROR_FOR: Record<Exclude<Outcome, "accepted">, unknown> = {
  broken: HTTPFetchError,
  forbidden: PermissionError,
  invalid: ValidationError,
  offline: TypeError,
  "rate-limited": AdapterRateLimitError,
};

const errorClassOf = (error: unknown): unknown =>
  error instanceof Error ? error.constructor : error;

const threadId = constantFrom(DM_THREAD, GROUP_THREAD);

const step = oneof(
  record({
    count: integer({ max: TOKENS_KEPT_PER_THREAD + 5, min: 1 }),
    kind: constant("receive" as const),
  }),
  record({
    kind: constant("wait" as const),
    ms: oneof(
      integer({ max: 70_000, min: 0 }),
      constantFrom(TOKEN_USABLE_MS - 1, TOKEN_USABLE_MS)
    ),
  }),
  record({
    kind: constant("send" as const),
    parts: oneof(
      { arbitrary: constant([]), weight: 1 },
      { arbitrary: unmergeableParagraphs(12), weight: 4 }
    ),
  })
);

interface ExpectedRequest {
  path: string;
  texts: (string | undefined)[];
  token?: string;
}

const summarize = (request: LineRequest): ExpectedRequest => ({
  path: request.path,
  texts: textsOf(request),
  ...(request.body.replyToken === undefined
    ? {}
    : { token: request.body.replyToken }),
});

const lineUserId = (index: number): string =>
  `U${index.toString(16).padStart(32, "0")}`;

describe("send batching properties", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("delivers every message once, in order, at most five to a request", async () => {
    await assert(
      asyncProperty(
        threadId,
        unmergeableParagraphs(23),
        async (thread, parts) => {
          let answers = 0;
          const { adapter, requests } = await startFakeLine(() => {
            answers += 1;
            return accepted(`sent-${answers}`);
          });

          const sent = await adapter.postMessage(thread, parts.join("\n\n"));

          expect(requests.map(textsOf)).toStrictEqual(inBatches(parts));
          expect(sent.id).toBe("sent-1");
        }
      )
    );
  });

  it("quotes from the first message only", async () => {
    await assert(
      asyncProperty(
        unmergeableParagraphs(12),
        boolean(),
        async (parts, known) => {
          const { adapter, requests } = await startFakeLine();
          const target = await adapter.postMessage(DM_THREAD, "target");
          requests.length = 0;

          await adapter.reply(
            DM_THREAD,
            known ? target.id : "unknown",
            parts.join("\n\n")
          );

          const quotes = requests.flatMap(({ body }) =>
            body.messages.map(({ quoteToken }) => quoteToken)
          );
          expect(quotes).toStrictEqual(
            parts.map((_, index) =>
              known && index === 0 ? "quote-sent-1" : undefined
            )
          );
          expect(requests.flatMap(textsOf)).toStrictEqual(parts);
        }
      )
    );
  });
});

describe("reply token properties", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("spends live tokens newest first, keeps a rate-limited one, and pushes once when LINE rejects one", async () => {
    await assert(
      asyncProperty(
        array(step, { maxLength: 8 }),
        array(outcome, { maxLength: 12 }),
        async (steps, outcomes) => {
          const answered: Outcome[] = [];
          const { adapter, requests } = await startFakeLine(() => {
            const kind = outcomes[answered.length] ?? "accepted";
            answered.push(kind);
            return answerWith(kind, `sent-${answered.length}`);
          });

          let tokens: { receivedAt: number; token: string }[] = [];
          let issued = 0;
          let asked = 0;
          const expected: ExpectedRequest[] = [];

          const expectRequest = (request: ExpectedRequest): Outcome => {
            expected.push(request);
            const kind = outcomes[asked] ?? "accepted";
            asked += 1;
            return kind;
          };
          const expectBatch = (texts: string[]): Outcome => {
            tokens = tokens.filter(
              ({ receivedAt }) => Date.now() - receivedAt < TOKEN_USABLE_MS
            );
            const newest = tokens.pop();
            if (newest === undefined) {
              return expectRequest({ path: PUSH, texts });
            }
            const kind = expectRequest({
              path: REPLY,
              texts,
              token: newest.token,
            });
            if (kind === "rate-limited") {
              tokens.push(newest);
            }
            return kind === "invalid"
              ? expectRequest({ path: PUSH, texts })
              : kind;
          };

          await inOrder(steps, async (action) => {
            if (action.kind === "wait") {
              vi.setSystemTime(Date.now() + action.ms);
              return;
            }
            if (action.kind === "receive") {
              const fresh = Array.from({ length: action.count }, () => {
                issued += 1;
                return `token-${issued}`;
              });
              tokens = [
                ...tokens,
                ...fresh.map((token) => ({ receivedAt: Date.now(), token })),
              ].slice(-TOKENS_KEPT_PER_THREAD);
              await receive(adapter, fresh);
              return;
            }

            const error = await settle(
              adapter.postMessage(DM_THREAD, action.parts.join("\n\n"))
            );
            let last: Outcome = "accepted";
            for (const batch of inBatches(action.parts)) {
              last = expectBatch(batch);
              if (last !== "accepted") {
                break;
              }
            }
            const refusal = last === "accepted" ? undefined : ERROR_FOR[last];
            expect(errorClassOf(error)).toBe(
              action.parts.length === 0 ? ValidationError : refusal
            );
          });

          expect(requests.map(summarize)).toStrictEqual(expected);
        }
      )
    );
  });

  it("never sends a token again after LINE has taken it, however sends and webhooks interleave", async () => {
    await assert(
      asyncProperty(
        scheduler(),
        array(oneof(constant("receive" as const), unmergeableParagraphs(7)), {
          maxLength: 8,
        }),
        array(outcome, { maxLength: 12 }),
        async (schedule, actions, outcomes) => {
          const inFlight = new Set<string>();
          const taken = new Set<string>();
          const reused: string[] = [];
          const delivered: (string | undefined)[] = [];
          let answers = 0;
          const { adapter } = await startFakeLine(async (request) => {
            const { replyToken } = request.body;
            if (replyToken !== undefined) {
              if (taken.has(replyToken) || inFlight.has(replyToken)) {
                reused.push(replyToken);
              }
              inFlight.add(replyToken);
            }
            const kind = outcomes[answers] ?? "accepted";
            answers += 1;
            await schedule.schedule(Promise.resolve(), `answer ${kind}`);
            if (replyToken !== undefined) {
              inFlight.delete(replyToken);
              if (kind !== "rate-limited") {
                taken.add(replyToken);
              }
            }
            if (kind === "accepted") {
              delivered.push(...textsOf(request));
            }
            return answerWith(kind, `sent-${answers}`);
          });

          const run = async (
            action: "receive" | string[],
            index: number
          ): Promise<void> => {
            await schedule.schedule(Promise.resolve(), `start ${index}`);
            if (action === "receive") {
              await receive(adapter, [`token-${index}`]);
              return;
            }
            const parts = action.map((part) =>
              `${index}/${part}`.slice(0, part.length)
            );
            const error = await settle(
              adapter.postMessage(DM_THREAD, parts.join("\n\n"))
            );
            const arrived = delivered.filter((text) =>
              text?.startsWith(`${index}/`)
            );
            expect(arrived).toStrictEqual(parts.slice(0, arrived.length));
            expect(arrived.length === parts.length).toBe(error === undefined);
          };
          await schedule.waitFor(Promise.all(actions.map(run)));

          expect(reused).toStrictEqual([]);
        }
      )
    );
  });
});

describe("broadcast and multicast properties", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const retryKey = option(
    uuid().chain((key) => constantFrom(key, key.toUpperCase())),
    { nil: undefined }
  );
  const texts = array(
    string({ minLength: 1 }).map((text) => `>${text.replaceAll("{", "(")}`),
    { maxLength: 7 }
  );
  const recipientCount = oneof(
    integer({ max: 20, min: 0 }),
    constantFrom(MAX_RECIPIENTS, MAX_RECIPIENTS + 1)
  );

  it("multicasts to every recipient in one request, or refuses before calling LINE", async () => {
    await assert(
      asyncProperty(
        recipientCount,
        texts,
        retryKey,
        async (count, messages, key) => {
          const { adapter, requests } = await startFakeLine(() =>
            Response.json({}, { headers: { "x-line-request-id": "req-1" } })
          );
          const to = Array.from({ length: count }, (_, index) =>
            lineUserId(index)
          );
          const allowed =
            count > 0 &&
            count <= MAX_RECIPIENTS &&
            messages.length > 0 &&
            messages.length <= 5;

          const error = await settle(
            adapter
              .multicastMessages(to, messages, { retryKey: key })
              .then((result) =>
                expect(result).toStrictEqual({
                  messageCount: messages.length,
                  recipientCount: count,
                  requestId: "req-1",
                })
              )
          );

          expect(errorClassOf(error)).toBe(
            allowed ? undefined : ValidationError
          );
          expect(requests.map(({ path }) => path)).toStrictEqual(
            allowed ? [MULTICAST] : []
          );
          for (const request of requests) {
            expect(request.body.to).toStrictEqual(to);
            expect(textsOf(request)).toStrictEqual(messages);
            expect(request.headers.get("x-line-retry-key")).toBe(key ?? null);
          }
        }
      )
    );
  });

  it("broadcasts in one request with the retry key and leaves reply tokens alone", async () => {
    await assert(
      asyncProperty(texts, retryKey, outcome, async (messages, key, kind) => {
        const { adapter, requests } = await startFakeLine(({ path }) =>
          path === BROADCAST ? answerWith(kind, "sent-1") : accepted()
        );
        await receive(adapter, ["token-1"]);
        const allowed = messages.length > 0 && messages.length <= 5;

        const error = await settle(
          adapter.broadcastMessages(messages, { retryKey: key })
        );
        await adapter.postMessage(DM_THREAD, "after");

        const refusal = kind === "accepted" ? undefined : ERROR_FOR[kind];
        expect(errorClassOf(error)).toBe(allowed ? refusal : ValidationError);
        expect(requests.map(summarize)).toStrictEqual([
          ...(allowed ? [{ path: BROADCAST, texts: messages }] : []),
          { path: REPLY, texts: ["after"], token: "token-1" },
        ]);
        expect(
          requests
            .filter(({ path }) => path === BROADCAST)
            .map(({ headers }) => headers.get("x-line-retry-key"))
        ).toStrictEqual(allowed ? [key ?? null] : []);
      })
    );
  });

  it("refuses a retry key that is not a UUID before calling LINE", async () => {
    await assert(
      asyncProperty(
        oneof(
          string(),
          uuid().map((key) => `${key}\n`),
          uuid().map((key) => key.replaceAll("-", ""))
        ),
        async (key) => {
          const { adapter, requests } = await startFakeLine();

          const errors = await Promise.all([
            settle(adapter.broadcastMessages("hi", { retryKey: key })),
            settle(
              adapter.multicastMessages([USER_ID], "hi", { retryKey: key })
            ),
          ]);

          expect(errors.map(errorClassOf)).toStrictEqual([
            ValidationError,
            ValidationError,
          ]);
          expect(requests).toStrictEqual([]);
        }
      )
    );
  });
});
