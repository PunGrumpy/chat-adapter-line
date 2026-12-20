---
"chat-adapter-line": patch
---

Use `Intl.Segmenter.Segments.containing()` with an offset cursor so `splitText()` and `lastGraphemeBoundary()` run in O(N) time instead of O(N²)
