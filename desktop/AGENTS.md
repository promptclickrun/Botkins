# Botkins desktop and terminal host

Apply the [repository guide](../AGENTS.md). Paths below are relative to `desktop/`.

## The JavaScript host is frozen

The host is written in Rust, in [`../rust`](../rust/README.md). Every app, terminal file and Docker image holds that one. 0.18.2 was the last release with the JavaScript host.

- Make every host change in Rust. Don't fix or extend the JavaScript host in `desktop/` and `cli/`: a change there reaches nobody. It stays so that the Rust host can be compared with it (`../rust/tests/parity`).
- These are in the packages and are changed as before: the page (`src/`), the app's shell (`desktop/shell/` and what it imports, which `node scripts/stage-app.mjs --list` prints), `desktop/skills/`, `desktop/linux-service/`, `docker/desktop/`, `design/`, `install/`, and the tables that the Rust host is built from (`desktop/themes.json`, `desktop/router-policy/`, `desktop/pricing/`, `desktop/providers/supplemental.json`).
- Many Rust tests compare with answers that the JavaScript host gave (`tests/golden/`). When the behavior is meant to change, change the expected answer by hand and say why in the commit. Never run the generator to make a test pass.

The rules below hold for the Rust host. Where one names a file that is frozen, this is its place in `../rust/crates/`:

| Frozen file | In Rust |
| --- | --- |
| `cli/commands/`, `desktop/terminal/` | `bk-cli`, `bk-control` |
| `desktop/terminal/coverage.mjs` | `bk-control/src/coverage.rs` |
| `desktop/link/methods.mjs` | `bk-methods` |
| `desktop/link/team.mjs` | `bk-team` |
| `desktop/owner-calls.mjs` | `bk-fleet/src/owner_calls.rs` |
| `desktop/providers/liveness.mjs` | `bk-next/src/liveness.rs` |
| `desktop/interactions.mjs`, `desktop/tool-policy.mjs` | `bk-core/src/asks.rs`, `bk-core/src/approval_mode.rs` |

## The command line covers what the window can do

- In the same change, map each new `runtime.handlers` or Link call in `desktop/terminal/coverage.mjs` to a command or an existing `REASONS` entry. Never defer coverage or add a generic `botkins call`.
- Define commands in `cli/commands/`. List every option in `usage` for `botkins help --json`. Support `--json` without a terminal. Update [the terminal guide](docs/terminal.md) and run `node --test test/terminal-coverage.test.mjs`.
- Register mutations in `CHANGES`. Log the call and target, never the value. Accept secrets only through standard input or a hidden prompt. Never print them or put them in arguments.
- Show what a plugin or tool will run and require consent before installation. Keep operations that access saved secrets in the app with its owner checks.

## An owner's device does everything

Owners on a trusted phone or remote computer need the same controls as in the local window. Follow [phone parity](../mobile/AGENTS.md#parity-with-the-computer).

- Route each `src/` API call to the selected computer through `REMOTE_METHODS` in `desktop/link/methods.mjs` or a mapping in `desktop/owner-calls.mjs`. Use `DIALOG_CALLS` for local file dialogs and text transfer. Explain each genuinely local call in `LOCAL_ONLY`. Run `node --test test/owner-parity.test.mjs`.
- Mark owner calls `owner` in `desktop/link/team.mjs`. Refuse members in plain words. Include computer changes, saved credentials, password managers and grants in `OWNER_DEVICE_ONLY`. Gadgets cannot name saved credentials or create standing grants.
- Bind pending dialogs and confirmations with `RemoteHosts.bind()`. If the selected computer changes, send to neither. Pass secrets only as sealed session arguments. Never return or log them.
- For older hosts, show `Update <host> to do this from here.` with the Update button in `src/UpdateHost.tsx`.

## A turn is never failed for being quiet

- Never impose idle or wall-clock limits on turns, tasks or routines the person can stop. Honor explicit limits. A routine script still stops after 10 minutes. Keep deadlines for handshakes, probes and model lists. Only callers without a Stop control may set `send(message, timeoutMs)`.
- Silence is not failure. Use `desktop/providers/liveness.mjs` when process exit alone cannot signal a lost session. Wait while the session is live. Respect Stop, errors, disconnections and session exit.
- After 10 minutes, `desktop/interactions.mjs` detaches an unanswered question, not the turn. Return "No answer yet" to the tool. Keep the card waiting and persist its ID in `detachedQuestions` across restarts. A late answer starts a new turn quoting the question. Never time out approvals or restore ordinary live waits.

## Code shared with the phone

Keep `src/shared/` self-contained. The phone builds the same TypeScript. Do not import from outside that directory or use React, Electron, DOM or native APIs there. Check affected tests in `test/` and `../mobile/tests/`.

For shared timers, polling and Link updates, check the [energy cost on the phone](../ENERGY.md). Compare how requests, bytes or renders scale with the number of chats and paired devices.

## The rail over the message box and the Agents panel

Register each new segment from its own module with `registerRailSegment(key, hook)` at load time. Keep order, visibility and wording in `src/shared/contextRail.ts`. Read the chat through `usePublishRailChat`.

Agents shows running workers over total workers for this turn. Its side pane groups workers by `parentAgentId` in `workerTree`. Keep History (`workerHistory`) beside Tools. Confirm every Stop. See the `context-rail`, `child-work-tree` and `workers-notch-render` tests.

A worker opens in the chat pane as a chat of its own (`src/WorkerChat.tsx`, `workerChat` in `src/shared/childWork.ts`). Draw it with the parent chat's own pieces (`WorkStory`, `LiveSegment`, `Ripple`, `Composer`) and keep the way back to the parent in its header. Only a row with `messageable` takes messages (`messageWorker`, `worker-message-v1`). See `test/worker-chatview.mjs`.

## A turn's work in the chat

Keep `chatDisplay.work` compatible with the old Steps and Thinking pair. See `src/chatDisplay.ts` and [the Link contract](desktop/link/CONTRACT.md).

- The typing bubble is the only live indicator (`LiveSegment.tsx`, `Ripple.tsx`, `shared/liveMark.ts`). It shows the calls under way beside its dots and opens the log. Lines keeps the log closed until asked, Full opens it, Off shows just the dots. A turn folds only once it closes. Preserve helpers in Agents and background commands in Crew.
- When the answer starts, fold the work into one collapsed line above the reply in every mode. Keep failure counts in the danger color, stopped duration, errors and Try again.
- Use `src/shared/workStory.ts` to group timed steps between thoughts, updates and steering. Give each failed step its own line. Open the relevant steps in Activity and the whole turn in Log. See `test/work-story.test.mjs`.

## The dock over other apps

The host only keeps and checks the setting (`bk-prefs/src/dock.rs`). The app's shell does the rest: the rules are in `desktop/dock.mjs`, the window in `desktop/dock-window.mjs`, and `desktop/voice-page.mjs` knows whether a live voice is the main window's or the dock's. None of them imports anything of Electron or a host. The JavaScript host has no dock. `contracts/dock-v1.json` has the cases that `dock.mjs` and `dock.rs` answer alike: update it after a change to the setting or the geometry. Its page (`src/dock/`) makes only the calls in `DOCK_CALLS`. A frame that moves something must not ask for another by itself (`stage.ts`). Build the host, then run `node test/dock-smoke.mjs` for the real window. CI runs it on a Mac and Windows.

## Design and style

- Follow [DESIGN.md](../DESIGN.md) for the Face contract. Draw a bot's or channel's surface with `face-roles` and `faceVars`, and set names, titles, labels and controls in `--face-display`. Use theme tokens where no bot owns the page. Never draw a retired robot head. Keep the 22% black veil and adjusted text colors on dark Mesh and Botkins (`src/shared/backdropVeil.ts`).
- Keep one chat and one composer mounted while the window resizes. `src/desk/workPane.ts` decides between a split, a sheet and a page. Pages use `FacePage`, and motion asks `useFaceMotion`.
- Group top-level controls as in Channels. Buttons, tabs and filters respond on press. Use `Skeleton` when replacing lists and `LoadingGrid` elsewhere. Require a confirmation pop-up for every delete, remove or revoke action.
- `npm run check:gates` enforces contrast (4.5:1 text, 3:1 focus), touch and keyboard alternatives to hover, and layer boundaries. Only shrink `scripts/gates/baselines/` with `--update` after fixes.
- For [A2UI](../docs/a2ui.md), follow [STYLE.md](../STYLE.md#5-a2ui-cards-house-style): `Card > Column`, `h3`, caption, catalog badge tones, plain `Text` and borderless `openUrl` links.
