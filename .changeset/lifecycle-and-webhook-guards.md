---
"chat-adapter-line": patch
---

Skip storing reply tokens from redelivered and standby lifecycle events, tighten webhook envelope and event payload guards (including non-finite timestamps and empty reply tokens), and reject empty `channelId` values in `decodeThreadId`.
