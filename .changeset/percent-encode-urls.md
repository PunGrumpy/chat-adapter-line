---
"chat-adapter-line": patch
---

Percent-encode URLs with non-ASCII text or spaces in image, video, audio, card image and link button fields before they go to LINE, as LINE requires, and check the length limits against the encoded URL, so a Thai file name or path no longer reaches LINE unencoded or passes the adapter's check only to go over LINE's limit.
