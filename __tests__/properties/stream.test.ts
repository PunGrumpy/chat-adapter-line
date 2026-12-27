import { once } from "node:events";

import {
  array,
  assert,
  asyncProperty,
  boolean,
  constant,
  constantFrom,
  integer,
  oneof,
  string,
} from "fast-check";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  accepted,
  DM_THREAD,
  GROUP_THREAD,
  inBatches,
  unmergeableParagraphs,
  receive,
  refused,
  settle,
  startFakeLine,
  textsOf,
} from "./fake-line.js";
import type { LineRequest } from "./fake-line.js";

const LOADING = "/v2/bot/chat/loading/start";
const REPLY = "/v2/bot/message/reply";
const ANIMATION_RENEWAL_SECONDS = 15;
const MS_PER_SECOND = 1000;

type Ending = "abort" | "abort-then-fail" | "fail" | "finish";

const failure = new Error("model stream broke");

const stall = async (): Promise<never> => {
  await once(new EventTarget(), "chunk");
  throw new Error("A stalled stream never yields another chunk");
};

const endStream = (
  ending: Ending,
  controller: AbortController
): Promise<IteratorResult<string>> => {
  if (ending === "finish") {
    return Promise.resolve({ done: true, value: undefined });
  }
  if (ending === "fail") {
    return Promise.reject(failure);
  }
  controller.abort();
  return ending === "abort" ? stall() : Promise.reject(failure);
};

const streamOf = (
  chunks: readonly string[],
  ending: Ending = "finish",
  controller: AbortController = new AbortController()
): { reads: () => number; stream: AsyncIterable<string> } => {
  let reads = 0;
  return {
    reads: () => reads,
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const value = chunks[reads];
          reads += 1;
          return value === undefined
            ? endStream(ending, controller)
            : Promise.resolve({ done: false, value });
        },
      }),
    },
  };
};

const cut = (text: string, at: readonly number[]): string[] => {
  const points = [
    0,
    ...at.map((point) => point % (text.length + 1)),
    text.length,
  ].toSorted((a, b) => a - b);
  return points
    .slice(1)
    .map((point, index) => text.slice(points[index], point));
};

const cutPoints = array(integer({ max: 20_000, min: 0 }), { maxLength: 6 });

const shortText = array(constantFrom("a", "Z", "ไทย", "😀", "👨‍👩‍👧"), {
  maxLength: 20,
  minLength: 1,
}).map((units) => units.join(""));

const markdownChunk = oneof(
  string({ unit: "grapheme" }),
  constantFrom(
    "**",
    "_",
    "# ",
    "- ",
    "1. ",
    "- [x] ",
    "`",
    "```\n",
    "---",
    "> ",
    "\n",
    "\n\n",
    " ",
    "[a](https://example.com)",
    "| a | b |\n| - | - |\n| 1 | 2 |\n",
    "{{emoji:wave}}",
    "ไทย"
  )
);

const isMessage = ({ path }: LineRequest): boolean => path !== LOADING;

describe("stream properties", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends exactly the text it read, in order, however the stream is cut and however it ends", async () => {
    await assert(
      asyncProperty(
        oneof(
          { arbitrary: constant([]), weight: 2 },
          { arbitrary: shortText.map((text) => [text]), weight: 12 },
          { arbitrary: unmergeableParagraphs(7), weight: 1 }
        ),
        cutPoints,
        constantFrom<Ending[]>("abort", "abort-then-fail", "fail", "finish"),
        boolean(),
        async (parts, at, ending, working) => {
          const { adapter, requests } = await startFakeLine(() =>
            working ? accepted() : refused(403, "Forbidden")
          );
          const controller = new AbortController();
          const chunks = cut(parts.join("\n\n"), at);
          const { reads, stream } = streamOf(chunks, ending, controller);

          const error = await settle(
            adapter.stream(GROUP_THREAD, stream, { signal: controller.signal })
          );

          const batches = inBatches(parts);
          expect(requests.map(textsOf)).toStrictEqual(
            working ? batches : batches.slice(0, 1)
          );
          expect(reads()).toBe(chunks.length + 1);
          const sendFailed = !working && parts.length > 0;
          expect(error === failure).toBe(ending === "fail");
          expect(error !== undefined).toBe(ending === "fail" || sendFailed);
        }
      )
    );
  });

  it("renders streamed Markdown the way it renders a markdown postable", async () => {
    await assert(
      asyncProperty(
        array(markdownChunk, { maxLength: 12 }),
        boolean(),
        async (chunks, withSignal) => {
          const { adapter, requests } = await startFakeLine();
          const { stream } = streamOf(chunks);

          const posted = await settle(
            adapter.postMessage(GROUP_THREAD, { markdown: chunks.join("") })
          );
          const expected = requests.map(({ body }) => body);
          requests.length = 0;
          const result = await adapter.stream(
            GROUP_THREAD,
            stream,
            withSignal ? { signal: new AbortController().signal } : undefined
          );

          expect(requests.map(({ body }) => body)).toStrictEqual(expected);
          expect(result.id).toBe(posted === undefined ? "sent-1" : "");
        }
      )
    );
  });

  it("reads and sends nothing when the signal has already fired, and keeps the reply token", async () => {
    await assert(
      asyncProperty(unmergeableParagraphs(3), async (parts) => {
        const { adapter, requests } = await startFakeLine();
        await receive(adapter, ["token-1"]);
        const { reads, stream } = streamOf(parts);

        await adapter.stream(DM_THREAD, stream, {
          signal: AbortSignal.abort(),
        });
        await adapter.postMessage(DM_THREAD, "after");

        expect(reads()).toBe(0);
        expect(
          requests.map(({ body, path }) => [path, body.replyToken])
        ).toStrictEqual([[REPLY, "token-1"]]);
      })
    );
  });

  it("renews the loading animation every 15 seconds until the stream ends, in a 1:1 chat only", async () => {
    await assert(
      asyncProperty(
        integer({ max: 70, min: 0 }),
        constantFrom(DM_THREAD, GROUP_THREAD),
        async (seconds, thread) => {
          vi.useFakeTimers({
            toFake: ["Date", "clearInterval", "setInterval"],
          });
          const { adapter, requests } = await startFakeLine();
          const gate = new EventTarget();
          const slow = async function* slow(): AsyncGenerator<string> {
            await once(gate, "release");
            yield "Done";
          };

          const streamed = adapter.stream(thread, slow());
          await vi.advanceTimersByTimeAsync(seconds * MS_PER_SECOND);
          gate.dispatchEvent(new Event("release"));
          await streamed;
          await vi.advanceTimersByTimeAsync(
            2 * ANIMATION_RENEWAL_SECONDS * MS_PER_SECOND
          );

          const shown =
            thread === DM_THREAD
              ? 1 + Math.floor(seconds / ANIMATION_RENEWAL_SECONDS)
              : 0;
          expect(requests.map(isMessage)).toStrictEqual([
            ...Array.from({ length: shown }, () => false),
            true,
          ]);
        }
      )
    );
  });
});
