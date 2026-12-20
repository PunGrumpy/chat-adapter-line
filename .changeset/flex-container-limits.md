---
"chat-adapter-line": patch
---

Validate LINE's Flex container limits before sending: a bubble of at most 30 KB of UTF-8 JSON, a carousel of 1 to 12 bubbles and at most 50 KB, and at most 20 nested boxes. `buildFlexMessage()` and `buildNativeFlexMessage()` now throw a `ValidationError` instead of letting LINE reject the message, including for `flex.contents` that cannot be serialized to JSON.
