import type { LineUnsendEvent } from "../types.js";
import { isNonEmptyString, isRecord, isDateTimestamp } from "./guards.js";
import { isSource } from "./lifecycle-events.js";

/** Recognizes LINE's `unsend` event in a raw webhook payload. */
export const isUnsendEvent = (event: unknown): event is LineUnsendEvent =>
  isRecord(event) &&
  event.type === "unsend" &&
  isSource(event.source) &&
  isDateTimestamp(event.timestamp) &&
  typeof event.webhookEventId === "string" &&
  isRecord(event.unsend) &&
  isNonEmptyString(event.unsend.messageId);
