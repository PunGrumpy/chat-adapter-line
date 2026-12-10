---
"chat-adapter-line": patch
---

Message a LINE user first and look up their profile. `adapter.openDM(userId)` returns the thread ID of the 1:1 chat with that user, fetching the bot's own ID first if the adapter has not seen it yet. `adapter.getUser(userId)` returns the user's display name and profile picture, or `null` when LINE will not share the profile. Call both on the adapter: `bot.openDM()` cannot tell a LINE user ID apart from other platforms' IDs.
