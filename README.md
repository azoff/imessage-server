# imessage-server

A self-hosted iMessage server for people who don't own a Mac or keep an
iPhone on. A small Linux box becomes one registered iMessage device for your
Apple ID, with your phone number and email addresses, and serves a
[BlueBubbles](https://bluebubbles.app)-compatible API. The BlueBubbles Android
app works against it as is, and so can your own scripts or bots.

- **iMessage:** text, attachments, tapbacks, replies, edits, unsends, typing,
  read and delivery receipts, group chats, scheduled messages.
- **FaceTime:** incoming calls ring in the client, and answering gives a web
  link to join; outgoing calls work the same way.
- **Find My:** devices and friends, where the account allows it.
- **History** in SQLite, attachments on disk, push through your own Firebase
  project when the client is closed.

## Status

Early (0.1). Proven on one deployment: registration through a self-hosted
relay (phone number plus email addresses), session restore, the BlueBubbles
Android app connecting, and the API's own test suite. Messaging, FaceTime and
Find My are implemented against the backend's bindings, but haven't had much
real-world use yet. Issues and fixes welcome.

Not there yet:

- **Phone number re-validation.** Apple periodically wants the number
  confirmed again. The engine doesn't notice yet. The plan, and what to
  capture when it happens, is in [docs/phone-revalidation.md](docs/phone-revalidation.md).

History from Messages in iCloud (0.2.0) is new: on `/setup`, once signed in,
the server joins your iCloud Keychain with the passcode of a device already in
it (your iPhone, say), then imports chats and messages. Attachments stay in
iCloud until a client opens them. An import can be rerun; it fetches only what
changed. By default it keeps the last year (`HISTORY_DAYS`, or the choice on
the setup page): older records are skipped and earlier-imported ones removed.
It needs Messages in iCloud turned on for the Apple ID.

> [!WARNING]
> This is unofficial and reverse-engineered. It isn't affiliated with Apple,
> OpenBubbles or BlueBubbles, and Apple can change or block it at any time.
> Use it with your own account, on hardware you control.

## How it works

```
 clients ──https──▶ your TLS proxy ──▶ imessage-server ──▶ imessage-engine ──▶ Apple
 (BlueBubbles app,                     (Node: REST,        (headless OpenBubbles
  curl, bots)                           socket.io, SQLite,  backend: APNs, IDS,
                                        Firebase push)      MMCS, FaceTime)
                                                                 │
                     registration relay ◀── relay-proxy ◀────────┘ identity,
                               ▲                                   validation data
                  an iPhone running Validation Relay
```

- **imessage-engine** (`engine/`) hosts the
  [OpenBubbles](https://openbubbles.app) 2.0 desktop backend without its UI,
  through the backend's own Kotlin bindings to rustpush. It registers once,
  then only ever restores that session. Its Dockerfile downloads the official
  OpenBubbles Linux release, pinned by sha256. Nothing from OpenBubbles is in
  this repository; see [NOTICE](NOTICE).
- **imessage-server** (`server/`) is what clients talk to. It stores every
  message, serves the BlueBubbles REST API and socket.io events, runs
  scheduled messages and sends Firebase pushes.
- **relay-proxy** (`relay-proxy/`) sits between the engine and the
  registration relay. It answers the commands Validation Relay ignores with
  an immediate 401, so the relay never drops the iPhone. Apple's activation now refuses iPhone identities from
  software but takes Mac ones, so it gives the engine a stable iMac-style
  serial and device id for the relay iPhone, kept in `/data/registry.json`.
  Everything else passes through, and only the relay codes in
  `ALLOWED_CODES` are served. **Never delete the registry:** Apple activates
  each serial once.
- **phone-setup** (`phone-setup/`) is a small Android app that registers your
  phone number from the phone that has the SIM.

Apple only lets genuine Apple hardware register. The engine borrows that from
an old iPhone running [Validation
Relay](https://github.com/JJTech0130/validation-relay), reached through a
registration relay. One iPhone backs exactly one registered device, so this
server becomes *the* device for that relay: sign other OpenBubbles installs
out first.

## Requirements

- Docker with Compose, on an always-on x86-64 Linux host. The containers use about 200 MB of RAM.
- A public HTTPS hostname for the server, behind a TLS proxy that passes
  websockets and allows uploads (100 MB is plenty).
- A jailbroken or TrollStore-capable iPhone running Validation Relay, connected
  to a [registration-relay](https://github.com/beeper/registration-relay)
  over HTTPS. The relay must answer `activate` and `sign-data`, which
  Validation Relay ignores, with an immediate 401, as Beeper's hosted relay
  does. Otherwise the backend waits on them until the relay drops the iPhone.
  Beeper's hosted relay works, or run your own behind `relay-proxy`, which
  does that. Point `relay-proxy`'s `UPSTREAM` at the relay and the engine's
  `RELAY_HOST` at `http://relay-proxy:8080` on the private network.
- Optional: an Android phone with your SIM, to register the phone number.
- Optional: a Firebase project, for push to the BlueBubbles app.

## Run it

1. Copy [`docker-compose.example.yml`](docker-compose.example.yml) and set:

   | Variable | |
   | --- | --- |
   | `BB_PASSWORD` | the clients' password, 24+ characters. Letters and digits keep it URL-safe: `openssl rand -base64 48 \| tr -dc A-Za-z0-9 \| head -c 40` |
   | `IMESSAGE_ENGINE_TOKEN` | a second secret, shared by the two containers only |
   | `RELAY_HOST` | your registration relay's URL: https, or http to `relay-proxy` on the private network. Saved into the registration at sign-in (below) |
   | `RELAY_CODE` | the code Validation Relay shows on the iPhone |
   | `NOTICE_TOKEN` | optional: lets other services on the host post status notices to `imessage-server:1235/notice` (header `X-Notice-Token`, body `{"text": …}`). They arrive as texts from "Server notices", a local chat that never reaches Apple and can't be replied to |
   | `READ_RECEIPTS` | optional: `1` sends a read receipt when a client marks a chat read (the app's "Send Read Receipts"). Off, reading only syncs your own devices |
   | `HISTORY_DAYS` | optional: how far back the iCloud history import reaches by default (365; 0 = everything). The setup page can change it per run |

2. `docker compose up -d`, and point your TLS proxy at `imessage-server:1234`.
3. Register the phone number (below), or skip it at the setup page.
4. Open `https://<your host>/setup?guid=<BB_PASSWORD>`. The page drops the
   password from the address bar. Enter your Apple ID, then the 2FA code. That
   happens once: after that, restarts restore the session without 2FA.
5. In the BlueBubbles app: your server URL and the password.

The engine keeps its registration in its `/data` volume. **Never delete it:**
signing in again registers a new device. To start over on purpose, stop the
engine and move `/data/session` aside.

The registration also keeps the relay URL it signed in with (`host` in
`/data/session/hw_info.plist`): every later validation-data fetch uses that
one, not `RELAY_HOST`. To move the relay, stop the engine, back up that file,
change the `host` string, update `RELAY_HOST` to match, and start it again.

### Phone number

Apple registers a phone number by SMS. The phone texts a `REG-REQ` carrying
the engine's push token to Apple's gateway for its carrier, and Apple replies
with a signed `REG-RESP`. Some carriers, T-Mobile US among them, deliver that
reply as a hidden data SMS that no messaging app shows, so phone-setup does
the exchange:

1. Build it with the Android SDK command-line tools (`build-tools;37.0.0`,
   `platforms;android-36`, a JDK 17+): `phone-setup/build.sh`.
2. Install it: `adb install -r phone-setup/build/phone-setup.apk`.
3. Open **iMessage Phone Setup**, enter the server URL and password, and tap
   **Register this phone number**. It reads the carrier from the SIM, asks the
   server for the gateway and `REG-REQ`, sends the text, and posts Apple's
   reply back. The setup page then moves on to the Apple ID.

### Firebase (optional)

Without Firebase, the BlueBubbles app keeps a socket open. With it, the
server can push to the app while it's closed:

1. In a Firebase project, add an Android app with package
   `com.bluebubbles.messaging`, and download its `google-services.json`.
2. Project settings → Service accounts → Generate new private key, saved as
   `service-account.json`.
3. Put both in the server's `/firebase` volume and restart it.

## API

The BlueBubbles server API, plus a few setup routes. See
[docs/api.md](docs/api.md) for authentication, endpoints, socket.io events and
payloads.

## Security

- Every route needs the password, `/api/v1/ping` and the socket.io handshake
  included. Repeated wrong passwords get the client IP blocked for 15 minutes.
- The Apple ID password is held in memory during sign-in and never written to
  disk. 2FA codes and the relay code are never logged.
- The engine has no published port. Only the server talks to it, with
  `IMESSAGE_ENGINE_TOKEN`.

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Development

```sh
# server tests (Node 22)
cd server && npm ci && npm test
# engine: compiles against the pinned OpenBubbles release
docker build engine
# phone-setup
phone-setup/build.sh
```

The engine calls the OpenBubbles backend's internal bindings, which carry no
stability promise. Bump the pinned release in `engine/Dockerfile` on purpose,
and expect to fix compile errors.

## License

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). The OpenBubbles
backend the engine downloads is Apache-2.0, and its native library is built
from rustpush, which is SSPL-1.0.
