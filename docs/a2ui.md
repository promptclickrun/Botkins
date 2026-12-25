# A2UI 1.0 in Botkins

Botkins supports **A2UI 1.0** (`https://a2ui.org/specification/v1.0-a2ui/`) as a first-class way for bots, workflows, routines, and tasks to post interactive, data-bound UI directly into any chat on desktop and mobile.

## Supported Catalogs

Both catalogs are advertised in `render_ui` and in Link `Meta.a2uiRendererCapabilities` (`renderer_capabilities.json` v1.0):

1. **A2UI Basic Catalog** (`https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`):
   - **Display:** `Text` (including editorial variants `eyebrow`, `meta`, and `tabular`), `Image`, `Icon`, `Video`, `AudioPlayer`, `Divider`
   - **Layout:** `Row`, `Column`, `List` (static child IDs or `{ componentId, path }` data templates), `Card`, `Tabs`, `Modal`
   - **Inputs & Actions:** `Button` (supports `labelTemplate` live interpolation from `dataModel` and inline two-step `confirm`), `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`
2. **Botkins Catalog (`catalogVersion: 3`)** (`https://botkins.app/a2ui/catalog/v1.json`, mirrored in `desktop/desktop/link/a2ui-botkins-catalog.json` and `mobile/link-host/a2ui-botkins-catalog.json`, backward-compatible with revisions 1 and 2):
   - **Core:** `BotAvatar`, `Badge`, `StatusBadge`, `Metric`, `Progress` (`tone` and right-aligned `valueLabel`), `Chart` (`bar` and `line`), `Table`, `TaskCard`, `ApprovalCard`, `NutritionFacts`
   - **Stepped Prompts (`minCatalogVersion: 3`):**
     - `QuestionCard`: A single scrolling form with radio options, optional custom answers and one Send action. Required questions must have an answer. Desktop number shortcuts apply to the focused question. The existing `answersPath`, `activeIndex` and action bindings remain compatible with older clients. Also available as the signed Marketplace recipe `botkins/question-card`.
   - **Editorial Atoms (`minCatalogVersion: 2`):**
     - **Editorial `Text` variants:** `eyebrow` (quiet 12px muted category label), `meta` (italic serif metadata using `Lora` italic on Desktop and platform serif italic on Mobile), and `tabular` (`tabular-nums` figures and timestamps).
     - `Collapsible`: Zero-LLM inline disclosure container (`label`, `expandedLabel?`, `defaultOpen?`, `openPath?`, `variant?: "subtle" | "row" | "card"`, `child` / `children`). Toggles locally with smooth disclosure on Desktop and Mobile, persists `openPath` via `chat.a2uiPatchData`, and falls back to plain-text lines in `summarizeA2uiSurface`.
     - `Banner`: Self-contained atmospheric visual header with zero external image requests (`tone`, `heroValue?`, `heroSubtitle?`, up to 3 single-line `stats` sized for 375pt mobile screens, rounded density/progress `segments`, and `axisLabels`).
   - **`NutritionFacts`:** Draws an FDA-style label: `title` (default "Nutrition Facts"), `subtitle`, `servings`, `servingSize`, `calories`, `nutrients` rows `{ name, amount?, dailyValue?, indent?: 0-2, bold? }` (bold defaults on at indent 0; a numeric `dailyValue` gets a `%`), optional `vitamins` rows below a thick rule, and an optional `footnote`. Rows can be literal or `{"@path"}` bound. It always renders as a white printed label, in every theme.
   - **Living-Card Primitives:** `ScheduleStrip`, `Checklist`, `ActionRow`, `PipelineStepper`, `TriageList`, `ControlGrid`, `CompareCards`, `SlotGrid`
   - **Focus Deck & Tactile Primitives:**
     - `CardDeck`: A vertical list of steps with individual completion and skip controls, a completion summary and persisted progress over `chat.a2uiPatchData`.
     - `HeroArtifact`: Visual deck and card header mini-widgets across 8 variants (`calendar`, `weather`/`alert`, `receipt`/`bill`, `pr-checks`, `home-scene`, `habit-rings`, `bot-team`, `metric-hero`) and 5 pastel/glass tone surfaces (`lavender`, `sage`, `peach`, `blue`, `neutral`) adapted for Light, Mesh, and Dark themes.
     - `OptionList`: Selectable option rows supporting `presentation: "inline"` or `presentation: "sheet"` (translucent blurred bottom-sheet picker on Mobile and blurred popover/modal picker on Desktop) with lime active-pill chips, `@path` + `labelPath` patching via `chat.a2uiPatchData`, and live `Button.labelTemplate` updates.
   - **Zero-LLM Living State:** Interactive selections, checklist toggles, triage resolutions, and control tiles persist directly into `surface.dataModel` over `chat.a2uiPatchData` without starting an LLM turn, syncing live across Desktop and Mobile.
   - **Two-Step Confirmation:** Destructive, security, unlock, delete, and merge actions across `Button`, `ActionRow`, `TriageList`, `ControlGrid`, `OptionList`, and `CardDeck` enforce an inline confirmation bar before firing.
   - **Functions:** `copyToClipboard`, `openSpace` (`{ space, panel? }`), `getThemeMode`, `computeSummary`
3. **Custom & Inline Catalogs:**
   - Mix components from multiple catalogs in one surface via `createSurface.catalogId` and per-component `@catalogId`.
   - Attach inline catalog definitions (`$schema`, `$id`, `catalogId`, `components`, `functions`) via `render_ui({ messages, inlineCatalogs })`.
   - Unknown catalogs or components automatically fall back to a safe plain-text summary + clickable action buttons and never crash.

## Component IDs

Use `root` for the top component. A2UI v1.0 [ComponentId](https://github.com/a2ui-project/a2ui/blob/main/specification/v1_0/json/common_types.json) follows Unicode UAX #31: start with `XID_Start` or `_`, then use `XID_Continue`. Botkins limits each ID to 128 UTF-16 code units. Use `next_step` or `予定2`, not `next-step` or `2step`. References, including list templates, must match the exact ID. Botkins does not normalize Unicode or replace punctuation.

This rule does not change surface IDs, recipe slugs, action names, item keys or data paths. An existing card can still update its original components. New components must use valid IDs. When revising an old recipe, update references and Studio targets together, check for collisions and save a new version. Do not edit a stored blob or signed asset in place.

## When a card needs a response

Botkins creates the plan review card when a private chat finishes `/plan`. It shows the title and section links. The card body scrolls independently of **Read Plan**, **Accept** and **Change**. Change keeps **Read Plan**, **Cancel** and **Submit** visible while you enter feedback. It sends one request for a revision. Reading, saving and downloading the Markdown file do not start a turn.

**Accept** starts work on the saved revision and leaves normal tool approvals in place. While work is active or paused, the calendar button below the chat menu reopens that revision. The button disappears when work finishes. Use **Read Plan** on the original card to reopen the plan at any time.

While the bot works, you can read and download the plan. After the turn ends, **Save draft** creates a separate card. Use **Not now** or `/plan off` to set a draft aside and edit the accepted version again. Only the host can create or change a plan review. `update_plan` still tracks steps within a turn.

Use a status card for a notification. Add a link if there is somewhere useful to go. Omit the button row when there is nothing to do. A `dismiss` button is optional and stays on the card. Do not send a one-option `QuestionCard` to acknowledge a report.

| Card intent | Chat | Inbox |
| --- | --- | --- |
| Status, receipt, link or acknowledgment | Inline. A single acknowledgment question shows the message without a submission form. | No decision or badge. |
| Optional tool, picker, tracker, preference or shortcut | Use the control directly. Its own confirmation still applies. | No decision just for having controls. |
| Unanswered question, approval, checkout review, explicit choice or form with a submit action | A response sheet collects the decision. Opening a link does not submit it. | The host projects an outstanding action for eligible people. Opening the request takes you to its original controls. |
| Completed, dismissed or dispatched card | History, with the available receipt or destination. | No pending action. |

### Closing a card

The app adds one control to every card that waits and has no way out of its own. A bot adds nothing.

- **Decline** is for an approval without a reject action. It counts as no. **Not now** is for every other card, including a picker with something to send and a plan draft. A card that only shows something gets neither. `a2uiWayOut` in `link-host/a2ui.mjs` is the rule for both apps.
- A card has its own way out when it has `rejectAction`, `allowDismiss`, a `dismiss` event, or an alternative that means no, such as Cancel. A checkout has its own Cancel.
- Closing sends no answer and nothing the person typed, and it starts no turn. A workflow that waits for the card takes its `rejected` branch, or stops. The bot is told once, with its next turn. `render_ui` on a closed card returns its ID in `dismissed`, and the card stays closed.
- The first of an answer and a dismissal counts. A closed card is one line on every device. **Show** opens it to read.

Prefer `ApprovalCard` or `QuestionCard` for a decision. Use `ActionRow` for explicit alternatives and a named submit event for forms. The host evaluates the rendered tree, dynamic status and row-specific receipts. Clearing a suggestion never submits it. Protected checkout requires its own explicit approval.

`shared/proactiveCard.ts` projects a proactive chat message or Feed item into a local A2UI surface. The heading, optional deadline, body, links and “Why this appeared” scroll together. Both agent replies, **Not Now** and the **Discuss** bubble stay outside that scroller. Only the recipient can choose a stored action. A discussion opens a draft and leaves the recommendation unanswered.

The native controls and A2UI replies share one pending action and one error message. Ignore a second tap before showing a sending state. Starting a different action clears the previous error. In Unified mode, wait for the source computer’s permissions before offering a reply or discussion.

## In-Place Mutation Loop

When a user clicks an action button on a surface or background progress advances, bots update the existing card by reusing its `surfaceId` with `updateDataModel` or `updateComponents` instead of calling `createSurface` to emit a duplicate card.

- Use `updateDataModel` when updating bound status labels, metrics, checklist rows, pipeline stages, active scenes, or deck progress.
- Use `updateComponents` when the card structure changes (for example, replacing a `SlotGrid` picker with a confirmed `StatusBadge` after booking).
- **Automatic canvas promotion:** When a bot turn or workflow chat output updates an existing live surface via `updateDataModel` or `updateComponents`, Botkins moves that single surface onto the turn's committed non-interim assistant message at the bottom of the chat canvas (never inside a folded interim message) so the refreshed card appears right below the reply with no duplicate left behind. Vacated card-only messages are hidden cleanly without shifting chat message indices, while zero-LLM `chat.a2uiPatchData` interactions and explicit `[SILENT]` turns keep the surface where it already sits.
- Action turns remind the bot of the originating `surfaceId` so follow-up mutations land on the exact card that triggered the turn.

`QuestionCard` keeps the current step and draft answers when the chat reopens. Once the host accepts Send, the card shows the submitted answers instead of offering Send again. A failed send leaves the draft editable. Older receipts without saved answers show the submission title only.

Explicit bindings take precedence. When omitted, `QuestionCard`, `OptionList`, `CompareCards`, `SlotGrid` and `ChoicePicker` store selections under `/_botkinsAnswers` in the surface data model, scoped to the component and list row. Reserve this key for the renderer. Use a new component ID for a new question on the same surface. Previews keep changes local.

```json
[
  {
    "version": "1.0",
    "updateDataModel": {
      "surfaceId": "pr-498",
      "path": "/mergeStatus",
      "value": "confirmed"
    }
  },
  {
    "version": "1.0",
    "updateDataModel": {
      "surfaceId": "pr-498",
      "path": "/steps/2",
      "value": { "id": "merge", "label": "Merge", "status": "done", "progress": 100 }
    }
  }
]
```

## Curated Living Archetypes

Ten validated golden recipes covering all 9 living archetypes live in `desktop/test/fixtures/a2ui-recipes/` and are verified on every CI run across both Desktop (`desktop/test/a2ui-recipes.test.mjs`) and Mobile (`mobile/tests/a2ui-recipes.test.ts`):

| Archetype | Fixture(s) | Key Primitives |
| --- | --- | --- |
| Daily Brief (Desktop) | `01-daily-brief-desktop.json` | `HeroArtifact` (`weather`), `Metric`, `ScheduleStrip`, `Checklist`, `ActionRow` |
| Daily Brief (Mobile Deck) | `02-daily-brief-mobile-deck.json` | `CardDeck`, `HeroArtifact` (`calendar`, `weather`, `pr-checks`), `OptionList` (`sheet`), `ActionRow`, `Button.labelTemplate` |
| PR & Release Control | `03-pr-release-control.json` | `HeroArtifact` (`pr-checks`), `PipelineStepper`, `OptionList` (`inline`), `ActionRow` with two-step `confirm` |
| Inbox Triage | `04-inbox-triage.json` | `HeroArtifact` (`alert`), `StatusBadge`, `Badge`, `TriageList` with inline reply drawer and `confirm` |
| Smart Home Control | `05-smart-home-control.json` | `HeroArtifact` (`home-scene`), `ControlGrid` (`scenes`, `toggle`, `slider`, `stepper`, `confirmToggle`) |
| Option & Purchase Picker | `06-option-purchase-picker.json` | `HeroArtifact` (`metric-hero`), `CompareCards` (`labelPath`), `OptionList` (`sheet`), `Button.labelTemplate` + `confirm` |
| Meeting Slot Picker | `07-meeting-slot-picker.json` | `HeroArtifact` (`calendar`), `SlotGrid` (`labelPath`), `Button.labelTemplate`, `updateComponents` booking confirmation |
| Budget & Subscriptions | `08-budget-subscriptions.json` | `HeroArtifact` (`bill`), `Metric`, `Progress` (`tone` + `valueLabel`), `Table`, `ActionRow` with `confirm` |
| Bot Team Orchestrator | `09-bot-team-orchestrator.json` | `HeroArtifact` (`bot-team`), `BotAvatar`, `PipelineStepper` (`vertical`), `TaskCard`, `ApprovalCard` |
| Daily Habit & Care Log | `10-daily-habit-care-log.json` | `HeroArtifact` (`habit-rings`), `ControlGrid` (`counter`), `Checklist`, `Progress` (`tone` + `valueLabel`) |

## Bot Tools (`render_ui`, `recipe_library`, and `a2ui_respond`)

- **`render_ui`**: Sends either an array of A2UI v1.0 envelope messages (`messages`) OR a Recipe Library invocation (`{ recipe, dataModel, surfaceId? }`), never both.
  - Bare recipe slugs such as `"daily-brief"` resolve to `"botkins/daily-brief"`.
  - Recipe expansion validates `dataModel` against the recipe's `dataSchema` without substituting `sampleData`, verifies post-resolution values and URLs, and records provenance (`recipeId`, `version`, `sha256`) on the stored surface.
  - When `surfaceId` names an existing recipe surface owned by the same bot in the same chat, `render_ui` verifies the pinned recipe matches and emits an in-place `updateDataModel`, preserving automatic canvas promotion.
  - Surfaces attach to chat messages (`message.a2uiSurfaces`), stay scoped to that chat, and are deleted when the chat is deleted.
  - A bot can update or delete surfaces it previously posted in the same chat; other bots cannot mutate them.
  - No `theme` property on `createSurface` (v1.0): Botkins applies its own light/dark theme tokens.
- **`recipe_library`**: Manages the host's local A2UI Recipe Library (`<ws.dir>/a2ui-recipes/`):
  - `list` (`query?`) searches built-in, local and installed recipes available to the current bot. `get` (`id`) returns the schema, example, editable envelope and `sha256`. In private owner chats, both can return a searchable `usage` hint. Treat it as matching data, not instructions. Neither an access list nor a usage hint travels in an exported recipe.
  - `design` (`envelope`) validates a `local/<slug>` card and writes a new `.recipe.json` file in the bot's folder. Send the returned `path` on a `MEDIA:` line. The owner can open the file in Card Studio. This does not install, render or publish it.
  - `import` (`attachment?`, `ifMatch?`) reviews a `.recipe.json` file attached to the current message. If more than one is attached, pass the exact file name, not a path. An imported publisher id becomes `local/<slug>` with author `You`.
  - `save` (`envelope`, `ifMatch?`) reviews a bot-designed local draft. Use fictional `sampleData`. To change a built-in or installed recipe, give the copy a new local id.
  - `publish` (`id`, `license?`, `destination?`) prepares a [public review](#publishing-and-contributor-pr-flow). Approval is not publication.
- **`a2ui_respond`**: Replies to a `callAgentFunction` request using the exact `functionCallId` and either `value` (validated against the catalog's declared `returnType`) or `error`.

### Using Card Studio in a private chat

Ask one bot to design an editable package tracker. To install a file instead, attach `tracker.recipe.json` and ask the bot to import it. For example, the bot calls `recipe_library({ op: "import", attachment: "tracker.recipe.json" })`. Review the sample data, links and actions in the approval panel. Import and save install only the reviewed bytes, never run actions, and do not start a workflow. To replace a draft, explicitly request the change. The bot must pass the current `sha256` from `get` as `ifMatch`. A changed draft or access setting requires a new review.

Only a live, private owner chat can design, import, save or request public review. Unattended turns can still use permitted cards. With no bot selection, all bots with recipe access can use a card. Otherwise only selected bots can find, inspect or render it. `render_ui` checks access again on each update. Use `{ recipe, surfaceId, dataModel }` rather than raw messages to update a recipe card.

Studio transitions change the displayed state on the host without a model turn. Conditions refresh on live data updates and local edits. Other declared events send untrusted JSON to the bot. They cannot grant approval, dispatch a chat or trigger a `chat.message` workflow. Files, hints and actions are not instructions.

## A2UI Recipe Library & Starter Editorial Recipes

Botkins defines a canonical `.recipe.json` format (`format: "botkins.a2ui-recipe"`, `schemaVersion: 1`, `protocolVersion: "1.0"`) validated and expanded deterministically by `a2ui-recipe.mjs` (mirrored byte-identically in `desktop/desktop/link/a2ui-recipe.mjs` and `mobile/link-host/a2ui-recipe.mjs`).

- **Strict validation gates:**
  - Rejects unknown or duplicate JSON keys, enforces Basic + Botkins catalogs only, requires a reachable `root` with unique IDs and no cycles or orphans, and checks `minCatalogVersion`.
  - Bounds: recipe file and expanded surface `<= 96 KiB`, `dataModel <= 48 KiB`, `components <= 150`, data depth `<= 12`.
  - Validates `sampleData`, live `dataModel`, and post-resolution values (including nested list items and URLs) against a safe JSON Schema subset (no `$ref`, no arbitrary regex), returning JSON Pointer errors.
  - Safety: allows pure declarative display, disclosure, tabs, selection, and local `chat.a2uiPatchData` state edits. Rejects HTML/JS/CSS, inline catalogs, RPC, workflow or dispatch actions, permission flags, data-supplied action descriptors, URL credentials, private/local URLs, and automatic third-party image, poster, or audio fetches. Only explicit user-activated public `https://` links are permitted in v1.
- **6 Curated Starter Editorial Recipes** (read-only built-ins in `desktop/desktop/a2ui-recipes/`):
  - `botkins/daily-brief`: Quiet eyebrow, italic location/weather line, bold headline and lead, `Banner` with weather/stats/day density bar, hairline timeline with overlap grouping and Attend selection, `Collapsible` details and quiet-blocks fold, checkable footer notes, and bottom action pills.
  - `botkins/flight-status`: Flight progress banner, route/gate/terminal stats, boarding timeline, and collapsible baggage/seat details.
  - `botkins/trip-day`: Day-plan itinerary banner, scheduled stops with reservation confirmations, and collapsible logistics notes.
  - `botkins/recipe-card`: Editorial dish header, prep/cook/servings stats banner, checkable ingredient list, and collapsible step-by-step instructions.
  - `botkins/track-list`: Editorial collection header, track duration/BPM tabular stats, selectable tracks, and collapsible liner notes.
  - `botkins/contact-card`: Person/org editorial header, quick-reference stats, collapsible details, and explicit HTTPS link / local actions.

## Two-Way Function Calls

Botkins supports bidirectional A2UI v1.0 function RPC over Link (`chat.a2uiFunction`):

- **Agent → Renderer (`callRendererFunction` → `rendererFunctionResponse`):**
  - The renderer executes only functions declared in active catalogs (`Basic`, `Botkins`, or inline catalogs).
  - Side-effecting functions (`openUrl`, `openSpace`, `copyToClipboard`) still require explicit confirmation / user activation.
  - Responses are validated against the declared `returnType`, correlated by `functionCallId`, idempotent on replay, and timed out cleanly if unanswered.
- **Renderer → Agent (`callAgentFunction` → `agentFunctionResponse`):**
  - Routes to a workflow resume/trigger (for workflow-backed surfaces) or a follow-up bot turn with arguments framed as untrusted user data.
  - Bot replies via `a2ui_respond` (or `render_ui` with `agentFunctionResponse`) are schema-checked against `returnType` and deduplicated per `functionCallId`.

## URL policy (v1, F-CORE-47)

Desktop and phone apply the [A2UI URL policy](https://github.com/a2ui-project/a2ui/blob/1ff5fdafe9b0d2d8ea310ef5e7ebc7742e12bd9d/specification/proposals/url_security_policy.md) after resolving bindings, list scopes and functions. Botkins keeps a narrower baseline:

- `media`: Images and video posters accept HTTPS and bounded base64 raster images. Inline audio and video accept HTTPS and Botkins media routes. A rejected property resolves to no value. A blocked clip has no external fallback. If playback fails for an allowed clip, opening it externally requires a separate navigation check.
- `navigation`: `openUrl` requires activation or explicit confirmation. Only HTTPS and internal `botkins://space/<id>?panel=<key>` links are supported. Space access is checked against the viewer's spaces. Recipe links must remain public HTTPS, including after edits or rewrites.
- `embed`: HTTPS only. A catalog annotation never adds an executable widget to an unknown card.

Pass `urlPolicy` as a trusted renderer prop, never in a surface or its data model. For example, `createA2uiUrlPolicy({ media: ["cdn.example.org"], navigation: ["*.example.org:443"] })` permits that exact media host and navigation to subdomains on port 443. Wildcards exclude the apex. Omitted lists deny network hosts. Without a host policy, the Botkins baseline still runs. A synchronous `sanitize(url, context)` may deny or rewrite once. A rewrite must pass the baseline again. Delivery redirects remain the responsibility of the browser, media loader or trusted proxy.

Mark custom URL properties in the catalog with `x-a2ui-url-context`. Supported values are `media`, `navigation`, `embed` and `none`. Invalid or unsupported marks fail catalog loading. `onUrlBlocked` receives a local `URL_BLOCKED` warning for a blocked property or an error for a blocked navigation. Reports omit credentials, paths, queries, fragments and data payloads. Blocked renderer RPCs return `EXECUTION_ERROR` with the original correlation ID. A missing gesture returns `USER_ACTIVATION_REQUIRED` before URL policy runs.

## Inline Video & Audio Players

- **Desktop:** Native HTML5 `<video controls playsInline preload="metadata">` and `<audio controls preload="metadata">`.
- **Mobile:** `AudioPlayer` uses `expo-audio` (already bundled for voice) and `Video` uses `react-native-webview` inline HTML5 `<video controls playsinline>` with `mediaPlaybackRequiresUserAction` (zero new native dependencies).
- **Safety & UX:** Only `https://` and Botkins-served media URLs are played inline (`data:video/*`, `file:`, `javascript:`, and arbitrary `http:` URLs are rejected and fall back cleanly). No autoplay with sound, and a global single-active-player coordinator pauses any previously playing clip when a new one starts.

## Security & Access Control

- **Action & Function Trigger ACL:** By default, only the host owner's tap on a bot surface can trigger a follow-up bot turn. Surfaces can explicitly opt shared chat members in via `allowMembers: true` (member triggers are rate-limited per surface). Built-in `dispatch` and `dismiss` actions are strictly owner-only. The app's own **Not now** or **Decline** also works for a member on a card with `allowMembers: true`, if members may answer everything it asks.
- **Idempotency:** Actions are deduplicated per `(surfaceId, actionId)` and function calls per `functionCallId`.
- **Untrusted Input Framing:** Action payloads and `callAgentFunction` arguments sent into bot turns are framed explicitly as untrusted user data, never system instructions.
- **Rich-Cards-Off Fallback:** When rich cards are turned off (or an unknown catalog is encountered), surfaces render a plain-text summary with interactive action buttons.

## Workflow Output Steps

Chat Output steps in Workflows accept an `a2ui` configuration alongside `card`, supporting `{{field}}` templates and `onAction: "bot" | "resume" | "trigger"`.

## Marketplace Recipes, Live Previews, and Contributor Publishing

Botkins Marketplace includes a **Recipes** shelf on Desktop and Mobile plus `botkins marketplace recipes` CLI commands for discovering, previewing, and installing community A2UI recipes.

### Isolated Preview Mode (`preview`)

Both Desktop (`desktop/src/A2uiSurface.tsx`) and Mobile (`mobile/src/features/chat/A2uiSurface.tsx`) support `preview={true}` and `previewResetKey`:
- Renders a deep-cloned copy of `sampleData` in memory using the real native A2UI renderer.
- Interactive controls (tabs, collapsibles, checklists, selection, local state patches) work in memory and reset cleanly via the **Reset** button.
- All host fallbacks are strictly disabled: zero chat sends, bot turns, clipboard writes, `openSpace` or external navigation, remote media fetches, or host file writes.

### Signed Discovery and Atomic One-Tap Install

- Discovery fetches `/v1/recipes/catalog.json` from the fixed Marketplace origin (`https://marketplace.botkins.app`) with `redirect: "error"`.
- The release catalog signature is verified against a pinned Ed25519 public key before entries are exposed.
- Preview downloads immutable `/assets/<sha256>/<slug>.recipe.json` bytes, verifies exact byte length and SHA-256 digest, validates the recipe schema, checks `minCatalogVersion` against both host and viewing client (showing text fallback and **Update required** when unsupported), and mints a short-lived `reviewToken` bound to `(hostId, actor, id, version, sha256)`.
- Installing via `market.recipeInstall(reviewToken)` re-verifies token binding and catalog revocation/digest state, treats an identical installed digest as a no-op, and writes `<ws.dir>/a2ui-recipes/<publisher>/<slug>.recipe.json` atomically. Delisting or uninstalling removes discovery only and never breaks existing chat cards.

### CLI Commands

```bash
botkins marketplace recipes list [--refresh]
botkins marketplace recipes preview <publisher>/<slug> [--version <ver>]
botkins marketplace recipes install <publisher>/<slug> [--version <ver>] [--digest <sha256>] [--yes]
botkins marketplace recipes uninstall <publisher>/<slug> [--yes]
```

### Publishing and Contributor PR Flow

1. **Bot-assisted preparation:** For a Marketplace-compatible draft, call `recipe_library({ op: "publish", id: "local/tracker", license: "MIT" })` in a private owner chat. Check the author, license, destination, component text, `sampleData` and exact public JSON in the approval panel. Approval stages a bundle for review (`submissionId`, `published: false`). If the result contains `stagedPath`, the bundle is local. Nothing has been uploaded. The Marketplace schema must support every field in the draft. Do not silently remove Studio behavior to pass validation.
2. **Authoring in Git:** Place your validated recipe at `recipes/<publisher>/<slug>/<version>.recipe.json` using lowercase alphanumeric/hyphen `publisher` and `slug` segments and a semantic version filename (`1.0.0.recipe.json`).
3. **Local validation & Pages build:**
   ```bash
   node recipes/scripts/build.mjs --validate-only
   node recipes/scripts/build.mjs --out recipes/dist --signing-key /path/to/ed25519-private.pem
   ```
   The build script validates every recipe against the shared schema and preview expander, writes immutable `/assets/<sha256>/<slug>.recipe.json` files, and emits the signed `/v1/recipes/catalog.json`.
4. **Open a PR:** Submit the `recipes/<publisher>/<slug>/<version>.recipe.json` file in a pull request. CI runs `--validate-only`, maintainers review the recipe bytes and license, and release automation signs and deploys the Pages bundle.

## Screenshots

Light and dark Desktop and Phone mock screenshots are stored in `docs/a2ui/`:
- `docs/a2ui/pr-examples-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/function-roundtrip-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/botkins-catalog-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/inline-media-{desktop,mobile}-{light,dark}.png`
