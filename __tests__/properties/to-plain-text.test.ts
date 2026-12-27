import {
  array,
  assert,
  constantFrom,
  integer,
  oneof,
  property,
  record,
  string,
  tuple,
} from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { toPlainText } from "../../src/lib/to-plain-text.js";

interface Sample {
  markdown: string;
  plain: string;
}

const MARKDOWN_PIECES = [
  "*",
  "**",
  "_",
  "~~",
  "`",
  "```",
  "~~~",
  "#",
  "# ",
  "> ",
  "- ",
  "- [x] ",
  "1. ",
  "[",
  "]",
  "(",
  ")",
  "![",
  "](",
  "[^1]",
  "[^1]: ",
  "[a]: ",
  "|",
  "|-|",
  "---",
  "\\",
  "<b>",
  "<!--",
  "-->",
  "&amp;",
  "https://a.co/b_c",
  "www.a.co",
  "a@b.co",
  "{{emoji:fire}}",
  "\n",
  "\n\n",
  "\r\n",
  "\t",
  "    ",
  " ",
  "\0",
];

const hostileLine = array(
  oneof(
    { arbitrary: constantFrom(...MARKDOWN_PIECES), weight: 4 },
    string({ maxLength: 5, unit: "binary" })
  ),
  { maxLength: 6 }
).map((parts) => parts.join(""));

const hostileMarkdown = array(hostileLine, { maxLength: 10 }).chain((lines) =>
  constantFrom("\n", "\n\n", "  \n", "\r\n").map((separator) =>
    lines.join(separator)
  )
);

const word = constantFrom(
  "hello",
  "สวัสดี",
  "snake_case_name",
  "2 * 3",
  "😀",
  "C:\\dir",
  "x"
);

const url = constantFrom(
  "https://example.com/a_b_c",
  "https://example.com/?q=1&r=*x*",
  "line://ti/p/x"
);

const inline: Arbitrary<Sample> = oneof(
  word.map((plain) => ({ markdown: plain, plain })),
  tuple(word, constantFrom("*", "_", "**", "__", "***", "~~", "`")).map(
    ([plain, mark]) => ({ markdown: `${mark}${plain}${mark}`, plain })
  ),
  tuple(word, url, constantFrom("", "!", "**")).map(([label, target, mark]) =>
    mark === "**"
      ? {
          markdown: `**[${label}](${target})**`,
          plain: `${label} (${target})`,
        }
      : {
          markdown: `${mark}[${label}](${target})`,
          plain: `${label} (${target})`,
        }
  ),
  url.map((target) => ({ markdown: `<${target}>`, plain: target }))
);

const line: Arbitrary<Sample> = array(inline, {
  maxLength: 4,
  minLength: 1,
}).map((samples) => ({
  markdown: samples.map((sample) => sample.markdown).join(" and "),
  plain: samples.map((sample) => sample.plain).join(" and "),
}));

const listItem = record({
  checkbox: constantFrom("", "[x] ", "[ ] "),
  content: line,
});

const list: Arbitrary<Sample> = record({
  items: array(listItem, { maxLength: 4, minLength: 1 }),
  marker: constantFrom("-", "*", "+", "1"),
  start: integer({ max: 20, min: 0 }),
}).map(({ items, marker, start }) => {
  const ordered = marker === "1";
  return {
    markdown: items
      .map(
        ({ checkbox, content }, index) =>
          `${ordered ? `${start + index}.` : marker} ${checkbox}${content.markdown}`
      )
      .join("\n"),
    plain: items
      .map(
        ({ checkbox, content }, index) =>
          `${ordered ? `${start + index}.` : "-"} ${checkbox}${content.plain}`
      )
      .join("\n"),
  };
});

const codeText = array(
  oneof(
    { arbitrary: constantFrom(...MARKDOWN_PIECES), weight: 3 },
    { arbitrary: word, weight: 1 },
    constantFrom("{{emoji:thumbs_up}}", "{{EMOJI:FIRE}}")
  ),
  { maxLength: 10 }
)
  .map((parts) => parts.join("").replaceAll(/[\0\r]/gu, ""))
  .filter((code) => code.trim() !== "");

const fenced = (code: string): Sample => ({
  markdown: `~~~\n${code}\n~~~`,
  plain: code,
});

const fence = codeText
  .map((code) => code.replaceAll("~", ""))
  .filter((code) => code.trim() !== "")
  .map(fenced);

const block: Arbitrary<Sample> = oneof(
  line,
  tuple(integer({ max: 6, min: 1 }), line).map(([depth, content]) => ({
    markdown: `${"#".repeat(depth)} ${content.markdown}`,
    plain: content.plain,
  })),
  line.map((content) => ({
    markdown: `> ${content.markdown}`,
    plain: content.plain,
  })),
  list,
  fence
);

describe("toPlainText properties", () => {
  it("never throws on arbitrary Markdown", async () => {
    await assert(
      property(hostileMarkdown, (markdown) => {
        expect(toPlainText(markdown)).toBeTypeOf("string");
      })
    );
  });

  it("drops emphasis, heading, quote, and fence marks and keeps everything else", async () => {
    await assert(
      property(array(block, { maxLength: 6, minLength: 1 }), (blocks) => {
        const markdown = blocks
          .map((sample) => sample.markdown)
          .join("\n\n---\n\n");
        expect(toPlainText(markdown)).toBe(
          blocks.map((sample) => sample.plain).join("\n\n")
        );
      })
    );
  });

  it("keeps fenced code exactly as written", async () => {
    await assert(
      property(fence, ({ markdown, plain }) => {
        expect(toPlainText(markdown)).toBe(plain);
      }),
      { examples: [[fenced("{{emoji:fire}}")]] }
    );
  });

  it("keeps inline code exactly as written", async () => {
    await assert(
      property(codeText, (code) => {
        const content = `x${code.replaceAll(/[\n`]/gu, "")}x`;
        expect(toPlainText(`run \`${content}\` now`)).toBe(
          `run ${content} now`
        );
      }),
      { examples: [["{{emoji:fire}}"]] }
    );
  });

  it("returns text without Markdown syntax unchanged, however often it runs", async () => {
    await assert(
      property(
        array(constantFrom("hello", "สวัสดี", "😀", "a_b", "2 * 3", "10%"), {
          minLength: 1,
        }),
        constantFrom(" ", "\n", "\n\n"),
        (words, separator) => {
          const text = words.join(separator);
          expect(toPlainText(text)).toBe(text);
          expect(toPlainText(toPlainText(text))).toBe(text);
        }
      )
    );
  });
});
