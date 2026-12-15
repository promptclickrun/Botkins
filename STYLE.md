# Botkins Style Guide

Write for someone working with their own bots on their own computer. Make it easy to tell **who did what**, **what needs a decision** and **what will happen next**. Use these conventions across desktop, phone, Watch, CLI, docs and bot cards. See [DESIGN.md](DESIGN.md) for the visual system and desktop examples.

## 1. Voice and tone

- **Speak directly.** Say “you” and “your”. Let Botkins describe the state of the work. Let a named bot speak in the first person about its own contribution.
- **Use the fewest words that keep the meaning.** Give a control a label and, when needed, one line of help. Give an empty state a title, at most one short explanation and a way forward.
- **Make the scope clear.** Name the bot, project, computer or thread when an action depends on it. Repeat a name only where someone could mistake the destination.
- **Be precise about control.** Distinguish opening, drafting, sending and approving. Describe what the person can inspect or undo. Keep permission prompts specific about the action and its effect.
- **Report what is known.** Use real counts, step totals and reset dates. Say `Not available` or omit a missing measure. Reserve reassuring statements for states the app has verified.
- **Keep the interface quiet.** Use short sentences, active verbs and sentence case. Leave hype, exclamation marks and em dashes out of controls and release notes. Keep emoji in conversation and reactions.

## 2. Capitalization and terminology

Use sentence case for titles, navigation, menus, badges and buttons. Keep proper names such as Botkins, GitHub and TestFlight intact. Write desktop group labels in sentence case. Small plan markers such as `NOW` and the phone's uppercase section style are typographic treatments.

| Term | Use |
| --- | --- |
| **Briefing** | The desktop view of **Inbox**. Use Inbox for the sidebar destination and shared queue. |
| **Canvas** | The project overview. **Map** and **List** are two views of the same work. Use the current project name or **All projects** for scope. |
| **Studio** | The adjustable work area beside a desktop thread. Call an individual shared item a **tab**. Reserve “side pane” and `side_pane_*` for implementation and tool documentation. |
| **Bot Studio** and **Card Studio** | Bot Studio edits a bot's look. Card Studio builds chat cards. Keep each full name to distinguish it from Studio. |
| **Main** and **Threads** | Use these [destination names](desktop/src/places.ts) on desktop and phone. A conversation is a thread. “Chat” describes the activity or the chat area, as in **Show chat**. |
| **bot** and **Bloub** | The bot does the work. Its avatar is a Bloub. Use the bot's name where possible. **Agents** identifies the workers involved in a turn. |
| **your computer** | The machine running the work. Use **This computer** locally or its name when switching. Use **Update all** for the action in Settings › Computers. |
| **tools** | The capabilities a bot can use. Name MCP in details when someone needs the protocol name. |
| **Market** | The short phone tab label. |

## 3. Microcopy patterns

### One project across three views

In the [Fieldnotes example](DESIGN.md), Mira needs a decision on the next issue. Keep the same project, task and item names as the person moves through the app.

| Where | Example | Purpose |
| --- | --- | --- |
| Briefing greeting | **Good afternoon** · 1 decision needs you. 1 bot is working. | Give a time cue and a factual summary. |
| Briefing composer | What should we work on? | Keep the selected bot, project and model visible around the draft. |
| Needs you | **Review the Fieldnotes issue** · Mira · Fieldnotes | Name the decision. Use **Choose** for a question and **Review** to inspect a request. |
| Canvas node | **Orbit** · Working · Build the issue page | Show owner, state and contribution. Keep status readable without its color. |
| Canvas composer | Ask Mira about Fieldnotes… | Make the recipient and project explicit. |
| Studio header | **Fieldnotes / Issue 08** · Opened by **Mira** | Identify the work and who brought it into the thread. |
| Studio conversation | “Scout checked the route. How does the opening feel?” | Let the person read the page beside the message. Ask one useful question. |

### Actions and consequences

Start action buttons with a verb. Aim for one to three words. Name destinations directly. Keep generic row titles short and put supporting detail on the next line.

| Intent | Wording and behavior |
| --- | --- |
| Inspect a task | **Review task** opens the review. Offer **Approve** or **Request changes**. After a note, **Send back** submits it. |
| Give feedback | **Suggest edits** opens the input. **Add to draft** puts the suggestion in chat for the person to review and send. |
| Change the view | **Focus** gives Studio more room. **Show chat** restores the conversation. **Desktop preview** and **Phone preview** change the size of the same page. |
| Put Studio away | **Hide Studio** in the chat header and **Close Studio** in the pane keep its tabs. |
| Remove a shared tab | Ask **Close “Issue 08”?** Explain “This removes the tab from this thread on all your devices.” Offer **Cancel** and **Close tab**. |

Confirm every delete, removal, revocation or unpairing, including actions in menus and gestures. Name the affected object and consequence. Repeat the specific verb on the final button, such as **Delete chat**, **Remove computer** or **Revoke key**.

### Status and recovery

- **Needs you** means a person can answer or decide. **Working** means work is under way. **Blocked** means something prevents progress. **Done** marks completion. Keep a request for input distinct from a failure.
- **Progress** can read `3 of 5 steps`, `Step 2 of 5 · Write tests` or `2 running · 3 of 5 done`. For reported plan usage, use `62% of weekly left · resets Mon`.
- **Loading** can use a skeleton or `Loading computers…`. Reserve `You’re all caught up.` for a live, empty queue. When offline, say `Reconnect to check pending requests.`
- **Recovery** names what changed and what was kept. For example, `The selected bot or project is unavailable. Your draft is saved.` Pair it with **Reset selection**. Keep stack traces, internal IDs and secrets out of alerts.

## 4. Iconography

Use Lucide (`lucide-react` on desktop, `lucide-react-native` on phone). Keep the visual weight of neighboring icons consistent.

| Context | Treatment |
| --- | --- |
| Workspace switch | `CalendarDays` for Briefing, `Layers` for Canvas, `Sparkles` for Studio. Use 17px icons and retain the names and pressed state when labels collapse. |
| Desktop controls | Shared buttons use a 1.85 stroke. Start at 18–19px for standard actions, 15–16px for compact controls and 14px for Studio tabs. |
| Phone controls | Use a 2.2 stroke, 19pt for buttons, 15–16pt for chips, 12pt for badges and 18pt in a 32pt `IconTile`. |
| Bots and providers | Show a bot's bare `BotAvatar` and the model provider's own `ProviderIcon`. |

Give every icon-only control a name through `aria-label` or `accessibilityLabel`. Describe the action and object, especially when two close buttons are near each other. Use **Close Studio** and **Close tab Issue 08**. Give the divider the name **Resize Studio** and expose its current width. Hide decorative icons from assistive technology.

## 5. A2UI cards house style

### Choose where the work belongs

| Need | Surface |
| --- | --- |
| A short answer, question or acknowledgment | Plain chat text. |
| A decision, approval, form, reminder, briefing, important update or a delivery from a routine or workflow | One [A2UI 1.0 card](docs/a2ui.md) via `render_ui`. Put the action where the person can use it in the thread on desktop and phone. |
| A page, table or website to inspect and revise while talking | [Studio](desktop/docs/SIDE_PANE.md#studio-on-desktop). Give the tab a meaningful title such as **Issue 08**. Let the content keep its own design. |
| A silent routine or workflow | Emit `[SILENT]` or return `{"wakeAgent": false}` from a script. |

A card appears below the reply in the same message. Let it stand alone or introduce it briefly. Avoid duplicating its contents in prose or in Studio. For Fieldnotes, the **issue page** belongs in Studio. A **choice between two headlines** fits in a card.

### Card structure

1. Set `"version": "1.0"`. Declare `"catalogId": "https://botkins.app/a2ui/catalog/v1.json"` on `createSurface` and set `"sendDataModel": true` for interactive bindings. Use `root` as the root component ID. Only add `@catalogId` to a component when mixing catalogs.
2. Start with `Card > Column`. Use a short `Text` heading with `variant: "h3"`, a caption such as `source · who · state` and a `Row` of badges. Use `Badge` for metadata and routine review tags. These follow the selected accent, including older neutral and warning tags. Use `StatusBadge` for an actual warning. Keep body `Text` plain, short and free of Markdown.
3. Choose the smallest component that carries the information. Check it at phone width and beside an expanded Studio. Use one prominent action and give secondary actions less weight.
4. Update the same `surfaceId` when progress changes or the person acts. Use `updateDataModel` for values and `updateComponents` for structure. In Studio, use `side_pane_update` with the original panel ID for revisions to a page or table.

### Components by purpose

| Purpose | Catalog components |
| --- | --- |
| Brief or summary | `HeroArtifact` with `calendar`, `weather`, `alert`, `receipt`, `bill`, `pr-checks`, `home-scene`, `habit-rings`, `bot-team` or `metric-hero`. Choose `lavender`, `sage`, `peach`, `blue` or `neutral`. |
| Work and progress | `BotAvatar`, `TaskCard`, `ScheduleStrip`, `Checklist` with `@path` persistence, `PipelineStepper` and `Progress` with `tone` and `valueLabel`. |
| Decisions and controls | `ApprovalCard`, `ActionRow`, `TriageList`, `ControlGrid`, `CompareCards`, `SlotGrid` and `OptionList` (inline or sheet). Use `QuestionCard` for stepped questions on supported clients or `CardDeck` for a sequence of cards. |
| Data | `Metric`, `Chart`, `Table` with `columns: string[]` and `rows: string[][]`, or `NutritionFacts`. |

### Actions and badge tones

- Bind `CompareCards`, `SlotGrid` and `OptionList` to `labelPath` and `Button.labelTemplate` so an action such as `Book {{selectedSlotLabel}}` changes with the selection.
- Use `Approve` (primary) and `Deny` for permission decisions. Require inline two-step `confirm: { prompt, confirmLabel, cancelLabel, tone }` for destructive actions, security changes, unlocking, deletion, cancellation and merging.
- Leave informational updates button-free by default. Add a borderless **Open …** link with `openUrl` when useful, or **Got it** with `{"event":{"name":"dismiss"}}` for optional dismissal. Neither asks for a response. See [card intent](docs/a2ui.md#when-a-card-needs-a-response).

| Tone | Appearance | Meaning |
| --- | --- | --- |
| `positive` | Green | Done, merged, passed, healthy |
| `warning` | Theme warning color | Risk, conflict or approaching a limit |
| `negative` | Red | Blocked, failed, urgent, destructive |
| `accent` | Selected theme accent | Needs review, in progress, informational highlight |
| `neutral` | Muted | Metadata, version or count |

## 6. Public copy

Use plain, concrete descriptions in the FAQ and release notes. Describe only what is live in a published release. Keep internal verification notes, PR numbers, file paths and commit hashes in engineering records. Format release notes with `## Botkins <version>` and **New**, **Better** and **Fixed** sections. Give each user-visible change one sentence.
