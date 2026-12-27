import { ValidationError } from "@chat-adapter/shared";
import type { messagingApi } from "@line/bot-sdk";

import type {
  LineMention,
  LineMentionSegment,
  LineMessageEvent,
} from "../types.js";
import {
  describeValue,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "./guards.js";

export const parseInboundMentions = (
  message: LineMessageEvent["message"]
): LineMention[] => {
  const mentionees: unknown = message.mention?.mentionees;
  if (!Array.isArray(mentionees)) {
    return [];
  }

  const text = typeof message.text === "string" ? message.text : "";
  const mentions: LineMention[] = [];

  for (const entry of mentionees) {
    if (
      !isRecord(entry) ||
      !isNonNegativeInteger(entry.index) ||
      !isPositiveInteger(entry.length) ||
      entry.index + entry.length > text.length
    ) {
      continue;
    }

    if (entry.type === "all") {
      mentions.push({ index: entry.index, length: entry.length, type: "all" });
      continue;
    }

    if (entry.type !== "user") {
      continue;
    }

    const mention: LineMention = {
      index: entry.index,
      length: entry.length,
      type: "user",
    };
    if (typeof entry.userId === "string") {
      mention.userId = entry.userId;
    }
    if (typeof entry.isSelf === "boolean") {
      mention.isSelf = entry.isSelf;
    }
    mentions.push(mention);
  }

  return mentions;
};

export const MAX_MENTIONS_PER_MESSAGE = 20;

const validateSegment = (
  segment: LineMentionSegment,
  textLength: number
): void => {
  if (!isRecord(segment)) {
    throw new ValidationError("line", "Each mention must be an object");
  }

  if (!Number.isInteger(segment.index) || segment.index < 0) {
    throw new ValidationError(
      "line",
      `Mention index must be a non-negative integer, got ${describeValue(segment.index)}`
    );
  }
  if (!Number.isInteger(segment.length) || segment.length <= 0) {
    throw new ValidationError(
      "line",
      `Mention length must be a positive integer, got ${describeValue(segment.length)}`
    );
  }
  if (segment.index + segment.length > textLength) {
    throw new ValidationError(
      "line",
      `Mention at index ${segment.index} with length ${segment.length} exceeds the text length of ${textLength}`
    );
  }

  const hasUserId =
    typeof segment.userId === "string" && segment.userId.length > 0;
  const hasAll = segment.all === true;

  if (hasUserId === hasAll) {
    throw new ValidationError(
      "line",
      "Each mention must set exactly one of `userId` or `all: true`"
    );
  }
};

export const normalizeMentionSegments = (
  text: string,
  segments: LineMentionSegment[]
): LineMentionSegment[] => {
  if (segments.length > MAX_MENTIONS_PER_MESSAGE) {
    throw new ValidationError(
      "line",
      `LINE substitutes at most ${MAX_MENTIONS_PER_MESSAGE} mentions per message, got ${segments.length}`
    );
  }

  for (const segment of segments) {
    validateSegment(segment, text.length);
  }

  const sorted = segments.toSorted((a, b) => a.index - b.index);

  for (let i = 1; i < sorted.length; i += 1) {
    const previous = sorted[i - 1];
    const current = sorted[i];
    if (current.index < previous.index + previous.length) {
      throw new ValidationError(
        "line",
        `Mentions overlap at index ${current.index}`
      );
    }
  }

  return sorted;
};

export const toMentionee = (
  segment: LineMentionSegment
): messagingApi.MentionTarget =>
  segment.all === true
    ? { type: "all" }
    : { type: "user", userId: segment.userId as string };
