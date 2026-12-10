---
"chat-adapter-line": patch
---

Quote the message you reply to. On `chat` 4.38.0 or later, `thread.reply(message, "Got it")` sends a native LINE quote of `message`, through the free Reply API when a reply token is fresh. The adapter keeps each inbound message's quote token in your state adapter for seven days, so any instance of your bot can quote it. A reply LINE cannot quote, such as a card, goes out unquoted instead of failing.
