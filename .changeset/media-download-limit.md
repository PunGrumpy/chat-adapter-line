---
"chat-adapter-line": patch
---

Stop a media download at a size limit. `fetchData()` on an image, video, audio, or file read whatever LINE sent into memory, so one large upload from any LINE user could exhaust a bot's memory. It now stops at `maxMediaBytes`, 200 MB by default, and rejects with an `AdapterError` whose `code` is `CONTENT_TOO_LARGE`, before reading anything when LINE states the size up front. Set `maxMediaBytes` in the adapter config to raise or lower it. A download LINE answers with "still preparing" now reads that response to its end, so its connection is released.
