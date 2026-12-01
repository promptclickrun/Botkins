# Botkins Style Guide

Writing, microcopy, naming, iconography, and A2UI card standards for `promptclickrun/Botkins` (desktop, mobile, Watch, CLI, docs, and bot cards). Pairs with `DESIGN.md` and mirrors the live Claude Design System (`https://claude.ai/artifact/AX5mro3YQb87q279Xjfwp9`).

---

## 1. Voice and tone

Botkins speaks plainly, calmly, and directly. The product runs on the person's own computer under their control; the copy should sound trustworthy and grounded, never hype-driven or corporate.

- **Plain, direct, second person.** Say "you" and "your", never "the user".
- **Short sentences, active verbs.** Prefer one clear sentence over a three-clause explanation.
- **Few words around controls.** A control gets a label or one short helper line, never a paragraph. An empty state has a title, at most one short line, and one action.
- **No fluff, no filler, no em-dashes.** Avoid corporate mush, exclamation marks in chrome, and em-dashes in UI copy or release notes.
- **No emoji in UI chrome.** Icons come from Lucide, provider marks, or Bloub avatars. Emoji belong only in chat content or message reactions.
- **Honest about limits.** Never show a number, progress bar, or reset date a provider did not report. Say "Not available" or omit it.

Real examples from the app:
- `Your computer does the work.`
- `Botkins never sees your passwords.`
- `Risky steps ask you first.`
- `You're up to date.`
- `Botkins never pushes for you.`

---

## 2. Capitalization and terminology

- **Sentence case everywhere.** Buttons, headers, row titles, tab labels, sheet titles, and badges use sentence case: `Add a bot`, `Check for updates`, `Update all`, `Needs you`. Only proper product/feature names (`Botkins`, `Bot Studio`, `Liquid Glass`, `TestFlight`, `GitHub`) and uppercase `label` section dividers (`APPEARANCE`, `CONNECTIONS`) deviate.
- **Canonical terms:**

| Use | Do not use | Notes |
| --- | --- | --- |
| `your computer` | `desktop`, `host`, `server` | In user-facing copy and settings |
| `Threads` | `Chats` (on mobile tab/page title) | Mobile tab and list title; desktop keeps `Chats` and individual items are still a "chat" |
| `tools` | `MCP servers` (in titles) | Name MCP only in subtitles/details where the person needs to recognize the protocol |
| `Bloub` / `Botkin` | `mascot`, `character sprite` | Refer to avatar faces as Bloubs / Botkins |
| `Market` | `Marketplace` (in mobile tab bar) | One short word so the Liquid Glass tab pill fits cleanly |
| `Update all` | `Bulk update` | Fleet update action in Settings › Computers |
| `Not available` | `0%`, `--`, invented estimates | When a provider omits usage or quota data |

- **Public FAQ and release notes (`botkins.app/faq`, GitHub Releases):**
  - State only what is live in a published release.
  - Never include internal caveats (`untested`, `not verified on device`), PR numbers, file paths, or commit hashes in public copy.
  - Release notes use `## Botkins <version>` with `New`, `Better`, and `Fixed` sections, one plain sentence per user-visible change.

---

## 3. Microcopy patterns

- **Buttons:** Verb first, 1 to 3 words (`Add a bot`, `Save`, `Update all`, `Remove computer`).
- **Destructive confirmations:** Name the exact thing being removed and its consequence in one short sentence. Confirm button uses the destructive verb (`Delete chat`, `Remove computer`, `Revoke key`), never a vague `OK` or `Yes`.
- **Rows:** Keep row titles to 1 to 4 words. Put secondary status in the subtitle on long rows; reserve trailing `Badge` or `Dot` for one short word (`Online`, `Ready`, `Paused`).
- **Provider usage lines:** Format as `62% of weekly left · resets Mon` (`limitLine`) when reported.
- **Plan step summaries:** `Step 2 of 5 · Write tests` when one step is running; `2 running · 3 of 5 done` when multiple steps run in parallel.
- **Loading states:** Never freeze taps while fetching. Switch immediately and show `LoadingGrid` or a short status (`Loading computers…`).
- **Errors:** State what failed and the concrete next step in one or two plain sentences. Never dump raw stack traces or secret values into UI text or toasts.

---

## 4. Iconography

- **UI icons:** Lucide (`lucide-react` on desktop, `lucide-react-native` on phone) at `strokeWidth={2.2}`.
  - Standard buttons: `19px`
  - Chips and small buttons: `15px` to `16px`
  - Badges: `12px`
  - `IconTile` (32px tile, 30% corner radius): `18px`
- **Model providers:** Always show the provider's own mark (`ProviderIcon`), never a generic sparkles or robot icon.
- **Bots:** Always show the bot's bare Bloub avatar (`BotAvatar`). Never put an icon badge or colored tile behind it.
- **Accessibility:** Every icon-only button requires an `accessibilityLabel` (mobile) or `aria-label` (desktop).

---

## 5. A2UI cards house style

Bots, routines, and workflows deliver rich interactive updates in chat using **A2UI 1.0** (`render_ui`, documented in `docs/a2ui.md`) instead of walls of prose.

### When to use a card vs. plain text

- **Use `render_ui` (A2UI card):** Action-focused messages (decisions, approvals, next-step choices, forms, reminders), important updates (briefings, alerts, triage results, status roll-ups, PR and release updates), and every routine/workflow delivery into chat.
- **Use plain text:** Casual back-and-forth, short answers, and quick acknowledgments.
- **Stay silent:** Silent routine/workflow runs emit `[SILENT]` (or `{"wakeAgent": false}` from scripts). Never post a card just to say nothing happened.
- **Never duplicate:** Never repeat a card's contents as plain prose above or below the card.

### Card anatomy

1. **Envelope:** `"version": "1.0"`, `createSurface` declaring `"catalogId": "https://botkins.app/a2ui/catalog/v1.json"` (or basic catalog with per-component `"@catalogId"` only when mixing catalogs, never on unsupported properties). Root component id is `"root"`.
2. **Container:** `Card` > `Column` (`root`).
3. **Header:**
   - Title: `Text` with `variant: "h3"` (short, scannable, sentence case).
   - Caption line: `Text` with `variant: "caption"` formatted as `source · who · state`.
   - Status row: `Row` of Botkins-catalog `Badge` components (`label` + `tone`, never `text` or `color`).
4. **Body:** 2 to 4 short plain-text sentences (`Text` does not render Markdown, so never put `**bold**`, backticks, or lists in `Text`).
5. **Structured blocks (when they speed up scanning):** `Metric`, `Table` (`columns: string[]`, `rows: string[][]`), `Progress`, `Chart`, `Tabs`, `TaskCard`, `ApprovalCard`.
6. **Footer actions (`Row` of `Button`s):**
   - **Decision / action needed:** One `primary` button for the recommended action, secondary/default buttons for alternatives, plus `TextField` (`longText`, `"Note for the bot (optional)"`), `CheckBox`, or `ChoicePicker` when input is needed.
   - **Approval:** `Approve` (`primary`) and `Deny`.
   - **FYI / informative update:** One `"Got it"` button with `{"event": {"name": "dismiss"}}`.
   - **External link:** Borderless `"Open …"` button with `openUrl` (or plain URL in `Text` when a harness restricts function calls).

### Badge tone semantics

| Tone | Visual color | Meaning |
| --- | --- | --- |
| `positive` | Green | Done, merged, passed, healthy |
| `warning` | Amber | Needs attention, limit approaching, partial |
| `negative` | Red | Blocked, failed, urgent, destructive |
| `accent` | Blue / theme accent | In progress, active, informational highlight |
| `neutral` | Grey | FYI, metadata, version or count |

---

## 6. Do and don't summary

| Do | Don't |
| --- | --- |
| Use Ink as the default theme and semantic tokens everywhere | Hard-code hex colors or assume white reads on `accent` |
| Set UI in San Francisco and display/rounded text in SF Rounded | Use DejaVu Serif, Open Sans, or blocky retro fonts for new work |
| Use Bloub avatars only (10 built-in + 35 marketplace), bare on the page | Use the 20 retired legacy heads or wrap avatars in colored tiles |
| Keep screens grouped like Channels with details one tap deeper | Let long management lists expand inline on hub screens |
| Respond instantly on tap and show `LoadingGrid` while loading | Freeze tabs, buttons, or chips while waiting on network/disk |
| Show a confirmation popup before every delete, remove, or revoke | Delete immediately on swipe, long press, or menu tap |
| Animate only the active bot you are with | Animate avatars across lists, pickers, or message rows |
| Write short, plain, sentence-case copy and structured A2UI cards | Write paragraphs around controls or repeat A2UI cards in prose |
