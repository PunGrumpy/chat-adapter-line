/* eslint-disable class-methods-use-this */
import crypto from "node:crypto";
import { once } from "node:events";

import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { HTTPFetchError, LineBotClient } from "@line/bot-sdk";
import type { messagingApi } from "@line/bot-sdk";
import type {
  Adapter,
  Attachment,
  Author,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  Message,
  RawMessage,
  StreamChunk,
  StreamOptions,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, NotImplementedError } from "chat";

import { parseInboundEmojis } from "./lib/emojis.js";
import { ExpiringMap } from "./lib/expiring-map.js";
import { deserializePostbackData } from "./lib/flex-messages.js";
import { LineFormatConverter } from "./lib/format-converter.js";
import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
  isTimestamp,
} from "./lib/guards.js";
import {
  isLifecycleEvent,
  isSource,
  toLifecycleEvent,
} from "./lib/lifecycle-events.js";
import { parseInboundLocation } from "./lib/locations.js";
import { parseInboundMedia } from "./lib/media.js";
import { parseInboundMentions } from "./lib/mentions.js";
import {
  hasMentionSubstitution,
  isLineUserId,
  MAX_MESSAGES_PER_REQUEST,
  toBatchLineMessages,
  toLineMessages,
  validateAggregationUnits,
  validateMulticastRecipients,
  validateRetryKey,
} from "./lib/outbound.js";
import { ReplyTokenStore } from "./lib/reply-token-store.js";
import { splitText } from "./lib/split-text.js";
import { parseInboundSticker } from "./lib/stickers.js";
import { buildTextMessage, MAX_TEXT_LENGTH } from "./lib/text-v2.js";
import {
  decodeThreadId,
  encodeThreadId,
  isDM as isDMThreadId,
  sourceIdFrom,
} from "./lib/thread-id.js";
import { isUnsendEvent } from "./lib/unsend-events.js";
import { LineMessage } from "./message.js";
import type {
  LineAdapterConfig,
  LineBatchSendResult,
  LineBroadcastOptions,
  LineEvent,
  LineLifecycleEvent,
  LineLifecycleHandler,
  LineLifecycleRawEvent,
  LineMediaMetadata,
  LineMessageEvent,
  LineMulticastOptions,
  LinePostableMessage,
  LinePostbackEvent,
  LineRawMessage,
  LineThreadId,
  LineUnsendEvent,
  LineUserInfo,
} from "./types.js";

export { LineFormatConverter } from "./lib/format-converter.js";

/**
 * `chat` 4.17.0's `Attachment` has no `fetchMetadata`, so the field is
 * declared here and joined to whichever `Attachment` the installed `chat`
 * exports.
 */
type LineAttachment = Attachment & { fetchMetadata?: Record<string, string> };

interface LineMessageDeletedInput {
  adapter: Adapter;
  channelId: string;
  deletedAt?: Date;
  messageId: string;
  raw: unknown;
  threadId: string;
}

/**
 * `chat` added `processMessageDeleted` in 4.37.0, so it is declared here and
 * joined to whichever `ChatInstance` the installed `chat` exports.
 */
type ChatWithDeletes = ChatInstance & {
  processMessageDeleted?: (
    event: LineMessageDeletedInput,
    options?: WebhookOptions
  ) => unknown;
};

type RawMessageType = LineMessageEvent["message"]["type"];

const NATIVE_RAW_MESSAGE_TYPES: ReadonlySet<string> = new Set<RawMessageType>([
  "audio",
  "image",
  "location",
  "sticker",
  "video",
]);

const isNativeRawMessageType = (type: string): type is RawMessageType =>
  NATIVE_RAW_MESSAGE_TYPES.has(type);

// Flex and textV2 messages have no webhook counterpart, so they report as text.
const toRawMessageType = (
  type: messagingApi.Message["type"] | undefined
): RawMessageType =>
  type !== undefined && isNativeRawMessageType(type) ? type : "text";

const countUploads = (
  postables: readonly LinePostableMessage[],
  key: "attachments" | "files"
): number => {
  let count = 0;
  for (const postable of postables) {
    if (isRecord(postable)) {
      const uploads: unknown = postable[key];
      if (Array.isArray(uploads)) {
        count += uploads.length;
      }
    }
  }
  return count;
};

type SendResult = Partial<LineRawMessage>;

const verifySignature = (
  body: Uint8Array,
  signature: string | null,
  channelSecret: string
): boolean => {
  if (!signature) {
    return false;
  }

  const expected = Buffer.from(
    crypto.createHmac("SHA256", channelSecret).update(body).digest("base64")
  );
  const received = Buffer.from(signature);

  // timingSafeEqual throws on inputs of different byte lengths.
  if (received.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(received, expected);
};

const CONTENT_PREPARING_STATUS = 202;

const DEFAULT_MAX_MEDIA_BYTES = 200 * 1024 * 1024;

const contentTooLarge = (kind: string, maxBytes: number): AdapterError =>
  new AdapterError(
    `This ${kind} is larger than maxMediaBytes (${maxBytes} bytes), so the download stopped.`,
    "line",
    "CONTENT_TOO_LARGE"
  );

const LINE_DATA_API_BASE_URL = "https://api-data.line.me";

const contentUrlFor = (messageId: string): string => {
  if (!isNonEmptyString(messageId) || messageId === "." || messageId === "..") {
    throw new ValidationError(
      "line",
      `Invalid LINE message ID for media download: ${String(messageId)}`
    );
  }
  return `${LINE_DATA_API_BASE_URL}/v2/bot/message/${encodeURIComponent(messageId)}/content`;
};

const cancelStream = async (
  stream: { cancel: () => Promise<void> } | null | undefined,
  logger: Logger,
  label: string
): Promise<void> => {
  if (!stream) {
    return;
  }
  try {
    await stream.cancel();
  } catch (error) {
    logger.debug(`Could not cancel ${label}`, { error });
  }
};

const readResponseBody = async (
  response: Response,
  controller: AbortController,
  maxBytes: number,
  tooLarge: () => Error,
  logger: Logger
): Promise<Buffer> => {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let overflowed = false;
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > maxBytes) {
        overflowed = true;
        break;
      }
      chunks.push(Buffer.from(value));
    }
    if (overflowed) {
      await cancelStream(reader, logger, "an oversized LINE response");
      controller.abort();
      throw tooLarge();
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
};

const parseWebhookPayload = (
  body: string
): { destination: string; events: unknown[] } | "invalid" | "empty" => {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return "invalid";
  }

  if (!isRecord(payload) || !Array.isArray(payload.events)) {
    return "empty";
  }

  return {
    destination:
      typeof payload.destination === "string" ? payload.destination : "",
    events: payload.events,
  };
};

const hasValidEventPayload = (event: Record<string, unknown>): boolean => {
  if (event.type === "message") {
    return (
      isRecord(event.message) &&
      typeof event.message.type === "string" &&
      (event.message.text === undefined ||
        typeof event.message.text === "string")
    );
  }
  if (event.type === "postback") {
    return isRecord(event.postback) && typeof event.postback.data === "string";
  }
  return false;
};

const isLineEvent = (event: unknown): event is LineEvent =>
  isRecord(event) &&
  hasValidEventPayload(event) &&
  isSource(event.source) &&
  isTimestamp(event.timestamp) &&
  isNonEmptyString(event.replyToken) &&
  typeof event.webhookEventId === "string";

/** The `id=…&v=…` form `serializePostbackData` writes. */
const BUTTON_POSTBACK_PATTERN = /^id=[^&]+(?:&v=[^&]*)?$/u;

const getMimeType = (kind: LineMediaMetadata["kind"]): string => {
  if (kind === "image") {
    return "image/jpeg";
  }
  if (kind === "video") {
    return "video/mp4";
  }
  if (kind === "audio") {
    return "audio/mp4";
  }
  return "application/octet-stream";
};

const parseLineErrorBody = (
  body: string
): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const parseLineErrorMessage = (body: string): string | undefined => {
  const parsed = parseLineErrorBody(body);
  return parsed !== undefined && isNonEmptyString(parsed.message)
    ? parsed.message
    : undefined;
};

const describeLineErrorDetail = (detail: unknown): string | undefined => {
  if (!isRecord(detail) || !isNonEmptyString(detail.message)) {
    return undefined;
  }
  return isNonEmptyString(detail.property)
    ? `${detail.property}: ${detail.message}`
    : detail.message;
};

const describeLineError = (body: string): string | undefined => {
  const parsed = parseLineErrorBody(body);
  if (parsed === undefined || !isNonEmptyString(parsed.message)) {
    return undefined;
  }
  const details = Array.isArray(parsed.details)
    ? parsed.details
        .map(describeLineErrorDetail)
        .filter((detail) => detail !== undefined)
        .join("; ")
    : "";
  return details === "" ? parsed.message : `${parsed.message} (${details})`;
};

const INVALID_REPLY_TOKEN_MESSAGE = "Invalid reply token";

const isInvalidReplyTokenError = (error: unknown): boolean =>
  error instanceof HTTPFetchError &&
  error.status === 400 &&
  parseLineErrorMessage(error.body) === INVALID_REPLY_TOKEN_MESSAGE;

const DELAY_SECONDS_PATTERN = /^\d+$/u;

const HTTP_MONTHS: Readonly<Record<string, number>> = {
  Apr: 3,
  Aug: 7,
  Dec: 11,
  Feb: 1,
  Jan: 0,
  Jul: 6,
  Jun: 5,
  Mar: 2,
  May: 4,
  Nov: 10,
  Oct: 9,
  Sep: 8,
};

// RFC 9110 HTTP-date: IMF-fixdate, then the obsolete RFC 850 and asctime forms.
// Components are parsed explicitly so invalid calendar dates or clock fields do
// not silently roll forward under Date.parse().
const IMF_FIXDATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u;
const RFC850_DATE_PATTERN =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u;
const ASCTIME_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?<day>[ \d]\d) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/u;

const RFC850_WINDOW_YEARS = 50;
const YEARS_PER_CENTURY = 100;
const MAX_HOUR = 23;
const MAX_MINUTE_OR_SECOND = 59;

// RFC 9110: a date more than 50 years ahead means the most recent past year
// with the same two digits.
const resolveRfc850Year = (
  twoDigitYear: number,
  nowMs: number,
  dateIn: (year: number) => Date
): number => {
  const latest = new Date(nowMs);
  const currentYear = latest.getUTCFullYear();
  latest.setUTCFullYear(currentYear + RFC850_WINDOW_YEARS);

  let year =
    currentYear -
    (currentYear % YEARS_PER_CENTURY) +
    YEARS_PER_CENTURY +
    twoDigitYear;
  while (dateIn(year) > latest) {
    year -= YEARS_PER_CENTURY;
  }
  return year;
};

const matchHttpDate = (
  value: string
): { groups: Record<string, string>; isRfc850: boolean } | undefined => {
  const imf = IMF_FIXDATE_PATTERN.exec(value);
  if (imf?.groups) {
    return { groups: imf.groups, isRfc850: false };
  }
  const rfc850 = RFC850_DATE_PATTERN.exec(value);
  if (rfc850?.groups) {
    return { groups: rfc850.groups, isRfc850: true };
  }
  const asctime = ASCTIME_DATE_PATTERN.exec(value);
  if (asctime?.groups) {
    return { groups: asctime.groups, isRfc850: false };
  }
  return undefined;
};

const parseHttpDate = (value: string, nowMs: number): number => {
  const matched = matchHttpDate(value);
  if (!matched) {
    return Number.NaN;
  }

  const month = HTTP_MONTHS[matched.groups.month];
  const day = Number(matched.groups.day.trim());
  const rawYear = Number(matched.groups.year);
  const hour = Number(matched.groups.hour);
  const minute = Number(matched.groups.minute);
  const second = Number(matched.groups.second);

  if (
    month === undefined ||
    day < 1 ||
    hour > MAX_HOUR ||
    minute > MAX_MINUTE_OR_SECOND ||
    second > MAX_MINUTE_OR_SECOND
  ) {
    return Number.NaN;
  }

  const dateIn = (year: number): Date => {
    const inYear = new Date(0);
    inYear.setUTCFullYear(year, month, day);
    inYear.setUTCHours(hour, minute, second, 0);
    return inYear;
  };
  const year = matched.isRfc850
    ? resolveRfc850Year(rawYear, nowMs, dateIn)
    : rawYear;
  const date = dateIn(year);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day
  ) {
    return Number.NaN;
  }

  return date.getTime();
};

const MS_PER_SECOND = 1000;

/**
 * Reads a `Retry-After` header as a positive number of seconds: either
 * RFC 9110 delay-seconds or an HTTP-date in the future. Anything else,
 * including zero and past dates, means no delay is known.
 */
const parseRetryAfter = (value: string | null): number | undefined => {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    return undefined;
  }

  if (DELAY_SECONDS_PATTERN.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
  }

  const nowMs = Date.now();
  const retryAt = parseHttpDate(trimmed, nowMs);
  if (!Number.isFinite(retryAt)) {
    return undefined;
  }
  const seconds = Math.ceil((retryAt - nowMs) / MS_PER_SECOND);
  return seconds > 0 ? seconds : undefined;
};

const toRateLimitError = (
  error: unknown
): AdapterRateLimitError | undefined => {
  if (!(error instanceof HTTPFetchError) || error.status !== 429) {
    return undefined;
  }
  const rateLimit = new AdapterRateLimitError(
    "line",
    parseRetryAfter(error.headers.get("retry-after"))
  );
  const reason = parseLineErrorMessage(error.body);
  if (reason !== undefined) {
    rateLimit.message = `${rateLimit.message}: ${reason}`;
  }
  rateLimit.cause = error;
  return rateLimit;
};

interface LineResource {
  id?: string;
  type: string;
}

const UNNAMED_RESOURCE: LineResource = { type: "LINE resource" };

const LINE_STATUS_ERRORS: ReadonlyMap<
  number,
  (resource: LineResource) => AdapterError
> = new Map<number, (resource: LineResource) => AdapterError>([
  [400, () => new ValidationError("line", "LINE rejected the request")],
  [401, () => new AuthenticationError("line")],
  [403, () => new PermissionError("line", "call this LINE API")],
  [
    404,
    (resource) => new ResourceNotFoundError("line", resource.type, resource.id),
  ],
]);

const toAdapterError = (
  error: unknown,
  resource: LineResource = UNNAMED_RESOURCE
): unknown => {
  const rateLimit = toRateLimitError(error);
  if (rateLimit) {
    return rateLimit;
  }
  if (!(error instanceof HTTPFetchError)) {
    return error;
  }
  const build = LINE_STATUS_ERRORS.get(error.status);
  if (!build) {
    return error;
  }
  const mapped = build(resource);
  const reason = describeLineError(error.body);
  if (reason !== undefined) {
    mapped.message = `${mapped.message}: ${reason}`;
  }
  mapped.cause = error;
  return mapped;
};

const VERIFICATION_REPLY_TOKEN_PATTERN = /^(?:0+|f+)$/iu;

const isVerificationReplyToken = (token: string | undefined): boolean =>
  token !== undefined && VERIFICATION_REPLY_TOKEN_PATTERN.test(token);

/**
 * LINE accepts multiples of 5 up to 60, and hides the animation early when
 * the bot's next message arrives.
 */
const LOADING_ANIMATION_SECONDS = 20;

const LOADING_ANIMATION_COOLDOWN_MS = 15_000;

const LOADING_ANIMATION_CHECK_MS = 1000;

const THREAD_CACHE_TTL_MS = 5 * 60 * 1000;

const MAX_CACHED_THREADS = 500;

// LINE quote tokens never expire; this matches how long the Chat SDK keeps
// thread history by default, so a message still in history can be quoted.
const QUOTE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const quoteTokenKey = (threadId: string, messageId: string): string =>
  `line:quote-token:${threadId}:${messageId}`;

const quoteFirst = (
  messages: messagingApi.Message[],
  quoteToken: string
): messagingApi.Message[] => {
  const [first, ...rest] = messages;
  const canQuote =
    first?.type === "text" ||
    first?.type === "textV2" ||
    first?.type === "sticker";
  if (!canQuote || first.quoteToken !== undefined) {
    return messages;
  }
  return [{ ...first, quoteToken }, ...rest];
};

const extractStreamText = (chunk: string | StreamChunk): string => {
  if (typeof chunk === "string") {
    return chunk;
  }
  if (chunk.type === "markdown_text") {
    return chunk.text;
  }
  return "";
};

interface StreamedText {
  failure?: { error: unknown };
  markdown: string;
}

/**
 * `chat` added `signal` to `StreamOptions` after 4.17.0, the oldest version
 * this adapter supports, so it is declared here as well.
 */
type LineStreamOptions = StreamOptions & { signal?: AbortSignal };

const STREAM_DONE: IteratorReturnResult<undefined> = {
  done: true,
  value: undefined,
};

const ignoreRejection = (): null => null;

const waitForAbort = async (
  signal: AbortSignal,
  stopWaiting: AbortSignal
): Promise<IteratorReturnResult<undefined>> => {
  try {
    await once(signal, "abort", { signal: stopWaiting });
  } catch {
    // `stopWaiting` fired: the read ended first and the result goes unread.
  }
  return STREAM_DONE;
};

const closeIterator = (source: AsyncIterator<string | StreamChunk>): void => {
  try {
    void Promise.resolve(source.return?.()).catch(ignoreRejection);
  } catch {
    // Ignore synchronous cleanup errors so partial output or the stream error is preserved.
  }
};

/**
 * Reads like `chat`'s own `takeUntilAborted`: an abort ends the read at once,
 * even while the source is stalled on a chunk that may never come.
 */
const readStreamTextUntilAborted = async (
  textStream: AsyncIterable<string | StreamChunk>,
  signal: AbortSignal
): Promise<StreamedText> => {
  let markdown = "";
  if (signal.aborted) {
    return { markdown };
  }

  const source = textStream[Symbol.asyncIterator]();
  const stopWaiting = new AbortController();
  const aborted = waitForAbort(signal, stopWaiting.signal);
  let completed = false;
  const chunks: AsyncIterable<string | StreamChunk> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        if (signal.aborted) {
          return STREAM_DONE;
        }
        const next = source.next();
        // A chunk that fails after the abort won the race has nobody to read it.
        next.catch(ignoreRejection);
        const result = await Promise.race([next, aborted]);
        if (signal.aborted) {
          return STREAM_DONE;
        }
        if (result.done) {
          completed = true;
        }
        return result;
      },
    }),
  };

  try {
    for await (const chunk of chunks) {
      markdown += extractStreamText(chunk);
    }
  } catch (error) {
    if (signal.aborted) {
      return { markdown };
    }
    return { failure: { error }, markdown };
  } finally {
    stopWaiting.abort();
    if (!completed) {
      // A stalled source may never settle `return()`, so it is not awaited.
      closeIterator(source);
    }
  }
  return { markdown };
};

const readStreamText = async (
  textStream: AsyncIterable<string | StreamChunk>,
  signal?: AbortSignal
): Promise<StreamedText> => {
  if (signal !== undefined) {
    return readStreamTextUntilAborted(textStream, signal);
  }

  let markdown = "";
  try {
    for await (const chunk of textStream) {
      markdown += extractStreamText(chunk);
    }
  } catch (error) {
    return { failure: { error }, markdown };
  }
  return { markdown };
};

const readMarkAsReadToken = (raw: unknown): string | undefined => {
  if (!(isRecord(raw) && isRecord(raw.message))) {
    return undefined;
  }
  const token = raw.message.markAsReadToken;
  return isNonEmptyString(token) ? token : undefined;
};

const readRequestId = (response: {
  httpResponse: Response;
}): string | undefined =>
  response.httpResponse.headers.get("x-line-request-id") ?? undefined;

// An empty channel secret is a valid HMAC key, so anyone could sign webhooks.
const requireCredential = (
  value: unknown,
  name: "channelAccessToken" | "channelSecret"
): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(
      "line",
      `${name} must be a non-empty string. Get your credentials at: https://developers.line.biz/console/`
    );
  }

  return value.trim();
};

const readMaxMediaBytes = (value: unknown): number => {
  if (value === undefined) {
    return DEFAULT_MAX_MEDIA_BYTES;
  }
  if (!isPositiveInteger(value)) {
    throw new ValidationError(
      "line",
      "maxMediaBytes must be a positive whole number of bytes"
    );
  }
  return value;
};

export class LineAdapter implements Adapter<LineThreadId, LineEvent> {
  readonly name = "line";
  readonly persistThreadHistory = true;
  readonly persistMessageHistory = true;
  readonly userName: string;

  private chat: ChatWithDeletes | null = null;
  private logger: Logger;
  private client: LineBotClient;
  private readonly channelAccessToken: string;
  private channelSecret: string;
  private readonly maxMediaBytes: number;
  private channelId: string | null = null;
  private converter = new LineFormatConverter();
  private threadCache = new ExpiringMap<ThreadInfo>(
    THREAD_CACHE_TTL_MS,
    MAX_CACHED_THREADS
  );
  private loadingAnimationShownAt = new ExpiringMap<number>(
    LOADING_ANIMATION_COOLDOWN_MS,
    MAX_CACHED_THREADS
  );
  private loadingAnimationsInFlight = new Map<string, Promise<unknown>>();
  private replyTokens = new ReplyTokenStore();
  private lifecycleHandlers = new Set<LineLifecycleHandler>();

  constructor(config: LineAdapterConfig) {
    const channelAccessToken = requireCredential(
      config.channelAccessToken,
      "channelAccessToken"
    );
    this.channelAccessToken = channelAccessToken;
    this.channelSecret = requireCredential(
      config.channelSecret,
      "channelSecret"
    );
    this.client = LineBotClient.fromChannelAccessToken({ channelAccessToken });
    this.userName = config.userName ?? "line-bot";
    this.logger = config.logger ?? new ConsoleLogger();
    this.maxMediaBytes = readMaxMediaBytes(config.maxMediaBytes);
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger("line");

    try {
      const botInfo = await this.callLine(() => this.client.getBotInfo());
      this.channelId = botInfo.userId;
      this.logger.info("LINE adapter initialized", { botId: botInfo.userId });
    } catch (error) {
      // Never throw here: the Chat SDK keeps a failed initialization and
      // replays it to every later webhook, for every adapter, until the
      // process restarts.
      this.logger.warn(
        "Failed to fetch bot info; the channel ID will come from the first webhook",
        { error }
      );
    }
  }

  /**
   * The bot's own LINE user ID, which is also the `userId` the Chat SDK
   * reports when the bot itself joins a group or room. It is unset until
   * the adapter has fetched it from LINE or read it from the first webhook.
   */
  get botUserId(): string | undefined {
    return this.channelId ?? undefined;
  }

  disconnect(): Promise<void> {
    this.chat = null;
    return Promise.resolve();
  }

  /**
   * A LINE conversation has no threads inside it, so each 1:1 chat, group,
   * or room is its own Chat SDK channel, named by its thread ID.
   */
  channelIdFromThreadId(threadId: string): string {
    const { channelId, sourceId, sourceType } = decodeThreadId(threadId);
    return encodeThreadId(sourceType, channelId, sourceId);
  }

  isDM(threadId: string): boolean {
    return isDMThreadId(threadId);
  }

  encodeThreadId(data: LineThreadId): string {
    if (!this.channelId) {
      throw new ValidationError(
        "line",
        "Channel ID not available. Ensure the adapter is initialized before encoding thread IDs."
      );
    }
    return encodeThreadId(data.sourceType, this.channelId, data.sourceId);
  }

  decodeThreadId(threadId: string): LineThreadId {
    return decodeThreadId(threadId);
  }

  /**
   * Returns the thread ID of the 1:1 chat with a LINE user, for a message the
   * bot sends first. LINE only delivers it to a user who has added the bot as
   * a friend and not blocked it.
   */
  async openDM(userId: string): Promise<string> {
    if (!isLineUserId(userId)) {
      throw new ValidationError(
        "line",
        `Invalid LINE user ID: ${userId}. Use the userId values from webhook events.`
      );
    }
    if (!this.channelId) {
      const botInfo = await this.callLine(() => this.client.getBotInfo());
      this.channelId = botInfo.userId;
    }
    return encodeThreadId("user", this.channelId, userId);
  }

  /**
   * Looks up a LINE user's profile. Returns null when LINE will not share it:
   * the user has not added the bot as a friend, has blocked it, or has not
   * consented.
   */
  async getUser(userId: string): Promise<LineUserInfo | null> {
    if (!isLineUserId(userId)) {
      throw new ValidationError(
        "line",
        `Invalid LINE user ID: ${userId}. Use the userId values from webhook events.`
      );
    }
    try {
      const profile = await this.callLine(() => this.client.getProfile(userId));
      return {
        avatarUrl: profile.pictureUrl,
        fullName: profile.displayName,
        isBot: false,
        userId: profile.userId,
        userName: profile.userId,
      };
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        return null;
      }
      throw error;
    }
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    const signature = request.headers.get("x-line-signature");
    const body = new Uint8Array(await request.arrayBuffer());

    if (!verifySignature(body, signature, this.channelSecret)) {
      this.logger.warn(
        "LINE webhook rejected due to invalid signature. Check that channelSecret (or LINE_CHANNEL_SECRET) is the Channel secret from the LINE Developers Console for this channel."
      );
      return new Response("Invalid signature", { status: 401 });
    }

    const payload = parseWebhookPayload(new TextDecoder().decode(body));
    if (payload === "invalid") {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (payload === "empty") {
      return new Response("OK", { status: 200 });
    }

    const channelId = this.channelId ?? payload.destination;
    if (channelId === "") {
      this.logger.warn(
        "LINE webhook ignored: it names no destination and the bot's user ID is not known yet, so its events belong to no thread"
      );
      return new Response("OK", { status: 200 });
    }
    this.channelId = channelId;

    for (const event of payload.events) {
      if (isLifecycleEvent(event)) {
        this.dispatchLifecycleEvent(event, channelId, options);
        continue;
      }

      if (isUnsendEvent(event)) {
        this.dispatchUnsendEvent(event, channelId, options);
        continue;
      }

      if (!isLineEvent(event)) {
        continue;
      }
      if (!this.chat) {
        continue;
      }
      if (event.mode !== "active") {
        continue;
      }
      if (event.deliveryContext?.isRedelivery) {
        continue;
      }
      if (isVerificationReplyToken(event.replyToken)) {
        continue;
      }

      const sourceId = sourceIdFrom(event.source);
      if (!sourceId) {
        continue;
      }

      const threadId = encodeThreadId(event.source.type, channelId, sourceId);

      this.replyTokens.add(threadId, event.replyToken);

      try {
        if (event.type === "postback") {
          this.processPostbackEvent(event, threadId, options);
        } else {
          const factory = async (): Promise<Message<LineEvent>> => {
            const message = this.parseMessage(event);
            await this.storeQuoteToken(
              message.threadId,
              message.id,
              message.quoteToken
            );
            return message;
          };

          this.chat?.processMessage(this, threadId, factory, options);
        }
      } catch (error) {
        this.logger.error("processMessage failed", {
          error,
          threadId,
        });
      }
    }

    return new Response("OK", { status: 200 });
  }

  /**
   * Registers a handler for LINE lifecycle events: `follow`, `unfollow`,
   * `join`, `leave`, `memberJoined`, and `memberLeft`.
   *
   * Every registered handler sees every event, and the returned function
   * unregisters this one. A handler that throws or rejects is logged and
   * does not stop the others or change the webhook response.
   *
   * Unlike message events, redelivered and standby-mode events are
   * delivered too, because a missed `unfollow` cannot be recovered the way
   * a missed message can be resent. Filter on `isRedelivery` and `mode`,
   * and deduplicate on `webhookEventId`.
   *
   * @example
   * ```ts
   * const stop = adapter.onLifecycleEvent((event) => {
   *   if (event.type === "follow") {
   *     console.log("new friend", event.userId);
   *   }
   * });
   * ```
   */
  onLifecycleEvent(handler: LineLifecycleHandler): () => void {
    this.lifecycleHandlers.add(handler);
    return () => {
      this.lifecycleHandlers.delete(handler);
    };
  }

  private dispatchLifecycleEvent(
    event: LineLifecycleRawEvent,
    channelId: string,
    options?: WebhookOptions
  ): void {
    const sourceId = sourceIdFrom(event.source);
    if (!sourceId) {
      return;
    }

    const threadId = encodeThreadId(event.source.type, channelId, sourceId);
    const lifecycle = toLifecycleEvent(event, threadId, sourceId);

    if (
      event.mode === "active" &&
      !lifecycle.isRedelivery &&
      lifecycle.replyToken !== undefined &&
      !isVerificationReplyToken(lifecycle.replyToken)
    ) {
      this.replyTokens.add(threadId, lifecycle.replyToken);
    }

    for (const handler of this.lifecycleHandlers) {
      this.dispatchSafely(threadId, () => {
        const task = this.runLifecycleHandler(handler, lifecycle);
        options?.waitUntil?.(task);
      });
    }

    this.routeMemberJoined(lifecycle, channelId, options);
  }

  private dispatchUnsendEvent(
    event: LineUnsendEvent,
    channelId: string,
    options?: WebhookOptions
  ): void {
    const sourceId = sourceIdFrom(event.source);
    if (!(sourceId && this.chat?.processMessageDeleted)) {
      return;
    }

    const threadId = encodeThreadId(event.source.type, channelId, sourceId);
    this.dispatchSafely(threadId, () => {
      void this.chat?.processMessageDeleted?.(
        {
          adapter: this,
          channelId: threadId,
          deletedAt: new Date(event.timestamp),
          messageId: event.unsend.messageId,
          raw: event,
          threadId,
        },
        options
      );
    });
  }

  /**
   * Feeds `join` and `memberJoined` to the Chat SDK's
   * `onMemberJoinedChannel`. Unlike `onLifecycleEvent`, only active,
   * first-time events get through, because the SDK does not deduplicate and
   * a repeated welcome message annoys people.
   */
  private routeMemberJoined(
    lifecycle: LineLifecycleEvent,
    botUserId: string,
    options?: WebhookOptions
  ): void {
    if (
      !this.chat ||
      lifecycle.mode !== "active" ||
      lifecycle.isRedelivery ||
      isVerificationReplyToken(lifecycle.replyToken)
    ) {
      return;
    }

    let userIds: string[] = [];
    if (lifecycle.type === "join") {
      userIds = [botUserId];
    } else if (lifecycle.type === "memberJoined") {
      userIds = lifecycle.members ?? [];
    }

    const channelId = lifecycle.threadId;
    for (const userId of userIds) {
      this.dispatchSafely(channelId, () => {
        this.chat?.processMemberJoinedChannel(
          { adapter: this, channelId, userId },
          options
        );
      });
    }
  }

  /**
   * A dispatch can throw synchronously, as a host's `waitUntil` does outside
   * its request scope. That must not cost the webhook its other events.
   */
  private dispatchSafely(threadId: string, dispatch: () => void): void {
    try {
      dispatch();
    } catch (error) {
      this.logger.error("Webhook dispatch failed", { error, threadId });
    }
  }

  private async runLifecycleHandler(
    handler: LineLifecycleHandler,
    event: LineLifecycleEvent
  ): Promise<void> {
    try {
      await handler(event);
    } catch (error) {
      this.logger.error("Lifecycle handler failed", {
        error,
        threadId: event.threadId,
        type: event.type,
      });
    }
  }

  private processPostbackEvent(
    event: LinePostbackEvent,
    threadId: string,
    options?: WebhookOptions
  ): void {
    const { data, params } = event.postback;
    const encoded = BUTTON_POSTBACK_PATTERN.test(data)
      ? deserializePostbackData(data)
      : null;
    const picked = [params?.datetime, params?.date, params?.time].find(
      isNonEmptyString
    );
    const userId = event.source.userId ?? "unknown";

    this.chat?.processAction(
      {
        actionId: encoded?.id ?? data,
        adapter: this,
        messageId: event.webhookEventId,
        raw: event,
        threadId,
        user: {
          fullName: "",
          isBot: false,
          isMe: false,
          userId,
          userName: userId,
        },
        value: picked ?? encoded?.value,
      },
      options
    );
  }

  private async storeQuoteToken(
    threadId: string,
    messageId: string,
    quoteToken: string | undefined
  ): Promise<void> {
    if (!(
      this.chat &&
      isNonEmptyString(messageId) &&
      isNonEmptyString(quoteToken)
    )) {
      return;
    }
    try {
      await this.chat
        .getState()
        .set(
          quoteTokenKey(threadId, messageId),
          quoteToken,
          QUOTE_TOKEN_TTL_MS
        );
    } catch (error) {
      this.logger.warn("Failed to store a quote token", {
        error,
        messageId,
        threadId,
      });
    }
  }

  private async findQuoteToken(
    threadId: string,
    messageId: string
  ): Promise<string | undefined> {
    if (!this.chat) {
      return undefined;
    }
    try {
      const token = await this.chat
        .getState()
        .get<string>(quoteTokenKey(threadId, messageId));
      return isNonEmptyString(token) ? token : undefined;
    } catch (error) {
      this.logger.warn("Failed to read a quote token", {
        error,
        messageId,
        threadId,
      });
      return undefined;
    }
  }

  parseMessage(raw: LineMessageEvent): LineMessage {
    const sourceId = sourceIdFrom(raw.source);

    if (!this.channelId) {
      throw new ValidationError(
        "line",
        "Adapter not initialized. Call initialize() before parsing messages."
      );
    }

    if (!sourceId) {
      throw new ValidationError(
        "line",
        "Event has no valid source ID. Cannot construct thread ID."
      );
    }

    const userId = raw.source.userId ?? "unknown";
    const threadId = encodeThreadId(raw.source.type, this.channelId, sourceId);
    const author: Author = {
      fullName: "",
      isBot: false,
      isMe: false,
      userId,
      userName: userId,
    };

    const isText = raw.message.type === "text";
    const text = isText ? (raw.message.text ?? "") : "";
    const mentions = isText ? parseInboundMentions(raw.message) : [];
    const emojis = isText ? parseInboundEmojis(raw.message) : [];
    const mentionsBot = mentions.some((mention) => mention.isSelf === true);
    const quoteToken = isNonEmptyString(raw.message.quoteToken)
      ? raw.message.quoteToken
      : undefined;
    const markAsReadToken = readMarkAsReadToken(raw);
    const quotedMessageId = isNonEmptyString(raw.message.quotedMessageId)
      ? raw.message.quotedMessageId
      : undefined;
    const sticker = parseInboundSticker(raw.message);
    const location = parseInboundLocation(raw.message);
    const media = parseInboundMedia(raw.message);

    const attachments: Attachment[] = [];
    if (media) {
      const messageId = media.providerMessageId;
      const attachment: LineAttachment = {
        mimeType: getMimeType(media.kind),
        name: media.fileName ?? `${media.kind}-${messageId}`,
        type: media.kind,
      };

      // LINE's content API answers 404 for a file the sender's app hosts.
      if (media.contentProvider?.type !== "external") {
        attachment.fetchData = () =>
          this.fetchMessageContent(messageId, media.kind);
        attachment.fetchMetadata = { messageId };
      }

      if (media.fileSize !== undefined) {
        attachment.size = media.fileSize;
      }

      // LINE hosts its own uploads behind the authenticated content API, so a
      // URL only exists when the sender's app hosted the file itself.
      if (
        media.contentProvider?.type === "external" &&
        media.contentProvider.originalContentUrl !== undefined
      ) {
        attachment.url = media.contentProvider.originalContentUrl;
      }

      attachments.push(attachment);
    }

    return new LineMessage({
      attachments,
      author,
      emojis,
      formatted: this.converter.toAst(text),
      id: raw.webhookEventId,
      isMention: mentionsBot,
      location,
      markAsReadToken,
      media,
      mentions,
      metadata: {
        dateSent: new Date(raw.timestamp),
        edited: false,
      },
      quoteToken,
      quotedMessageId,
      raw,
      sticker,
      text,
      threadId,
    });
  }

  /**
   * Gives a media attachment its `fetchData` back after the Chat SDK has
   * stored the message as JSON, which it does to queue a message behind a
   * running handler. `fetchMetadata` survives that and names the LINE
   * message to fetch. `chat` calls this from 4.27.0 on.
   */
  rehydrateAttachment(attachment: Attachment): Attachment {
    const { fetchMetadata }: LineAttachment = attachment;
    const messageId = fetchMetadata?.messageId;
    if (!isNonEmptyString(messageId)) {
      return attachment;
    }

    return {
      ...attachment,
      fetchData: () => this.fetchMessageContent(messageId, attachment.type),
    };
  }

  private async fetchMessageContent(
    messageId: string,
    kind: Attachment["type"]
  ): Promise<Buffer> {
    const url = contentUrlFor(messageId);
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.channelAccessToken}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      throw toAdapterError(
        new HTTPFetchError(`${response.status} - ${response.statusText}`, {
          body,
          headers: response.headers,
          status: response.status,
          statusText: response.statusText,
        }),
        { id: messageId, type: `${kind} content` }
      );
    }
    if (response.status === CONTENT_PREPARING_STATUS) {
      await cancelStream(
        response.body,
        this.logger,
        "a still-preparing LINE response"
      );
      controller.abort();
      throw new AdapterError(
        `LINE is still preparing this ${kind}. Call fetchData() again later.`,
        "line",
        "CONTENT_NOT_READY"
      );
    }
    const tooLarge = () => contentTooLarge(kind, this.maxMediaBytes);
    // A missing header reads as 0 and a malformed one as NaN, so both leave
    // the limit to the byte count below.
    if (Number(response.headers.get("content-length")) > this.maxMediaBytes) {
      await cancelStream(
        response.body,
        this.logger,
        "an oversized LINE response"
      );
      controller.abort();
      throw tooLarge();
    }
    return readResponseBody(
      response,
      controller,
      this.maxMediaBytes,
      tooLarge,
      this.logger
    );
  }

  postMessage(
    threadId: string,
    message: LinePostableMessage
  ): Promise<RawMessage<LineEvent>> {
    return this.send(threadId, message);
  }

  /**
   * Sends `message` as a native LINE quote of `messageId` when LINE allows it:
   * the target is an inbound message (text, image, video, or sticker) or a
   * bot-sent message (text, sticker, image, video, card, or Flex) whose quote
   * token the adapter stored, and `message` renders to text or a sticker.
   * Anything else goes out unquoted.
   */
  async reply(
    threadId: string,
    messageId: string,
    message: LinePostableMessage
  ): Promise<RawMessage<LineEvent>> {
    const quoteToken = await this.findQuoteToken(threadId, messageId);
    if (quoteToken === undefined) {
      this.logger.debug("No quote token for this message; sending unquoted", {
        messageId,
        threadId,
      });
    }
    return this.send(threadId, message, quoteToken);
  }

  private async send(
    threadId: string,
    message: LinePostableMessage,
    quoteToken?: string
  ): Promise<RawMessage<LineEvent>> {
    const { sourceId, sourceType } = this.decodeThreadId(threadId);

    const converted = toLineMessages(message, this.converter);
    const lineMessages =
      quoteToken === undefined ? converted : quoteFirst(converted, quoteToken);
    if (quoteToken !== undefined && lineMessages === converted) {
      this.logger.debug(
        "Not using the stored quote token: LINE cannot quote this message type, or it carries its own",
        { threadId, type: converted[0]?.type }
      );
    }

    if (sourceType === "user" && lineMessages.some(hasMentionSubstitution)) {
      throw new ValidationError(
        "line",
        "LINE only renders mentions in group chats and multi-person chats, not 1:1 chats"
      );
    }

    this.warnOnUnsupportedUploads(message);

    const result = await this.sendInBatches(threadId, sourceId, lineMessages);
    await this.storeQuoteToken(
      threadId,
      result.sentMessages?.[0]?.id ?? "",
      result.sentMessages?.[0]?.quoteToken
    );
    const sentType = toRawMessageType(lineMessages[0]?.type);

    return this.buildRawMessage(result, "", threadId, sentType);
  }

  private warnOnUnsupportedUploads(
    messages: LinePostableMessage | LinePostableMessage[]
  ): void {
    const postables = Array.isArray(messages) ? messages : [messages];
    const files = countUploads(postables, "files");
    const attachments = countUploads(postables, "attachments");
    if (files > 0 || attachments > 0) {
      this.logger.warn(
        "LINE cannot upload files or attachments; they were not sent",
        { attachments, files }
      );
    }
  }

  /**
   * Sends messages to every user who follows the channel through LINE's
   * broadcast endpoint. This never touches reply tokens or the push
   * fallback, so it cannot consume a pending reply.
   *
   * Pass the same `retryKey` when you retry a request whose outcome is
   * unknown; LINE then deduplicates delivery instead of sending twice.
   */
  async broadcastMessages(
    messages: LinePostableMessage | LinePostableMessage[],
    options: LineBroadcastOptions = {}
  ): Promise<LineBatchSendResult> {
    validateRetryKey(options.retryKey);
    const lineMessages = toBatchLineMessages(messages, this.converter);
    this.warnOnUnsupportedUploads(messages);

    const response = await this.callLine(() =>
      this.client.broadcastWithHttpInfo(
        {
          messages: lineMessages,
          notificationDisabled: options.notificationDisabled,
        },
        options.retryKey
      )
    );

    const requestId = readRequestId(response);
    this.logger.debug("Sent broadcast", {
      messageCount: lineMessages.length,
      requestId,
    });

    return { messageCount: lineMessages.length, requestId };
  }

  /**
   * Sends messages to up to 500 LINE user IDs through LINE's multicast
   * endpoint. Like `broadcastMessages`, this bypasses reply tokens and the
   * reply/push path entirely.
   */
  async multicastMessages(
    userIds: string[],
    messages: LinePostableMessage | LinePostableMessage[],
    options: LineMulticastOptions = {}
  ): Promise<LineBatchSendResult> {
    validateRetryKey(options.retryKey);
    validateMulticastRecipients(userIds);
    validateAggregationUnits(options.customAggregationUnits);
    const lineMessages = toBatchLineMessages(messages, this.converter);
    this.warnOnUnsupportedUploads(messages);

    const response = await this.callLine(() =>
      this.client.multicastWithHttpInfo(
        {
          customAggregationUnits: options.customAggregationUnits,
          messages: lineMessages,
          notificationDisabled: options.notificationDisabled,
          to: userIds,
        },
        options.retryKey
      )
    );

    const requestId = readRequestId(response);
    this.logger.debug("Sent multicast", {
      messageCount: lineMessages.length,
      recipientCount: userIds.length,
      requestId,
    });

    return {
      messageCount: lineMessages.length,
      recipientCount: userIds.length,
      requestId,
    };
  }

  private async sendMessages(
    threadId: string,
    sourceId: string,
    messages: messagingApi.Message[]
  ): Promise<SendResult> {
    await this.settleLoadingAnimation(threadId);
    this.loadingAnimationShownAt.delete(threadId);

    const reply = this.replyTokens.take(threadId);

    if (!reply) {
      return this.pushMessages(sourceId, messages);
    }

    try {
      const result = await this.client.replyMessage({
        messages,
        replyToken: reply.token,
      });
      this.logger.debug("Sent via reply API", { threadId });
      return result;
    } catch (error) {
      const rateLimit = toRateLimitError(error);
      if (rateLimit) {
        this.replyTokens.restore(threadId, reply);
        throw rateLimit;
      }

      if (!isInvalidReplyTokenError(error)) {
        throw toAdapterError(error);
      }

      this.logger.warn("Reply token rejected, falling back to push", {
        error,
        threadId,
      });

      return this.pushMessages(sourceId, messages);
    }
  }

  /**
   * Sends `messages` five to a request, since LINE accepts no more per reply
   * or push. Returns the first request's result, which carries the ID of the
   * first message sent.
   */
  private async sendInBatches(
    threadId: string,
    sourceId: string,
    messages: messagingApi.Message[]
  ): Promise<SendResult> {
    if (messages.length === 0) {
      return {};
    }

    let first: SendResult = {};
    for (
      let offset = 0;
      offset < messages.length;
      offset += MAX_MESSAGES_PER_REQUEST
    ) {
      const batch = messages.slice(offset, offset + MAX_MESSAGES_PER_REQUEST);
      // oxlint-disable-next-line no-await-in-loop
      const result = await this.sendMessages(threadId, sourceId, batch);
      if (offset === 0) {
        first = result;
      }
    }

    return first;
  }

  private pushMessages(
    sourceId: string,
    messages: messagingApi.Message[]
  ): Promise<SendResult> {
    return this.callLine(() =>
      this.client.pushMessage({
        messages,
        to: sourceId,
      })
    );
  }

  private async callLine<T>(
    fn: () => Promise<T>,
    resource?: LineResource
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw toAdapterError(error, resource);
    }
  }

  /**
   * Sends a streamed reply once the stream ends.
   *
   * LINE cannot edit a sent message, so a reply cannot grow in place the way
   * it does on platforms with native streaming. The adapter collects the
   * whole stream, renders it the way it renders a `markdown` postable, splits
   * it into text messages within LINE's 5000-character limit, and sends them
   * five to a request. The first request uses the thread's reply token when
   * one is fresh, so a typical reply costs no message quota. In a 1:1 chat,
   * LINE's loading animation shows until the stream ends. If the stream
   * fails partway, the adapter sends the text it has collected and then
   * rethrows the stream's error. When `options.signal` aborts, the adapter
   * stops reading and sends the text it has so far, or nothing if there is
   * none.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: LineStreamOptions
  ): Promise<RawMessage<LineEvent>> {
    const { sourceId } = this.decodeThreadId(threadId);

    const { failure, markdown } = await this.collectStream(
      threadId,
      textStream,
      options?.signal
    );

    const text = this.converter.fromMarkdown(markdown);
    const messages = splitText(text, MAX_TEXT_LENGTH).map((part) =>
      buildTextMessage(part)
    );

    if (failure) {
      await this.sendBufferedText(threadId, sourceId, messages);
      throw failure.error;
    }

    if (messages.length === 0) {
      this.logger.debug("Stream produced no content, skipping send");
      return this.buildRawMessage({}, "", threadId);
    }

    const result = await this.sendInBatches(threadId, sourceId, messages);
    await this.storeQuoteToken(
      threadId,
      result.sentMessages?.[0]?.id ?? "",
      result.sentMessages?.[0]?.quoteToken
    );

    return this.buildRawMessage(result, text, threadId);
  }

  private async sendBufferedText(
    threadId: string,
    sourceId: string,
    messages: messagingApi.Message[]
  ): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    try {
      await this.sendInBatches(threadId, sourceId, messages);
    } catch (error) {
      this.logger.warn("Failed to send the text a failed stream had produced", {
        error,
        threadId,
      });
    }
  }

  private async collectStream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    signal?: AbortSignal
  ): Promise<StreamedText> {
    if (signal?.aborted) {
      return { markdown: "" };
    }

    if (!this.isDM(threadId)) {
      return readStreamText(textStream, signal);
    }

    await this.startTyping(threadId);
    const timer = setInterval(() => {
      void this.startTyping(threadId);
    }, LOADING_ANIMATION_CHECK_MS);

    try {
      return await readStreamText(textStream, signal);
    } finally {
      clearInterval(timer);
    }
  }

  private buildRawMessage(
    result: SendResult,
    text: string,
    threadId: string,
    type: RawMessageType = "text"
  ): RawMessage<LineEvent> {
    const sent = result.sentMessages?.[0];
    const messageId = sent?.id ?? "";
    return {
      id: messageId,
      raw: {
        deliveryContext: { isRedelivery: false },
        message: {
          id: messageId,
          ...(sent?.quoteToken === undefined
            ? {}
            : { quoteToken: sent.quoteToken }),
          text,
          type,
        },
        mode: "active",
        replyToken: "",
        source: { type: "user", userId: "" },
        timestamp: Date.now(),
        type: "message",
        webhookEventId: messageId,
      },
      threadId,
    };
  }

  editMessage(
    _threadId: string,
    _messageId: string,
    _message: LinePostableMessage
  ): Promise<RawMessage<LineEvent>> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support message editing",
        "editMessage"
      )
    );
  }

  deleteMessage(_threadId: string, _messageId: string): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support message deletion",
        "deleteMessage"
      )
    );
  }

  addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError("LINE does not support reactions", "addReaction")
    );
  }

  removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "LINE does not support reactions",
        "removeReaction"
      )
    );
  }

  fetchMessages(
    _threadId: string,
    _options?: FetchOptions
  ): Promise<FetchResult<LineEvent>> {
    return Promise.resolve({ messages: [] });
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const cached = this.threadCache.get(threadId);
    if (cached) {
      return cached;
    }

    const { sourceType, sourceId } = this.decodeThreadId(threadId);
    const channelId = this.channelIdFromThreadId(threadId);

    let cacheable = true;
    let result: ThreadInfo;

    if (sourceType === "user") {
      ({ cacheable, info: result } = await this.fetchUserThread(
        threadId,
        channelId,
        sourceId
      ));
    } else if (sourceType === "group") {
      ({ cacheable, info: result } = await this.fetchGroupThread(
        threadId,
        channelId,
        sourceId
      ));
    } else {
      result = {
        channelId,
        channelName: undefined,
        id: threadId,
        isDM: false,
        metadata: { sourceType: "room" },
      };
    }

    if (cacheable) {
      this.threadCache.set(threadId, result);
    }

    return result;
  }

  private async fetchUserThread(
    threadId: string,
    channelId: string,
    sourceId: string
  ): Promise<{ cacheable: boolean; info: ThreadInfo }> {
    try {
      const profile = await this.callLine(() =>
        this.client.getProfile(sourceId)
      );
      return {
        cacheable: true,
        info: {
          channelId,
          channelName: undefined,
          id: threadId,
          isDM: true,
          metadata: { displayName: profile.displayName },
        },
      };
    } catch (error) {
      if (error instanceof AdapterRateLimitError) {
        throw error;
      }
      const notFound = error instanceof ResourceNotFoundError;
      if (!notFound) {
        this.logger.debug("Failed to fetch the LINE profile for a thread", {
          error,
          threadId,
        });
      }
      return {
        cacheable: notFound,
        info: {
          channelId,
          channelName: undefined,
          id: threadId,
          isDM: true,
          metadata: {},
        },
      };
    }
  }

  private async fetchGroupThread(
    threadId: string,
    channelId: string,
    sourceId: string
  ): Promise<{ cacheable: boolean; info: ThreadInfo }> {
    try {
      const summary = await this.callLine(() =>
        this.client.getGroupSummary(sourceId)
      );
      return {
        cacheable: true,
        info: {
          channelId,
          channelName: summary.groupName,
          id: threadId,
          isDM: false,
          metadata: { groupName: summary.groupName },
        },
      };
    } catch (error) {
      if (error instanceof AdapterRateLimitError) {
        throw error;
      }
      const notFound = error instanceof ResourceNotFoundError;
      if (!notFound) {
        this.logger.debug(
          "Failed to fetch the LINE group summary for a thread",
          {
            error,
            threadId,
          }
        );
      }
      return {
        cacheable: notFound,
        info: {
          channelId,
          channelName: undefined,
          id: threadId,
          isDM: false,
          metadata: {},
        },
      };
    }
  }

  /**
   * Describes a LINE 1:1 chat, group, or room. A 1:1 chat takes the user's
   * display name and a group its group name; LINE gives a room no name.
   * Member counts come straight from LINE, which leaves the bot itself out of
   * them. A lookup LINE refuses or fails leaves its fields out rather than
   * throwing, except a rate limit, which is rethrown. The result is not
   * cached, because member counts change as people join and leave.
   */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const { sourceId, sourceType } = this.decodeThreadId(channelId);

    if (sourceType === "user") {
      const profile = await this.lookupChannelDetail(channelId, "profile", () =>
        this.client.getProfile(sourceId)
      );
      return {
        id: channelId,
        isDM: true,
        metadata: profile ? { displayName: profile.displayName } : {},
        ...(profile ? { name: profile.displayName } : {}),
      };
    }

    if (sourceType === "group") {
      const [summary, members] = await Promise.all([
        this.lookupChannelDetail(channelId, "group summary", () =>
          this.client.getGroupSummary(sourceId)
        ),
        this.lookupChannelDetail(channelId, "group member count", () =>
          this.client.getGroupMemberCount(sourceId)
        ),
      ]);
      return {
        id: channelId,
        isDM: false,
        ...(members ? { memberCount: members.count } : {}),
        metadata: summary ? { groupName: summary.groupName } : {},
        ...(summary ? { name: summary.groupName } : {}),
      };
    }

    const members = await this.lookupChannelDetail(
      channelId,
      "room member count",
      () => this.client.getRoomMemberCount(sourceId)
    );
    return {
      id: channelId,
      isDM: false,
      ...(members ? { memberCount: members.count } : {}),
      metadata: { sourceType: "room" },
    };
  }

  private async lookupChannelDetail<T>(
    channelId: string,
    detail: string,
    fn: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await this.callLine(fn);
    } catch (error) {
      if (error instanceof AdapterRateLimitError) {
        throw error;
      }
      if (!(error instanceof ResourceNotFoundError)) {
        this.logger.debug(`Failed to fetch the LINE ${detail} for a channel`, {
          channelId,
          error,
        });
      }
      return undefined;
    }
  }

  /**
   * Marks a message, and every earlier message in its chat, as read. LINE
   * only allows this when Chat is turned on for the official account.
   */
  async markAsRead(
    _threadId: string,
    messageId: string,
    message?: Message<LineEvent>
  ): Promise<void> {
    const markAsReadToken = readMarkAsReadToken(message?.raw);
    if (markAsReadToken === undefined) {
      throw new ValidationError(
        "line",
        `LINE has no read token for message ${messageId}. Pass the inbound message itself, such as thread.markAsRead(message), because LINE only sends a token on a message event.`
      );
    }

    await this.callLine(() =>
      this.client.markMessagesAsReadByToken({ markAsReadToken })
    );
  }

  /**
   * Shows LINE's loading animation, its typing indicator. LINE only displays
   * it in one-on-one chats, so group and room threads are skipped.
   *
   * This returns without waiting for LINE. The next send on the thread waits
   * for the request first, so the animation cannot land after the reply.
   */
  startTyping(threadId: string): Promise<void> {
    if (!this.isDM(threadId)) {
      return Promise.resolve();
    }

    if (this.loadingAnimationShownAt.get(threadId) !== undefined) {
      return Promise.resolve();
    }

    const { sourceId } = this.decodeThreadId(threadId);
    const requestedAt = Date.now();
    this.loadingAnimationShownAt.set(threadId, requestedAt);
    const request = this.requestLoadingAnimation(
      threadId,
      sourceId,
      requestedAt
    );
    // A request that outlasts the cooldown is still in flight here.
    const unsettled = Promise.all([
      this.loadingAnimationsInFlight.get(threadId),
      request,
    ]);
    this.loadingAnimationsInFlight.set(threadId, unsettled);
    void this.forgetLoadingAnimationWhenSettled(threadId, unsettled);
    return Promise.resolve();
  }

  private async requestLoadingAnimation(
    threadId: string,
    sourceId: string,
    requestedAt: number
  ): Promise<void> {
    try {
      await this.client.showLoadingAnimation({
        chatId: sourceId,
        loadingSeconds: LOADING_ANIMATION_SECONDS,
      });
    } catch (error) {
      if (this.loadingAnimationShownAt.get(threadId) === requestedAt) {
        this.loadingAnimationShownAt.delete(threadId);
      }
      this.logger.debug("Failed to show the loading animation", {
        error,
        threadId,
      });
    }
  }

  private async forgetLoadingAnimationWhenSettled(
    threadId: string,
    request: Promise<unknown>
  ): Promise<void> {
    await request;
    if (this.loadingAnimationsInFlight.get(threadId) === request) {
      this.loadingAnimationsInFlight.delete(threadId);
    }
  }

  private async settleLoadingAnimation(threadId: string): Promise<void> {
    await this.loadingAnimationsInFlight.get(threadId);
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  /**
   * Returns the underlying LINE SDK client for operations not covered by the adapter.
   *
   * @example
   * ```ts
   * const client = adapter.getLineClient();
   * await client.getProfile(userId);
   * ```
   *
   * Note: Operations performed directly on this client bypass the adapter's
   * error handling and logging.
   */
  getLineClient(): LineBotClient {
    return this.client;
  }

  /**
   * @deprecated Use getLineClient() instead.
   */
  getClient(): LineBotClient {
    return this.client;
  }
}
