# Usage and diagnostics (telemetry)

Botkins sends a small amount of usage and reliability data so we can find crashes, hangs and slow paths, and see which features people use. It sends no personal data. This page is the contract in plain words. The contract itself is `contracts/telemetry-v1.json`.

## What is sent

Each batch holds:

- **Object ID.** A random UUIDv4 for you. It is not made from your email, account, OS user, Apple ID, a serial number or the link's keys.
- **Device ID.** A random UUIDv4 for this install (one per computer and one per phone). It is separate from the link's device ids and keys.
- **Session ID.** A random UUIDv4 for one run of the app.
- **Context.** App version and build number, OS name and version, CPU type (arm64, x64, other), device class (desktop, server, phone, tablet) and release channel.
- **Events**, each with a time and a few allowlisted fields:

| Event | Fields | From |
| --- | --- | --- |
| `app.opened` | coldStart | all |
| `session.ended` | durationMs, foregroundMs | all |
| `app.backgrounded` | foregroundMs | phone |
| `feature.used` | feature (a fixed list, such as `chat_sent`, `routine_run`, `feedback_sent`) | all |
| `perf.launch` | ms | all |
| `perf.reconnect` | ms, attempts, outcome, route (direct or relay) | all |
| `turn.completed` | durationMs, firstTokenMs, toolCalls, toolFailures, outcome, harness (a known name or `custom`), kind | computer |
| `host.started` | none | computer |
| `error` | code, stage (short codes, such as `enospc`) | all |
| `crash` | kind, reason (a code), exceptionType, exceptionCode, signal, frames | all |
| `hang` | kind, durationMs, frames | all |
| `telemetry.toggled` | enabled | all |
| `feedback.sent`, `push.sent` | result code, status, count | relay |

`frames` are unsymbolicated: `{ b: binary UUID, o: offset, n: binary name }`. iOS gets them from MetricKit. The computer records uncaught errors and unhandled rejections as codes, and records event-loop stalls of 2 s or more as hangs.

## What is never sent

Prompts, messages, replies, chat titles, tool arguments or outputs, file paths or names, wiki or memory content, credentials, emails, names, host names, URLs, IP addresses, error messages or stack text. A model or provider name is only sent as a harness from a fixed list.

## How it is enforced

1. **Clients** build events from fixed names and numbers only. An error becomes a code, never its message (`desktop/desktop/telemetry.mjs`, `mobile/src/state/telemetryLogic.ts`). The tests run every event a client can build through the Worker's own validator.
2. **The edge Worker** `botkins-telemetry` (`telemetry/`) checks every batch against the contract:
   - It refuses a batch with an unknown source, a bad id, an unknown envelope key, more than 50 events, more than 64 KiB on the wire or 256 KiB after gzip.
   - It drops unknown events, unknown fields, values that are not a bounded number, a word from a fixed list, a short pattern-checked code, a UUID or a frame tuple, and times more than 7 days old or 1 hour ahead.
   - It rate-limits each Device ID (60 batches a minute) and each network (600 a minute) and answers `429` with `Retry-After`.
   - It uses the client address only as a keyed hash (the /64 for IPv6) for the network rate limit. It never logs, stores or forwards it.
   - `relay` events come only through the `TelemetryIngest` RPC entrypoint (a service binding from `botkins-relay`), never over HTTP.
3. **Storage** is Workers Analytics Engine (dataset `botkins_telemetry_v1`). It keeps data points for **3 months** and then deletes them. Without the binding, the Worker accepts and drops everything.

`telemetry/test/schema.test.mjs` fails when `schema.ts` and `contracts/telemetry-v1.json` differ. Change both together, and never loosen a pattern without a privacy review.

## Turning it off

It is on by default. Off stops sending at once, drops anything queued, and stays off after a restart.

On desktop and terminal hosts, a separate worker batches and sends events even when the workspace is busy. Turning sharing off invalidates pending events and stops the worker. The event fields and sharing preferences are the same on both hosts.

- **Desktop:** Settings › About › Privacy › Share usage and diagnostics.
- **Phone:** Settings › About › Privacy › Share usage and diagnostics. The phone also tells each computer you own to stop. A phone can turn a computer back on only if a phone turned it off.
- **Terminal host and CLI:** `botkins telemetry off` (and `on`, `status`), or `botkins config set telemetry.enabled false`.
- **Environment:** `DO_NOT_TRACK=1` or `BOTKINS_TELEMETRY=0`. These, and the config setting, keep it off whatever the app or a phone says.

A trial run (its own data folder) never sends.

## Your ids

- Desktop and phone: Settings › About › Privacy shows the Object ID and Device ID. Click Copy on the desktop, or tap an id on the phone to copy it.
- CLI: `botkins ids` (add `--json` for `{ objectId, devices: [{ deviceId, source, current }] }`).

## Feedback

Send feedback (desktop, phone and `botkins feedback`) opens a public GitHub issue. The checkbox **"You agree to include app analytics for diagnostics"** is checked by default. When it is checked, the issue also lists the app, its version, the OS, your Object ID and the Device ID. When it is unchecked (or with `botkins feedback --no-diagnostics`), the issue has your text only. The relay accepts the ids only as random UUIDv4s.

## Deploying the Worker

```sh
cd telemetry
npm install
npx wrangler secret put IP_HASH_KEY    # any long random string
npm run deploy
```

Then deploy `mobile/relay` so its `TELEMETRY` service binding resolves. Clients send to `https://telemetry.botkins.app/v1/batch`. Set `BOTKINS_TELEMETRY_URL` to test against another Worker.
