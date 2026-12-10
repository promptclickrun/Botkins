# Botkins on the computer: rules for agents that change this code

## The command line covers what the window can do

A standing rule from the owner (2026-11-20): the terminal host's command line and dashboard manage everything, so that a person, or an agent whose person asked, can change Botkins from a terminal.

- When a call is added to `runtime.handlers` (`desktop/runtime.mjs`) or to the phone link, give it an entry in `desktop/terminal/coverage.mjs` in the same piece of work: the command that does it, or one reason from the fixed list there (it needs a window, it is the window's own, it is a phone's own, it needs a person at the app). Nothing is owed and there is no `botkins call`: a call with no command and no reason is a failing test. "Hard", "rare" and "not built yet" are not reasons.
- `test/terminal-coverage.test.mjs` fails when a call has no entry, and when a named command no longer exists. `npm test` runs it.
- A new command is in the tree of `cli/commands/`, with a `usage` line that names each option, so that `botkins help --json` describes it. It works with `--json` and with no terminal. It takes a secret from standard input or a hidden prompt, never as a word on the command line. It prints no secret.
- A control call that changes something is in `CHANGES` in `coverage.mjs`, so that it leaves a line in the log: which call, which thing, never a value.
- A command that puts something on the host that runs commands (a plugin with hooks, a tool that starts a program) shows what will run first and needs the person's yes.
- The guide for people and agents is `docs/terminal.md`. The phone has the same kind of rule in `mobile/AGENTS.md`, "Parity with the computer".

## An owner's device does everything

A standing rule from the owner (2026-12-05): "If I'm on a trusted device, EVERYTHING SHOULD WORK." This app used from another computer (Settings › Computers) or the owner's phone does what that computer's own window does. "That can only be done on <host> itself" is never an answer for the owner.

- Every `api.*` call in `src/` is sent to the computer in use (`REMOTE_METHODS` in `link/methods.mjs`, or a mapping to the link's own call in `desktop/owner-calls.mjs`), opens its file dialog here and moves the file as text (`DIALOG_CALLS`), or is in `LOCAL_ONLY` with one line that says why it is this computer's own. `test/owner-parity.test.mjs` fails on a call that is none of these.
- An owner call is "owner" in `link/team.mjs` (a member is refused in plain words). A call that changes the computer itself, or reaches its saved credentials, password managers or credential grants, is in `OWNER_DEVICE_ONLY`: a gadget is refused it too. A gadget never names a saved credential and never turns a credential approval into a standing grant.
- Work that waits on the person (a file dialog, a replace question) is bound to the computer in use when it started (`RemoteHosts.bind()`): a switch sends nothing to either computer.
- A secret (a master password, a typed value, a key) goes inside the sealed session as an argument only. Nothing logs it and no answer holds a value.
- A computer too old for a call answers "Update <host> to do this from here." with an Update button (`src/UpdateHost.tsx`), never a dead end.

## A turn is never failed for being quiet

A standing rule from the owner: "We shouldn't be enforcing time outs if it's controllable." The person can stop any turn (Stop in the chat and on the phone, Stop on Work and Routines), so a turn, a routine or a task has no idle or wall-clock limit. The one exception, by the owner's choice: a routine's script (`desktop/routine-script.mjs`) still stops after 10 minutes.

- A turn ends by itself only when its harness is really gone (its process exited, its connection closed, its session no longer exists, or it reported an error), or when the person stops it. After a quiet spell the provider asks the harness whether it is still there (`desktop/providers/liveness.mjs`), and a live harness is waited for with no failure. A harness whose process ending already ends the turn (Claude Code, Pi, OMP, ACP agents) needs no check.
- `send(message, timeoutMs)` takes a time limit only from a caller with nobody to stop it, such as the background chat summary. The workspace passes none for a person's turn.
- Deadlines for a startup or connection handshake, a one-shot probe or a model list stay: the person can't see or stop those. A routine's own max-runtime setting, if one is ever added, is the person's choice and is honored.
- The owner's explicit choice (2026-11-24): a question a bot asked (not an approval) that goes unanswered for 10 minutes is detached (`desktop/interactions.mjs`). That ends the wait, never the turn: the question's tool call gets a plain "No answer yet" result, the card stays in the chat as waiting, and the person's later answer starts a new turn that quotes it. A detached question never fails a turn, and it survives a restart of the program: the workspace file keeps it (`detachedQuestions`, apart from the live waits of turns, which are never restored) and it comes back with its id. Approvals keep waiting with no limit.

## Code shared with the phone

`src/shared/` holds platform-neutral TypeScript that the phone app also builds (it re-exports it and adds the folder to Metro's `watchFolders`; see `mobile/AGENTS.md`, "Code shared with the computer"). Keep it pure: no React, Electron, DOM or native APIs, and no imports from outside `src/shared/`. Its tests run in both `test/` and `../mobile/tests/`. Today it holds `fileTree.ts` and `folderCache.ts` (the file tree's rows and paging, and the folder listing cache with its hover prefetch, `test/folder-cache.test.mjs`), `messageExport.ts`, the copy formats (Markdown, iMessage, plain text, PDF HTML), `workflowGithub.ts`, the GitHub workflow pickers, access alerts, delivery groups and uncertain-retry labels, and `voicePhase.ts`, the voice phases, their two lines and the five plain failure messages that Live voice and dictation show on both apps (`test/voice-phase.test.mjs`).

## The rail over the message box and the Agents panel

The capsule over the message box (`src/ContextRail.tsx`, drawn by `WorkerLedger` in `src/ChildWork.tsx` where the Workers notch was; owner's pick 2026-12-09, after T3 Code's) holds one segment for each thing attached to the chat now: the side pane, the Agents ("1/2": running of this turn's workers), and more as features add them. Which segments show, their order and words are plain logic in `src/shared/contextRail.ts`, shared with the phone; a new segment registers from its own file with `registerRailSegment(key, hook)` at module load, never by editing the rail. The rail reads the chat through `usePublishRailChat` (called by `usePaneAsk` in `SidePane.tsx`). Agents opens the side pane's Agents tab: the chat's workers as a tree (`workerTree`; children under the worker that started them, `parentAgentId`), and a worker's History read as a conversation (`workerHistory`) beside its Tools. Every Stop there asks first. Tests: `test/context-rail.test.mjs`, `test/child-work-tree.test.mjs`, `test/workers-notch-render.test.mjs`; the phone runs the first two too.

## A turn's work in the chat

Direction C of the work display (the owner's pick, 2026-12-09): anything that floats or moves is glass (the rail, the message box, the scroll-to-latest button); finished work in the conversation is plain text. Settings › Chat › Work in chat (`work`: off, lines, full; `src/chatDisplay.ts`) replaced Steps and Thinking; the link carries it as `chatDisplay.work` ("work-in-chat-v1", `link/CONTRACT.md`), with the old pair kept for older devices.

- **A finished turn** is one quiet line under its reply (`src/WorkStory.tsx`): "Worked 2m 14s · 8 steps", "· 1 failed" in the danger colour, or "Stopped after 3m 10s" for one that didn't finish, with the run's error and Try again under it as before. A click opens a short list on a hairline: each thought, what the bot said and where the person steered as one line, and one line for each stretch of steps between them with its time; a failed step is a line of its own with what failed. The rule is `src/shared/workStory.ts` (shared with the phone, `test/work-story.test.mjs`). A line opens the side pane's Activity at its steps; Log opens the whole turn. Full opens the line by default; Off draws none (the message's menu and the rail still reach the work).
- **A turn under way** has no row of its own: its step and clock are the rail's live segment (`src/LiveSegment.tsx`, `liveRailSegment` in `src/shared/contextRail.ts`), first in the rail; a click opens Activity. The chat shows only the newest thought as it streams (`.live-thought`, not with Off) and then the reply. No step rows, island, crew card or status line: helpers are the rail's Agents, background commands the side pane's Crew.
- **Colourful backdrops**: in dark mode on Mesh and Botkins the chat gets a 22% black veil and lighter muted, danger, success and info (`src/shared/backdropVeil.ts`, `chat.css`); `scripts/check-contrast.mjs` measures them on the brightest backdrop colour.

## Design and style

Follow root `DESIGN.md` and `STYLE.md` (mirrored in the Botkins Claude Design System) for all desktop UI, components, and copy:

- **Themes & backdrops.** `ink` is the default neutral theme (`desktop/themes.json`), alongside `botkins`, `paper`, and the five OKLCH palette themes. Floating surfaces and toolbars use Liquid Glass (`.blg-*` in `src/ui/liquid-glass/liquid-glass.css`) over selectable backdrops (`Clean`, `Mesh`, `Botkins`, `Grid`).
- **Typography.** San Francisco / system sans (`system`) is the default UI face, with **SF Rounded** (`rounded`) for friendly display and rounded identity contexts and **SF Mono** (`mono`) for code. Never design new UI around the retired retro blocky or serif-headline look.
- **Avatars.** New bot avatars and showcase visuals use **Bloubs** only (10 built-in Bloubs + 35 marketplace Bloubs in `avatars/collections.json`), shown bare with no tile or colored square behind them. Keep legacy non-Bloub heads only for backward compatibility on existing bots.
- **Interaction & safety.** Keep top-level screens simple and grouped (Channels pattern). Buttons, tabs, and filter chips respond on press (show a loader rather than holding the press: `Skeleton` rows where a chip or filter swaps a list, `LoadingGrid` elsewhere). Every delete, remove, or revoke action requires an explicit confirmation pop-up before running.
- **CI gates.** `npm test` (via `test/ci-gates.test.mjs`) and `npm run check:gates` fail when a theme color pair drops below WCAG (text 4.5:1, focus ring 3:1, desktop and phone themes, `scripts/check-contrast.mjs`), a style in `src/` reveals a control on `:hover` with no `@media (hover: none)` and no `:focus-visible`/`:focus-within` twin (`scripts/check-touch-parity.mjs`), or imports between `src/` and `desktop/` (or of `electron` from `src/`) go up (`scripts/check-layer-imports.mjs`). Known failures live in `scripts/gates/baselines/` and may only shrink: after fixing some, run the script with `--update`. Never add to a baseline to get green.
- **A2UI cards.** Follow `STYLE.md` and `docs/a2ui.md`: `Card > Column`, `h3` title, caption line, Botkins catalog `Badge` tones (`positive`, `warning`, `negative`, `accent`, `neutral`), plain-text `Text` blocks (no Markdown), and `openUrl` borderless buttons for links.

