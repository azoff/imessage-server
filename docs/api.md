# API

imessage-server speaks the [BlueBubbles server](https://bluebubbles.app) API,
the subset the BlueBubbles Android app (2.2.x) uses, so that app works against
it unchanged. Any other client can use the same REST and socket.io surface.

## Auth

Every route needs the password (`BB_PASSWORD`), including `/api/v1/ping` and
the socket.io handshake. Send it any of these ways:

| Where | Form |
| --- | --- |
| Query | `?guid=<password>` (what BlueBubbles sends) or `?password=<password>` |
| Header | `X-BB-Password: <password>` |
| Header | `Authorization: Bearer <password>` |

A header keeps the password out of proxy logs; prefer it when your client can
set one. socket.io takes the same query parameters or headers on its
connection request.

Limits per client IP (HTTP 429): 6,000 authenticated requests a minute
(`REQUESTS_PER_MINUTE`; a phone's full sync makes several per chat), 120 a
minute without the password, and 10 wrong passwords in 10 minutes block the IP
for 15 minutes.

## Responses

```json
{ "status": 200, "message": "Success", "data": ..., "metadata": { ... } }
```

Errors carry `status`, `message` and `error: { type, message }`. Times are
milliseconds since the Unix epoch.

## Addresses and chats

- Handles are E.164 phone numbers (`+15555550123`) or lowercase email addresses.
- A one-to-one chat's guid is `iMessage;-;<address>`; a group's is
  `iMessage;+;<group id>`.
- **Self-chat:** messages to yourself live in `iMessage;-;<your own handle>`,
  for example `iMessage;-;+15555550100`. `GET /api/v1/server/info` lists your
  handles under `handles` (as `tel:` / `mailto:` URIs).

## REST

All under `/api/v1` unless noted.

### Server

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/ping` | `data: "pong"` |
| GET | `/server/info` | `helper_connected` is true when the engine is signed in. Extras: `engine_state`, `engine_detail`, `handles` |
| GET | `/server/statistics/totals` | handle, message, chat, attachment counts |
| GET | `/fcm/client` | the Firebase client config, or 500 "Google Services file not found." without Firebase |
| POST | `/fcm/device` | `{ name, identifier }`: register an FCM token |

### Chats

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/chat/count` | |
| POST | `/chat/query` | `{ limit, offset, with: ["lastMessage", "participants"] }` |
| GET | `/chat/:guid` | |
| PUT | `/chat/:guid` | `{ displayName }`: rename a group, sent to everyone (an empty name removes it); emits `group-name-change` |
| GET | `/chat/:guid/message` | `?limit&offset&after&before&sort` |
| POST | `/chat/new` | `{ addresses: [...], message }`: start a chat (and send the first message) |
| POST | `/chat/:guid/read`, `/chat/:guid/unread` | tells the other clients (`chat-read-status-changed`); `/read` sends a read receipt only with `READ_RECEIPTS=1` |
| POST / DELETE | `/chat/:guid/typing` | start / stop our typing indicator |
| GET | `/chat/:guid/share/contact/status` | always `false`: there is no name and photo to share |

### Messages

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/message/count`, `/message/count/updated`, `/message/count/me` | `?after&before` |
| POST | `/message/query` | `{ chatGuid?, after?, before?, where?, limit?, offset?, sort? }`. `where` takes the app's shapes only: `message.ROWID` compared to a value (its incremental sync), `message.guid IN (...)`, and its search: `message.text LIKE :term` (case-insensitive in any script), `message.associated_message_guid IS NULL`, `chat.guid = :guid`, `handle.id = :addr` and `message.is_from_me = :isFromMe`; others are ignored. `after` and `before` compare the send time (`dateCreated`, ms), as BlueBubbles Server does, so imported history never shows up in a catch-up. `dateField` compares another date: `updated` (delivered or read), `edited` or `retracted`. Each message includes `chats` |
| GET | `/message/:guid` | |
| POST | `/message/text` | `{ chatGuid, message, tempGuid?, subject?, effectId?, selectedMessageGuid?, partIndex? }`. The echo carries `tempGuid` |
| POST | `/message/attachment` | multipart: `attachment` file, `chatGuid`, `tempGuid`, `name`, and optionally `subject`, `effectId`, `selectedMessageGuid`, `partIndex` |
| POST | `/message/attachment/chunk` | the same for a big file, in slices of up to 100 MB: multipart `chunk` file, `attachmentGuid` (any id, the same for every slice; also the `tempGuid`), `chunkIndex`, `totalChunks` (up to 100) and the fields above. The slice with `isComplete=true` sends the message and returns it. A resent slice replaces the first |
| POST | `/message/multipart` | `{ chatGuid, parts, tempGuid?, subject?, effectId?, selectedMessageGuid?, partIndex? }`: formatted text, mentions, or several files as one message. A part is `{ partIndex, text, mention?: address, textFormatting?: [{ start, length, styles?: [bold, italic, underline, strikethrough], effect? }] }` or `{ partIndex, attachment: path, name? }`, its path from `/attachment/upload`. `effect` is big, small, shake, nod, explode, ripple, bloom or jitter, and wins over styles. Offsets are UTF-16. Parts of one bubble share a `partIndex` |
| POST | `/message/react` | `{ chatGuid, selectedMessageGuid, selectedMessageText?, reaction, partIndex?, emoji? }`. `reaction` is love, like, dislike, laugh, emphasize or question (prefix `-` to remove); an emoji tapback is `reaction: "emoji"` plus `emoji` |
| POST | `/message/:guid/edit` | `{ editedMessage, partIndex? }` |
| POST | `/message/:guid/unsend` | `{ partIndex? }` |
| GET / POST | `/message/schedule` | list / create: `{ type: "send-message", payload: { chatGuid, message }, scheduledFor, schedule: { type: "once" } }`, or `{ type: "recurring", interval, intervalType: hourly…yearly }` |
| PUT / DELETE | `/message/schedule/:id` | |

### Attachments

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/attachment/count` | |
| POST | `/attachment/upload` | multipart `attachment`: kept for a `/message/multipart` within a day. `data.path` names it there, once |
| GET | `/attachment/:guid` | metadata |
| GET | `/attachment/:guid/download` | the file, in the full version the sender's iPhone uploaded (messages also carry a small preview, used only if the full one can't be fetched). Big files (over 10 MB, mostly videos) are fetched right after their message arrives; a download asked for before that is done waits for it. HEIC photos go as-is to clients that read HEIC; clients that can't (header `X-Compatibility-Heic: 1`, or a browser other than Safari; `0` forces HEIC) get them as JPEG (PNG if see-through), converted on first request and kept, and see them listed as `image/jpeg` everywhere. `?original=true` always gets the HEIC. Voice messages (Opus in CAF, which only Apple plays) are listed and downloaded as AAC `.m4a` (`audio/mp4`) for every client, converted on first request and kept; `?original=true` gets the CAF |

### Handles

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/handle/count` | |
| POST | `/handle/query` | |
| GET | `/handle/:address` | |
| GET | `/handle/availability/imessage`, `/handle/availability/facetime` | `?address=`: is it reachable on iMessage / FaceTime |
| GET | `/handle/:address/focus` | `silenced` while the contact's Focus holds notifications (only for contacts who share their Focus status), else `none` |

### Contacts

The server has no address book of its own. The Android app uploads the phone's
(Settings > Contacts: upload, or automatically), and desktop clients, which have
none, read it back.

| Method | Path | Notes |
|---|---|---|
| GET | `/contact` | Everything; or a page with `?limit=&offset=` (at most 1000). `extraProperties=avatar` |
| POST | `/contact/query` | `{ addresses }`: the contacts holding any of them |
| POST | `/contact` | `[contact]`: create; an `externalId` already stored updates it. An upload with no `externalId`s (the released app) replaces the untagged contacts |
| PUT | `/contact` | `[contact with id]`: update |
| DELETE | `/contact` | `[{ id }]` |

### iCloud account

| Method | Path | Notes |
|---|---|---|
| GET | `/icloud/account` | The app's profile page: own handles as `vetted_aliases`, connection status, `active_alias` |
| GET | `/icloud/contact` | `{}`: the account's own contact card isn't available |
| POST | `/icloud/account/alias` | `{ alias }`: one of the account's handles, the handle every one-to-one chat sends from (default: our phone number). A group keeps the handle its members know us by |

### FaceTime

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/facetime/answer/:uuid` | `data.link`: a join link for the ringing call; the browser's request to join is approved automatically |
| POST | `/facetime/leave/:uuid`, `/facetime/decline/:uuid` | |
| POST | `/api/v2/facetime/call` | `{ addresses: [address], video? }` → `{ link: { url }, call: { call_uuid, status, is_video, address } }` |

### Mac-only features

The app asks any v2 server about these. They answer that there are none.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v2/server/subscription` | `tier: null` |
| GET | `/api/v2/sticker`, `/api/v2/genmoji/library` | empty lists, with a `reason` in `metadata` |
| GET | `/api/v2/genmoji/status` | `available: false` |

### Find My

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/icloud/findmy/devices`, `/icloud/findmy/friends` | |
| POST | `/icloud/findmy/devices/refresh`, `/icloud/findmy/friends/refresh` | |

### Setup (imessage-server only)

Used by `/setup` and the phone-setup app: `GET /setup/status`,
`POST /setup/phone/gateway {mccmnc}`, `POST /setup/phone {response}`,
`POST /setup/phone/skip`, `POST /setup/login {username, password}`,
`POST /setup/2fa {code}`.

Message history (Messages in iCloud): `GET /setup/icloud` (joined, import
phase and counts), `GET /setup/icloud/devices` (trusted devices that can
approve this one), `POST /setup/icloud/join {device, passcode}`,
`POST /setup/icloud/import {days?}` (the window in days, 0 = everything; it's
kept for later runs, starting from the engine's `HISTORY_DAYS`, default 365).
Imported messages older than the window are removed when an import starts. `GET /setup/icloud` also reports why records were skipped (`skipped`: event, sticker, empty, tapback, no-chat, error). Imported messages don't emit socket events or
pushes; clients get them on their next sync (they carry a fresh
`dateUpdated`). An imported attachment's first `GET /attachment/:guid/download`
fetches it from iCloud, which can take a while for large videos.

## socket.io events

Connect to the server's root with the password (see Auth). Events go to every
connected client, and through Firebase to registered devices.

| Event | Payload |
| --- | --- |
| `new-message` | a message object (below). Our own sends echo here too, with `tempGuid` |
| `updated-message` | a message object: delivered, read, edited, unsent, failed (`error` > 0) |
| `typing-indicator` | `{ display: boolean, guid: <chat guid> }` |
| `chat-read-status-changed` | `{ chatGuid, read }` |
| `group-name-change` | a message object with `groupTitle` |
| `ft-call-status-changed` | `{ uuid, status_id, status, handle: { address }, address, is_audio }`. `status_id` 4 rings, 1 answered, 6 ended |

Participant changes in a group arrive as a `new-message` with `itemType: 1`.

### Message object

```json
{
  "guid": "4F0D…",
  "text": "hi",
  "subject": null,
  "isFromMe": false,
  "handle": { "address": "+15555550123", "service": "iMessage" },
  "dateCreated": 1765276800000,
  "dateDelivered": null,
  "dateRead": null,
  "dateEdited": null,
  "associatedMessageGuid": null,
  "associatedMessageType": null,
  "threadOriginatorGuid": null,
  "itemType": 0,
  "groupTitle": null,
  "error": 0,
  "attachments": [ { "guid": "…", "mimeType": "image/jpeg", "transferName": "IMG_0001.jpeg", "totalBytes": 123456 } ],
  "chats": [ { "guid": "iMessage;-;+15555550123", "style": 45, "participants": [ … ] } ],
  "tempGuid": "only on the echo of our own send"
}
```

Tapbacks are messages whose `associatedMessageGuid` is `p:<part>/<target guid>`
and whose `associatedMessageType` is the reaction (a `-` prefix removes it). An emoji
tapback has Messages' own type, `2006` (`3006` removes it), and the emoji in
`associatedMessageEmoji`. Clients that can't read HEIC (the desktop apps) can't name
those either, so they get a plain message reading "Reacted 🔥 to “…”".

`attributedBody` is null for plain messages. With formatting, mentions or several
files sent as one, it's `[{ string, runs: [{ range: [start, length], attributes }] }]`
with Messages' attribute names.
An unsend sets `dateEdited` and lists the part in
`messageSummaryInfo[0].retractedParts`.
