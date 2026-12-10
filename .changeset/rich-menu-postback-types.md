---
"chat-adapter-line": patch
---

Type `params.newRichMenuAliasId` and `params.status` on `LinePostbackEvent`, which LINE sends for a rich menu switch, so a bot that casts `event.raw` to `LinePostbackEvent` can read whether the switch worked.
