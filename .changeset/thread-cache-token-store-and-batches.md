---
"chat-adapter-line": patch
---

Stop caching transient `fetchThread` failures for 5 minutes (only cache `ResourceNotFoundError` fallbacks), prune expired thread queues before evicting live entries in `ReplyTokenStore`, and send message batches iteratively.
