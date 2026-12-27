---
"chat-adapter-line": patch
---

Read postback data as a card button only when it is in the exact form `serializePostbackData()` writes. Data such as `action=buy&id=5` reached `bot.onAction()` as the action ID `5`. It now arrives unchanged as `event.actionId`, as the README describes, and `deserializePostbackData()` returns `null` for it. Datetime picker params that are not strings are ignored.
