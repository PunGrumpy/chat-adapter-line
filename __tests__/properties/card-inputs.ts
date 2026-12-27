import type { CardElement } from "chat";
import type { Arbitrary } from "fast-check";
import {
  array,
  boolean,
  constant,
  constantFrom,
  double,
  integer,
  letrec,
  oneof,
  option,
  record,
} from "fast-check";

import { anyLengthText, shortText } from "./builder-inputs.js";

const linkUrl = oneof(
  {
    arbitrary: constantFrom(
      "https://example.com/ไทย a?q=b c#ง",
      "http://example.com",
      "line://ti/p/@bot",
      "tel:+6621234567",
      "tel:+66 2 123 4567"
    ),
    weight: 20,
  },
  {
    arbitrary: shortText.map((text) => `https://example.com/${text}`),
    weight: 10,
  },
  {
    arbitrary: integer({ max: 10_010, min: 9950 }).map(
      (length) => `https://example.com/${"a".repeat(length)}`
    ),
    weight: 1,
  },
  {
    arbitrary: constantFrom("ftp://example.com", "", "mailto:a@b.c"),
    weight: 1,
  }
);

const imageUrl = oneof(
  {
    arbitrary: shortText.map((text) => `https://example.com/${text}`),
    weight: 20,
  },
  {
    arbitrary: integer({ max: 2010, min: 1950 }).map(
      (length) => `https://example.com/${"a".repeat(length)}`
    ),
    weight: 2,
  },
  { arbitrary: constantFrom("http://example.com/a.png", ""), weight: 1 }
);

const style = constantFrom("primary", "danger", "default", undefined);

const button = record({
  disabled: oneof(constant(undefined), boolean()),
  id: shortText,
  label: anyLengthText,
  style,
  type: constant("button"),
  value: option(shortText, { nil: undefined }),
});

const linkButton = record({
  label: anyLengthText,
  style,
  type: constant("link-button"),
  url: linkUrl,
});

const select = record({
  id: shortText,
  initialOption: option(shortText, { nil: undefined }),
  label: shortText,
  options: array(record({ label: shortText, value: shortText }), {
    maxLength: 5,
  }),
  type: constantFrom("select", "radio_select"),
});

const row = array(shortText, { maxLength: 4 });

const table = record({
  align: option(array(constantFrom("left", "center", "right")), {
    nil: undefined,
  }),
  caption: option(shortText, { nil: undefined }),
  headers: row,
  rows: array(row, { maxLength: 6 }),
  type: constant("table"),
});

const point = record({
  label: constantFrom("a", "b", ""),
  value: double(),
});

const chart = record({
  chart: oneof(
    record({ segments: array(point, { maxLength: 5 }), type: constant("pie") }),
    record({
      categories: array(constantFrom("a", "b", ""), { maxLength: 5 }),
      series: array(
        record({ data: array(point, { maxLength: 5 }), name: shortText }),
        { maxLength: 3 }
      ),
      type: constantFrom("area", "bar", "line"),
      xLabel: option(shortText, { nil: undefined }),
      yLabel: option(shortText, { nil: undefined }),
    })
  ),
  title: shortText,
  type: constant("chart"),
});

const { child } = letrec<{ child: unknown; section: unknown }>((tie) => ({
  child: oneof(
    { depthSize: "small", withCrossShrink: true },
    record({
      content: anyLengthText,
      style: constantFrom("bold", "muted", "plain", undefined),
      type: constant("text"),
    }),
    constant({ type: "divider" }),
    record({ label: anyLengthText, type: constant("link"), url: linkUrl }),
    record({ alt: shortText, type: constant("image"), url: imageUrl }),
    record({
      children: array(
        record({
          label: shortText,
          type: constant("field"),
          value: anyLengthText,
        }),
        { maxLength: 4 }
      ),
      type: constant("fields"),
    }),
    table,
    chart,
    record({
      children: array(oneof(button, linkButton, select), { maxLength: 4 }),
      type: constant("actions"),
    }),
    record({
      id: shortText,
      label: shortText,
      type: constant("text_input"),
    }),
    tie("section")
  ),
  section: record({
    children: array(tie("child"), { maxLength: 4 }),
    type: constant("section"),
  }),
}));

export const anyCard: Arbitrary<CardElement> = record({
  children: array(child, { maxLength: 5 }),
  imageUrl: option(imageUrl, { nil: undefined }),
  subtitle: option(anyLengthText, { nil: undefined }),
  title: option(anyLengthText, { nil: undefined }),
  type: constant("card"),
}).map((card) => card as unknown as CardElement);
