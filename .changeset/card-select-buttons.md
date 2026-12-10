---
"chat-adapter-line": patch
---

Render a card's `select` and `radio_select` on LINE as one postback button per option, with the element's label directly above its buttons and the `initialOption` in the primary style, instead of dropping them. A tap reaches `bot.onAction()` with the element's `id` as `event.actionId` and the option's `value` as `event.value`. An option's `description`, the `placeholder`, and `optional` are not shown, and a select with many long options can push the card over LINE's 30 KB bubble limit, which makes LINE reject the message.
