---
"chat-adapter-line": patch
---

Tighten the outbound contract: `broadcastMessages()` and `multicastMessages()` now reject a `quoteToken` with a `ValidationError`, since LINE only quotes on reply and push. Sends now log a warning when `attachments` or `files` are dropped, including on broadcast and multicast. A 429's `Retry-After` is read as RFC 9110 delay-seconds or an HTTP-date, and zero, negative, past, or malformed values leave `retryAfter` undefined. `postMessage()` reports the sent message's real type in `raw.message.type` (`image`, `video`, `audio`, `location`, `sticker`, or `text`).
