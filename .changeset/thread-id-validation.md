---
"chat-adapter-line": patch
---

Reject a thread ID with an empty source ID, such as `line:ch:user:`, so a send fails with a clear error instead of reaching LINE with an empty recipient. `decodeThreadId` now throws `ValidationError` from `@chat-adapter/shared` with `adapter` set to `"line"`, where it threw a plain `Error`. The messages are unchanged.
