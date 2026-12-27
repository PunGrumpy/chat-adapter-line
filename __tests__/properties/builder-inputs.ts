import { ValidationError } from "@chat-adapter/shared";
import type { Arbitrary } from "fast-check";
import {
  anything,
  array,
  constantFrom,
  integer,
  jsonValue,
  oneof,
  string,
  tuple,
} from "fast-check";

export const unprintable: Arbitrary<unknown> = constantFrom<unknown>(
  Object.create(null),
  JSON.parse('{"toString":1}')
);

export const hostileValue: Arbitrary<unknown> = oneof(
  anything({ withBigInt: true, withNullPrototype: true }),
  jsonValue(),
  unprintable
);

export const textFragment: Arbitrary<string> = oneof(
  string({ unit: "grapheme" }),
  string({ unit: "binary" }),
  constantFrom(
    " ",
    "\n",
    "\uD800",
    "👨‍👩‍👧",
    "🇹🇭",
    "กำ",
    "ที่",
    "{{emoji:thumbs_up}}",
    "{{emoji:no_such_emoji}}",
    "{",
    "**bold**"
  )
);

export const shortText: Arbitrary<string> = array(textFragment, {
  maxLength: 4,
}).map((parts) => parts.join(""));

const LONGEST_REPEAT = 2500;

export const anyLengthText: Arbitrary<string> = oneof(
  { arbitrary: shortText, weight: 6 },
  {
    arbitrary: tuple(
      textFragment,
      integer({ max: LONGEST_REPEAT, min: 1 })
    ).map(([fragment, count]) => fragment.repeat(count)),
    weight: 1,
  }
);

export const unlessRejected = <Built>(
  build: () => Built
): Built | undefined => {
  try {
    return build();
  } catch (error) {
    if (error instanceof ValidationError) {
      return undefined;
    }
    throw error;
  }
};
