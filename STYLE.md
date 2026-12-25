# Botkins Style Guide

Write for someone working with their own bots on their own computer. Make it easy to tell **who did what**, **what needs a decision** and **what will happen next**. Use these conventions across desktop, phone, Watch, CLI, docs and bot cards. See [DESIGN.md](DESIGN.md) for the visual and interaction contract, which follows the Botkins Face specification, edition 1.0.

## 1. Voice and tone

- **Speak directly.** Say “you” and “your”. Let Botkins describe the state of the work. Let a named bot speak in the first person about its own contribution.
- **Use the fewest words that keep the meaning.** Give a control a label and, when needed, one line of help. Give an empty state a title, at most one short explanation and a way forward.
- **Make the scope clear.** Name the bot, project, computer or thread when an action depends on it. Repeat a name only where someone could mistake the destination.
- **Be precise about control.** Distinguish opening, drafting, sending and approving. Describe what the person can inspect or undo. Keep permission prompts specific about the action and its effect.
- **Report what is known.** Use real counts, step totals and reset dates. Say `Not available` or omit a missing measure. Reserve reassuring statements for states the app has verified.
- **Configure without the vocabulary.** Say what something does before naming its mechanism. Describe a trigger the way a person would, such as “Weekdays at 9 AM” or “When a pull request opens”. Keep scheduler internals out of view.
- **Keep the interface quiet.** Use short sentences, active verbs and sentence case. Leave hype, exclamation marks and em dashes out of controls and release notes. Keep emoji in conversation and reactions.

## 2. Capitalization and terminology

Use sentence case for titles, navigation, menus, badges and buttons. Keep proper names such as Botkins, GitHub and TestFlight intact. Write desktop group labels in sentence case. Small plan markers such as `NOW` are typographic treatments.

| Term | Use |
| --- | --- |
| **Home** | The roster of the person's bots. Where the app opens and where Back leads. |
| **Bots**, **Channels**, **Flows**, **Marketplace**, **Settings** | The five places in the menu. Use these exact names. |
| **bot** and **face** | The bot does the work, and its face opens its chat. Use the bot's name where possible. **Bloub** names the character style in Bot Studio and Marketplace. |
| **primary bot** | The one bot that leads a person's Home. Never “default bot” or “main bot”. |
| **Main** | A bot's one continuing chat with this person. |
| **Thread** | Any other conversation. Threads are found through search and the bot. |
| **Channel** and **Lead** | A shared topic with one or more bots. The Lead answers when it's unclear who should, and the channel wears its color. Say channel, not project, in the interface. |
| **Flow** | A schedule or an event that starts work. Name routines, workflows and hooks only where the difference matters. |
| **profile** | The page behind a face. Its button is **Edit bot**. |
| **helper** | A subagent or teammate working in this turn. The panel is called **Agents**. |
| **Work** | What opens beside a chat. The buttons are **Open work** and **Close work**. Keep “side pane” and `side_pane_*` for code and tool documentation. |
| **Bot Studio** and **Card Studio** | Bot Studio edits a bot's look. Card Studio builds chat cards. Always use the full name. |
| **your computer** | The machine running the work. Use **This computer** locally or its name when switching. Use **Update all** for the action in Settings › Computers. |
| **tools** | The capabilities a bot can use. Name MCP in details when someone needs the protocol name. |

Retired names: Inbox, Briefing, Canvas (as a place), Studio (as a pane), Market, Chats and the robot heads. Existing file names, routes, settings keys and tool names keep them. An external agent's **Inbox** and the workflow designer's **Canvas** view are separate features and keep their names.

## 3. Microcopy patterns

### One issue through the system

Fieldnotes, issue 08, is the shared example. Keep the same bot, channel and item names as the person moves through the app.

| Where | Example | Purpose |
| --- | --- | --- |
| A band on Home | **Gordie** · Needs you | A name and one short state. |
| Top of Main | **Choose a cover** | The decision itself, not a count of jobs. |
| Profile | **Edit bot** · Context · Helpers · Todos | Labels only. Leave out an empty group. |
| Typing bubble | Three dots, with “Working” for a screen reader | No status sentence above it. |
| Finished turn | Completed · 3 actions · 1 update | Facts the app knows. Leave out an unknown time. |
| Channel | **Fieldnotes** · Lead: Gordie | The topic and who leads. |
| A selected headline | **Proof** wrote this | The contributor, with the recipient shown at the composer. |
| Model sheet | **This chat** · Inherited from Gordie's default | The scope being changed and where the value comes from. |

### States

Use the words in `faceStatus` ([face.ts](desktop/src/shared/face.ts)) on both apps.

| State | Meaning |
| --- | --- |
| **Needs you** | A person can answer or decide. |
| **Writing**, **Thinking**, **Planning**, **Coding**, **Working**, **Looking things up**, **Listening** | Work is under way. |
| **Trying again**, **Waiting on something** | A retry, or something outside the bot. |
| **Has an answer**, **2 new answers** | Unread replies. |
| **Something went wrong** | A failure to look at. |
| **Free**, **Asleep** | Nothing going on, and nothing for half a day. |

### Actions and consequences

Start action buttons with a verb. Aim for one to three words. Name destinations directly. Keep generic row titles short and put supporting detail on the next line.

| Intent | Wording and behavior |
| --- | --- |
| Inspect a task | **Review task** opens the review. Offer **Approve** or **Request changes**. After a note, **Send back** submits it. |
| Set a decision aside | **Dismiss** hides it on this device for today. Offer **Undo**, then **Restore dismissed**. |
| Stop overriding a model | **Use bot default**, **Use Lead's default** or **Use global default**. Never copy today's value under those words. |
| Change a model | Show the previous model, the new one and the scope in a quiet line in the chat. |
| Create a channel | Ask for a topic, a description and bots. Put the repository under **Advanced**. When the Lead leaves, say **Choose a new Lead**. |
| Invite a guest | Say it opens one channel in a browser, when it expires and that it can be turned off. |
| Close the work | **Close work** keeps its items. Removing one asks first, names it and says where it disappears. |

Confirm every delete, removal, revocation or unpairing, including actions in menus and gestures. Name the affected object and consequence. Repeat the specific verb on the final button, such as **Delete chat**, **Remove computer** or **Revoke key**.

### Status and recovery

- **Progress** can read `3 of 5 steps`, `Step 2 of 5 · Write tests` or `2 running · 3 of 5 done`.
- **Measurements** say what they count. Write `62% of weekly left · resets Mon`, and give both numbers for context. Write **Unknown** or **Not available** for a missing reading, never zero.
- **Work beside the turn** (subagents, teammates, tasks, background commands) is **Working**, **Waiting on you**, **Waiting for review**, **Waiting for** and the task's name, **Queued**, **Finished**, **Failed** or **Stopped**. Only what works now says Working and counts time.
- **Endings** are **Completed**, **Stopped** or **Needs attention**. Never call a stopped or failed turn Completed. **Synced** is only for a repository the computer has verified.
- **Reconnecting** replaces any sign of progress. Offer **Try again** once the run's real state is known.
- **Loading** can use a skeleton or `Loading computers…`. Reserve `You’re all caught up.` for a live, empty list. When offline, say `Reconnect to check pending requests.`
- **Recovery** names what failed and what was kept. For example, `This bot is unavailable. Your draft is saved.` Keep stack traces, internal IDs and secrets out of alerts.

## 4. Iconography

Use Lucide (`lucide-react` on desktop, `lucide-react-native` on phone). Keep the visual weight of neighboring icons consistent.

| Context | Treatment |
| --- | --- |
| Menu places | `LayoutGrid` for Bots, `Hash` for Channels, `Workflow` for Flows, `Store` for Marketplace and `SlidersHorizontal` for Settings. |
| Bubble sources | An app's own icon, a globe for web search or the bot's face, to the left of the dots. At most three, then +N. |
| Desktop controls | Shared buttons use a 1.85 stroke. Start at 18–21px for standard actions and 15–16px for compact controls. |
| Phone controls | Use a 2.2 stroke, 19pt for buttons, 15–16pt for chips, 12pt for badges and 18pt in a 32pt `IconTile`. |
| Bots and models | Show a bot's bare `BotAvatar`. In the chat header, show the maker's mark for the model in use, not the plan paying for it. Use `ProviderIcon` where the person picks or manages a provider. Without a mark, draw a generic one with an accessible name. |

Give every icon-only control a name through `aria-label` or `accessibilityLabel`. Describe the action and object, especially when two close buttons are near each other. Use **Close work** and **Close tab Issue 08**. Name the divider for what it resizes and expose both shares. Announce a bot once, with its name, role and state. Hide decorative icons from assistive technology.

## 5. A2UI cards house style

### Choose where the work belongs

| Need | Surface |
| --- | --- |
| A short answer, question or acknowledgment | Plain chat text. |
| A decision, approval, form, reminder, briefing, important update or a delivery from a routine or workflow | One [A2UI 1.0 card](docs/a2ui.md) via `render_ui`. Put the action where the person can use it in the thread on desktop and phone. |
| A page, table or website to inspect and revise while talking | [Work beside the chat](desktop/docs/SIDE_PANE.md). Give it a meaningful title such as **Issue 08**. Let the content keep its own design. |
| A silent routine or workflow | Emit `[SILENT]` or return `{"wakeAgent": false}` from a script. |

A card appears below the reply in the same message. Let it stand alone or introduce it briefly. Avoid duplicating its contents in prose or beside the chat. For Fieldnotes, the **issue page** opens beside the chat. A **choice between two headlines** fits in a card.

### Card structure

1. Set `"version": "1.0"`. Declare `"catalogId": "https://botkins.app/a2ui/catalog/v1.json"` on `createSurface` and set `"sendDataModel": true` for interactive bindings. Use `root` as the root component ID. Only add `@catalogId` to a component when mixing catalogs.
2. Start with `Card > Column`. Use a short `Text` heading with `variant: "h3"`, a caption such as `source · who · state` and a `Row` of badges. Use `Badge` for metadata and routine review tags. These follow the selected accent, including older neutral and warning tags. Use `StatusBadge` for an actual warning. Keep body `Text` plain, short and free of Markdown.
3. Choose the smallest component that carries the information. Check it at phone width and beside open work. Use one prominent action and give secondary actions less weight.
4. Update the same `surfaceId` when progress changes or the person acts. Use `updateDataModel` for values and `updateComponents` for structure. Beside the chat, use `side_pane_update` with the original panel ID for revisions to a page or table.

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
