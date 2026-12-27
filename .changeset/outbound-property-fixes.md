---
"chat-adapter-line": patch
---

Fix outbound bugs that property tests found. `splitText()` no longer cuts inside a grapheme when a space or a word break falls in the middle of one, and it now splits long text without spaces in linear time. Markdown and AST postables keep `{{emoji:name}}` inside code as written, and a task item that does not start with a paragraph keeps its checkbox. The builders throw a `ValidationError`, not a `TypeError` or `RangeError`, for an object where a sticker ID, coordinate, mention, emoji, retry key, aggregation unit, or user ID belongs, and for a card with more than about 123,000 rows or options. A link button percent-encodes the spaces of a `tel:` or `line:` URL. A send now waits for every loading animation request made before it, where a request that outlasted the cooldown could let the animation land after the reply. A `Retry-After` date in RFC 850 form is resolved by its full date instead of its year alone.
