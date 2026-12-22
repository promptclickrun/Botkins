# Energy efficiency

Keep replies live, typing responsive and warnings timely. Start by finding work that repeats when nothing has changed. A feature can look idle while it still wakes the phone, fetches data or redraws a screen.

## Decide when work is needed

- **Give each resource an owner.** For a timer, subscription, location watch, microphone or keep-awake lock, identify who needs it and when it can stop. Release it on completion, cancellation, failure and loss of access. Ignore late results. A quick return should start at most one replacement.
- **Separate the view from the task.** Stop visual work when a sheet covers the view, a row scrolls away or the app goes into the background. Let an active call, upload or Watch session keep the resources it needs. Release its background hold when it ends. Closing a view must leave the bot's turn running on the computer.
- **Share work.** Prefer change notifications and deadlines to frequent polling. Share a clock across rows and a pending read across callers. Skip unchanged writes. Back off failures per resource and honor provider rate limits, including on manual refresh.

## What to check by feature

| Feature | Expected behavior |
| --- | --- |
| Chat and Link | Never pause or slow a visible reply to save battery. Test direct streaming, fallback polling and relay. Update the affected rows. Avoid resending history or refreshing unrelated chats, widgets, Watch snapshots and Live Activities with every token. |
| Typing and keyboard | Keep ordinary edits local to the native field. Only the visible [request overlay](mobile/src/features/chat/RequestOverlay.tsx) measures its height above the keyboard. With the request absent or minimized, that measurement must cause zero extra feed renders. Minimize and reopen a form to check its draft survives. |
| Motion and glass | Use `useFaceMotion(ref)` ([phone](mobile/src/ui/faceMotion.tsx), [desktop](desktop/src/face/useFaceMotion.ts)). It is true only while the app is in front, the element is on screen, nothing covers it and motion is allowed. On the phone, wrap a scroller in `FaceViewport` and a `Modal`'s content in `FaceCover`. Underneath are [`useMotion`](mobile/src/ui/useMotion.ts) and [`observeVisibleAnimation`](desktop/src/visibleAnimation.ts). Stop the loop itself when hidden. Respect Reduce Motion and Reduce Transparency. Avoid stacking live blurs over scrolling or streaming content. |
| Inbox weather | With permission, check US warnings every minute while the phone's weather header or sheet is visible. When quiet, reuse the public station for up to 15 minutes. Get a fresh location for a warning match, station check or manual refresh. Never persist precise coordinates. [Weather tests](desktop/test/inbox-weather.test.mjs) cover movement, expiry and failed boundary lookups. |

For a Link investigation, compare the `linkPeer*` metrics in two phone Energy readout exports with the switch left on. Attempts include cancelled upgrades. Upgrades count only after an encrypted test call succeeds. Setup failures, timeouts, proof failures, dropped channels and requests that fell back before sending are separate counts. Compare them with [the host's traffic counters](desktop/docs/terminal.md) over the same interval. These counters do not identify a device or record ICE candidates.

## Check a change

For live chat text, change tool labels during a pass, then scroll away, cover the chat, turn on Reduce Motion and stream a reply. The visible line uses a finite native sweep followed by a rest. Label changes must not restart it. Hidden or finished lines must leave no sweep or pending restart. Compare with `mobile/tests/live-text-sweep.test.ts` and the working chat energy tests.

1. Compare the base and proposed revisions with the same input, duration, device settings and network path. Try the feature in use, then leave it idle. Cover it, scroll it offscreen, background the app and return several times. Include a slow or failed request when relevant.
2. Count what changed. Useful measures include active timers, location requests, bytes, store updates and renders. Check the experience too. For example, type during a long reply and compare time to first text, gaps between updates and the final message. A delayed stream is a regression even if it draws fewer frames.
3. When fixing a regression, add a focused test that reproduces it when possible. Use a controlled clock for scheduled work. In the pull request, record the scenario, before and after counts, behavior preserved and any device checks still outstanding.

For example, we simulated ten minutes in Inbox at one US location with no warnings. [The weather fix](https://github.com/promptclickrun/Botkins/pull/1022) reduced location requests from ten to one. All ten regional warning checks still ran.

### Focused tests

Use Node 24 and the [package setup](README.md#build-from-source). Run the relevant groups from the repository root.

```sh
# Phone screens, motion and typing
(cd mobile && node --import tsx --test tests/mobile-energy.test.ts tests/motion.test.ts tests/face-motion.test.ts \
  tests/frost.test.ts tests/composer-send-touch.test.ts tests/request-overlay.test.ts)

# Link delivery and background work
(cd mobile && node --import tsx --test tests/stream-work.test.ts tests/link-stream.test.ts \
  tests/link-background-start.test.ts tests/background-relay.test.ts tests/voice-background.test.ts)

# Inbox weather across both clients and desktop motion
(cd mobile && node --import tsx --test tests/inbox-weather.test.ts)
(cd desktop && node --test test/inbox-weather.test.mjs test/inbox-weather-permission.test.mjs \
  test/avatar-motion.test.mjs test/face-motion-ui.test.mjs)

# Energy readout and cleanup
(cd mobile && node --import tsx --test tests/ledger.test.ts tests/energy-readout.test.ts)
```

### Measure artifact lookups over Link

Run `node desktop/scripts/bench-artifact-lookups.mjs` from the repository root with Node 24. Use the same script in both checkouts. It creates a temporary index with 84,001 rows across 12,000 chats and uses loopback only.

For each role, compare the update client alone (`idle`), the lookup client alone (`alone`) and both together (`concurrent`). Each lookup run sends six `artifacts.resolve` batches, one read and one thumbnail request. A second client requests the revision part with `link.sync` on its own thread. The script reports membership checks, heartbeat delays of at least two seconds, maximum lateness and Link round trips in milliseconds. With eight samples per run, the nearest-rank p95 is the slowest call.

### Measure on a phone

Use a release build on the same physical phone. Match brightness, signal strength, power mode and starting temperature. Record the build number and separate foreground use from screen-off time.

In **Settings → About → Energy readout**, enable counting, tap **Start counting again**, leave the readout and repeat the scenario. Return and use **Copy JSON** before turning counting off. The [ledger](mobile/src/state/ledger.ts) covers instrumented resources. Link bytes exclude weather HTTP requests.

When adding a long-lived phone resource, use `trackResource` and release its handle alongside the resource. Keep diagnostics off by default in release builds. Use fixed labels and keep message text, personal identifiers, credentials and coordinates out of reports.

The counters show how much work ran. They cannot establish a battery percentage. iOS MetricKit reports can span several sessions. For a specific interaction, compare traces in Instruments on iOS or Android Studio's Power Profiler on supported Android devices.
