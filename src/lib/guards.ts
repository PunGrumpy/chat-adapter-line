export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

export const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// String() throws a TypeError on an object with no usable toString, which any
// JSON payload can carry.
export const describeValue = (value: unknown): string =>
  isRecord(value) ? "an object" : String(value);

/** A Unix time in milliseconds that a `Date` can hold. */
export const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && !Number.isNaN(new Date(value).getTime());
