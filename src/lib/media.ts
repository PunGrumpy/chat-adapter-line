import { ValidationError } from "@chat-adapter/shared";
import type { messagingApi } from "@line/bot-sdk";

import type {
  LineContentProvider,
  LineImageSet,
  LineMediaMetadata,
  LineMessageEvent,
} from "../types.js";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "./guards.js";

const MAX_CONTENT_URL_LENGTH = 2000;

const parseHttpsUrl = (value: unknown): URL | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
};

// LINE requires UTF-8 percent-encoding, which `href` applies without
// re-encoding escapes already present, and its limit counts the encoded form.
export const readContentUrl = (value: unknown, field: string): string => {
  const url = parseHttpsUrl(value);
  if (url === undefined) {
    throw new ValidationError("line", `${field} must be an HTTPS URL`);
  }

  if (url.href.length > MAX_CONTENT_URL_LENGTH) {
    throw new ValidationError(
      "line",
      `${field} must be at most ${MAX_CONTENT_URL_LENGTH} characters once percent-encoded`
    );
  }

  return url.href;
};

/**
 * Builds the outbound LINE audio message for an `audio` postable.
 *
 * LINE needs the length up front to draw the player, and has no way to read
 * it from the file, so the caller supplies it.
 */
export const buildAudioMessage = (
  audio: unknown
): messagingApi.AudioMessage => {
  if (!isRecord(audio)) {
    throw new ValidationError("line", "audio must be an object");
  }

  const originalContentUrl = readContentUrl(
    audio.originalContentUrl,
    "audio.originalContentUrl"
  );
  const { duration } = audio;

  if (!isPositiveInteger(duration)) {
    throw new ValidationError(
      "line",
      "audio.duration must be a positive integer number of milliseconds"
    );
  }

  return { duration, originalContentUrl, type: "audio" };
};

/**
 * Builds the outbound LINE image or video message for an `image` or `video`
 * postable. The two carry the same pair of URLs and differ only in the type
 * LINE renders them as.
 */
export const buildMediaMessage = (
  media: unknown,
  type: "image" | "video"
): messagingApi.ImageMessage | messagingApi.VideoMessage => {
  if (!isRecord(media)) {
    throw new ValidationError("line", `${type} must be an object`);
  }

  return {
    originalContentUrl: readContentUrl(
      media.originalContentUrl,
      `${type}.originalContentUrl`
    ),
    previewImageUrl: readContentUrl(
      media.previewImageUrl,
      `${type}.previewImageUrl`
    ),
    type,
  };
};

const MEDIA_KINDS: ReadonlySet<string> = new Set([
  "image",
  "video",
  "audio",
  "file",
]);

const readContentProvider = (
  value: unknown
): LineContentProvider | undefined => {
  if (
    !isRecord(value) ||
    (value.type !== "line" && value.type !== "external")
  ) {
    return undefined;
  }

  const provider: LineContentProvider = { type: value.type };

  const originalContentUrl = parseHttpsUrl(value.originalContentUrl);
  if (originalContentUrl !== undefined) {
    provider.originalContentUrl = originalContentUrl.href;
  }

  const previewImageUrl = parseHttpsUrl(value.previewImageUrl);
  if (previewImageUrl !== undefined) {
    provider.previewImageUrl = previewImageUrl.href;
  }

  return provider;
};

const readImageSet = (value: unknown): LineImageSet | undefined => {
  if (!(isRecord(value) && isNonEmptyString(value.id))) {
    return undefined;
  }

  const imageSet: LineImageSet = { id: value.id };

  if (isPositiveInteger(value.index)) {
    imageSet.index = value.index;
  }

  if (isPositiveInteger(value.total)) {
    imageSet.total = value.total;
  }

  return imageSet;
};

/**
 * Reads the provider metadata off an inbound image, video, audio, or file
 * message.
 *
 * Returns undefined for every other message type, and for a media message
 * with no ID, since the ID is what the content is later fetched by. Optional
 * fields LINE reports in an unusable shape are dropped rather than rejecting
 * the message, so a bad file size never costs the caller the attachment.
 */
export const parseInboundMedia = (
  message: LineMessageEvent["message"]
): LineMediaMetadata | undefined => {
  if (!MEDIA_KINDS.has(message.type) || !isNonEmptyString(message.id)) {
    return undefined;
  }

  const media: LineMediaMetadata = {
    kind: message.type as LineMediaMetadata["kind"],
    providerMessageId: message.id,
  };

  if (isNonEmptyString(message.fileName)) {
    media.fileName = message.fileName;
  }

  if (isNonNegativeInteger(message.fileSize)) {
    media.fileSize = message.fileSize;
  }

  if (isPositiveInteger(message.duration)) {
    media.duration = message.duration;
  }

  const contentProvider = readContentProvider(message.contentProvider);
  if (contentProvider !== undefined) {
    media.contentProvider = contentProvider;
  }

  const imageSet = readImageSet(message.imageSet);
  if (imageSet !== undefined) {
    media.imageSet = imageSet;
  }

  return media;
};
