import { ValidationError } from "@chat-adapter/shared";

import type { LineEventSource, LineThreadId } from "../types.js";

const LINE_THREAD_ID_PREFIX = "line:" as const;

/**
 * Read the ID that identifies a webhook event's source, whichever kind it
 * is. LINE omits it when the user has not shared their profile.
 */
export const sourceIdFrom = (source: LineEventSource): string | undefined => {
  if (source.type === "user") {
    return source.userId;
  }
  if (source.type === "group") {
    return source.groupId;
  }
  return source.roomId;
};

/**
 * Encode a LINE thread ID from its components.
 * Format: line:<channelId>:<sourceType>:<sourceId>
 */
export const encodeThreadId = (
  sourceType: "user" | "group" | "room",
  channelId: string,
  sourceId: string
): string => `${LINE_THREAD_ID_PREFIX}${channelId}:${sourceType}:${sourceId}`;

const malformedThreadId = (threadId: string): ValidationError =>
  new ValidationError(
    "line",
    `Invalid LINE thread ID format: ${threadId}. Expected "line:<channelId>:<sourceType>:<sourceId>"`
  );

/**
 * Decode a LINE thread ID into its components.
 * @throws {ValidationError} if the thread ID format is invalid or the source ID is empty
 */
export const decodeThreadId = (threadId: string): LineThreadId => {
  if (!threadId.startsWith(LINE_THREAD_ID_PREFIX)) {
    throw new ValidationError("line", `Invalid LINE thread ID: ${threadId}`);
  }

  const rest = threadId.slice(LINE_THREAD_ID_PREFIX.length);
  const firstColon = rest.indexOf(":");

  if (firstColon === -1) {
    throw malformedThreadId(threadId);
  }

  const channelId = rest.slice(0, firstColon);
  const remainder = rest.slice(firstColon + 1);
  const parts = remainder.split(":");

  if (parts.length < 2) {
    throw new ValidationError(
      "line",
      `Invalid LINE thread ID format: ${threadId}. Missing sourceType and sourceId.`
    );
  }

  const [sourceType] = parts;
  if (
    sourceType !== "user" &&
    sourceType !== "group" &&
    sourceType !== "room"
  ) {
    throw new ValidationError(
      "line",
      `Invalid source type in thread ID: ${sourceType}. Must be "user", "group", or "room"`
    );
  }

  const sourceId = parts.slice(1).join(":");

  if (!sourceId) {
    throw malformedThreadId(threadId);
  }

  return { channelId, sourceId, sourceType };
};

export const isDM = (threadId: string): boolean => {
  try {
    const { sourceType } = decodeThreadId(threadId);
    return sourceType === "user";
  } catch {
    return false;
  }
};
