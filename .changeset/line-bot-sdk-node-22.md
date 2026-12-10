---
"chat-adapter-line": patch
---

Require `@line/bot-sdk` 11.5 or later and say that the adapter needs Node.js 22. Every `@line/bot-sdk` release since 11.1 already needs Node.js 22, so a fresh install ran on it anyway. The requirement is now in `engines` and the README instead of a surprise.
