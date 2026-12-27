import {
  array,
  assert,
  asyncProperty,
  boolean,
  constant,
  constantFrom,
  integer,
  oneof,
  record,
  scheduler,
  schedulerFor,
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
  refused,
  startFakeLine,
  textsOf,
} from "./fake-line.js";

const LOADING = "/v2/bot/chat/loading/start";

const typingAction = oneof(
  constant({ kind: "type" as const }),
  constant({ kind: "send" as const }),
  record({
    kind: constant("wait" as const),
    ms: constantFrom(1, 14_999, 15_000),
  })
);

describe("typing indicator properties", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("holds a message until every loading animation asked for before it has settled", async () => {
    await assert(
      asyncProperty(
        scheduler(),
        array(typingAction, { maxLength: 8 }),
        array(boolean(), { maxLength: 8 }),
        async (schedule, actions, shown) => {
          const loading = new Set<number>();
          const askedBefore: number[] = [];
          const overtaken: number[] = [];
          let asked = 0;
          const { adapter } = await startFakeLine(async (request) => {
            if (request.path !== LOADING) {
              const [send] = textsOf(request).map(Number);
              overtaken.push(
                ...[...loading].filter((id) => id < askedBefore[send])
              );
              await schedule.schedule(Promise.resolve(), "answer send");
              return accepted();
            }
            const id = asked;
            asked += 1;
            loading.add(id);
            await schedule.schedule(Promise.resolve(), `answer loading ${id}`);
            loading.delete(id);
            return (shown[id] ?? true)
              ? Response.json({}, { status: 202 })
              : refused(500, "Internal error");
          });

          const sends: Promise<unknown>[] = [];
          const { task } = schedule.scheduleSequence(
            actions.map((action, index) => ({
              builder: async () => {
                if (action.kind === "wait") {
                  vi.setSystemTime(Date.now() + action.ms);
                } else if (action.kind === "type") {
                  await adapter.startTyping(DM_THREAD);
                } else {
                  askedBefore.push(asked);
                  sends.push(
                    adapter.postMessage(DM_THREAD, String(sends.length))
                  );
                }
              },
              label: `${index} ${action.kind}`,
            }))
          );
          await schedule.waitFor(task);
          await schedule.waitFor(Promise.all(sends));

          expect(overtaken).toStrictEqual([]);
        }
      ),
      {
        examples: [
          [
            schedulerFor([1, 3, 4, 6, 5, 2, 7]),
            [
              { kind: "type" },
              { kind: "wait", ms: 15_000 },
              { kind: "type" },
              { kind: "send" },
            ],
            [],
          ],
        ],
      }
    );
  });

  it("asks LINE for the animation only in a 1:1 chat, and once per 15 seconds", async () => {
    await assert(
      asyncProperty(
        array(integer({ max: 20_000, min: 0 }), { maxLength: 12 }),
        async (gaps) => {
          const { adapter, requests } = await startFakeLine(() =>
            Response.json({}, { status: 202 })
          );
          let expected = 0;
          let shownAt = Number.NEGATIVE_INFINITY;

          for (const gap of gaps) {
            vi.setSystemTime(Date.now() + gap);
            if (Date.now() - shownAt >= 15_000) {
              shownAt = Date.now();
              expected += 1;
            }
            void adapter.startTyping(DM_THREAD);
            void adapter.startTyping(GROUP_THREAD);
          }
          await adapter.postMessage(DM_THREAD, "Done");

          expect(requests.filter(({ path }) => path === LOADING)).toHaveLength(
            expected
          );
        }
      )
    );
  });
});
