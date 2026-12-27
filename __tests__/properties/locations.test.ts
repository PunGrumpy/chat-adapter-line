import { ValidationError } from "@chat-adapter/shared";
import {
  assert,
  constantFrom,
  double,
  integer,
  jsonValue,
  oneof,
  property,
  record,
} from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildLocationMessage,
  parseInboundLocation,
} from "../../src/lib/locations.js";
import type { LineMessageEvent } from "../../src/types.js";
import {
  hostileValue,
  shortText,
  unlessRejected,
  unprintable,
} from "./builder-inputs.js";

const MAX_TEXT = 100;
const MAX_LATITUDE = 90;
const MAX_LONGITUDE = 180;

const coordinate = (limit: number) =>
  oneof(
    { arbitrary: double({ max: limit, min: -limit, noNaN: true }), weight: 6 },
    { arbitrary: constantFrom(limit, -limit, -0), weight: 1 },
    { arbitrary: double(), weight: 1 },
    { arbitrary: hostileValue, weight: 1 },
    { arbitrary: unprintable, weight: 1 }
  );

const label = oneof(
  { arbitrary: shortText, weight: 4 },
  {
    arbitrary: integer({ max: MAX_TEXT + 2, min: MAX_TEXT - 2 }).map((length) =>
      "ก".repeat(length)
    ),
    weight: 2,
  },
  { arbitrary: hostileValue, weight: 1 }
);

const place = record({
  address: label,
  latitude: coordinate(MAX_LATITUDE),
  longitude: coordinate(MAX_LONGITUDE),
  title: label,
});

const isWithin = (value: unknown, limit: number): boolean =>
  typeof value === "number" && value >= -limit && value <= limit;

const isSendableText = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_TEXT;

const isOnTheMap = (input: Record<string, unknown>): boolean =>
  isWithin(input.latitude, MAX_LATITUDE) &&
  isWithin(input.longitude, MAX_LONGITUDE);

describe("buildLocationMessage properties", () => {
  it("accepts exactly the places LINE accepts and throws ValidationError for the rest", async () => {
    await assert(
      property(place, (input) => {
        const isSendable =
          isOnTheMap(input) &&
          isSendableText(input.title) &&
          isSendableText(input.address);

        expect(unlessRejected(() => buildLocationMessage(input))).toStrictEqual(
          isSendable ? { ...input, type: "location" } : undefined
        );
      }),
      {
        examples: [
          [
            {
              address: "!",
              latitude: Object.create(null),
              longitude: 0,
              title: "!",
            },
          ],
        ],
      }
    );
  });

  it("throws ValidationError for anything that is not a place", async () => {
    await assert(
      property(hostileValue, (input) => {
        expect(() => buildLocationMessage(input)).toThrow(ValidationError);
      })
    );
  });
});

describe("parseInboundLocation properties", () => {
  it("reads any JSON message without throwing and only skips one that is off the map", async () => {
    await assert(
      property(
        oneof(
          record({
            type: constantFrom("location", "text"),
            place,
          }).map(({ place: fields, type }) => ({ ...fields, type })),
          jsonValue().map((value) => ({ latitude: value, type: "location" }))
        ),
        (input: Record<string, unknown>) => {
          const message = input as unknown as LineMessageEvent["message"];
          const location = parseInboundLocation(message);

          expect(location !== undefined).toBe(
            input.type === "location" && isOnTheMap(input)
          );
          if (location === undefined) {
            return;
          }
          expect(location.latitude).toBe(input.latitude);
          expect(location.longitude).toBe(input.longitude);
          for (const key of ["title", "address"] as const) {
            const value = input[key];
            expect(location[key]).toBe(
              typeof value === "string" && value !== "" ? value : undefined
            );
          }
        }
      )
    );
  });
});
