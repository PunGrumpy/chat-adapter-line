import { ValidationError } from "@chat-adapter/shared";

import { LineAdapter } from "./adapter.js";
import type { LineAdapterConfig } from "./types.js";

/**
 * Create a LINE adapter with eager config validation.
 *
 * @example
 * ```ts
 * const adapter = createLineAdapter({
 *   channelAccessToken: "eyJhbG...",
 *   channelSecret: "abc123...",
 * });
 *
 * // LINE_CHANNEL_ACCESS_TOKEN and LINE_CHANNEL_SECRET must be set
 * const adapter = createLineAdapter();
 * ```
 */
export const createLineAdapter = (
  config?: Partial<LineAdapterConfig>
): LineAdapter => {
  const channelAccessToken =
    config?.channelAccessToken ?? process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const channelSecret =
    config?.channelSecret ?? process.env.LINE_CHANNEL_SECRET;

  const missing: string[] = [];

  if (!channelAccessToken) {
    missing.push(
      "channelAccessToken (or set LINE_CHANNEL_ACCESS_TOKEN env var)"
    );
  }

  if (!channelSecret) {
    missing.push("channelSecret (or set LINE_CHANNEL_SECRET env var)");
  }

  if (missing.length > 0) {
    throw new ValidationError(
      "line",
      `Missing required configuration:\n` +
        `  - ${missing.join("\n  - ")}\n\n` +
        `Get your credentials at: https://developers.line.biz/console/`
    );
  }

  return new LineAdapter({
    channelAccessToken: channelAccessToken as string,
    channelSecret: channelSecret as string,
    logger: config?.logger,
    maxMediaBytes: config?.maxMediaBytes,
    userName: config?.userName,
  });
};

export { LineAdapter, LineFormatConverter } from "./adapter.js";
export { LineMessage } from "./message.js";
export type { LineMessageData } from "./message.js";
export type {
  LineAdapterConfig,
  LineBatchSendResult,
  LineBroadcastOptions,
  LineContentProvider,
  LineEmoji,
  LineEmojiSegment,
  LineEvent,
  LineEventSource,
  LineImageSet,
  LineLifecycleEvent,
  LineLifecycleEventType,
  LineLifecycleHandler,
  LineLifecycleRawEvent,
  LineLocation,
  LineMediaMetadata,
  LineMediaUrls,
  LineMention,
  LineMentionSegment,
  LineMessageEvent,
  LineMulticastOptions,
  LinePostableAudio,
  LinePostableFlex,
  LinePostableImage,
  LinePostableLocation,
  LinePostableMessage,
  LinePostableSticker,
  LinePostableText,
  LinePostableVideo,
  LinePostbackEvent,
  LineRawMessage,
  LineSticker,
  LineStickerResourceType,
  LineTextOptions,
  LineThreadId,
  LineUnsendEvent,
  LineUserInfo,
  LineWebhookPayload,
} from "./types.js";
export {
  decodeThreadId,
  encodeThreadId,
  isDM,
  sourceIdFrom,
} from "./lib/thread-id.js";
export { toPlainText } from "./lib/to-plain-text.js";
export {
  buildFlexMessage,
  buildNativeFlexMessage,
  deserializePostbackData,
  serializePostbackData,
} from "./lib/flex-messages.js";
export { buildLocationMessage, parseInboundLocation } from "./lib/locations.js";
export { parseInboundEmojis } from "./lib/emojis.js";
export { isLifecycleEvent, toLifecycleEvent } from "./lib/lifecycle-events.js";
export {
  buildAudioMessage,
  buildMediaMessage,
  parseInboundMedia,
} from "./lib/media.js";
export { buildTextMessage } from "./lib/text-v2.js";
export { buildStickerMessage, parseInboundSticker } from "./lib/stickers.js";
export { linePostable, toLineMessages } from "./lib/outbound.js";
