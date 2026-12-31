# chat-adapter-line

## 0.1.13

### Patch Changes

- 601018c: Fix outbound bugs that property tests found. `splitText()` no longer cuts inside a grapheme when a space or a word break falls in the middle of one, and it now splits long text without spaces in linear time. Markdown and AST postables keep `{{emoji:name}}` inside code as written, so a placeholder that markup splits, such as `{{emoji:**fire**}}`, is no longer converted, and a task item that does not start with a paragraph keeps its checkbox. The builders throw a `ValidationError`, not a `TypeError` or `RangeError`, for an object where a sticker ID, coordinate, mention, emoji, retry key, aggregation unit, or user ID belongs, and for a card with more than about 123,000 rows or options. A link button percent-encodes the spaces of a `tel:` or `line:` URL. A send now waits for every loading animation request made before it, where a request that outlasted the cooldown could let the animation land after the reply. A `Retry-After` date in RFC 850 form is resolved by its full date instead of its year alone.
- 601018c: Read postback data as a card button only when it is in the exact form `serializePostbackData()` writes. Data such as `action=buy&id=5` reached `bot.onAction()` as the action ID `5`. It now arrives unchanged as `event.actionId`, as the README describes, and `deserializePostbackData()` returns `null` for it. Datetime picker params that are not strings are ignored.
- 601018c: Harden the webhook against payloads that property tests broke it with. The adapter now verifies the signature over the raw body bytes, so a body with a byte-order mark or invalid UTF-8 is checked as LINE sent it. It skips an event whose source IDs or `text` are not strings or whose `timestamp` no `Date` can hold, where one such event used to fail the webhook or reach handlers with wrong types. A `waitUntil` that throws while a lifecycle, unsend, or member-joined event is handed over no longer fails the webhook and drops the events after it. A webhook with no `destination` that arrives before the bot's user ID is known is ignored with a warning, where its events used to get a thread ID that could not be decoded. Inbound mentions whose span lies outside the text are dropped, and an empty `quoteToken` is left unset.

## 0.1.12

### Patch Changes

- bde8a4b: Implement `fetchChannelInfo()` so `channel.fetchMetadata()` returns the user's display name for a 1:1 chat, the name and member count for a group, and the member count for a room
- 2e8b9d4: Validate LINE's Flex container limits before sending: a bubble of at most 30 KB of UTF-8 JSON, a carousel of 1 to 12 bubbles and at most 50 KB, and at most 20 nested boxes. `buildFlexMessage()` and `buildNativeFlexMessage()` now throw a `ValidationError` instead of letting LINE reject the message, including for `flex.contents` that cannot be serialized to JSON.
- eaafe5c: Tighten the outbound contract: `broadcastMessages()` and `multicastMessages()` now reject a `quoteToken` with a `ValidationError`, since LINE only quotes on reply and push. Sends now log a warning when `attachments` or `files` are dropped, including on broadcast and multicast. A 429's `Retry-After` is read as RFC 9110 delay-seconds or an HTTP-date, and zero, negative, past, or malformed values leave `retryAfter` undefined. `postMessage()` reports the sent message's real type in `raw.message.type` (`image`, `video`, `audio`, `location`, `sticker`, or `text`).
- c08e340: Store the quote token LINE returns for a message the bot sends, through `postMessage()` or `stream()`, so `thread.reply()` can natively quote the bot's own messages as well as users'. A failed state write logs a warning and never fails the send.
- ada6020: Use `Intl.Segmenter.Segments.containing()` with an offset cursor so `splitText()` and `lastGraphemeBoundary()` run in O(N) time instead of O(N²)
- fb284a3: Honor `StreamOptions.signal` in `stream()`: an abort stops reading the stream at once, even while it is stalled, closes the source, ends the loading animation, and sends the text collected so far, or nothing if there is none.
- f0ecdd9: Export `LineUserInfo`, validate `userId` in `getUser()`, and log non-404 `fetchThread()` lookup errors at debug level

## 0.1.11

### Patch Changes

- 39b61d6: Skip storing reply tokens from redelivered and standby lifecycle events, tighten webhook envelope and event payload guards (including non-finite timestamps and empty reply tokens), and reject empty `channelId` values in `decodeThreadId`.
- 9deb4a2: Attach a fallback `raw` field in `linePostable()` so LINE-native postables work in `thread.post()`, `channel.post()`, and `thread.reply()` without throwing `Invalid PostableMessage format`
- 4b5a7b1: Cancel the underlying HTTP stream on oversized or still-preparing (`202`) inbound media downloads instead of destroying only the SDK's `Readable` wrapper, and require HTTPS URLs on inbound external `contentProvider` metadata.
- c65a31e: Stop caching transient `fetchThread` failures for 5 minutes (only cache `ResourceNotFoundError` fallbacks), prune expired thread queues before evicting live entries in `ReplyTokenStore`, and send message batches iteratively.

## 0.1.10

### Patch Changes

- ca3659e: Stop the adapter's per-thread caches from growing for as long as the bot runs. Thread details fetched by `fetchThread()` and the loading-animation cooldown were kept for every 1:1 chat, group, and room the bot had ever seen. Each cache now drops entries once they expire and holds at most 500 threads, like the reply-token store. A thread that falls out is looked up from LINE again the next time it is needed.
- 140d5ab: Use a card's `fallbackText` as the LINE notification and chat list text when the card is posted as `{ card, fallbackText }`, where the adapter used to ignore it and always build that text from the card.
- 3336e46: Render a card's `select` and `radio_select` on LINE as one postback button per option, with the element's label directly above its buttons and the `initialOption` in the primary style, instead of dropping them. A tap reaches `bot.onAction()` with the element's `id` as `event.actionId` and the option's `value` as `event.value`. An option's `description`, the `placeholder`, and `optional` are not shown, and a select with many long options can push the card over LINE's 30 KB bubble limit, which makes LINE reject the message.
- 52e7571: Report which photos a LINE user sent together: `message.media.imageSet` now holds the set ID, the image's index, and the total, so a handler can group the images of one set.
- b8dd547: Require `@line/bot-sdk` 11.5 or later and say that the adapter needs Node.js 22. Every `@line/bot-sdk` release since 11.1 already needs Node.js 22, so a fresh install ran on it anyway. The requirement is now in `engines` and the README instead of a surprise.
- 8487312: Say what LINE rejected. A 400, 401, 403, or 404 from LINE used to reach your handler as the LINE SDK's `HTTPFetchError`, whose message was only `400 - Bad Request` with LINE's reason hidden in its body. These now throw the Chat SDK's shared `ValidationError`, `AuthenticationError`, `PermissionError`, and `ResourceNotFoundError`, whose message ends with LINE's reason and, for a 400, each field LINE flagged. `error.cause` keeps the original `HTTPFetchError`. Other statuses pass through unchanged, and an expired reply token still falls back to a push.
- c6f29b2: Keep a code block or other multi-line block inside a Markdown list item indented under the item when the reply becomes LINE text, so its later lines no longer start at the left edge and read as text outside the list. This needs `chat` 4.44.0 or later.
- a9df77d: Mark LINE messages as read. On `chat` 4.38.0 or later, `thread.markAsRead()` marks the message your handler is running for, and every earlier message in that chat, as read, using the read token LINE sends with each message. It only has an effect when Chat is turned on in the LINE Official Account Manager. `LineMessage.markAsReadToken` exposes the token.
- 075451d: Keep what Markdown says when it becomes LINE text. Inside a table, a link or an image keeps its URL as `text (url)`, the way it does anywhere else. A task list keeps its `[x]` and `[ ]` checkboxes, a footnote keeps its `[1]` marker, and a reference-style image keeps its alt text. Before, `- [x] done` and `- [ ] todo` looked the same, and a table link could not be opened.
- 2458e5f: Stop a media download at a size limit. `fetchData()` on an image, video, audio, or file read whatever LINE sent into memory, so one large upload from any LINE user could exhaust a bot's memory. It now stops at `maxMediaBytes`, 200 MB by default, and rejects with an `AdapterError` whose `code` is `CONTENT_TOO_LARGE`, before reading anything when LINE states the size up front. Set `maxMediaBytes` in the adapter config to raise or lower it. A download LINE answers with "still preparing" now reads that response to its end, so its connection is released.
- 772a595: Fire the Chat SDK's `bot.onMemberJoinedChannel()` on LINE when the bot is added to a group or room (once, with the bot's own ID as `userId`) and when people join one it is in (once per member), so a welcome message written for Slack or Teams works here too. Redelivered and standby-mode events are skipped, and `adapter.botUserId` lets a handler tell the bot's own join from a person's.
- a4dd754: Quote the message you reply to. On `chat` 4.38.0 or later, `thread.reply(message, "Got it")` sends a native LINE quote of `message`, through the free Reply API when a reply token is fresh. The adapter keeps each inbound message's quote token in your state adapter for seven days, so any instance of your bot can quote it. A reply LINE cannot quote, such as a card, goes out unquoted instead of failing.
- 34daaac: Return from `thread.startTyping()` without waiting for LINE, so your handler starts its real work about one LINE round trip sooner on every 1:1 reply. The bot's next message still waits for the animation request, so the animation never reappears under the reply.
- d872010: Message a LINE user first and look up their profile. `adapter.openDM(userId)` returns the thread ID of the 1:1 chat with that user, fetching the bot's own ID first if the adapter has not seen it yet. `adapter.getUser(userId)` returns the user's display name and profile picture, or `null` when LINE will not share the profile. Call both on the adapter: `bot.openDM()` cannot tell a LINE user ID apart from other platforms' IDs.
- fb3c89c: Send the text a stream produced before it failed instead of dropping it. When an AI stream breaks partway, `thread.post()` now delivers what the adapter has collected and then rethrows the stream's error, so the user keeps the partial reply and your handler still sees the failure.
- dd8ba50: Percent-encode URLs with non-ASCII text or spaces in image, video, audio, card image and link button fields before they go to LINE, as LINE requires, and check the length limits against the encoded URL, so a Thai file name or path no longer reaches LINE unencoded or passes the adapter's check only to go over LINE's limit.
- cd17d0e: Keep `fetchData()` on the media attachments of a message the Chat SDK queued. With `concurrency: "queue"`, `"debounce"`, or `"burst"` and a state adapter that stores JSON, such as Redis, a photo, video, audio clip, or file that waited behind a running handler arrived with no way to download it. The adapter now implements `rehydrateAttachment`, which `chat` 4.27.0 and later call to restore it.
- b3805f9: Say why LINE answered 429. LINE uses 429 both for request throttling and for a channel that has used up its monthly messages, and both used to read `Rate limited by line`. The `AdapterRateLimitError` message now ends with LINE's own reason, for example `Rate limited by line: You have reached your monthly limit.`, and `error.cause` holds the LINE SDK's `HTTPFetchError` with the status, headers, and body.
- 06afeab: Answer every message in a burst with a free reply. LINE gives each webhook event its own reply token, but the adapter kept only the newest one per conversation, so when several messages from one chat arrived together, every reply after the first went out over the Push API and counted against the monthly quota. The adapter now keeps each unused token and spends the newest first, since it has the most time left. A token put back after a 429 also keeps its original deadline, so the adapter no longer tries a token LINE has already expired.
- fc2f994: Type `params.newRichMenuAliasId` and `params.status` on `LinePostbackEvent`, which LINE sends for a rich menu switch, so a bot that casts `event.raw` to `LinePostbackEvent` can read whether the switch worked.
- bf7e442: Reject a thread ID with an empty source ID, such as `line:ch:user:`, so a send fails with a clear error instead of reaching LINE with an empty recipient. `decodeThreadId` now throws `ValidationError` from `@chat-adapter/shared` with `adapter` set to `"line"`, where it threw a plain `Error`. The messages are unchanged.
- 4e8e0e4: Ignore spaces and newlines around `channelSecret` and `channelAccessToken`, so a value copied from the LINE console or read from a `.env` file with a trailing newline no longer makes every webhook fail with `401 Invalid signature`. A webhook whose signature does not match now logs a warning that points at the channel secret.
- 2c0baea: Tell your bot when a LINE user unsends a message. LINE's `unsend` event now reaches `bot.onMessageDeleted()` on `chat` 4.37.0 or later, with LINE's message ID in `event.messageId`, so you can delete the message from your own storage as LINE asks. Before, the adapter dropped the event. The Chat SDK's own thread history still keeps the text.

## 0.1.9

### Patch Changes

- 8843f57: Render every Chat SDK card element on LINE: the card image becomes the bubble hero, and subtitles, bold and muted text, dividers, images, fields, tables, charts, and link buttons all appear in the Flex bubble, so cards built by `@json-render/chat` arrive whole instead of as "Empty Card". The notification text now carries the card's text as well as its title.

## 0.1.8

### Patch Changes

- 2cb186b: Accept Flex alt text up to LINE's 1500-character limit, keep card button labels up to 40 characters without cutting an emoji or a Thai letter in half, and reject more than 20 LINE emoji in one message before calling LINE.
- f4dc502: Reject `fetchData()` with a `CONTENT_NOT_READY` error while LINE is still preparing a video or audio file, instead of returning empty bytes, and leave `fetchData` unset for files hosted outside LINE.
- 818666d: Reject edit, delete, and reaction calls with the Chat SDK's `NotImplementedError` (was `PermissionError`, thrown synchronously), and let the SDK keep thread history for LINE so `thread.messages` and `thread.refresh()` work.
- 79cddc4: Render the Chat SDK's `emoji` placeholders as Unicode emoji instead of sending `{{emoji:name}}` text to LINE users. This covers string, `text`, `raw`, Markdown, and AST postables, streamed replies, `toPlainText()`, and card titles, text, button labels, and notification text. A `text` or `raw` postable that mixes a placeholder with positioned `mentions` or `emojis` throws a `ValidationError`, because converting the placeholder would shift those positions. Use Unicode emoji directly in that case.
- 4e15795: Split long `thread.post()` text into several LINE messages the way streamed replies are split, instead of throwing, and throw before calling LINE when a post renders to empty text.
- a8164d4: Split long streamed replies on word and grapheme boundaries, so Thai text, emoji sequences, and accented letters are never cut in half between two LINE messages.

## 0.1.7

### Patch Changes

- ea77ff6: Make each LINE conversation its own Chat SDK channel. `channelIdFromThreadId()` returned the bot's user ID, so every 1:1 chat, group, and room of a bot was one channel. They shared `thread.channel.state` and channel-scoped locks, and `thread.channel.post()` threw "Invalid LINE thread ID". The channel ID is now the conversation's thread ID, so `thread.channel.post()` sends to that conversation, and `fetchThread()` reports the same `channelId`. State saved with `thread.channel.setState()` before this release was shared by every conversation and is no longer read. Per-thread state and subscriptions are unchanged.
- 64366f8: Require `chat` 4.17.0 or a later 4.x release. The peer range allowed every 4.x release, but the adapter imports `isTableNode` and `tableToAscii`, which `chat` first exports in 4.16.0, so the package failed to load on anything older. It also relies on `BaseFormatConverter.renderList()` and the `StreamChunk` type from 4.17.0, so on 4.16 rendering a Markdown list threw. CI now runs the tests against `chat` 4.17.0 as well as the locked version.
- 9c28389: Deliver every LINE postback to `onAction`. A postback whose data was not in the adapter's `id=…&v=…` form, such as one from a hand-built Flex action, a rich menu, or a quick reply, was dropped with only a debug log. It now arrives with its data as `actionId`. A datetime picker's choice, which LINE sends in `postback.params`, now arrives as `value` instead of only in `raw`, ahead of any encoded value. Card buttons are unchanged. A catch-all `bot.onAction(handler)` now also receives these postbacks.
- ba9e7d9: Keep LINE's loading animation up while a streamed reply is collected. `stream()` sends nothing until the stream ends, and LINE hides the animation after 20 seconds, so a reply that took longer to generate left a 1:1 chat looking idle. `stream()` now shows the animation when it starts reading and renews it every 15 seconds until the stream ends. It waits for a renewal still in flight before sending, so the animation never reappears after the reply. Groups and rooms are unchanged, because LINE shows no animation there.

## 0.1.6

### Patch Changes

- 6f4f457: Never drop text from a streamed reply. `stream()` sent a new message every 500 characters and stopped after five, so the rest of any reply longer than about 2,500 characters was silently discarded, while the Chat SDK recorded the whole text as sent. It also skipped LINE's 5000-character limit and sent Markdown markers unrendered.

  The adapter now collects the whole stream, renders it like a `markdown` postable, splits it at paragraph, line, or word breaks into messages within LINE's limit, and sends them five to a request, the first over the free Reply API when a reply token is fresh. A typical streamed reply now costs no message quota, where each message after the first used to be a billed push.

- 39ac95e: Keep the adapter working when `getBotInfo` fails during initialization. A `429` used to be rethrown, and the Chat SDK keeps a failed initialization and replays it to every later webhook, so one rate-limited call at startup failed every webhook, for every adapter, until the process restarted. Any other failure pinned the channel ID to `"unknown"`, so thread IDs read `line:unknown:…` for the life of the process and changed after the next healthy start, orphaning the subscriptions and thread state stored under them.

  Initialization now never throws and never guesses. The adapter takes the bot's user ID from the first webhook's `destination`, which LINE sets to the same value. Until a webhook arrives, `encodeThreadId()` throws a `ValidationError` instead of encoding `unknown`.

- 186ed33: Keep lifecycle handlers running on serverless hosts. The adapter now hands each `onLifecycleEvent()` handler's work to the `waitUntil` passed in the webhook options, the way the Chat SDK already does for message and action handlers. It used to start handlers without registering them, so on Vercel Functions or with Next.js `after()` the runtime could stop once the `200` was sent, before a welcome message on `follow` went out. The webhook still answers without waiting for handlers.
- e2d53d1: Show LINE's loading animation from `thread.startTyping()`. The adapter used to call LINE's Acquire Control API instead, a partner API for module channels: on a regular channel the call failed silently, so no indicator ever appeared, and on a channel attached as a module it would have switched chat control away from the primary channel. The animation shows in 1:1 chats for up to 20 seconds or until the bot's next message arrives, and a later `startTyping()` after the bot has replied shows it again.
- 47d41f1: Render Markdown and AST postables to plain text from their parsed structure, instead of stripping a re-serialized Markdown string with patterns. The old path added Markdown escapes and then removed only the markers, so ordinary text was rewritten: underscores disappeared from URLs and file names (`my_report_2024.pdf`, `utm_source`), `snake_case` arrived as `snake\case`, `2 * 3` as `2 \ 3`, links lost their URLs, and code blocks kept a stray backtick and their language tag. Text now arrives as written. A link keeps its URL as `text (url)`, list items keep their `-` or `1.` markers, code keeps its exact text, and tables render as text.

  `toPlainText()` keeps its signature and uses the same renderer. `LineFormatConverter.fromAst()` and `adapter.renderFormatted()` now return this plain text rather than Markdown. `renderPostable()` passes a plain string through unchanged, as the Chat SDK specifies. Inbound LINE text is no longer parsed as Markdown, so `message.formatted` keeps names like `__init__.py` intact.

- 1fe155b: Answer a webhook whose `x-line-signature` header has the wrong length with a `401`, the same as any other wrong signature. The comparison used to throw when the header's byte length differed from a real signature's. Any caller could make the webhook route fail with the framework's `500` and an error log entry.

  `new LineAdapter()` now rejects an empty or blank `channelSecret` or `channelAccessToken` with a `ValidationError`, as `createLineAdapter()` already did. An empty channel secret is a valid HMAC key that anyone can sign webhooks with.

## 0.1.5

### Patch Changes

- c6d48f6: Support native LINE image and video messages. `postMessage()` accepts `{ image: { originalContentUrl, previewImageUrl } }` and `{ video: { ... } }` and sends each as a native LINE message over the same reply-first, push-fallback path as text. `broadcastMessages()` and `multicastMessages()` take both shapes too.

  LINE fetches both URLs itself rather than taking bytes from the bot, so each must be an HTTPS URL of at most 2000 characters. A missing, non-HTTPS, or over-long URL throws a `ValidationError` before the adapter calls LINE, naming the field and the message type it belongs to. Neither message type can carry a quote on LINE, so a `quoteToken`, `mentions`, or `emojis` throws rather than being dropped, as it already does on a card. Hosting and transcoding stay with the caller: the adapter never uploads a file or generates a thumbnail.

  The audio, image, and video builders now share one URL check in a new `lib/media.js`, which `buildAudioMessage` moves into from `lib/outbound.js`. Its behavior and error messages are unchanged, and it joins the other builders in the public exports, alongside the new `buildMediaMessage` helper and the `LineMediaUrls`, `LinePostableImage`, and `LinePostableVideo` types.

- 2df0e38: Preserve the metadata LINE sends with an inbound image, video, audio, or file message. `LineMessage.media` now carries `providerMessageId`, `kind`, and, where LINE supplies them, `fileName`, `fileSize`, `duration`, and a `contentProvider` saying whether LINE hosts the file or the sender's own app does. Reading any of it used to mean digging through the raw webhook payload.

  The Chat SDK attachment gains what it has slots for, so code that never touches `message.media` benefits too: `name` is the sender's file name rather than the synthetic `image-<id>` it used to be, `size` is the byte count, and `url` points at an externally hosted file. LINE serves its own uploads through an authenticated API rather than a public URL, so `url` stays unset for those. Deferred fetching is unchanged: `fetchData()` still downloads nothing until it is called, and webhook parsing never touches the content.

  Optional fields LINE reports in an unusable shape are dropped rather than guessed at or allowed to reject the attachment, so an unparseable file size costs you the size and nothing else. A media message with no ID now yields no attachment at all, because the ID is what the content is fetched by, and an attachment that cannot be fetched is worse than none.

  The public exports now include the `LineContentProvider` and `LineMediaMetadata` types and the `parseInboundMedia` helper.

- 67b9c41: Expose LINE's lifecycle webhook events. `adapter.onLifecycleEvent(handler)` reports `follow`, `unfollow`, `join`, `leave`, `memberJoined`, and `memberLeft`, and returns a function that unsubscribes that handler. The adapter used to drop these events on the floor, because they carry no message and some carry no reply token.

  Each event arrives flattened onto one shape with `type`, `threadId`, `sourceType`, `sourceId`, `timestamp`, `webhookEventId`, `mode`, `isRedelivery`, and the untouched `raw` event, plus `userId`, `members`, `isUnblocked`, and `replyToken` where LINE supplies them. Lifecycle events never reach the Chat SDK's message or action handlers and are never turned into synthetic text messages. Every registered handler sees every event, and one that throws or rejects is logged without stopping the others or changing the `200` the webhook returns.

  A redelivered or standby-mode lifecycle event is delivered rather than dropped, unlike a message, because a missed `unfollow` cannot be recovered the way a missed message can be resent. Both facts ride on the event as `isRedelivery` and `mode`, and `webhookEventId` identifies a delivery uniquely, so a handler can filter and deduplicate.

  LINE issues a reply token with `follow`, `join`, and `memberJoined`. The adapter now stores it for the reply-first path, so a welcome message sent after a follow goes out over the free Reply API rather than the quota-metered Push API. A dummy token from the LINE console's verify button is ignored, as it already is for messages.

  The public exports now include the `LineEventSource`, `LineLifecycleEvent`, `LineLifecycleEventType`, `LineLifecycleHandler`, and `LineLifecycleRawEvent` types and the `isLifecycleEvent`, `toLifecycleEvent`, and `sourceIdFrom` helpers.

- c94a308: Support native LINE location messages in both directions. An inbound location message now exposes `LineMessage.location` with `latitude`, `longitude`, and the optional `title` and `address`, so a bot can read the place a user shared without inspecting the raw webhook payload. LINE leaves the title and address off a pin the sender did not name, and coordinates that are missing or outside the geographic ranges leave `location` unset rather than arriving as a place that looks valid. Webhook parsing makes no geocoding, map, or tile request.

  Outbound, `postMessage()` accepts `{ location: { title, address, latitude, longitude } }` and sends a native LINE location message over the same reply-first, push-fallback path as text. LINE requires all four, so the title and address must be non-blank and at most 100 characters, the latitude must fall between -90 and 90, and the longitude between -180 and 180; anything else throws a `ValidationError` before the adapter calls LINE. A LINE location message cannot carry a quote, so a `quoteToken` or `mentions` throws instead of being dropped, as it already does on a card. Broadcast and multicast accept the new shape too. The public exports now include the `LineLocation` and `LinePostableLocation` types and the `buildLocationMessage` and `parseInboundLocation` helpers.

- b1a9358: Support native LINE stickers in both directions. An inbound sticker message now exposes `LineMessage.sticker` with `packageId`, `stickerId`, the `resourceType`, up to 15 `keywords`, and the text the sender typed on a personalized sticker, so a bot can classify a sticker without reading the raw webhook payload. Webhook parsing never downloads or transforms the sticker image, and a sticker event missing either ID leaves `sticker` unset instead of failing the parse. Unknown resource types and non-string keywords are dropped, so a sticker kind LINE adds later still arrives with its identity intact.

  Outbound, `postMessage()` accepts `{ sticker: { packageId, stickerId } }` and sends a native LINE sticker message over the same reply-first, push-fallback path as text, so an inbound `message.sticker` can be passed straight back. Both IDs must be decimal strings from LINE's sticker definitions, and the `CUSTOM`, `MESSAGE`, `NAME_TEXT`, and `PER_STICKER_TEXT` resource types throw a `ValidationError` rather than sending a different sticker under the same IDs. A sticker can carry a `quoteToken`, which a card, Flex Message, or audio message cannot, while `mentions` throws. Broadcast and multicast accept the new shape too. The public exports now include the `LinePostableSticker`, `LineSticker`, and `LineStickerResourceType` types and the `buildStickerMessage` and `parseInboundSticker` helpers.

- d2b6f5b: Expose the ID of a quoted message on inbound events. When a user quotes an earlier message, LINE sends `quotedMessageId` alongside the usual `quoteToken`, and `LineMessage.quotedMessageId` now carries it. The two point in opposite directions: `quoteToken` is what you send back to quote the message you just received, while `quotedMessageId` identifies the older message that message was quoting.

  The value is parsed from any message event that carries it, which covers the text, image, video, and sticker messages LINE issues quote tokens for. An absent, empty, or non-string value leaves the property unset rather than rejecting an otherwise valid message, and existing `quoteToken` behavior is unchanged. The adapter reports the ID and nothing more: it never fetches, resolves, or validates the message behind it.

- 2fb42d4: Reject a text message over LINE's 5000-character limit before calling LINE. A `text`, `raw`, `markdown`, or `ast` postable whose text would exceed the cap now throws a `ValidationError` locally, where it used to reach LINE and come back as a 400. The count uses UTF-16 code units, which is how LINE counts and how `String.prototype.length` counts, and it is taken on the text the adapter would actually send: after mention and emoji placeholders replace their spans and literal braces are doubled, since both change the length. The `MAX_TEXT_LENGTH` constant is exported alongside the other limits.
- 88947c5: Support native LINE emoji in both directions. An inbound text message now exposes `LineMessage.emojis`, each entry carrying the `index`, `length`, `productId`, and `emojiId` LINE reported. The adapter leaves `message.text` exactly as LINE sent it, emoji sequences and all, and drops an entry that is malformed or whose span runs past the text, rather than the whole message.

  Outbound, `text` and `raw` postables accept `emojis: [{ index, productId, emojiId }]`. Each `index` must line up with a `$` in the text, which the adapter replaces with an `{emojiN}` placeholder on a LINE text message v2, the same shape it already uses for mentions. One message can therefore carry both, and the adapter rejects a mention and an emoji that cover the same characters, an index that does not land on a `$`, an empty `productId` or `emojiId`, and more than the 100 substitutions LINE accepts. Emoji are rejected on Markdown, AST, card, Flex, audio, location, and sticker postables for the same reason mentions are: those have no stable character offsets.

  This also fixes `postMessage()` rejecting any `textV2` message sent to a 1:1 chat. The guard existed to catch mentions, which LINE does not render outside groups and rooms, but it keyed off the message type rather than the substitutions. Emoji use the same `textV2` shape and do render in a 1:1 chat, so the check now looks for an actual mention substitution. Broadcast and multicast accept emoji too.

  The public exports now include the `LineEmoji` and `LineEmojiSegment` types and the `parseInboundEmojis` helper. `buildTextMessage` moves from `lib/mentions.js` to a new `lib/text-v2.js`, which owns the substitution encoding both mentions and emoji share; the package export is unchanged.

## 0.1.4

### Patch Changes

- ef428db: Support arbitrary Flex Messages in `postMessage`. A `{ flex: { altText, contents } }` postable sends a LINE `bubble` or `carousel` container through untouched, so callers can use hero images, carousels, URI and datetime-picker actions, colors, and custom layout that the `card` model cannot express.

  The adapter rejects a blank `altText` and one longer than 400 characters. It rejects a quote token or mentions on a `flex` postable, as it already does on a card. Reply, push, broadcast, and multicast all take the new shape. The public exports now include the `LinePostableFlex` type and the `buildNativeFlexMessage` helper.

## 0.1.3

### Patch Changes

- 4538834: Implement `Adapter.isDM()` on `LineAdapter`. The Chat SDK asks the adapter whether a thread is a direct message before dispatching. Without the method, every LINE 1:1 chat routed as a non-DM, so `onDirectMessage()` handlers never fired and `message.isMention` stayed unset. The adapter now reports a thread whose source is a single user as a DM.
- eb3ce10: Support native LINE audio messages through `postMessage()`. Pass `{ audio: { originalContentUrl, duration } }` and the adapter sends a LINE `audio` message over the same reply-first, push-fallback path as text. The URL must be HTTPS and at most 2000 characters, and the duration a positive integer of milliseconds. Anything else throws a `ValidationError` before the adapter calls LINE. `linePostable()` types these shapes for `thread.post()`.
- 102d4c3: Add `broadcastMessages()` and `multicastMessages()` for LINE's broadcast and multicast endpoints. Both reuse the adapter's postable-to-LINE conversion for text, Markdown, and cards. They map 429s to `AdapterRateLimitError`, forward a caller-supplied `retryKey` as `X-Line-Retry-Key`, and return LINE's `X-Line-Request-Id`. They validate recipient IDs, the retry key, aggregation units, and the five-message limit up front and throw instead of truncating. Batch sends never touch reply tokens or the reply/push fallback. `postMessage()` also now handles `{ raw: string }` postables.
- 4538834: Fix `channelIdFromThreadId()` overflowing the call stack. It delegated to the Chat SDK's `deriveChannelId()`, which calls straight back into the adapter, so every `fetchThread()` call and every `thread.channel` access threw `RangeError: Maximum call stack size exceeded`. The adapter now parses the channel ID from the thread ID itself. The test suite no longer mocks `deriveChannelId`, so tests exercise the real SDK path.
- d01f305: Support native LINE mentions in both directions. Inbound text messages expose LINE's `mention.mentionees` as `LineMessage.mentions` with `index`, `length`, `userId`, and `isSelf`. A mention of the bot sets `message.isMention`, so `onMention()` and `onNewMention()` fire in groups. Outbound `text` and `raw` postables accept `mentions: [{ index, length, userId | all }]`, which the adapter encodes as a LINE text message v2 with mention substitutions. Mentions on Markdown, AST, card, or audio postables throw a `ValidationError` rather than degrading to plain text, as do more than 20 mentions, mentions in a 1:1 chat, and mentions in a broadcast or multicast, which LINE does not render.
- 4d8de99: Support native LINE quoted replies. Inbound messages are now `LineMessage` instances exposing the `quoteToken` LINE issues for text, image, video, and sticker messages. Outbound `text`, `raw`, `markdown`, and `ast` postables accept a `quoteToken` that survives both the Reply API and Push API paths. Cards and audio cannot carry a quote on LINE, so passing one throws a `ValidationError` instead of silently sending unquoted. `postMessage()` returns the sent message's own quote token on `raw.message.quoteToken`.
- 645f12e: Ship `dist/index.d.ts` again. The build had declaration output turned off, so TypeScript consumers of the published package saw no types for `LineAdapter` or its exports.

## 0.1.2

### Patch Changes

- 9ef341c: Use LINE's free Reply API for the first send after a webhook event, instead of always sending through the quota-metered Push API. Reply tokens are stored per thread and expire after 60 seconds. Later sends, proactive messages, and tokens rejected as invalid fall back to `pushMessage`. A reply failure other than an invalid token propagates without a push retry, so real errors aren't masked.
- df91b83: Map LINE 429 responses to the Chat SDK's `AdapterRateLimitError`. The adapter keeps an unconsumed reply token after a rate-limited reply, throws instead of caching degraded thread and bot metadata, and maps 429s across reply, push, content, bot info, profile, and group calls.

## 0.1.1

### Patch Changes

- 6362fe3: Add support for translating Chat SDK JSX cards to LINE Flex Messages and handling postback events. Postback button clicks now dispatch to Chat SDK `onAction` handlers via `processAction`.

## 0.1.0

### Minor Changes

- a52bebb: Implement core Line messaging API adapter
