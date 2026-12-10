---
"chat-adapter-line": patch
---

Report which photos a LINE user sent together: `message.media.imageSet` now holds the set ID, the image's index, and the total, so a handler can group the images of one set.
