import { ValidationError } from "@chat-adapter/shared";
import type { messagingApi } from "@line/bot-sdk";
import type { CardElement } from "chat";
import { cardChildToFallbackText } from "chat";

import { renderSdkEmoji } from "./emojis.js";
import { lastGraphemeBoundary, truncateGraphemes } from "./graphemes.js";
import { isNonEmptyString, isRecord } from "./guards.js";
import { readContentUrl } from "./media.js";

const MAX_POSTBACK_DATA_LENGTH = 300;
const MAX_BUTTON_LABEL_GRAPHEMES = 40;
const MAX_ACTION_DISPLAY_TEXT_GRAPHEMES = 300;
const MAX_ALT_TEXT_LENGTH = 1500;
const MAX_URI_LENGTH = 10_000;
const MAX_BUBBLE_BYTES = 30 * 1024;
const MAX_CAROUSEL_BYTES = 50 * 1024;
const MAX_CAROUSEL_BUBBLES = 12;
const MAX_BOX_NESTING_DEPTH = 20;
const BUBBLE_BLOCK_KEYS = ["header", "hero", "body", "footer"] as const;
const URI_ACTION_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "line:",
  "tel:",
]);
const MUTED_COLOR = "#8C8C8C";
const LINK_COLOR = "#1E6FD9";

/**
 * `chat` 4.17.0's `CardChild` has no chart, so the chart shape is declared
 * here and joined to whichever union the installed `chat` exports.
 */
type CardChildNode = CardElement["children"][number];
type ActionChild = Extract<
  CardChildNode,
  { type: "actions" }
>["children"][number];
type ButtonNode = Extract<ActionChild, { type: "button" }>;
type LinkButtonNode = Extract<ActionChild, { type: "link-button" }>;
type SelectNode = Extract<ActionChild, { type: "radio_select" | "select" }>;
type LinkNode = Extract<CardChildNode, { type: "link" }>;
type TableNode = Extract<CardChildNode, { type: "table" }>;
type ColumnAlignment = NonNullable<TableNode["align"]>[number];

interface ChartPoint {
  label: string;
  value: number;
}

interface ChartNode {
  chart:
    | { segments: ChartPoint[]; type: "pie" }
    | {
        categories: string[];
        series: { data: ChartPoint[]; name: string }[];
        type: "area" | "bar" | "line";
        xLabel?: string;
        yLabel?: string;
      };
  title: string;
  type: "chart";
}

type CardNode = CardChildNode | ChartNode;

/** The two bubble blocks a card's children fill. */
interface BubbleBlocks {
  body: messagingApi.FlexComponent[];
  footer: messagingApi.FlexComponent[];
}

/**
 * Serializes a button ID and value into a URL-encoded string.
 * Format: id=<id>&v=<value>
 */
export const serializePostbackData = (id: string, value?: string): string => {
  const params = new URLSearchParams();
  params.set("id", id);
  if (value) {
    params.set("v", value);
  }
  const serialized = params.toString();

  if (serialized.length > MAX_POSTBACK_DATA_LENGTH) {
    throw new ValidationError(
      "line",
      `Button data exceeds LINE's ${MAX_POSTBACK_DATA_LENGTH} character limit: ${serialized}`
    );
  }

  return serialized;
};

const SERIALIZED_POSTBACK_PATTERN = /^id=[^&]+(?:&v=[^&]*)?$/u;

/**
 * Deserializes a URL-encoded string back into an ID and value.
 * Returns null for data that `serializePostbackData` did not write.
 */
export const deserializePostbackData = (
  data: string
): { id: string; value?: string } | null => {
  if (!SERIALIZED_POSTBACK_PATTERN.test(data)) {
    return null;
  }

  const params = new URLSearchParams(data);
  const id = params.get("id");
  if (!id) {
    return null;
  }
  return { id, value: params.get("v") || undefined };
};

type FlexTextOptions = Partial<Omit<messagingApi.FlexText, "text" | "type">>;

const toFlexText = (
  text: string,
  options: FlexTextOptions = {}
): messagingApi.FlexText => ({
  text: renderSdkEmoji(text),
  type: "text",
  wrap: true,
  ...options,
});

const MUTED_TEXT: FlexTextOptions = { color: MUTED_COLOR, size: "sm" };

const TEXT_STYLE_OPTIONS: Readonly<Record<string, FlexTextOptions>> = {
  bold: { weight: "bold" },
  muted: MUTED_TEXT,
};

const COLUMN_ALIGNMENT: Readonly<
  Record<ColumnAlignment, messagingApi.FlexText.AlignEnum>
> = { center: "center", left: "start", right: "end" };

/** LINE rejects a text component with empty text, so a filler holds its place. */
const toTextOrFiller = (
  text: string,
  options: FlexTextOptions
): messagingApi.FlexComponent =>
  text === ""
    ? { flex: options.flex ?? 1, type: "filler" }
    : toFlexText(text, options);

const toGridCell = (
  text: string,
  options: FlexTextOptions
): messagingApi.FlexComponent =>
  toTextOrFiller(text, { flex: 1, size: "sm", ...options });

const toGridRow = (
  cells: string[],
  columnCount: number,
  align: ColumnAlignment[] | undefined,
  options: FlexTextOptions = {}
): messagingApi.FlexBox => ({
  contents: Array.from({ length: columnCount }, (_, index) => {
    const alignment = align?.[index];
    return toGridCell(cells[index] ?? "", {
      align: alignment === undefined ? undefined : COLUMN_ALIGNMENT[alignment],
      ...options,
    });
  }),
  layout: "horizontal",
  spacing: "sm",
  type: "box",
});

/** Tabular data and the muted note, a caption or axis label, under it. */
interface Grid {
  align?: ColumnAlignment[];
  headers?: string[];
  note?: string;
  rows: string[][];
}

/**
 * Lays a grid out as rows of equal-width columns. A short row is padded
 * with fillers so its cells stay under their headers.
 */
const toGridComponents = (grid: Grid): messagingApi.FlexComponent[] => {
  let columnCount = grid.headers?.length ?? 0;
  for (const row of grid.rows) {
    columnCount = Math.max(columnCount, row.length);
  }
  const components: messagingApi.FlexComponent[] = [];

  if (columnCount > 0) {
    const contents: messagingApi.FlexComponent[] = [];
    if (grid.headers) {
      contents.push(
        toGridRow(grid.headers, columnCount, grid.align, { weight: "bold" })
      );
    }
    for (const row of grid.rows) {
      contents.push(toGridRow(row, columnCount, grid.align));
    }
    components.push({
      contents,
      layout: "vertical",
      margin: "md",
      spacing: "sm",
      type: "box",
    });
  }

  if (isNonEmptyString(grid.note)) {
    components.push(toFlexText(grid.note, { ...MUTED_TEXT, margin: "sm" }));
  }

  return components;
};

const readTableCaption = (table: TableNode): string | undefined =>
  "caption" in table && isNonEmptyString(table.caption)
    ? table.caption
    : undefined;

const toChartGrid = (chart: ChartNode["chart"]): Grid => {
  if (chart.type === "pie") {
    const total = chart.segments.reduce((sum, { value }) => sum + value, 0);
    return {
      align: ["left", "right", "right"],
      rows: chart.segments.map(({ label, value }) => [
        label,
        String(value),
        total > 0 ? `${Math.round((value / total) * 100)}%` : "",
      ]),
    };
  }

  const seriesPoints = chart.series.map(({ data }) => ({
    data,
    firstByLabel: new Map(
      data.toReversed().map((point) => [point.label, point])
    ),
  }));

  return {
    align: ["left", ...chart.series.map((): ColumnAlignment => "right")],
    headers: [chart.xLabel ?? "", ...chart.series.map(({ name }) => name)],
    note: chart.yLabel,
    rows: chart.categories.map((category, index) => [
      category,
      ...seriesPoints.map(({ data, firstByLabel }) => {
        // Categories may repeat, so a point is matched by position first.
        const point =
          data[index]?.label === category
            ? data[index]
            : firstByLabel.get(category);
        return point === undefined ? "" : String(point.value);
      }),
    ]),
  };
};

const parseUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

// LINE requires UTF-8 percent-encoding, which `href` applies without
// re-encoding escapes already present, and its limit counts the encoded form.
const readLinkUrl = (url: string): string => {
  const parsed = parseUrl(url);
  if (parsed === undefined || !URI_ACTION_PROTOCOLS.has(parsed.protocol)) {
    throw new ValidationError(
      "line",
      `Link button URL must use http, https, line, or tel, got ${url}`
    );
  }

  // `href` leaves spaces alone in a `tel:` or `line:` URL without a host.
  const href = parsed.href.replaceAll(" ", "%20");

  if (href.length > MAX_URI_LENGTH) {
    throw new ValidationError(
      "line",
      `Link button URL must be at most ${MAX_URI_LENGTH} characters once percent-encoded`
    );
  }

  return href;
};

const toButtonStyle = (
  style: ButtonNode["style"]
): messagingApi.FlexButton.StyleEnum =>
  style === "primary" ? "primary" : "secondary";

interface PostbackChoice {
  id: string;
  label: string;
  style?: ButtonNode["style"];
  value?: string;
}

const toPostbackButton = (choice: PostbackChoice): messagingApi.FlexButton => {
  const label = renderSdkEmoji(choice.label || choice.id);

  return {
    action: {
      data: serializePostbackData(choice.id, choice.value),
      displayText: truncateGraphemes(label, MAX_ACTION_DISPLAY_TEXT_GRAPHEMES),
      label: truncateGraphemes(label, MAX_BUTTON_LABEL_GRAPHEMES),
      type: "postback",
    },
    style: toButtonStyle(choice.style),
    type: "button",
  };
};

const toSelectComponents = (
  select: SelectNode
): messagingApi.FlexComponent[] => {
  if (!select.id || select.options.length === 0) {
    return [];
  }

  const buttons = select.options.map((option) =>
    toPostbackButton({
      id: select.id,
      label: option.label || option.value,
      style: option.value === select.initialOption ? "primary" : undefined,
      value: option.value,
    })
  );

  return isNonEmptyString(select.label)
    ? [toFlexText(select.label, { ...MUTED_TEXT, margin: "md" }), ...buttons]
    : buttons;
};

const toUriAction = (label: string, url: string): messagingApi.URIAction => ({
  label: truncateGraphemes(
    renderSdkEmoji(label || url),
    MAX_BUTTON_LABEL_GRAPHEMES
  ),
  type: "uri",
  uri: readLinkUrl(url),
});

const toLinkButton = (button: LinkButtonNode): messagingApi.FlexButton => ({
  action: toUriAction(button.label, button.url),
  style: toButtonStyle(button.style),
  type: "button",
});

const toLinkText = (link: LinkNode): messagingApi.FlexText =>
  toFlexText(link.label || link.url, {
    action: toUriAction(link.label, link.url),
    color: LINK_COLOR,
    decoration: "underline",
    margin: "md",
    size: "md",
  });

const toFooterComponents = (
  action: ActionChild
): messagingApi.FlexComponent[] => {
  switch (action.type) {
    case "button": {
      return action.id && !action.disabled ? [toPostbackButton(action)] : [];
    }
    case "link-button": {
      return [toLinkButton(action)];
    }
    case "radio_select":
    case "select": {
      return toSelectComponents(action);
    }
    default: {
      return [];
    }
  }
};

const renderNode = (node: CardNode, blocks: BubbleBlocks): void => {
  switch (node.type) {
    case "text": {
      if (!isNonEmptyString(node.content)) {
        return;
      }
      blocks.body.push(
        toFlexText(node.content, {
          margin: "md",
          size: "md",
          ...TEXT_STYLE_OPTIONS[node.style ?? ""],
        })
      );
      return;
    }
    case "link": {
      blocks.body.push(toLinkText(node));
      return;
    }
    case "section": {
      for (const child of node.children) {
        renderNode(child, blocks);
      }
      return;
    }
    case "divider": {
      blocks.body.push({ margin: "md", type: "separator" });
      return;
    }
    case "image": {
      blocks.body.push({
        aspectMode: "fit",
        margin: "md",
        size: "full",
        type: "image",
        url: readContentUrl(node.url, "image.url"),
      });
      return;
    }
    case "fields": {
      for (const field of node.children) {
        blocks.body.push({
          contents: [
            toTextOrFiller(field.label, { ...MUTED_TEXT, flex: 2 }),
            toTextOrFiller(field.value, { flex: 5, size: "sm" }),
          ],
          layout: "baseline",
          margin: "sm",
          spacing: "sm",
          type: "box",
        });
      }
      return;
    }
    case "table": {
      blocks.body.push(
        ...toGridComponents({
          align: node.align,
          headers: node.headers,
          note: readTableCaption(node),
          rows: node.rows,
        })
      );
      return;
    }
    case "chart": {
      if (isNonEmptyString(node.title)) {
        blocks.body.push(
          toFlexText(node.title, { margin: "md", size: "md", weight: "bold" })
        );
      }
      blocks.body.push(...toGridComponents(toChartGrid(node.chart)));
      return;
    }
    case "actions": {
      for (const action of node.children) {
        for (const component of toFooterComponents(action)) {
          blocks.footer.push(component);
        }
      }
      return;
    }
    default: {
      const fallback = cardChildToFallbackText(node);
      if (isNonEmptyString(fallback)) {
        blocks.body.push(toFlexText(fallback, { margin: "md", size: "md" }));
      }
    }
  }
};

const buildBlocks = (card: CardElement): BubbleBlocks => {
  const blocks: BubbleBlocks = { body: [], footer: [] };

  if (card.title) {
    blocks.body.push(toFlexText(card.title, { size: "xl", weight: "bold" }));
  }
  if (card.subtitle) {
    blocks.body.push(
      toFlexText(card.subtitle, { ...MUTED_TEXT, margin: "xs" })
    );
  }
  for (const child of card.children) {
    renderNode(child, blocks);
  }

  return blocks;
};

const buildCardText = (card: CardElement): string =>
  [
    card.title,
    card.subtitle,
    ...card.children.map((child) => cardChildToFallbackText(child)),
  ]
    .map((part) => part?.trim())
    .filter(isNonEmptyString)
    .join("\n");

const buildAltText = (card: CardElement, fallbackText?: string): string => {
  const callerText = fallbackText?.trim();
  const text = renderSdkEmoji(
    isNonEmptyString(callerText) ? callerText : buildCardText(card)
  );

  return (
    text.slice(0, lastGraphemeBoundary(text, MAX_ALT_TEXT_LENGTH)) ||
    "Flex Message"
  );
};

const serializeFlexJson = (value: unknown): string => {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new ValidationError(
      "line",
      "flex.contents must be JSON-serializable"
    );
  }
  if (typeof serialized !== "string") {
    throw new ValidationError(
      "line",
      "flex.contents must be JSON-serializable"
    );
  }
  return serialized;
};

const jsonByteLength = (value: unknown): number =>
  Buffer.byteLength(serializeFlexJson(value), "utf-8");

/** The deepest run of nested boxes, capped at `MAX_BOX_NESTING_DEPTH + 1`. */
const maxBoxDepth = (node: unknown, depth = 0): number => {
  if (!isRecord(node)) {
    return depth;
  }
  if (node.type === "video") {
    return Math.max(depth, maxBoxDepth(node.altContent, 0));
  }
  if (node.type !== "box") {
    return depth;
  }

  const level = depth + 1;
  if (level > MAX_BOX_NESTING_DEPTH || !Array.isArray(node.contents)) {
    return level;
  }

  let deepest = level;
  for (const child of node.contents) {
    const childDepth = maxBoxDepth(child, level);
    if (childDepth > deepest) {
      deepest = childDepth;
    }
    if (deepest > MAX_BOX_NESTING_DEPTH) {
      return deepest;
    }
  }
  return deepest;
};

const bubbleBoxDepth = (bubble: Record<string, unknown>): number => {
  let deepest = 0;
  for (const key of BUBBLE_BLOCK_KEYS) {
    const blockDepth = maxBoxDepth(bubble[key], 0);
    if (blockDepth > deepest) {
      deepest = blockDepth;
    }
    if (deepest > MAX_BOX_NESTING_DEPTH) {
      return deepest;
    }
  }
  return deepest;
};

const validateBubble = (bubble: object): void => {
  if (jsonByteLength(bubble) > MAX_BUBBLE_BYTES) {
    throw new ValidationError(
      "line",
      `A Flex bubble must be at most ${MAX_BUBBLE_BYTES / 1024} KB of JSON`
    );
  }

  if (isRecord(bubble) && bubbleBoxDepth(bubble) > MAX_BOX_NESTING_DEPTH) {
    throw new ValidationError(
      "line",
      `A Flex bubble must nest at most ${MAX_BOX_NESTING_DEPTH} boxes`
    );
  }
};

/**
 * Checks the container limits LINE rejects a Flex Message for: bubble and
 * carousel size, carousel bubble count, and box nesting depth.
 */
const validateFlexContainer = (contents: Record<string, unknown>): void => {
  if (contents.type !== "carousel") {
    validateBubble(contents);
    return;
  }

  const bubbles = contents.contents;
  if (
    !Array.isArray(bubbles) ||
    bubbles.length === 0 ||
    bubbles.length > MAX_CAROUSEL_BUBBLES
  ) {
    throw new ValidationError(
      "line",
      `A Flex carousel must hold 1 to ${MAX_CAROUSEL_BUBBLES} bubbles`
    );
  }

  const containers: Record<string, unknown>[] = [];
  for (const item of bubbles) {
    if (!isRecord(item) || item.type !== "bubble") {
      throw new ValidationError(
        "line",
        'Every item in a Flex carousel must have type "bubble"'
      );
    }
    containers.push(item);
  }

  if (jsonByteLength(contents) > MAX_CAROUSEL_BYTES) {
    throw new ValidationError(
      "line",
      `A Flex carousel must be at most ${MAX_CAROUSEL_BYTES / 1024} KB of JSON`
    );
  }

  for (const bubble of containers) {
    validateBubble(bubble);
  }
};

/**
 * Converts a Chat SDK CardElement into a LINE Flex Message payload.
 *
 * The card's `imageUrl` becomes the bubble hero. The title, subtitle, and
 * every child, sections included, fill the body: text keeps its bold or
 * muted style, links become tappable text, dividers become separators, images become Flex images,
 * fields become label and value rows, and tables and charts become grids of
 * equal-width columns. Buttons anywhere in the card become the footer, as
 * postback actions or, for link buttons, URI actions; disabled buttons and
 * buttons without an ID are left out. LINE has no dropdown, so a select or
 * radio select becomes one postback button per option in the footer, with
 * its label directly above them and its `initialOption` in the primary
 * style. An option's description, the placeholder, and `optional` are not
 * shown. A child this converter has no layout for renders as the Chat SDK's
 * fallback text when it has one. An image or link URL LINE would reject
 * throws `ValidationError`, and so does a bubble over LINE's 30 KB JSON
 * limit, which a select with many long options can reach.
 *
 * The notification text is `fallbackText` when it is not blank, otherwise the
 * title, subtitle, and each child's fallback text, cut at LINE's
 * 1500-character limit without splitting a character.
 * A card with no content at all shows "Empty Card", with "Flex Message" as
 * its notification text unless `fallbackText` is set.
 */
export const buildFlexMessage = (
  card: CardElement,
  fallbackText?: string
): messagingApi.FlexMessage => {
  const { body, footer } = buildBlocks(card);
  const hero: messagingApi.FlexImage | undefined = card.imageUrl
    ? {
        aspectMode: "cover",
        aspectRatio: "20:13",
        size: "full",
        type: "image",
        url: readContentUrl(card.imageUrl, "card.imageUrl"),
      }
    : undefined;

  if (body.length === 0 && footer.length === 0 && hero === undefined) {
    body.push(toFlexText("Empty Card"));
  }

  const bubble: messagingApi.FlexBubble = { type: "bubble" };

  if (hero) {
    bubble.hero = hero;
  }
  if (body.length > 0) {
    bubble.body = { contents: body, layout: "vertical", type: "box" };
  }
  if (footer.length > 0) {
    bubble.footer = {
      contents: footer,
      layout: "vertical",
      spacing: "sm",
      type: "box",
    };
  }

  validateBubble(bubble);

  return {
    altText: buildAltText(card, fallbackText),
    contents: bubble,
    type: "flex",
  };
};

/**
 * Wraps a caller-supplied Flex payload in a LINE Flex Message.
 *
 * This checks the envelope and LINE's container limits: a bubble of at most
 * 30 KB of JSON, a carousel of 1 to 12 bubbles and at most 50 KB, and at most
 * 20 nested boxes. `contents` passes through untouched otherwise, because
 * LINE validates the component tree itself and the payload producer knows
 * which schema level it targets.
 */
export const buildNativeFlexMessage = (
  flex: unknown
): messagingApi.FlexMessage => {
  if (!isRecord(flex)) {
    throw new ValidationError("line", "flex must be an object");
  }

  const { altText, contents } = flex;

  if (typeof altText !== "string" || altText.trim() === "") {
    throw new ValidationError(
      "line",
      "flex.altText must be a non-empty string"
    );
  }

  if (altText.length > MAX_ALT_TEXT_LENGTH) {
    throw new ValidationError(
      "line",
      `flex.altText must be at most ${MAX_ALT_TEXT_LENGTH} characters`
    );
  }

  if (
    !isRecord(contents) ||
    (contents.type !== "bubble" && contents.type !== "carousel")
  ) {
    throw new ValidationError(
      "line",
      'flex.contents must be a Flex container with type "bubble" or "carousel"'
    );
  }

  validateFlexContainer(contents);

  return {
    altText,
    contents: contents as messagingApi.FlexContainer,
    type: "flex",
  };
};
