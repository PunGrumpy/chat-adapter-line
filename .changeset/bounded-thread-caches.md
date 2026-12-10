---
"chat-adapter-line": patch
---

Stop the adapter's per-thread caches from growing for as long as the bot runs. Thread details fetched by `fetchThread()` and the loading-animation cooldown were kept for every 1:1 chat, group, and room the bot had ever seen. Each cache now drops entries once they expire and holds at most 500 threads, like the reply-token store. A thread that falls out is looked up from LINE again the next time it is needed.
