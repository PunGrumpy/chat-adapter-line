# Chat SDK LINE adapter

[LINE Messaging API](https://developers.line.biz/en/docs/messaging-api/) adapter for [Chat SDK](https://chat-sdk.dev/). It receives webhook events from your LINE bot and sends replies, mentions, native emoji, quotes, Flex Messages, stickers, images, videos, audio, locations, and batch messages back. It also reports LINE's lifecycle events, from a new follower to a member leaving a group.

## Install the package

The adapter needs Node.js 22 or later and `chat` 4.17.0 or a later 4.x release:

```bash
npm install chat-adapter-line chat @chat-adapter/state-memory
```

## Set up a bot

Create a `Chat` instance with the LINE adapter and register handlers:

```typescript
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { createLineAdapter } from "chat-adapter-line";

const bot = new Chat({
  userName: "mybot",
  adapters: {
    line: createLineAdapter(),
  },
  state: createMemoryState(),
});

bot.onNewMention(async (thread) => {
  await thread.subscribe();
  await thread.post("Hello! I'm listening to this thread.");
});

bot.onSubscribedMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});
```

The memory state is for development. It loses its data on restart, and its locks are not shared across instances. Production needs a persistent adapter such as `@chat-adapter/state-redis`.

The factory reads credentials from environment variables by default:

| Environment variable        | Required | Description                            |
| --------------------------- | -------- | -------------------------------------- |
| `LINE_CHANNEL_ACCESS_TOKEN` | Yes      | The access token for the LINE channel. |
| `LINE_CHANNEL_SECRET`       | Yes      | The secret for the LINE channel.       |

You can also pass them as options to the factory:

```typescript
const adapter = createLineAdapter({
  channelAccessToken: "your_channel_access_token",
  channelSecret: "your_channel_secret",
});
```

### Connect the webhook

Expose the adapter's webhook from a route. This Next.js App Router file is `app/api/webhooks/line/route.ts`, and `bot` is the `Chat` instance from the setup above:

```typescript
import { after } from "next/server";

import { bot } from "@/lib/bot";

export const POST = (request: Request) =>
  bot.webhooks.line(request, { waitUntil: (task) => after(() => task) });
```

`waitUntil` keeps a serverless function alive until your handlers finish.

Then connect LINE to the route:

1. In the LINE Developers Console, open the channel's "Messaging API" tab.
2. Set the Webhook URL to the route's public URL.
3. Turn on "Use webhook".
4. Press "Verify".
5. In the LINE Official Account Manager, turn off auto-reply messages so LINE does not answer on the bot's behalf.

### Reply-token-first sending

LINE does not bill Reply API calls, but each Push API call counts against the channel's monthly message quota. That quota varies by plan and by country or region. When the quota is used up, LINE answers a push with 429 and the adapter throws `AdapterRateLimitError`. Its message ends with LINE's reason, `You have reached your monthly limit.`, and `error.cause` is the LINE SDK's `HTTPFetchError`.

When your bot answers an inbound message, the adapter sends the reply through the Reply API. LINE gives each event its own reply token, which works once and expires within a minute, so the adapter keeps every unused token for a conversation and spends the newest first, since it has the most time left. Three messages that arrive together can get three free replies. Once the tokens are used up or expired, sends use the Push API. You don't need to change any adapter code.

### Errors from LINE

When LINE refuses a call, the adapter throws the Chat SDK's shared error for the status, so error handling written for other adapters works on LINE too:

| LINE status | Error                   | `code`              |
| ----------- | ----------------------- | ------------------- |
| 400         | `ValidationError`       | `VALIDATION_ERROR`  |
| 401         | `AuthenticationError`   | `AUTH_FAILED`       |
| 403         | `PermissionError`       | `PERMISSION_DENIED` |
| 404         | `ResourceNotFoundError` | `NOT_FOUND`         |
| 429         | `AdapterRateLimitError` | `RATE_LIMITED`      |

Each message ends with LINE's reason. A 400 also names each field LINE flagged, such as `messages[0].text: May not be empty`. `error.cause` is the LINE SDK's `HTTPFetchError`, with the status, headers, and body. Branch on `error.code`, or import the classes from `@chat-adapter/shared` for `instanceof`. Any other status, such as a 500, reaches your code as the `HTTPFetchError` itself. A 400 for an expired or used reply token never reaches you, because the adapter sends the message through the Push API instead.

### Streaming replies

LINE cannot edit a sent message, so `thread.post()` with a text stream, such as an AI SDK `textStream`, cannot grow a message in place. The adapter collects the whole stream and renders it like a Markdown postable. It then sends as many text messages as LINE's 5000-character limit needs, five to a request. The first request goes through the free Reply API when a reply token is fresh. The adapter drops nothing, however long the reply. If the stream fails partway, the adapter sends the text it has collected so far and then rethrows the stream's error, so the user keeps the partial reply and your handler still sees the failure. In a 1:1 chat, LINE's loading animation shows while the adapter collects the stream, renewed every 15 seconds until the stream ends. Call `thread.startTyping()` as well when your handler does other work before it starts streaming.

### Bursts of messages

A user who sends several photos at once produces several message events at the same moment. The Chat SDK's default is `concurrency: "drop"`, so the events after the first are discarded while a handler runs. The SDK offers other strategies. See the [Chat SDK concurrency docs](https://chat-sdk.dev/docs/concurrency). To tell which photos belong together, read `message.media.imageSet` on a `LineMessage` (see [Inbound media](#inbound-media)).

With `queue`, `debounce`, or `burst`, the SDK stores a waiting message in your state adapter. On `chat` 4.27.0 or later its attachments keep `fetchData()`, so a photo that waited still downloads. A state adapter that stores JSON, such as Redis or Postgres, hands the message back as a plain `Message`, so `message instanceof LineMessage` is false for it. Parse its raw event again to read the LINE fields:

```typescript
import type { LineMessageEvent } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  const lineMessage = bot
    .getAdapter("line")
    .parseMessage(message.raw as LineMessageEvent);
  console.log(lineMessage.media?.kind);
});
```

### Direct messages and mentions

A LINE thread whose source is a single user is a direct message, so `bot.onDirectMessage()` fires for 1:1 chats. That handler needs `chat` 4.20.0 or later. In groups and rooms, LINE delivers native mentions as structured data. The adapter parses them onto the message and sets `message.isMention` when someone mentions the bot, so `onNewMention()` works without any `@name` text matching. Each LINE conversation is its own Chat SDK channel, so `thread.channel.post()` sends to the same 1:1 chat, group, or room, and `thread.channel.setState()` keeps state for that conversation alone.

Inbound text messages are `LineMessage` instances. Each entry in `message.mentions` has a `type` of `user` or `all`, plus `index` and `length` for its position in the text. User mentions also carry `userId` and `isSelf` when the mentioned user has shared their profile with the channel:

```typescript
import { LineMessage } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  if (!(message instanceof LineMessage)) {
    return;
  }
  for (const mention of message.mentions) {
    console.log(mention.type, mention.userId, mention.isSelf);
  }
});
```

#### Messaging a user first

`openDM(userId)` returns the thread ID of the 1:1 chat with a LINE user, so the bot can write first, such as a reminder from a cron job:

```typescript
const threadId = await bot.getAdapter("line").openDM(userId);
await bot.thread(threadId).post("Your order has shipped");
```

`bot.thread()` needs `chat` 4.27.0 or later. On earlier versions, post with `bot.channel(threadId).post()`, since each LINE chat is its own channel.

Call the adapter, not `bot.openDM()`. The Chat SDK picks an adapter from the user ID's format and does not recognize LINE user IDs, so `bot.openDM()` and `bot.getUser()` throw a `ChatError` with code `UNKNOWN_USER_ID_FORMAT`.

The message goes out over the Push API, so it counts against the monthly quota. LINE delivers it only to a user who has added the bot as a friend and not blocked it. `openDM` throws a `ValidationError` for an ID that is not a LINE user ID, such as a group ID. If the adapter has not learned the bot's own ID yet, `openDM` fetches it from LINE first.

#### Looking up a user

`bot.getAdapter("line").getUser(userId)` returns the user's LINE profile:

- `fullName` is the LINE display name.
- `avatarUrl` is the profile picture, unset when the user has none.
- `userId` and `userName` are both the user ID, because LINE has no handle. `userName` matches `message.author.userName`.
- `isBot` is `false`. There is no `email`, because LINE does not share one.

It returns `null` when LINE will not share the profile: the user has not added the bot as a friend, has blocked it, or has not consented. See [Get profile](https://developers.line.biz/en/reference/messaging-api/#get-profile). Other errors from LINE throw as listed under [Errors from LINE](#errors-from-line), so a rate limit throws `AdapterRateLimitError`. It works on any `chat` version, because you call it on the adapter directly.

### Typing indicator

`thread.startTyping()` shows LINE's loading animation in a 1:1 chat for up to 20 seconds, or until the bot's next message arrives. LINE has no typing indicator in groups or rooms, so the call does nothing there. The call returns without waiting for LINE, so your handler starts its real work at once. The bot's next message waits for the request, so the animation never reappears after the reply. A failed request is logged at debug level and never throws. While `thread.post()` collects a stream, the adapter renews the animation until the stream ends.

### Read receipts

`await thread.markAsRead()` inside a handler marks the message the handler is running for as read, and `thread.markAsRead(message)` marks a given inbound message. Both need `chat` 4.38.0 or later. LINE marks that message and every earlier message in the chat as read, so marking the newest one is enough.

It only has an effect when Chat is turned on in the LINE Official Account Manager's Response settings. With Chat off, LINE marks messages read on its own. See [Mark messages as read](https://developers.line.biz/en/docs/messaging-api/mark-as-read/).

The adapter reads LINE's read token from the message itself and keeps no copy. A string message ID, a postback, or a message LINE sent without a token throws a `ValidationError` before calling LINE. A token LINE refuses comes back as a `ValidationError` with LINE's reason. `LineMessage.markAsReadToken` exposes the token for apps that call LINE directly.

### What LINE cannot do

LINE has no API to edit or delete a sent message or to add a reaction. `editMessage()`, `deleteMessage()`, `addReaction()`, and `removeReaction()` reject with the Chat SDK's `NotImplementedError`, so check for it with `instanceof` where you want to skip these calls on LINE.

LINE has no message history API either. The adapter has the Chat SDK keep history in your state adapter instead, starting when the bot receives its first message. `thread.messages` and `thread.refresh()` read from it, and by default the SDK keeps the newest 100 messages per thread for seven days. This needs `chat` 4.20.0 or later. On earlier versions both return no messages.

In groups and rooms, members who have not shared their profile with the channel all appear as the author `"unknown"`, so they share one author in that history.

### Posting LINE-native messages

The Chat SDK's `PostableMessage` type does not know about LINE's extra fields, so wrap LINE-native postables in `linePostable()` when calling `thread.post()`. The helper only narrows the static type. The adapter accepts these shapes at runtime either way.

LINE caps a text message at 5000 characters, counted in UTF-16 code units the way `String.prototype.length` counts them. The adapter splits longer text into several text messages on paragraph, line, word, or character boundaries, the same way it splits a streamed reply, and sends them five to a request. The first request goes through the Reply API when a reply token is fresh, and a `quoteToken` rides on the first message only. Markdown and AST postables are split after rendering.

Text with `mentions` or `emojis` is never split, because LINE positions them by offset inside one message. The adapter measures it after mention and emoji placeholders and brace escaping are applied, and throws a `ValidationError` instead of calling LINE when that passes the cap. A post whose text is empty, or renders to nothing, such as a lone `---`, also throws a `ValidationError` before the adapter calls LINE.

LINE displays no Markdown, so the adapter renders Markdown and AST postables as plain text. It drops emphasis and heading marks. Code keeps its exact text without fences, a link keeps its URL as `text (url)`, and list items keep their `-` or `1.` markers. A task list keeps its `[x]` and `[ ]` checkboxes, and a footnote keeps its `[1]` marker. Inside a table, a link or an image keeps its URL the way it does anywhere else. The adapter never reads inbound text as Markdown either, so `message.formatted` holds exactly what the user typed.

### Quoted replies

With `chat` 4.38.0 or later, `thread.reply(message, content)` quotes `message` natively:

```typescript
bot.onNewMention(async (thread, message) => {
  await thread.reply(message, "Got it");
});
```

LINE issues a quote token for inbound text, image, video, and sticker messages, and accepts one on text and sticker replies. A reply that renders to text or a sticker quotes its target. A card, Flex Message, image, video, audio, or location reply is sent unquoted, because LINE cannot quote from those. A reply to a message the adapter has no token for, such as the bot's own message, is sent unquoted too. None of these throw.

The adapter keeps each inbound quote token in your state adapter for seven days, keyed by thread and message, so any instance of your bot can quote it. That is one extra state write per quotable inbound message.

Every inbound text, image, video, and sticker message also carries its `quoteToken` itself. Passing it on a text postable is the explicit form, and an explicit `quoteToken` wins over the one `thread.reply()` looks up:

```typescript
import { LineMessage, linePostable } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  if (message instanceof LineMessage) {
    await thread.post(
      linePostable({
        text: "Replying to this one",
        quoteToken: message.quoteToken,
      })
    );
  }
});
```

`quoteToken` works on `text`, `raw`, `markdown`, and `ast` postables and survives both the Reply API and Push API paths. LINE cannot quote from a card or audio message, so combining those with a `quoteToken` throws a `ValidationError` rather than sending an unquoted message.

When an inbound message is itself quoting an earlier one, `message.quotedMessageId` holds LINE's ID for the message being quoted:

```typescript
bot.onSubscribedMessage(async (thread, message) => {
  if (message instanceof LineMessage && message.quotedMessageId) {
    console.log(message.text, "quotes", message.quotedMessageId);
  }
});
```

The two fields point in opposite directions: `quoteToken` is what you send back to quote _this_ message, while `quotedMessageId` identifies the older message _this one_ quotes. LINE omits `quotedMessageId` unless the sender actually quoted something. The adapter reports the ID and stops there, because LINE's API offers no way to fetch a message by ID, so resolving the quoted message means looking it up in whatever you stored yourself.

### Sending mentions

Mentions need stable character offsets, so the adapter accepts them on `text` and `raw` postables only. LINE renders them in group chats and multi-person chats, through the Reply API or Push API, with at most 20 mentions per message. Each segment selects the span of your text that LINE replaces with the mention:

```typescript
await thread.post(
  linePostable({
    text: "Hello @Alice, please review",
    mentions: [
      { index: 6, length: 6, userId: "U1234567890abcdef1234567890abcdef" },
    ],
  })
);

await thread.post(
  linePostable({
    text: "@everyone stand-up in 5",
    mentions: [{ all: true, index: 0, length: 9 }],
  })
);
```

The adapter encodes these as a LINE text message v2 with mention substitutions. Passing `mentions` on a Markdown, AST, card, Flex, audio, location, or sticker postable, in a 1:1 chat, or in a broadcast or multicast throws a `ValidationError`.

### Native emoji

LINE emoji are identified by a product ID and an emoji ID, not by a Unicode character. Put a `$` in the text where each one belongs and point an `emojis` entry at it:

```typescript
await thread.post(
  linePostable({
    text: "Ship it $",
    emojis: [
      { index: 8, productId: "5ac1bfd5040ab15980c9b435", emojiId: "001" },
    ],
  })
);
```

The adapter encodes this as a LINE text message v2, the same shape it already uses for mentions, so one message can carry both:

```typescript
await thread.post(
  linePostable({
    text: "@Alice $ nice work",
    mentions: [
      { index: 0, length: 6, userId: "U1234567890abcdef1234567890abcdef" },
    ],
    emojis: [
      { index: 7, productId: "5ac1bfd5040ab15980c9b435", emojiId: "001" },
    ],
  })
);
```

Each `index` must line up with a `$`, both identifiers must be non-empty, and no two substitutions may cover the same characters, whether they are mentions or emoji. LINE accepts at most 20 mentions and 20 emoji in one message. Anything else throws a `ValidationError` before the adapter calls LINE. Like mentions, emoji only work on `text` and `raw` postables, because a Markdown, AST, card, Flex, audio, location, or sticker postable has no stable character offsets to anchor them to.

Unlike mentions, emoji render everywhere: 1:1 chats, groups, rooms, and `broadcastMessages()` and `multicastMessages()` all take them.

Inbound, `message.emojis` lists the native emoji a user sent, each with `index`, `length`, `productId`, and `emojiId`. The adapter leaves `message.text` exactly as LINE sent it, emoji sequences and all, and drops a malformed entry rather than the whole message:

```typescript
bot.onSubscribedMessage(async (thread, message) => {
  if (message instanceof LineMessage) {
    for (const emoji of message.emojis) {
      console.log(emoji.productId, emoji.emojiId);
    }
  }
});
```

The Chat SDK's `emoji` helper (`emoji.thumbs_up`) is a different, Unicode-based set. The adapter sends it as the Unicode character in text, Markdown, streamed replies, and card text. A `text` or `raw` message with positioned `mentions` or `emojis` must use Unicode emoji directly. Converting a placeholder there would shift those positions, so the adapter throws a `ValidationError`.

### Flex Messages

A Chat SDK `card` element renders as a single bubble, with every card element in it, from fields and tables to charts and link buttons. Post `{ card, fallbackText }` to choose the text LINE shows in the notification and the chat list. Without it, the adapter builds that text from the card's title and content. A `flex` postable covers the rest of the Flex schema, including carousels, URI and datetime-picker actions, colors, and custom layout. The adapter sends `contents` to LINE untouched:

```typescript
await thread.post(
  linePostable({
    flex: {
      altText: "Your order shipped",
      contents: {
        type: "bubble",
        hero: {
          type: "image",
          url: "https://example.com/box.png",
          size: "full",
        },
        body: {
          type: "box",
          layout: "vertical",
          contents: [{ type: "text", text: "Arriving Friday", weight: "bold" }],
        },
        footer: {
          type: "box",
          layout: "vertical",
          contents: [
            {
              type: "button",
              style: "primary",
              action: {
                type: "uri",
                label: "Track",
                uri: "https://example.com/track/1",
              },
            },
          ],
        },
      },
    },
  })
);
```

`contents` takes a `bubble` or a `carousel`. `altText` is required and must not be blank. LINE caps it at 1500 characters and shows it in notifications and the chat list.

The adapter checks the envelope only. LINE validates the component tree itself, and you know which schema level your payload targets.

Like cards, Flex Messages cannot carry a `quoteToken` or `mentions`. Both combinations throw a `ValidationError`. Delivery uses the same reply-first, push-fallback path as text, and `broadcastMessages()` and `multicastMessages()` accept `flex` postables too.

### Buttons and postbacks

LINE reports a tap on a postback action as a postback webhook, and the adapter hands it to `bot.onAction()`. A card button arrives with its `id` as `event.actionId` and its `value` as `event.value`.

LINE has no dropdown, so a card's `select` or `radio_select` renders as one button per option, with the element's label directly above its buttons. The `initialOption` uses the primary button style. An option's `description`, the `placeholder`, and `optional` are not shown. A tap arrives at `bot.onAction()` with the element's `id` as `event.actionId` and the option's `value` as `event.value`. A select with many long options can push the card over LINE's 30 KB bubble limit, and LINE then rejects the message.

Any other postback data, from a `postback` action in a `flex` postable, a rich menu, or a quick reply, arrives unchanged as `event.actionId`. To make such an action arrive like a card button instead, build its `data` with `serializePostbackData(id, value)`. The adapter reads data in that `id=…&v=…` form as an ID and a value.

A datetime picker's choice arrives as `event.value`, in LINE's `date`, `time`, or `datetime` format, ahead of any encoded value. `event.raw` holds the whole LINE postback event:

```typescript
import { serializePostbackData } from "chat-adapter-line";

const pickDay = {
  type: "datetimepicker",
  label: "Pick a day",
  mode: "date",
  data: serializePostbackData("delivery-day"),
};

bot.onAction("delivery-day", async (event) => {
  await event.thread?.post(`Delivering on ${event.value}`);
});
```

A rich menu switch action arrives at `bot.onAction()` like any other postback, with its `data` as `event.actionId`. To read the result, cast `event.raw` to `LinePostbackEvent`. Its `postback.params` holds the switch's `status`: `SUCCESS`, `RICHMENU_ALIAS_ID_NOTFOUND`, `RICHMENU_NOTFOUND`, or `FAILED`. When the switch worked, it also holds `newRichMenuAliasId`.

### Generative UI with json-render

[`@json-render/chat`](https://vercel.com/changelog/json-render-and-chat-sdk-agents) turns a model's JSON spec into a Chat SDK card, and the adapter sends that card as a Flex Message. json-render needs `chat` 4.43.0 or later. Titles, subtitles, images, text, fields, dividers, tables, charts, and buttons all render in the bubble. A table becomes a grid of rows, and a chart becomes its title over a table of its values, because LINE has no chart component. A link button opens its URL, and a button marked `disabled` is left out, because LINE has no disabled state.

`streamCard()` posts a partial card and then edits it as the model writes. LINE cannot edit a sent message, so the first edit rejects with `NotImplementedError` after a half-built card has already gone out. Pass an `updateIntervalMs` of `Infinity` instead. `streamCard()` then skips every partial card and posts the finished one once:

```typescript
import { defineCatalog } from "@json-render/core";
import {
  schema,
  standardComponentDefinitions,
  streamCard,
} from "@json-render/chat";
import { streamText } from "ai";

const catalog = defineCatalog(schema, {
  components: standardComponentDefinitions,
});

bot.onDirectMessage(async (thread, message) => {
  await thread.startTyping();
  const result = streamText({
    model: "anthropic/claude-haiku-5.5",
    prompt: message.text,
    system: catalog.prompt(),
  });
  await streamCard(thread, result.textStream, {
    updateIntervalMs: Number.POSITIVE_INFINITY,
  });
});
```

If the finished spec is invalid, `streamCard()` throws a `CardSpecError` before anything is sent, so the reply token is still unused and you can retry. In a 1:1 chat, `startTyping()` shows LINE's loading animation while the model writes.

LINE does not cap rows or columns, but a phone-width bubble gets hard to read, and LINE rejects a bubble whose JSON is too large. Pass `limits` in the same options to have json-render reject an oversized spec, for example `{ tableColumns: 4, tableRows: 20 }`.

### Inbound media

An image, video, audio, or file message arrives with a Chat SDK attachment that fetches the content on demand, and with `message.media` describing it without fetching anything:

```typescript
import { LineMessage } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  if (!(message instanceof LineMessage) || !message.media) {
    return;
  }

  const { kind, fileName, fileSize, duration } = message.media;
  console.log(kind, fileName, fileSize, duration);

  const [attachment] = message.attachments;
  const bytes = await attachment.fetchData?.();
});
```

What LINE reports depends on the message: a name and size for files, a duration for audio and video, and a `contentProvider` saying whether LINE hosts the file or the sender's own app does. `providerMessageId` is LINE's ID for the message, which is what the content is fetched by. Fields LINE omits, or reports in an unusable shape, are left off rather than guessed at, and a bad one never costs you the attachment.

When a user sends several photos at once, each image's `message.media.imageSet` holds the set's `id`, this image's `index` (from 1), and the `total`. LINE delivers the events in no particular order, and omits `index` and `total` for senders on LINE 11.15 or earlier for Android. Inside the handler above:

```typescript
const set = message.media?.imageSet;
if (set) {
  console.log(
    `photo ${set.index ?? "?"} of ${set.total ?? "?"} in set ${set.id}`
  );
}
```

The attachment itself now carries what the Chat SDK has slots for, so code that never touches `message.media` benefits too: `name` is the sender's file name instead of a synthetic one, `size` is the byte count, and `url` points at an externally hosted file. LINE serves its own uploads through an authenticated API rather than a public URL, so `url` stays unset for those and `fetchData()` remains the way to read them. Fetching is still deferred: nothing is downloaded while the webhook is parsed.

LINE needs time to prepare a large video or audio file before it can serve the bytes. Until it finishes, `fetchData()` rejects with an `AdapterError` whose `code` is `CONTENT_NOT_READY`, so catch it and call `fetchData()` again later.

`fetchData()` reads the content into memory, so it stops at `maxMediaBytes`, 200 MB by default, the largest content LINE documents. Larger content rejects with an `AdapterError` whose `code` is `CONTENT_TOO_LARGE`, before any bytes are read when LINE states the size up front. Raise the limit if your bot handles bigger files:

```typescript
const adapter = createLineAdapter({ maxMediaBytes: 500 * 1024 * 1024 });
```

For a file the sender's app hosts, `fetchData` is unset and `attachment.url` points at the sender-controlled file, so treat whatever it serves as untrusted input.

### Images and videos

Pass an `image` or `video` object with the media URL and a thumbnail to send a native LINE image or video message:

```typescript
await thread.post(
  linePostable({
    image: {
      originalContentUrl: "https://example.com/photo.jpg",
      previewImageUrl: "https://example.com/photo-thumb.jpg",
    },
  })
);

await thread.post(
  linePostable({
    video: {
      originalContentUrl: "https://example.com/clip.mp4",
      previewImageUrl: "https://example.com/clip-thumb.jpg",
    },
  })
);
```

LINE fetches both URLs itself rather than taking bytes from the bot, so each must be HTTPS and at most 2000 characters, and the host has to be reachable from the internet. A missing, non-HTTPS, or over-long URL throws a `ValidationError` before the adapter calls LINE. The adapter percent-encodes non-ASCII text and spaces in each URL, as LINE requires, so a URL with Thai text or spaces can be passed as it is, and a URL that is already encoded is left alone. The 2000-character limit applies to the encoded URL. Images and videos use the same reply-first, push-fallback delivery as text, and `broadcastMessages()` and `multicastMessages()` accept them too. LINE cannot quote from either, so a `quoteToken`, `mentions`, or `emojis` on one throws, as it does on a card.

Hosting and transcoding are yours to handle. The adapter never uploads a file or generates a thumbnail.

### Audio messages

Pass an `audio` object with an HTTPS URL and the length in milliseconds to send a native LINE audio message:

```typescript
await thread.post(
  linePostable({
    audio: {
      originalContentUrl: "https://example.com/audio.m4a",
      duration: 12_000,
    },
  })
);
```

The URL must be HTTPS and at most 2000 characters, and the duration a positive integer. Audio uses the same reply-first, push-fallback delivery as text.

### Stickers

A sticker message arrives with `message.sticker`, and a `sticker` postable sends one back. Passing the inbound sticker straight through echoes it:

```typescript
import { LineMessage, linePostable } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  if (message instanceof LineMessage && message.sticker) {
    await thread.post(
      linePostable({
        sticker: message.sticker,
        quoteToken: message.quoteToken,
      })
    );
  }
});
```

Alongside `packageId` and `stickerId`, an inbound sticker carries `resourceType`, up to 15 `keywords` describing the sticker, and the `text` the sender typed on a personalized sticker. Classify a sticker from those fields instead of reading the raw webhook payload. Webhook parsing never downloads or transforms the sticker image.

A bot can only send the stickers in [LINE's sticker definitions](https://developers.line.biz/en/docs/messaging-api/sticker-list/), so both IDs must be decimal strings and the adapter rejects anything else before calling LINE. It also rejects the four resource types LINE renders from text the sender typed, `CUSTOM`, `MESSAGE`, `NAME_TEXT`, and `PER_STICKER_TEXT`, rather than sending a different sticker under the same IDs. Stickers use the same reply-first, push-fallback delivery as text, and `broadcastMessages()` and `multicastMessages()` accept them too. Unlike a card or audio message, a sticker can carry a `quoteToken`; `mentions` throws a `ValidationError`.

### Location messages

A location message arrives with `message.location`, and a `location` postable sends a pin back:

```typescript
import { LineMessage, linePostable } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  if (message instanceof LineMessage && message.location) {
    const { latitude, longitude } = message.location;
    await thread.post(
      linePostable({
        location: {
          title: "Our office",
          address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
          latitude,
          longitude,
        },
      })
    );
  }
});
```

LINE always sends the coordinates on an inbound location, and leaves `title` and `address` optional, because a sender can drop a pin without naming it. Coordinates outside the geographic ranges leave `message.location` unset rather than arriving as a place that looks valid. Webhook parsing makes no geocoding, map, or tile request.

Sending needs all four fields: `title` and `address` must be non-blank and at most 100 characters, `latitude` must fall between -90 and 90, and `longitude` between -180 and 180. Anything else throws a `ValidationError` before the adapter calls LINE. Locations use the same reply-first, push-fallback delivery as text, and `broadcastMessages()` and `multicastMessages()` accept them too. A LINE location message has no room for a quote, so a `quoteToken` or `mentions` on a `location` postable throws, as it does on a card.

### Lifecycle events

LINE reports who the bot can reach through `follow`, `unfollow`, `join`, `leave`, `memberJoined`, and `memberLeft` events. These are not messages, so they never reach `onMessage()` and are never turned into synthetic text. Subscribe to them on the adapter:

```typescript
const adapter = createLineAdapter();

const stop = adapter.onLifecycleEvent(async (event) => {
  switch (event.type) {
    case "follow":
      await adapter.postMessage(event.threadId, "Thanks for adding me");
      break;
    case "memberJoined":
      console.log("joined", event.members, "in", event.threadId);
      break;
    default:
      console.log(event.type, event.sourceType, event.sourceId);
  }
});
```

Every event carries `type`, `threadId`, `sourceType`, `sourceId`, `timestamp`, `webhookEventId`, `mode`, `isRedelivery`, and the untouched `raw` event. `userId` is set when LINE identifies the acting user, `members` lists who joined or left, `isUnblocked` says whether a `follow` came from an unblock, and `replyToken` is present only on `follow`, `join`, and `memberJoined`, the three events LINE issues one for.

`onLifecycleEvent()` returns a function that unsubscribes that handler. Every registered handler sees every event. A handler that throws or rejects is logged and does not stop the others or change the webhook response, which stays `200`.

The webhook answers before your handlers finish. On a serverless host, pass `waitUntil` in the webhook options, as you would for message handlers. The adapter hands it each handler's work, so the runtime keeps running until the handler settles:

```typescript
import { after } from "next/server";

export const POST = (request: Request) =>
  bot.webhooks.line(request, { waitUntil: (task) => after(() => task) });
```

LINE issues a reply token with `follow`, `join`, and `memberJoined`, and the adapter stores it, so a welcome message sent from the handler goes out over the free Reply API instead of the quota-metered Push API.

Two behaviors differ from message delivery on purpose. A redelivered lifecycle event is still delivered, with `isRedelivery` set, because a missed `unfollow` cannot be recovered the way a missed message can be resent. A standby-mode event is delivered too, with `mode` set to `standby`. Filter on those fields, and deduplicate on `webhookEventId`, which is unique per event. LINE keeps the same ID when it redelivers an event.

#### Welcoming members with `onMemberJoinedChannel`

A `join` and a `memberJoined` event also reach the Chat SDK's cross-platform `onMemberJoinedChannel()`, so a welcome written for Slack or Teams works on LINE too:

```typescript
bot.onMemberJoinedChannel(async (event) => {
  await bot.channel(event.channelId).post("Welcome!");
});
```

`memberJoined` calls the handler once for each new member, with that member's `userId`. A member LINE does not identify is skipped. `join`, which LINE sends when the bot is added to a group or room, calls it once with the bot's own ID as `userId`, as Slack does. Compare it with `event.adapter.botUserId` to tell the bot from a person. LINE sends no inviter, so `inviterId` is never set. Each group or room is its own channel, so `event.channelId` names that conversation.

LINE sends one reply token per event, so the first post for that event goes out over the free Reply API. A later post, such as the second welcome when two people join at once, uses another unused token from the same conversation when one is still fresh, and otherwise goes out over the quota-metered Push API. Unlike `onLifecycleEvent()`, this handler never sees a redelivered or standby-mode event, because the Chat SDK does not deduplicate and a repeated welcome annoys people. `leave` and `memberLeft` are not routed, so use `onLifecycleEvent()` for them.

### Unsent messages

When a user unsends a message, LINE sends an `unsend` event and asks bots to make sure the message [can't be seen or used in the future](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#webhook-unsend-message). The adapter hands that event to the Chat SDK's `bot.onMessageDeleted()`. This needs `chat` 4.37.0 or later. On earlier versions the adapter drops the event, as it always did.

`event.messageId` is LINE's message ID, not the `message.id` your message handler saw. A message's `id` is its webhook event ID, and LINE names an unsent message only by its own ID. Keep LINE's ID when you store a message, then delete by it:

```typescript
import type { LineMessageEvent } from "chat-adapter-line";

bot.onSubscribedMessage(async (thread, message) => {
  const lineMessageId = (message.raw as LineMessageEvent).message.id;
  await db.saveMessage({ lineMessageId, text: message.text });
});

bot.onMessageDeleted(async (event) => {
  if (event.adapter.name === "line") {
    await db.deleteMessage({ lineMessageId: event.messageId });
  }
});
```

`event.threadId` and `event.channelId` name the conversation the message was sent in, `event.deletedAt` is when the user unsent it, and `event.raw` is LINE's untouched event. The event has no `previousMessage`, because LINE sends no content with an unsend. Redelivered and standby-mode unsends are delivered too, as lifecycle events are, so make the delete safe to run twice. A handler that throws is logged and does not change the webhook response.

The Chat SDK's own thread history still keeps the unsent text, and `thread.messages` returns it until that history expires, after seven days by default. The SDK has no way to delete one message from its history. If unsent text must never reach an AI prompt, build the prompt from your own store rather than from `thread.messages`.

### Broadcast and multicast

`broadcastMessages()` sends to every follower of the channel and `multicastMessages()` sends to up to 500 user IDs. Both accept a single postable or an array of up to five, reuse the same conversion as `postMessage()`, and never consume a reply token:

```typescript
const adapter = createLineAdapter();

const { requestId } = await adapter.broadcastMessages("New release is out", {
  retryKey: crypto.randomUUID(),
});

await adapter.multicastMessages(
  ["U1234567890abcdef1234567890abcdef", "U2345678901abcdef2345678901abcdef"],
  [{ markdown: "**Reminder**: stand-up at 10" }, "See you there"],
  { retryKey: crypto.randomUUID(), notificationDisabled: true }
);
```

The adapter forwards `retryKey` as `X-Line-Retry-Key`. Reuse the same key when you retry a request whose outcome you don't know, and LINE delivers it once.

Before calling LINE, the adapter validates user IDs, the retry key, and the five-message limit, and throws instead of truncating. LINE's errors become the shared error classes listed under [Errors from LINE](#errors-from-line). The returned `requestId` is LINE's `X-Line-Request-Id`, which you can use to reconcile the submission.

## API reference

Every export, option, and adapter member, one line each, with a link to the section that explains it.

### createLineAdapter options

`createLineAdapter()` throws a `ValidationError` that names each missing credential. `new LineAdapter(config)` takes the same options but reads no environment variables.

| Option               | Type     | Default                     | Notes                                                                                                                                                          |
| -------------------- | -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channelAccessToken` | `string` | `LINE_CHANNEL_ACCESS_TOKEN` | Required.                                                                                                                                                      |
| `channelSecret`      | `string` | `LINE_CHANNEL_SECRET`       | Required. The adapter checks every webhook's signature with it.                                                                                                |
| `userName`           | `string` | `"line-bot"`                | The bot's name for the Chat SDK.                                                                                                                               |
| `logger`             | `Logger` | `ConsoleLogger`             | Used until `Chat` initializes the adapter. From then on the adapter logs through `chat.getLogger("line")`.                                                     |
| `maxMediaBytes`      | `number` | 200 MB                      | The most bytes `fetchData()` reads for one inbound file. Anything but a positive whole number throws a `ValidationError`. See [Inbound media](#inbound-media). |

### LineAdapter methods

These are LINE's own, outside the Chat SDK's `Adapter` interface. Call them on the adapter, such as `bot.getAdapter("line")`.

| Method              | Purpose                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onLifecycleEvent`  | Subscribes a handler to follow, unfollow, join, leave, member-joined, and member-left events, and returns a function that unsubscribes it. See [Lifecycle events](#lifecycle-events). |
| `broadcastMessages` | Sends up to five postables to every follower. See [Broadcast and multicast](#broadcast-and-multicast).                                                                                |
| `multicastMessages` | Sends up to five postables to up to 500 user IDs. See [Broadcast and multicast](#broadcast-and-multicast).                                                                            |
| `getLineClient`     | Returns the `@line/bot-sdk` `LineBotClient` for calls the adapter does not wrap. Its errors skip the mapping in [Errors from LINE](#errors-from-line), and its calls are not logged.  |
| `getClient`         | Deprecated. Use `getLineClient()`.                                                                                                                                                    |

### Chat SDK adapter members

`LineAdapter` implements these members of the Chat SDK's `Adapter` interface. The SDK calls them for you, and a member it calls only from a later `chat` release says so in its linked section.

| Member                                                             | On LINE                                                                                                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                                             | Always `"line"`.                                                                                                                                                                 |
| `userName`                                                         | The `userName` option.                                                                                                                                                           |
| `botUserId`                                                        | The bot's LINE user ID, unset until the adapter fetches it from LINE or reads it from the first webhook. See [Welcoming members](#welcoming-members-with-onmemberjoinedchannel). |
| `persistThreadHistory` / `persistMessageHistory`                   | Both `true`, so the Chat SDK keeps history in your state adapter. See [What LINE cannot do](#what-line-cannot-do).                                                               |
| `initialize`                                                       | Switches to the `Chat` logger and fetches the bot's user ID. A failed fetch is logged, never thrown.                                                                             |
| `disconnect`                                                       | Drops the adapter's reference to `Chat`.                                                                                                                                         |
| `handleWebhook`                                                    | Answers 401 for a bad signature, 400 for a body that is not JSON, and 200 otherwise. See [Connect the webhook](#connect-the-webhook).                                            |
| `parseMessage`                                                     | Turns a LINE message event into a `LineMessage`. See [Bursts of messages](#bursts-of-messages).                                                                                  |
| `postMessage`                                                      | Sends a postable through the Reply API when a token is fresh, else the Push API. See [Reply-token-first sending](#reply-token-first-sending).                                    |
| `reply`                                                            | Backs `thread.reply()` and quotes the target where LINE allows it. See [Quoted replies](#quoted-replies).                                                                        |
| `stream`                                                           | Collects a text stream and sends it as text messages. See [Streaming replies](#streaming-replies).                                                                               |
| `startTyping`                                                      | Shows LINE's loading animation in a 1:1 chat. See [Typing indicator](#typing-indicator).                                                                                         |
| `markAsRead`                                                       | Backs `thread.markAsRead()`. See [Read receipts](#read-receipts).                                                                                                                |
| `openDM`                                                           | Returns the thread ID of the 1:1 chat with a LINE user. See [Messaging a user first](#messaging-a-user-first).                                                                   |
| `getUser`                                                          | Returns a user's LINE profile, or `null` when LINE will not share it. See [Looking up a user](#looking-up-a-user).                                                               |
| `fetchThread`                                                      | Returns thread info with the user's display name or the group's name, cached for five minutes.                                                                                   |
| `fetchMessages`                                                    | Returns no messages, because LINE has no history API. See [What LINE cannot do](#what-line-cannot-do).                                                                           |
| `editMessage` / `deleteMessage` / `addReaction` / `removeReaction` | Reject with `NotImplementedError`. See [What LINE cannot do](#what-line-cannot-do).                                                                                              |
| `rehydrateAttachment`                                              | Gives a queued message's media attachment its `fetchData()` back. See [Bursts of messages](#bursts-of-messages).                                                                 |
| `renderFormatted`                                                  | Renders a Chat SDK Markdown AST as the plain text LINE shows.                                                                                                                    |
| `encodeThreadId` / `decodeThreadId`                                | Build a thread ID with the bot's channel ID, or parse one. `encodeThreadId` throws until the adapter knows that ID.                                                              |
| `channelIdFromThreadId`                                            | Returns the thread ID, because each LINE chat is its own channel. See [Direct messages and mentions](#direct-messages-and-mentions).                                             |
| `isDM`                                                             | Whether a thread is a 1:1 chat.                                                                                                                                                  |

### Exports

| Export                                              | Purpose                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createLineAdapter`                                 | Creates a `LineAdapter`, reading credentials from environment variables when you don't pass them. See [createLineAdapter options](#createlineadapter-options).                                                                                                                                                                  |
| `LineAdapter`                                       | The adapter class, with the members listed above.                                                                                                                                                                                                                                                                               |
| `LineMessage`                                       | An inbound message with the LINE fields `Message` has no slot for: [`mentions`](#direct-messages-and-mentions), [`emojis`](#native-emoji), [`quoteToken` and `quotedMessageId`](#quoted-replies), [`markAsReadToken`](#read-receipts), [`media`](#inbound-media), [`sticker`](#stickers), and [`location`](#location-messages). |
| `LineFormatConverter`                               | Converts between LINE text and the Chat SDK's Markdown AST. Inbound text is taken literally, and outbound Markdown is flattened to plain text.                                                                                                                                                                                  |
| `encodeThreadId` / `decodeThreadId`                 | Build or parse a thread ID of the form `line:<channelId>:<sourceType>:<sourceId>`. `decodeThreadId` throws a `ValidationError` for anything else.                                                                                                                                                                               |
| `isDM`                                              | Whether a thread ID names a 1:1 chat. It returns `false` for a thread ID that does not parse.                                                                                                                                                                                                                                   |
| `sourceIdFrom`                                      | Reads the user, group, or room ID from a webhook event's `source`, or `undefined` when LINE omits it.                                                                                                                                                                                                                           |
| `toPlainText`                                       | Converts Markdown to the plain text LINE shows. See [Posting LINE-native messages](#posting-line-native-messages).                                                                                                                                                                                                              |
| `linePostable`                                      | Types a LINE-native postable for `thread.post()` and changes nothing at runtime. See [Posting LINE-native messages](#posting-line-native-messages).                                                                                                                                                                             |
| `toLineMessages`                                    | Converts one postable into the LINE message objects the adapter would send.                                                                                                                                                                                                                                                     |
| `buildTextMessage`                                  | Builds a LINE text message, as `textV2` when it carries mentions or emoji. See [Sending mentions](#sending-mentions).                                                                                                                                                                                                           |
| `buildFlexMessage`                                  | Builds a Flex Message from a Chat SDK card. See [Flex Messages](#flex-messages).                                                                                                                                                                                                                                                |
| `buildNativeFlexMessage`                            | Wraps your own Flex payload in a Flex Message and checks only the envelope. See [Flex Messages](#flex-messages).                                                                                                                                                                                                                |
| `serializePostbackData` / `deserializePostbackData` | Encode a button ID and value as postback data, or read them back. See [Buttons and postbacks](#buttons-and-postbacks).                                                                                                                                                                                                          |
| `buildMediaMessage` / `buildAudioMessage`           | Build an image or video message, or an audio message. See [Images and videos](#images-and-videos) and [Audio messages](#audio-messages).                                                                                                                                                                                        |
| `parseInboundMedia`                                 | Reads the metadata of an inbound image, video, audio, or file message. See [Inbound media](#inbound-media).                                                                                                                                                                                                                     |
| `buildStickerMessage` / `parseInboundSticker`       | Build a sticker message, or read the sticker off an inbound one. See [Stickers](#stickers).                                                                                                                                                                                                                                     |
| `buildLocationMessage` / `parseInboundLocation`     | Build a location message, or read the place off an inbound one. See [Location messages](#location-messages).                                                                                                                                                                                                                    |
| `parseInboundEmojis`                                | Reads the native emoji off an inbound text message. See [Native emoji](#native-emoji).                                                                                                                                                                                                                                          |
| `isLifecycleEvent` / `toLifecycleEvent`             | Recognize a lifecycle event in a raw webhook payload, and flatten it to the shape `onLifecycleEvent()` handlers receive. See [Lifecycle events](#lifecycle-events).                                                                                                                                                             |

The package also exports the TypeScript types for its options, events, and postables, such as `LineAdapterConfig`, `LineMessageData`, `LineLifecycleEvent`, and `LinePostableMessage`. [`src/index.ts`](./src/index.ts) lists them all.

## License

[MIT](./LICENSE)

## Run benchmarks

This package includes targeted benchmarks for hot paths:

- Markdown normalization (`toPlainText`)
- Thread ID encode and decode
- Webhook signature verification and parsing

Run benchmarks:

```bash
bun run benchmark
```

Export JSON results:

```bash
bun run benchmark:json
```
