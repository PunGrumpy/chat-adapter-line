import {
  AdapterRateLimitError,
  AuthenticationError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { HTTPFetchError } from "@line/bot-sdk";
import {
  array,
  assert,
  asyncProperty,
  constantFrom,
  date,
  integer,
  jsonValue,
  oneof,
  option,
  record,
  string,
} from "fast-check";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type { LineAdapter } from "../../src/adapter.js";
import {
  DM_THREAD,
  receive,
  settle,
  startFakeLine,
  USER_ID,
} from "./fake-line.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365.25 * DAY_MS;
const MS_PER_SECOND = 1000;

const DOCUMENTED = new Map<
  number,
  { code: string; errorClass: new (...args: never[]) => Error }
>([
  [400, { code: "VALIDATION_ERROR", errorClass: ValidationError }],
  [401, { code: "AUTH_FAILED", errorClass: AuthenticationError }],
  [403, { code: "PERMISSION_DENIED", errorClass: PermissionError }],
  [404, { code: "NOT_FOUND", errorClass: ResourceNotFoundError }],
  [429, { code: "RATE_LIMITED", errorClass: AdapterRateLimitError }],
]);

const status = oneof(
  constantFrom(...DOCUMENTED.keys()),
  integer({ max: 599, min: 400 })
);

const sends = constantFrom<((adapter: LineAdapter) => Promise<unknown>)[]>(
  (adapter) => adapter.postMessage(DM_THREAD, "Hello"),
  async (adapter) => {
    await receive(adapter, ["token-1"]);
    await adapter.postMessage(DM_THREAD, "Hello");
  },
  (adapter) => adapter.broadcastMessages("Hello"),
  (adapter) => adapter.multicastMessages([USER_ID], "Hello")
);

const filled = string({ minLength: 1 }).filter((text) => text.trim() !== "");

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const dateParts = (at: Date) => {
  const [weekday, day, month, year, time] = at.toUTCString().split(" ");
  return { day, month, time, weekday: weekday.slice(0, 3), year };
};

const toAsctime = (at: Date): string => {
  const { day, month, time, weekday, year } = dateParts(at);
  return `${weekday} ${month} ${String(Number(day)).padStart(2)} ${time} ${year}`;
};

const toRfc850 = (at: Date): string => {
  const { day, month, time, year } = dateParts(at);
  return `${WEEKDAYS[at.getUTCDay()]}, ${day}-${month}-${year.slice(-2)} ${time} GMT`;
};

const inYear = (at: Date, year: number): number =>
  new Date(at).setUTCFullYear(year);

/**
 * RFC 9110 section 5.6.7: a two-digit year that appears to be more than 50
 * years in the future is the most recent past year with those digits.
 */
const readRfc850 = (at: Date, now: Date): number => {
  const latest = inYear(now, now.getUTCFullYear() + 50);
  const year = [200, 100, 0, -100, -200]
    .map((shift) => at.getUTCFullYear() + shift)
    .find((candidate) => inYear(at, candidate) <= latest);
  return inYear(at, year ?? Number.NaN);
};

const secondsUntil = (at: number, now: Date): number | undefined => {
  const seconds = Math.ceil((at - now.getTime()) / MS_PER_SECOND);
  return seconds > 0 ? seconds : undefined;
};

const clock = date({
  max: new Date("2150-01-01T00:00:00Z"),
  min: new Date("1990-01-01T00:00:00Z"),
  noInvalidDate: true,
});

const offsetMs = oneof(
  integer({ max: DAY_MS, min: -DAY_MS }),
  integer({ max: 55 * YEAR_MS, min: -55 * YEAR_MS })
);

const retryAfterFor = async (header: string): Promise<unknown> => {
  const { adapter } = await startFakeLine(
    () => new Response("", { headers: { "Retry-After": header }, status: 429 })
  );
  const error = await settle(adapter.postMessage(DM_THREAD, "Hello"));
  expect(error).toBeInstanceOf(AdapterRateLimitError);
  return (error as AdapterRateLimitError).retryAfter;
};

describe("LINE error properties", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives the caller the documented error for every status and any body", async () => {
    await assert(
      asyncProperty(
        status,
        sends,
        oneof(
          string(),
          jsonValue().map((value) => JSON.stringify(value))
        ),
        async (code, send, body) => {
          const { adapter, requests } = await startFakeLine(
            () => new Response(body, { status: code })
          );

          const error = await settle(send(adapter));

          const documented = DOCUMENTED.get(code);
          const original = documented ? (error as Error).cause : error;
          expect(error).toBeInstanceOf(
            documented?.errorClass ?? HTTPFetchError
          );
          expect((error as { code?: string }).code).toBe(documented?.code);
          expect(original).toBeInstanceOf(HTTPFetchError);
          expect(original).toMatchObject({ body, status: code });
          expect(requests).toHaveLength(1);
        }
      )
    );
  });

  it("ends a documented error with LINE's reason and names each field a 400 flags", async () => {
    await assert(
      asyncProperty(
        constantFrom(...DOCUMENTED.keys()),
        sends,
        filled,
        option(
          array(record({ message: filled, property: filled }), {
            minLength: 1,
          }),
          { nil: undefined }
        ),
        async (code, send, message, flagged) => {
          const details = code === 400 ? flagged : undefined;
          const { adapter } = await startFakeLine(() =>
            Response.json({ details, message }, { status: code })
          );

          const error = await settle(send(adapter));

          const fields = details
            ?.map((detail) => `${detail.property}: ${detail.message}`)
            .join("; ");
          const reason =
            fields === undefined ? message : `${message} (${fields})`;
          expect((error as Error).message.endsWith(`: ${reason}`)).toBeTruthy();
        }
      )
    );
  });
});

describe("Retry-After properties", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads delay-seconds as the wait", async () => {
    await assert(
      asyncProperty(
        integer({ max: Number.MAX_SAFE_INTEGER, min: 0 }),
        integer({ max: 3, min: 0 }),
        async (seconds, zeros) => {
          const header = `${"0".repeat(zeros)}${seconds}`;

          await expect(retryAfterFor(header)).resolves.toBe(
            seconds === 0 ? undefined : seconds
          );
        }
      )
    );
  });

  it("reads a date in each HTTP form as the seconds left until it", async () => {
    await assert(
      asyncProperty(clock, offsetMs, async (now, offset) => {
        const at = new Date(now.getTime() + offset);
        at.setUTCMilliseconds(0);
        vi.setSystemTime(now);
        const expected = secondsUntil(at.getTime(), now);

        await expect(retryAfterFor(at.toUTCString())).resolves.toBe(expected);
        await expect(retryAfterFor(toAsctime(at))).resolves.toBe(expected);
      })
    );
  });

  it("resolves a two-digit year the way RFC 9110 says", async () => {
    await assert(
      asyncProperty(
        clock,
        offsetMs,
        integer({ max: 28, min: 1 }),
        async (now, offset, day) => {
          const at = new Date(now.getTime() + offset);
          at.setUTCDate(day);
          at.setUTCMilliseconds(0);
          vi.setSystemTime(now);

          await expect(retryAfterFor(toRfc850(at))).resolves.toBe(
            secondsUntil(readRfc850(at, now), now)
          );
        }
      ),
      {
        examples: [
          [new Date("1990-01-01T00:00:00.000Z"), -1_546_300_800_001, 1],
        ],
      }
    );
  });

  it("reports no wait for a header in no HTTP form", async () => {
    await assert(
      asyncProperty(
        string().filter((header) => !/^\s*\d+\s*$/u.test(header)),
        async (header) => {
          await expect(retryAfterFor(header)).resolves.toBeUndefined();
        }
      )
    );
  });
});
