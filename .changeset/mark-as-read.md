---
"chat-adapter-line": patch
---

Mark LINE messages as read. On `chat` 4.38.0 or later, `thread.markAsRead()` marks the message your handler is running for, and every earlier message in that chat, as read, using the read token LINE sends with each message. It only has an effect when Chat is turned on in the LINE Official Account Manager. `LineMessage.markAsReadToken` exposes the token.
