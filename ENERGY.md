# Energy efficiency

Keep replies live, typing responsive and warnings timely. Start by finding work that repeats when nothing has changed. A feature can look idle while it still wakes the phone, fetches data or redraws a screen.

The visibility rule comes from the Botkins Face specification (see [DESIGN.md](DESIGN.md#spend-frames-only-where-visible)). Foreground quality stays full, and hidden content costs nothing. Never use a blanket low frame rate to save power.

## Decide when work is needed

- **Give each resource an owner.** For a timer, subscription, location watch, microphone or keep-awake lock, identify who needs it and when it can stop. Release it on completion, cancellation, failure and loss of access. Ignore late results. A quick return should start at most one replacement.
- **Separate the view from the task.** Stop visual work when a sheet covers the view, a row scrolls away or the app goes into the background. Let an active call, upload or Watch session keep the resources it needs. Release its background hold when it ends. Closing a view must leave the bot's turn running on the computer.
- **Share work.** Prefer change notifications and deadlines to frequent polling. Share a clock across rows and a pending read across callers. Skip unchanged writes. Back off failures per resource and honor provider rate limits, including on manual refresh.

## Anything that moves

One rule: it moves only while someone can see it, in the foreground. A covered view rests, also under a sheet.

1. Ask `useFaceMotion(ref)` ([phone](mobile/src/ui/faceMotion.tsx), [desktop](desktop/src/face/useFaceMotion.ts)). It covers the app in front, the page on show, anything lying over it, the scroller, Reduce Motion and the Animations setting. On the phone, `useMotion()` is the same without the scroller, for work with no view to measure.
2. When it turns false, stop the work itself: the loop, timer or frame callback. When it turns true again, draw the current state and skip what was missed.
3. Say what the phone can't tell by itself. Use the app's [`Modal`](mobile/src/ui/Modal.tsx). Put a part of a screen that stays mounted out of view in [`Unseen`](mobile/src/ui/cover.tsx): `hidden` when none of it shows (polls and feeds stop too), `covered` when something lies over it. Wrap a new scroller in `FaceViewport`; `Page`, `Sheet`, `FacePage` and `FaceScroll` already do.
4. Add the case to [the loop count test](mobile/tests/hidden-motion.test.ts) and check that every hidden case counts zero.

What is inside the top sheet or modal keeps moving. Live voice, calls, audio and picture in picture carry on in the background; only their drawing rests.

**Opting out.** `useMotion(on, { movesWhenCovered: "why" })` keeps moving under a sheet or modal. Use it only for a short one-off transition that belongs to the cover itself (a menu's own fade), or that would play again when the cover closes. A loop, timer or anything that repeats never qualifies.

| Kind of motion | What gates it |
| --- | --- |
| Native or Reanimated loop | `useFaceMotion` |
| Stepped loop or scheduled pass (blink, breath) on timers | `useFaceMotion`; clear the timer |
| Frame callback or `requestAnimationFrame` | Start it inactive. Run it while `useMotion` says so, or while a finger drags |
| One-off transition (fade, flight, rise) | `useMotion`, opting out only as above |
| GIF | `useGifMotion` |
| Video and audio | Pause silent video when unseen. Sound carries on |
| A bot's web page (`HtmlFrame`) | The page is told when hidden: CSS animations, `requestAnimationFrame` and silent video wait. Its timers keep running |
| A bot's face on a card | Its pose loops only while the card's run, or else the bot, is working |
| Live level meter | Rest the drawing; keep the call |
| Desktop CSS animation | `animation-play-state: var(--visible-animation-state, paused)` with [`observeVisibleAnimation`](desktop/src/visibleAnimation.ts) |
| Native spinner (`ActivityIndicator`) | Left to the system |

## What to check by feature

| Feature | Expected behavior |
| --- | --- |
| Chat and Link | Never pause or slow a visible reply to save battery. Test direct streaming, fallback polling and relay. Update the affected rows. Avoid resending history or refreshing unrelated chats, widgets, Watch snapshots and Live Activities with every token. |
| Typing and keyboard | Keep ordinary edits local to the native field. Only the visible [request overlay](mobile/src/features/chat/RequestOverlay.tsx) measures its height above the keyboard. With the request absent or minimized, that measurement must cause zero extra feed renders. Minimize and reopen a form to check its draft survives. |
| The dock | It is on the screen all day. At rest it asks for no frames and hears of changes at most every two seconds, only when there were some. Live updates run while it is open. On Windows its resting window is cut to the glass, because letting clicks through any other way watches every movement of the mouse in every app. `test/dock-stage.test.mjs`, `test/dock-window.test.mjs` and `test/dock-smoke.mjs` in `desktop/` check this. |
| Motion and glass | Follow [Anything that moves](#anything-that-moves). Respect Reduce Motion and Reduce Transparency. Avoid stacking live blurs over scrolling or streaming content. |

For a Link investigation, compare the `linkPeer*` metrics in two phone Energy readout exports with the switch left on. Attempts include cancelled upgrades. Upgrades count only after an encrypted test call succeeds. Setup failures, timeouts, proof failures, dropped channels and requests that fell back before sending are separate counts. Compare them with [the host's traffic counters](desktop/docs/terminal.md) over the same interval. These counters do not identify a device or record ICE candidates.

## Check a change

For live chat text, change tool labels during a pass, then scroll away, cover the chat, turn on Reduce Motion and stream a reply. The visible line uses a finite native sweep followed by a rest. Label changes must not restart it. Hidden or finished lines must leave no sweep or pending restart. Compare with `mobile/tests/live-text-sweep.test.ts` and the working chat energy tests. With Animate replies on, a reply's new letters fade natively, and a timer runs only while a long batch is being spread. When the chat is covered or the app leaves the front, the whole text shows, and coming back replays nothing.

1. Compare the base and proposed revisions with the same input, duration, device settings and network path. Try the feature in use, then leave it idle. Cover it, scroll it offscreen, background the app and return several times. Include a slow or failed request when relevant. For Home, compare 6, 30 and 100 bots with the same faces visible: cost must follow the visible faces, not the roster.
2. Count what changed. Useful measures include active timers, location requests, bytes, store updates and renders. Check the experience too. For example, type during a long reply and compare time to first text, gaps between updates and the final message. A delayed stream is a regression even if it draws fewer frames.
3. When fixing a regression, add a focused test that reproduces it when possible. Use a controlled clock for scheduled work. In the pull request, record the scenario, before and after counts, behavior preserved and any device checks still outstanding.

### Focused tests

Use Node 24 and the [package setup](README.md#build-from-source). Run the relevant groups from the repository root.

```sh
# Phone screens, motion and typing
(cd mobile && node --import tsx --test tests/mobile-energy.test.ts tests/motion.test.ts tests/face-motion.test.ts \
  tests/hidden-motion.test.ts tests/onshow.test.ts tests/frost.test.ts tests/composer-send-touch.test.ts tests/request-overlay.test.ts)

# Link delivery and background work
(cd mobile && node --import tsx --test tests/stream-work.test.ts tests/link-stream.test.ts \
  tests/link-background-start.test.ts tests/background-relay.test.ts tests/voice-background.test.ts)

# Desktop motion
(cd desktop && node --test test/avatar-motion.test.mjs test/face-motion-ui.test.mjs)

# Energy readout and cleanup
(cd mobile && node --import tsx --test tests/ledger.test.ts tests/energy-readout.test.ts)
```

### Measure artifact lookups over Link

Run `node desktop/scripts/bench-artifact-lookups.mjs` from the repository root with Node 24. Use the same script in both checkouts. It creates a temporary index with 84,001 rows across 12,000 chats and uses loopback only.

For each role, compare the update client alone (`idle`), the lookup client alone (`alone`) and both together (`concurrent`). Each lookup run sends six `artifacts.resolve` batches, one read and one thumbnail request. A second client requests the revision part with `link.sync` on its own thread. The script reports membership checks, heartbeat delays of at least two seconds, maximum lateness and Link round trips in milliseconds. With eight samples per run, the nearest-rank p95 is the slowest call.

### Measure on a phone

Use a release build on the same physical phone. Match brightness, signal strength, power mode and starting temperature. Record the build number and separate foreground use from screen-off time.

In **Settings → About → Energy readout**, enable counting, tap **Start counting again**, leave the readout and repeat the scenario. Return and use **Copy JSON** before turning counting off. The [ledger](mobile/src/state/ledger.ts) covers instrumented resources.

When adding a long-lived phone resource, use `trackResource` and release its handle alongside the resource. Keep diagnostics off by default in release builds. Use fixed labels and keep message text, personal identifiers, credentials and coordinates out of reports.

The counters show how much work ran. They cannot establish a battery percentage. iOS MetricKit reports can span several sessions. For a specific interaction, compare traces in Instruments on iOS or Android Studio's Power Profiler on supported Android devices.
