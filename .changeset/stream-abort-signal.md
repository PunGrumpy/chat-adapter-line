---
"chat-adapter-line": patch
---

Honor `StreamOptions.signal` in `stream()`: an abort stops reading the stream at once, even while it is stalled, closes the source, ends the loading animation, and sends the text collected so far, or nothing if there is none.
