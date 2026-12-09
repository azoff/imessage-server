# Phone number re-validation (plan, not built)

A phone number registered by SMS (the REG-REQ / REG-RESP exchange in the
README's "Phone number" section) doesn't last forever: Apple eventually wants
it confirmed again. How often isn't documented; reports for setups like this
range from weeks to a few months. This server doesn't handle it yet. On
purpose: we'd rather build the fix against an observed lapse than a guess.

## What a lapse should look like

- Messages to the phone number stop arriving, or senders see them go green or
  fail. Messages to the email addresses keep working.
- Possibly an engine log line `IDS registration failed: <error>` (the engine
  already logs `RegisterState.Failed` events), possibly nothing at all.
- `GET /api/v1/server/info` may still list the number among the handles: the
  engine reads them at start-up, so they can be stale.

## When it happens, capture this

1. When the number stopped working (roughly), and how you noticed.
2. The engine log since then, with its timestamps:
   `docker compose logs -t --since 48h imessage-engine`. It never logs
   message content or full numbers, so it's safe to keep.
3. Whether a restart of `imessage-engine` changes anything. Restart only;
   never move or delete the session dir.
4. Whether a message from another iPhone to the number shows as blue or
   green on their side.

## Planned handling

1. **Notice.** Watch `PushEvent.RegistrationState` and poll `getRegState`
   plus `getMyPhoneHandles` every few hours. A `Failed` state, or the number
   missing from the phone handles, starts re-validation. The observed lapse
   decides which signal is reliable.
2. **Ask.** Without dropping the session, the engine goes to a
   `needs-phone` sub-state (`phone.revalidate: true` in `/status`) with a
   fresh REG-REQ carrying the current push token. `/setup` shows the phone
   step again, and the server sends a push so the phone notices.
3. **Answer.** The phone-setup app does the same exchange as the first time:
   it texts the REG-REQ to the carrier gateway and posts Apple's REG-RESP to
   `/api/v1/setup/phone`. It needs no change for this.
4. **Re-register.** The engine authenticates the number (`authPhone`), then
   re-registers with the phone user and the existing Apple ID users
   (`doReregister` or `registerIds`). No Apple ID sign-in and no 2FA; the
   device identity stays the same.
5. **Confirm.** Check that `getMyPhoneHandles` includes the number again and
   that the server's handle list updates.

Questions only a real lapse can answer:

- Does `RegisterState.Failed` fire, and with what error?
- Does `doReregister` alone recover while Apple's last signature is still
  valid, or is the SMS exchange always needed?
- Must the REG-REQ come from the same SIM/eSIM, and does the carrier gateway
  stay the same?
