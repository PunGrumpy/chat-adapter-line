---
"chat-adapter-line": patch
---

Answer every message in a burst with a free reply. LINE gives each webhook event its own reply token, but the adapter kept only the newest one per conversation, so when several messages from one chat arrived together, every reply after the first went out over the Push API and counted against the monthly quota. The adapter now keeps each unused token and spends the newest first, since it has the most time left. A token put back after a 429 also keeps its original deadline, so the adapter no longer tries a token LINE has already expired.
