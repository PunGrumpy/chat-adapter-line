---
"chat-adapter-line": patch
---

Store the quote token LINE returns for a message the bot sends, through `postMessage()` or `stream()`, so `thread.reply()` can natively quote the bot's own messages as well as users'. A failed state write logs a warning and never fails the send.
