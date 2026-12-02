# A2UI 1.0 in Botkins

Botkins supports **A2UI 1.0** (`https://a2ui.org/specification/v1.0-a2ui/`) as a first-class way for bots, workflows, routines, and tasks to post interactive, data-bound UI directly into any chat on desktop and mobile.

## Supported Catalogs

Both catalogs are advertised in `render_ui` and in Link `Meta.a2uiRendererCapabilities` (`renderer_capabilities.json` v1.0):

1. **A2UI Basic Catalog** (`https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`):
   - **Display:** `Text`, `Image`, `Icon`, `Video`, `AudioPlayer`, `Divider`
   - **Layout:** `Row`, `Column`, `List` (static child IDs or `{ componentId, path }` data templates), `Card`, `Tabs`, `Modal`
   - **Inputs & Actions:** `Button` (supports `labelTemplate` live interpolation from `dataModel` and inline two-step `confirm`), `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`
2. **Botkins Catalog v1** (`https://botkins.app/a2ui/catalog/v1.json`, mirrored in `desktop/desktop/link/a2ui-botkins-catalog.json` and `mobile/link-host/a2ui-botkins-catalog.json`):
   - **Core:** `BotAvatar`, `Badge`, `StatusBadge`, `Metric`, `Progress` (`tone` and right-aligned `valueLabel`), `Chart` (`bar` and `line`), `Table`, `TaskCard`, `ApprovalCard`, `NutritionFacts`
   - **`NutritionFacts`:** Draws an FDA-style label: `title` (default "Nutrition Facts"), `subtitle`, `servings`, `servingSize`, `calories`, `nutrients` rows `{ name, amount?, dailyValue?, indent?: 0-2, bold? }` (bold defaults on at indent 0; a numeric `dailyValue` gets a `%`), optional `vitamins` rows below a thick rule, and an optional `footnote`. Rows can be literal or `{"@path"}` bound. It always renders as a white printed label, in every theme.
   - **Living-Card Primitives:** `ScheduleStrip`, `Checklist`, `ActionRow`, `PipelineStepper`, `TriageList`, `ControlGrid`, `CompareCards`, `SlotGrid`
   - **Focus Deck & Tactile Primitives:**
     - `CardDeck`: Multi-step peeking card carousel with a segmented top progress rail (active pill + completed checkmarks), spring snap physics on Mobile, arrow/keyboard navigation on Desktop, auto-advance on step completion or skip, an "All done!" completion summary card, and persisted deck progress over `chat.a2uiPatchData`.
     - `HeroArtifact`: Visual deck and card header mini-widgets across 8 variants (`calendar`, `weather`/`alert`, `receipt`/`bill`, `pr-checks`, `home-scene`, `habit-rings`, `bot-team`, `metric-hero`) and 5 pastel/glass tone surfaces (`lavender`, `sage`, `peach`, `blue`, `neutral`) adapted for Light, Mesh, and Dark themes.
     - `OptionList`: Selectable option rows supporting `presentation: "inline"` or `presentation: "sheet"` (translucent blurred bottom-sheet picker on Mobile and blurred popover/modal picker on Desktop) with lime active-pill chips, `@path` + `labelPath` patching via `chat.a2uiPatchData`, and live `Button.labelTemplate` updates.
    - **Editorial Daily Brief (`DailyBrief`):**
     - Single-shell editorial card with quiet top eyebrow + italic serif `locationWeather`, bold display `title` + `lead`, self-contained atmospheric Day Horizon banner (sky gradient by `weather.tone`, responsive single-line stats, and color-coded density bar with time ticks), optional `allDay` strip, hairline vertical timeline with automatic overlap clustering (`conflictGroup` or overlapping timestamps), zero-LLM clash resolution (`selectedConflictsPath` via `chat.a2uiPatchData`), inline tap-to-expand details (`location`, `phone`, safe `url`, `notes`), quiet block folding (`hideQuietByDefault`), checkable footer `notes` (`notesStatePath` via `chat.a2uiPatchData`), and tactile bottom action pills.
     - Supports client-side live "now" rule and past-event dimming when `date` (`YYYY-MM-DD`) matches today in `timezone`, and degrades to a chronological plain-text summary in `summarizeA2uiSurface` when rich cards are turned off.
   - **Zero-LLM Living State:** Interactive selections, checklist toggles, triage resolutions, and control tiles persist directly into `surface.dataModel` over `chat.a2uiPatchData` without starting an LLM turn, syncing live across Desktop and Mobile.
   - **Two-Step Confirmation:** Destructive, security, unlock, delete, and merge actions across `Button`, `ActionRow`, `TriageList`, `ControlGrid`, `OptionList`, and `CardDeck` enforce an inline confirmation bar before firing.
   - **Functions:** `copyToClipboard`, `openSpace` (`{ space, panel? }`), `getThemeMode`, `computeSummary`
3. **Custom & Inline Catalogs:**
   - Mix components from multiple catalogs in one surface via `createSurface.catalogId` and per-component `@catalogId`.
   - Attach inline catalog definitions (`$schema`, `$id`, `catalogId`, `components`, `functions`) via `render_ui({ messages, inlineCatalogs })`.
   - Unknown catalogs or components automatically fall back to a safe plain-text summary + clickable action buttons and never crash.

## In-Place Mutation Loop

When a user clicks an action button on a surface or background progress advances, bots update the existing card by reusing its `surfaceId` with `updateDataModel` or `updateComponents` instead of calling `createSurface` to emit a duplicate card.

- Use `updateDataModel` when updating bound status labels, metrics, checklist rows, pipeline stages, active scenes, or deck progress.
- Use `updateComponents` when the card structure changes (for example, replacing a `SlotGrid` picker with a confirmed `StatusBadge` after booking).
- **Automatic canvas promotion:** When a bot turn or workflow chat output updates an existing live surface via `updateDataModel` or `updateComponents`, Botkins moves that single surface onto the turn's committed non-interim assistant message at the bottom of the chat canvas (never inside a folded interim message) so the refreshed card appears right below the reply with no duplicate left behind. Vacated card-only messages are hidden cleanly without shifting chat message indices, while zero-LLM `chat.a2uiPatchData` interactions and explicit `[SILENT]` turns keep the surface where it already sits.
- Action turns remind the bot of the originating `surfaceId` so follow-up mutations land on the exact card that triggered the turn.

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
| Daily Brief (Editorial) | `11-daily-brief-editorial.json` | `DailyBrief` (Day Horizon weather/density bar, overlap clustering, zero-LLM clash resolution via `selectedConflictsPath`, quiet folding, checkable footer notes via `notesStatePath`, action pills) |
| PR & Release Control | `03-pr-release-control.json` | `HeroArtifact` (`pr-checks`), `PipelineStepper`, `OptionList` (`inline`), `ActionRow` with two-step `confirm` |
| Inbox Triage | `04-inbox-triage.json` | `HeroArtifact` (`alert`), `StatusBadge`, `Badge`, `TriageList` with inline reply drawer and `confirm` |
| Smart Home Control | `05-smart-home-control.json` | `HeroArtifact` (`home-scene`), `ControlGrid` (`scenes`, `toggle`, `slider`, `stepper`, `confirmToggle`) |
| Option & Purchase Picker | `06-option-purchase-picker.json` | `HeroArtifact` (`metric-hero`), `CompareCards` (`labelPath`), `OptionList` (`sheet`), `Button.labelTemplate` + `confirm` |
| Meeting Slot Picker | `07-meeting-slot-picker.json` | `HeroArtifact` (`calendar`), `SlotGrid` (`labelPath`), `Button.labelTemplate`, `updateComponents` booking confirmation |
| Budget & Subscriptions | `08-budget-subscriptions.json` | `HeroArtifact` (`bill`), `Metric`, `Progress` (`tone` + `valueLabel`), `Table`, `ActionRow` with `confirm` |
| Bot Team Orchestrator | `09-bot-team-orchestrator.json` | `HeroArtifact` (`bot-team`), `BotAvatar`, `PipelineStepper` (`vertical`), `TaskCard`, `ApprovalCard` |
| Daily Habit & Care Log | `10-daily-habit-care-log.json` | `HeroArtifact` (`habit-rings`), `ControlGrid` (`counter`), `Checklist`, `Progress` (`tone` + `valueLabel`) |

## Bot Tools (`render_ui` and `a2ui_respond`)

- **`render_ui`**: Sends an array of A2UI v1.0 envelope messages (`version: "1.0"` with `createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, `callRendererFunction`, or `agentFunctionResponse`).
  - Surfaces attach to chat messages (`message.a2uiSurfaces`), stay scoped to that chat, and are deleted when the chat is deleted.
  - A bot can update or delete surfaces it previously posted in the same chat; other bots cannot mutate them.
  - No `theme` property on `createSurface` (v1.0): Botkins applies its own light/dark theme tokens.
- **`a2ui_respond`**: Replies to a `callAgentFunction` request using the exact `functionCallId` and either `value` (validated against the catalog's declared `returnType`) or `error`.

## Two-Way Function Calls

Botkins supports bidirectional A2UI v1.0 function RPC over Link (`chat.a2uiFunction`):

- **Agent → Renderer (`callRendererFunction` → `rendererFunctionResponse`):**
  - The renderer executes only functions declared in active catalogs (`Basic`, `Botkins`, or inline catalogs).
  - Side-effecting functions (`openUrl`, `openSpace`, `copyToClipboard`) still require explicit confirmation / user activation.
  - Responses are validated against the declared `returnType`, correlated by `functionCallId`, idempotent on replay, and timed out cleanly if unanswered.
- **Renderer → Agent (`callAgentFunction` → `agentFunctionResponse`):**
  - Routes to a workflow resume/trigger (for workflow-backed surfaces) or a follow-up bot turn with arguments framed as untrusted user data.
  - Bot replies via `a2ui_respond` (or `render_ui` with `agentFunctionResponse`) are schema-checked against `returnType` and deduplicated per `functionCallId`.

## Inline Video & Audio Players

- **Desktop:** Native HTML5 `<video controls playsInline preload="metadata">` and `<audio controls preload="metadata">`.
- **Mobile:** `AudioPlayer` uses `expo-audio` (already bundled for voice) and `Video` uses `react-native-webview` inline HTML5 `<video controls playsinline>` with `mediaPlaybackRequiresUserAction` (zero new native dependencies).
- **Safety & UX:** Only `https://` and Botkins-served media URLs are played inline (`data:video/*`, `file:`, `javascript:`, and arbitrary `http:` URLs are rejected and fall back cleanly). No autoplay with sound, and a global single-active-player coordinator pauses any previously playing clip when a new one starts.

## Security & Access Control

- **Action & Function Trigger ACL:** By default, only the host owner's tap on a bot surface can trigger a follow-up bot turn. Surfaces can explicitly opt shared chat members in via `allowMembers: true` (member triggers are rate-limited per surface). Built-in `dispatch` and `dismiss` actions are always strictly owner-only.
- **Idempotency:** Actions are deduplicated per `(surfaceId, actionId)` and function calls per `functionCallId`.
- **Untrusted Input Framing:** Action payloads and `callAgentFunction` arguments sent into bot turns are framed explicitly as untrusted user data, never system instructions.
- **Rich-Cards-Off Fallback:** When rich cards are turned off (or an unknown catalog is encountered), surfaces render a plain-text summary with interactive action buttons.

## Workflow Output Steps

Chat Output steps in Workflows accept an `a2ui` configuration alongside `card`, supporting `{{field}}` templates and `onAction: "bot" | "resume" | "trigger"`.

## Screenshots

Light and dark Desktop and Phone mock screenshots are stored in `docs/a2ui/`:
- `docs/a2ui/pr-examples-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/function-roundtrip-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/botkins-catalog-{desktop,mobile}-{light,dark}.png`
- `docs/a2ui/inline-media-{desktop,mobile}-{light,dark}.png`
