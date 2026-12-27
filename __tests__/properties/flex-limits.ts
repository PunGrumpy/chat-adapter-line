import type { messagingApi } from "@line/bot-sdk";
import { expect } from "vite-plus/test";

import { isRecord } from "../../src/lib/guards.js";

export const MAX_ALT_TEXT = 1500;
export const MAX_BUBBLE_BYTES = 30 * 1024;
export const MAX_BOX_DEPTH = 20;
export const MAX_POSTBACK_DATA = 300;

const MAX_LABEL = 40;
const MAX_DISPLAY_TEXT = 300;
const MAX_IMAGE_URL = 2000;
const MAX_ACTION_URL = 10_000;
const ENCODED_IMAGE_URL = /^https:\/\/[\u0021-\u007E]+$/u;
const ENCODED_ACTION_URL = /^(?:https?|line|tel):[\u0021-\u007E]*$/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const graphemesIn = (text: string): string[] =>
  Array.from(segmenter.segment(text), ({ segment }) => segment);

export const jsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf-8");

const expectUri = ({ uri = "" }: messagingApi.URIAction): void => {
  expect(uri).toMatch(ENCODED_ACTION_URL);
  expect(uri.length).toBeLessThanOrEqual(MAX_ACTION_URL);
};

const expectPostback = ({
  data = "",
  displayText = "",
}: messagingApi.PostbackAction): void => {
  expect(data).not.toBe("");
  expect(data.length).toBeLessThanOrEqual(MAX_POSTBACK_DATA);
  expect(graphemesIn(displayText).length).toBeLessThanOrEqual(MAX_DISPLAY_TEXT);
};

const expectAction = (action: messagingApi.Action): void => {
  const label = graphemesIn(action.label ?? "");
  expect(label.length).toBeGreaterThan(0);
  expect(label.length).toBeLessThanOrEqual(MAX_LABEL);

  if (action.type === "uri") {
    expectUri(action as messagingApi.URIAction);
    return;
  }

  expect(action.type).toBe("postback");
  expectPostback(action as messagingApi.PostbackAction);
};

const expectComponent = (node: unknown, depth: number): void => {
  if (!isRecord(node)) {
    throw new Error("Expected a Flex component");
  }
  if (isRecord(node.action)) {
    expectAction(node.action as unknown as messagingApi.Action);
  }
  if (node.type === "text") {
    expect(node.text).not.toBe("");
  }
  if (node.type === "image") {
    expect(node.url).toMatch(ENCODED_IMAGE_URL);
    expect(String(node.url).length).toBeLessThanOrEqual(MAX_IMAGE_URL);
  }
  if (node.type === "box") {
    expect(depth).toBeLessThan(MAX_BOX_DEPTH);
    for (const child of node.contents as unknown[]) {
      expectComponent(child, depth + 1);
    }
  }
};

export const expectAltText = (altText: string): void => {
  expect(altText.trim()).not.toBe("");
  expect(altText.length).toBeLessThanOrEqual(MAX_ALT_TEXT);
};

export const expectCardWithinLimits = (
  message: messagingApi.FlexMessage
): void => {
  const bubble = message.contents as messagingApi.FlexBubble;
  const blocks = [bubble.hero, bubble.body, bubble.footer].filter(
    (block) => block !== undefined
  );

  expectAltText(message.altText);
  expect(jsonBytes(bubble)).toBeLessThanOrEqual(MAX_BUBBLE_BYTES);
  expect(blocks.length).toBeGreaterThan(0);
  for (const block of blocks) {
    expectComponent(block, 0);
  }
};
