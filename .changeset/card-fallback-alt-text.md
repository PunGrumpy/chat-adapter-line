---
"chat-adapter-line": patch
---

Use a card's `fallbackText` as the LINE notification and chat list text when the card is posted as `{ card, fallbackText }`, where the adapter used to ignore it and always build that text from the card.
