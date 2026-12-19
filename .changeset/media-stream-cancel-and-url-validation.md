---
"chat-adapter-line": patch
---

Cancel the underlying HTTP stream on oversized or still-preparing (`202`) inbound media downloads instead of destroying only the SDK's `Readable` wrapper, and require HTTPS URLs on inbound external `contentProvider` metadata.
