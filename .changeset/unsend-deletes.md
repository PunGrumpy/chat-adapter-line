---
"chat-adapter-line": patch
---

Tell your bot when a LINE user unsends a message. LINE's `unsend` event now reaches `bot.onMessageDeleted()` on `chat` 4.37.0 or later, with LINE's message ID in `event.messageId`, so you can delete the message from your own storage as LINE asks. Before, the adapter dropped the event. The Chat SDK's own thread history still keeps the text.
