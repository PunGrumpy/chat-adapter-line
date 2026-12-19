---
"chat-adapter-line": patch
---

Attach a fallback `raw` field in `linePostable()` so LINE-native postables work in `thread.post()`, `channel.post()`, and `thread.reply()` without throwing `Invalid PostableMessage format`
