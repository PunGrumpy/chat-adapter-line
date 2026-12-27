import { ValidationError } from "@chat-adapter/shared";
import { convertEmojiPlaceholders } from "chat";

import type {
  LineEmoji,
  LineEmojiSegment,
  LineMessageEvent,
} from "../types.js";
import {
  describeValue,
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
} from "./guards.js";

/** LINE stands one native emoji in for a single `$` in the text it sends. */
export const EMOJI_PLACEHOLDER = "$";

// Mirrors the SDK's /\{\{emoji:([a-z0-9_]+)\}\}/gi without an i flag, because
// with the u flag i also folds the Kelvin sign and long s into [a-z], which
// the SDK's pattern does not match.
const SDK_EMOJI_PLACEHOLDER_PATTERN =
  /\{\{[Ee][Mm][Oo][Jj][Ii]:[\dA-Z_a-z]+\}\}/u;

export const hasSdkEmojiPlaceholder = (text: string): boolean =>
  SDK_EMOJI_PLACEHOLDER_PATTERN.test(text);

// LINE renders Unicode emoji, which the SDK's "gchat" format produces. Its
// platform union has no "line".
export const renderSdkEmoji = (text: string): string =>
  convertEmojiPlaceholders(text, "gchat");

/**
 * Reads LINE's `emojis` array off an inbound text message.
 *
 * Entries without a usable identifier pair are dropped, as are those whose
 * span runs past the text, so one malformed entry never costs the caller the
 * rest of the message and no entry points at characters that are not there.
 * The text itself is left alone, native emoji sequences and all.
 */
export const parseInboundEmojis = (
  message: LineMessageEvent["message"]
): LineEmoji[] => {
  const entries: unknown = message.emojis;
  if (!Array.isArray(entries)) {
    return [];
  }

  const text = typeof message.text === "string" ? message.text : "";
  const emojis: LineEmoji[] = [];

  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      !isNonNegativeInteger(entry.index) ||
      !isNonNegativeInteger(entry.length) ||
      entry.length === 0 ||
      entry.index + entry.length > text.length ||
      !isNonEmptyString(entry.productId) ||
      !isNonEmptyString(entry.emojiId)
    ) {
      continue;
    }

    emojis.push({
      emojiId: entry.emojiId,
      index: entry.index,
      length: entry.length,
      productId: entry.productId,
    });
  }

  return emojis;
};

const validateSegment = (segment: LineEmojiSegment, text: string): void => {
  if (!isRecord(segment)) {
    throw new ValidationError("line", "Each emoji must be an object");
  }

  if (!isNonNegativeInteger(segment.index)) {
    throw new ValidationError(
      "line",
      `Emoji index must be a non-negative integer, got ${describeValue(segment.index)}`
    );
  }

  if (segment.index >= text.length) {
    throw new ValidationError(
      "line",
      `Emoji at index ${segment.index} is past the text length of ${text.length}`
    );
  }

  if (text[segment.index] !== EMOJI_PLACEHOLDER) {
    throw new ValidationError(
      "line",
      `Emoji at index ${segment.index} must line up with a "${EMOJI_PLACEHOLDER}" in the text, found "${text[segment.index]}"`
    );
  }

  if (!isNonEmptyString(segment.productId)) {
    throw new ValidationError(
      "line",
      "Each emoji must set a non-empty `productId`"
    );
  }

  if (!isNonEmptyString(segment.emojiId)) {
    throw new ValidationError(
      "line",
      "Each emoji must set a non-empty `emojiId`"
    );
  }
};

export const MAX_EMOJI_PER_MESSAGE = 20;

export const normalizeEmojiSegments = (
  text: string,
  segments: LineEmojiSegment[]
): LineEmojiSegment[] => {
  if (segments.length > MAX_EMOJI_PER_MESSAGE) {
    throw new ValidationError(
      "line",
      `LINE substitutes at most ${MAX_EMOJI_PER_MESSAGE} emoji per message, got ${segments.length}`
    );
  }

  for (const segment of segments) {
    validateSegment(segment, text);
  }

  return segments.toSorted((a, b) => a.index - b.index);
};
