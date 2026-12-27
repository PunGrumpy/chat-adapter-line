import type { Root } from "chat";
import {
  array,
  assert,
  constantFrom,
  letrec,
  oneof,
  property,
  record,
  string,
} from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { LineFormatConverter } from "../../src/lib/format-converter.js";

const converter = new LineFormatConverter();

interface TestNode {
  children?: TestNode[];
  type: string;
  [field: string]: unknown;
}

const inboundText = oneof(
  string({ unit: "binary" }),
  array(
    constantFrom("*a*", "# ", "> ", "- ", "`", "[a](b)", "\\", "&amp;", "\n"),
    { maxLength: 10 }
  ).map((parts) => parts.join(""))
);

const PLACEHOLDER = "{{emoji:fire}}";

const token = oneof(
  {
    arbitrary: string({
      maxLength: 4,
      minLength: 1,
      unit: constantFrom("a", "b", "ก", "7"),
    }),
    weight: 4,
  },
  constantFrom(PLACEHOLDER)
).map((id) => `<${id}>`);

const url = token.map((id) => id.replace("<", "<https://"));

const leaf: Arbitrary<TestNode> = oneof(
  token.map((value) => ({ type: "text", value })),
  token.map((value) => ({ type: "inlineCode", value })),
  token.map((value) => ({ type: "html", value })),
  record({ alt: token, type: constantFrom("image"), url }),
  record({
    alt: token,
    identifier: constantFrom("ref"),
    referenceType: constantFrom("full"),
    type: constantFrom("imageReference"),
  }),
  record({
    identifier: token,
    type: constantFrom("footnoteReference"),
  })
);

const { phrasing } = letrec<{ phrasing: TestNode }>((tie) => ({
  phrasing: oneof(
    { depthSize: "small", withCrossShrink: true },
    leaf,
    record({
      children: array(tie("phrasing"), { maxLength: 3, minLength: 1 }),
      type: constantFrom("emphasis", "strong", "delete"),
    }),
    record({
      children: array(tie("phrasing"), { maxLength: 3 }),
      type: constantFrom("link"),
      url,
    })
  ),
}));

const phrases = array(phrasing, { maxLength: 3, minLength: 1 });

const { flow } = letrec<{ flow: TestNode; item: TestNode }>((tie) => ({
  flow: oneof(
    { depthSize: "small", withCrossShrink: true },
    record({
      children: phrases,
      type: constantFrom("paragraph", "heading"),
    }),
    token.map((value) => ({ type: "code", value })),
    record({
      identifier: token,
      type: constantFrom("definition"),
      url,
    }),
    record({
      children: array(
        record({
          children: array(
            record({ children: phrases, type: constantFrom("tableCell") }),
            { maxLength: 3 }
          ),
          type: constantFrom("tableRow"),
        }),
        { maxLength: 3 }
      ),
      type: constantFrom("table"),
    }),
    record({
      children: array(tie("flow"), { maxLength: 3 }),
      type: constantFrom("blockquote"),
    }),
    record({
      children: array(tie("flow"), { maxLength: 3 }),
      identifier: token,
      type: constantFrom("footnoteDefinition"),
    }),
    record({
      children: array(tie("item"), { maxLength: 3 }),
      ordered: constantFrom(true, false),
      type: constantFrom("list"),
    })
  ),
  item: record({
    checked: constantFrom(true, false, null),
    children: array(tie("flow"), { maxLength: 3 }),
    type: constantFrom("listItem"),
  }),
}));

const ast = array(flow, { maxLength: 4 }).map(
  (children) => ({ children, type: "root" }) as unknown as Root
);

const checkboxesIn = (node: TestNode): string[] => [
  ...(typeof node.checked === "boolean" ? [node.checked ? "[x]" : "[ ]"] : []),
  ...(node.children ?? []).flatMap(checkboxesIn),
];

const CODE_TYPES = new Set(["code", "inlineCode"]);

const tokensIn = (node: TestNode): string[] => {
  const own = ["identifier", "alt", "value", "url"]
    .filter((field) => !(field === "identifier" && node.alt !== undefined))
    .map((field) => node[field])
    .filter((value) => typeof value === "string")
    .map((value) =>
      CODE_TYPES.has(node.type) ? value : value.replace(PLACEHOLDER, "🔥")
    );
  const nested = (node.children ?? []).flatMap(tokensIn);
  const isBareLink =
    node.type === "link" && ["", ...own].includes(nested.join(""));
  if (isBareLink) {
    return own;
  }
  return node.type === "link" ? [...nested, ...own] : [...own, ...nested];
};

const TOKEN = /<[^>]*>/gu;
const CHECKBOX = /\[[x ]\]/gu;

describe("LineFormatConverter properties", () => {
  it("keeps inbound text literally", async () => {
    await assert(
      property(inboundText, (text) => {
        expect(converter.toAst(text)).toStrictEqual({
          children: [
            { children: [{ type: "text", value: text }], type: "paragraph" },
          ],
          type: "root",
        });
        expect(converter.extractPlainText(text)).toBe(text);
      })
    );
  });

  it("renders inbound text back as the user typed it", async () => {
    await assert(
      property(inboundText, (text) => {
        expect(converter.fromAst(converter.toAst(text))).toBe(
          text.trim() === "" ? "" : text
        );
      })
    );
  });

  it("keeps every text, code, URL, and label in order and renders SDK emoji outside code only", async () => {
    await assert(
      property(ast, (root) => {
        expect(converter.fromAst(root).match(TOKEN) ?? []).toStrictEqual(
          tokensIn(root as unknown as TestNode)
        );
      })
    );
  });

  it("shows a link once when its label is empty or its URL, with or without the scheme", async () => {
    await assert(
      property(
        constantFrom("", "mailto:", "http://", "https://"),
        token,
        (scheme, label) => {
          const children = [{ type: "text" as const, value: label }];
          expect(
            converter.fromAst({
              children: [{ children, type: "link", url: `${scheme}${label}` }],
              type: "root",
            })
          ).toBe(label.replace(PLACEHOLDER, "🔥"));
          expect(
            converter.fromAst({
              children: [{ children: [], type: "link", url: label }],
              type: "root",
            })
          ).toBe(label.replace(PLACEHOLDER, "🔥"));
        }
      )
    );
  });

  it("keeps every task-list checkbox", async () => {
    await assert(
      property(ast, (root) => {
        expect(converter.fromAst(root).match(CHECKBOX) ?? []).toStrictEqual(
          checkboxesIn(root as unknown as TestNode)
        );
      }),
      {
        examples: [
          [
            {
              children: [
                {
                  children: [{ checked: true, children: [], type: "listItem" }],
                  ordered: true,
                  type: "list",
                },
              ],
              type: "root",
            },
          ],
        ],
      }
    );
  });

  it("leaves the AST as it was and renders it the same again", async () => {
    await assert(
      property(ast, (root) => {
        const original = JSON.stringify(root);
        const first = converter.fromAst(root);
        expect(converter.fromAst(root)).toBe(first);
        expect(JSON.stringify(root)).toBe(original);
      })
    );
  });
});
