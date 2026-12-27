---
"chat-adapter-line": patch
---

Harden the webhook against payloads that property tests broke it with. The adapter now verifies the signature over the raw body bytes, so a body with a byte-order mark or invalid UTF-8 is checked as LINE sent it. It skips an event whose source IDs or `text` are not strings or whose `timestamp` no `Date` can hold, where one such event used to fail the webhook or reach handlers with wrong types. A `waitUntil` that throws while a lifecycle, unsend, or member-joined event is handed over no longer fails the webhook and drops the events after it. A webhook with no `destination` that arrives before the bot's user ID is known is ignored with a warning, where its events used to get a thread ID that could not be decoded. Inbound mentions whose span lies outside the text are dropped, and an empty `quoteToken` is left unset.
