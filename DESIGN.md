# Botkins Design System

Botkins is a home for a person's team of bots. Home is the roster. Opening a face goes straight into that bot's continuing Main chat, and work opens beside the conversation when there is room and something to show.

This guide follows **Botkins Face, Design and implementation specification, edition 1.0** (22 December 2026). See [STYLE.md](STYLE.md) for names, copy, icons and cards, and [ENERGY.md](ENERGY.md) for motion cost.

## How to use this guide

1. **The specification decides.** When an older mockup, study, comment or doc disagrees with it, follow the specification. A later product decision recorded here overrides both.
2. **Shared code holds the values.** Use [faceTokens.ts](desktop/src/shared/faceTokens.ts) for type, space, corners, targets and color roles, and [face.ts](desktop/src/shared/face.ts) for bot colors, status words, roster arrangement and timings. Both apps read them. Change a value there, never in one screen.
3. **A rule is a target, not evidence.** Sizes, timings and thresholds here say what to build. Never cite them as a measurement of a device or as proof that something shipped.

Code comments cite the specification by page. The pages map to this guide as follows.

| Specification pages | Subject | Here |
| --- | --- | --- |
| 4–7 | Product, menu, what belongs where | [1](#1-product-shape) |
| 8–17 | iPhone Duo postures, geometry, Touch Bar, continuity | [6](#6-adaptive-layout) |
| 18–25 | Phones, tablets and desktop | [6](#6-adaptive-layout) |
| 26–34 | Roster, chat, profile, models, activity, channels, configuration | [7](#7-interaction-contracts) |
| 35–36 | Color, type, space and targets | [2](#2-color), [3](#3-typography), [4](#4-space-shape-and-targets) |
| 37–39 | Handoff, motion and energy | [8](#8-motion) |
| 40 | Accessibility | [9](#9-accessibility) |
| 41–44 | State ownership, build plan and ship gates | [10](#10-state-and-verification) |

## 1. Product shape

- **A person, then a conversation.** The first choice is who to talk to. The product must still make sense with one bot.
- **Everything else earns its place in the conversation.** The top row holds the menu, the living face and the model family. The bottom holds the composer.
- **Respond to space and posture, never to a device name.**

### Five places in the menu

| Place | What it holds |
| --- | --- |
| **Bots** | Create, pin, reorder, find and edit. One primary bot per person. |
| **Channels** | A topic, a description and one or more bots. Notes, wiki, people and a repository arrive as needed. There is no separate "create project" form. |
| **Flows** | Schedules and events in one list, with a human trigger, the bot, the status and the next event. |
| **Marketplace** | Browse and add capabilities. Show the target, what the addition enables and how to change it. |
| **Settings** | Global model and reasoning, appearance, accessibility, devices, skills, apps, MCP servers, plugins and accounts. |

Back, Search, Pair a phone and the primary bot are controls or shortcuts, never a sixth place. Do not bring back Inbox, Today, Briefing, Canvas, Studio, a sidebar, a tab bar or a drawer of destinations.

### What belongs where

Use the smallest scope that owns the information. Nobody should check every bot for important work or see one item five times.

- **Bot.** One durable Main per person and bot. Updates, feed entries, ideas and goals stay in that bot's space. Reading, dismissing or resolving an item acts on the original, wherever it is shown.
- **Channel.** Members, Lead, chats, wiki, notes, work items and repository belong to the channel. Mentioning a bot does not add it. Private chat history and memory never follow a bot into a channel.
- **Hidden machinery.** Threads, tasks, subagents, tool results and hooks stay reachable through search, the conversation, activity, a sheet or a link. An old link opens its exact item, not Home.
- **Primary.** If the primary bot goes away, offer a replacement first. Keep a way to recover when no bot can load.

## 2. Color

### Color is an address

A bot's primary avatar accent identifies it. The accent travels from its band to message bubbles, local controls, the profile and back. A name, a shape and a state label must carry the same information without color.

- In a **channel**, the Lead's accent identifies the selection. The active contributor gets a local outline and an attributed name. Never recolor the page for whoever spoke last.
- For a **custom bot**, derive the band from its own primary color with `faceColors`. Never pick a hue by hand.

| Character | Band | Ink |
| --- | --- | --- |
| Mallow | `#ff9dbd` | `#3a0f22` |
| Orbit | `#7ba6ff` | `#0a1738` |
| Clover | `#56cf86` | `#0b2c18` |
| Wisp | `#b09aff` | `#1b0d42` |
| Ripple | `#3fcac6` | `#052f2e` |
| Dune | `#ffc658` | `#3b2300` |

### Roles

Draw a bot's or channel's surface with roles, not raw hex. On desktop, use the `face-roles` class with `faceVars(colors)` and `--face-<role>` ([faceTokens.css](desktop/src/face/faceTokens.css)). On phone, use `useFaceRoles` ([tokens.ts](mobile/src/features/face/tokens.ts)).

| Role | Use |
| --- | --- |
| `base` | The page wash: about 11% accent in white, or 6% accent in `#100f16` in dark |
| `surface`, `glass` | Cards and sheets, and controls floating over content |
| `ink`, `muted` | Text and quiet text |
| `hairline` | A decorative divider. Never the only edge of a control |
| `boundary`, `focus` | A control's edge or essential icon, and the keyboard focus ring |
| `accent`, `accentText` | The bot's color as a mark, and as text |
| `solid`, `inverse` | A filled button and its label |
| `selection`, `onSelection` | A selected row or quiet fill, around half accent, and its text |
| `bubble`, `onBubble` | The person's own message and its text |

### Contrast

- Reach 4.5:1 for body text and 3:1 for large text, essential graphics and control boundaries. With increased contrast, the roles reach 7:1 and 4.5:1.
- Judge glass over the worst image or message that can scroll behind it. Never use a pastel alone for a fine icon on white.
- With increased contrast or reduced transparency, use the solid fallback.

### Themes outside a bot's color

Home, a bot's pages and its channels wear the bot's accent. Settings, management pages and dense tools without an accent use the person's selected theme. **Ink** is the default. Keep both modes, the chosen accent and the contrast setting (0–100) working. The values live in the [desktop palette](desktop/desktop/themes.json) and [phone themes](mobile/src/ui/themes.ts).

| Theme | Light canvas | Light action | Dark canvas | Dark action |
| --- | --- | --- | --- | --- |
| Ink (default) | `#ffffff` | `#000000` | `#000000` | `#ffffff` |
| Botkins | `#fbf1de` | `#923f26` | `#251e1a` | `#ef9e78` |
| Honey | `#fbf6ef` | `#b87501` | `#221a0d` | `#f6ad4f` |
| Fern | `#f4f9f1` | `#3b7b1f` | `#161f12` | `#8dcb78` |
| Tidepool | `#eff9f8` | `#027972` | `#0c201e` | `#6bcbc2` |
| Bluebell | `#f2f7fe` | `#1f68bc` | `#131c28` | `#7ab4fe` |
| Fig | `#fcf4f9` | `#9b3876` | `#241720` | `#e785bf` |
| Paper | `#f5f7f9` | `#145ec1` | `#101418` | `#74acff` |

- Use theme tokens (`canvas`, `surface`, `sunken`, `raised`, `ink`, `muted`, `faint`, `line`, `accent`). Pair `accent` with `on-accent` and `bubble` with `on-bubble`. Keep `faint` for placeholders and disabled marks. On phone, use `switchColors` and `badgeColors`.
- Pair every `success`, `warning`, `danger` or `info` color with a word or a recognizable symbol. Use the soft fill behind a badge or row and the foreground for its label.
- Check [text pairs](mobile/tests/themes.test.ts) in every theme.
- Keep the original colors of authored pages, code, charts, images and live previews. Theme only the controls around them.

## 3. Typography

**Gabarito** is the product's family. Use it for names, titles, labels and controls (`--face-display` on desktop, `useFaceType` on phone). Assistant prose, long text and fields use the person's reading font, which defaults to the system face. Code uses the monospaced face. Fall back to the system face for scripts Gabarito lacks. DM Sans and IBM Plex Mono belong to the specification's own pages, never to the product.

| Role | Size / line | Weight | Use |
| --- | --- | --- | --- |
| `display` | 56 / 54, scaled 34–86 with the band | 800 | A bot's name on Home |
| `title` | 32 / 34 | 760 | A page or sheet title |
| `read` | 17 / 24 | 450 | Assistant prose. A short expressive reply can use 18–22 |
| `label` | 14 / 18 | 520 | A label, state or caption |
| `menu` | 22 / 28 | 600 | A place in the menu |

- Never set long prose in the display style. Use tabular figures for limits, counts and durations.
- Apply `faceTracking` so small type is never tighter than −0.02em.
- Respect the person's text size and the system's scaling on top. Let text wrap and controls rearrange before shrinking anything. Never cut the label of a button, tab or chip: give it room, then another line. Only one word that is too wide for its tab is drawn smaller. Text size can reduce how many bots Home shows, never the area to tap.
- In dense tools on phone, use `<T variant>` or `useTheme().type` from the [phone scale](mobile/src/ui/theme.ts). Never set `fontFamily` in a screen.

## 4. Space, shape and targets

**Space:** 4, 8, 12, 16, 20, 24, 32, 48 and 64 logical units. Start with 18–24 of horizontal margin on a phone and 24–38 in each wide pane.

| Shape | Radius |
| --- | --- |
| Home bands | 0. Flat, touching edges |
| Art and cards | 22 |
| The person's bubble | 24 |
| Sheets | 32 |
| Compact pills | Fully round |

Existing dense components keep the [desktop](desktop/src/desk/desktop.css) and [phone](mobile/src/ui/theme.ts) radii. Match the nearest one before adding a variant.

| Surface | Smallest target |
| --- | --- |
| Apple | 44 × 44 pt |
| Android | 48 × 48 dp |
| Pointer only | 32 × 32, with a clear focus ring |

A 20–24 icon can sit inside a larger target. Overflow moves into More. It never makes a target smaller. The compact, regular and large control sizes in the phone's `useTheme().control` set the drawn height. Add hit slop where that is under the minimum.

### Depth

- Float controls over content on glass, with no opaque toolbar behind them. Use the [desktop glass kit](desktop/src/ui/liquid-glass/) and [native iOS Glass](mobile/src/ui/Glass.tsx).
- On Android, use Material surface tones under the same accent. Use a translucent gradient where live blur threatens contrast or frame time.
- Give a temporary menu a stronger shadow than a selected row. Reserve the strongest separation for a dialog that owns focus.
- Never stack live blurs over scrolling or streaming content.
- Keep the [contrast veil](desktop/src/shared/backdropVeil.ts) over dark Mesh and Botkins backdrops where a person chose one. Clean is the default.

## 5. Characters

A face is a control, not a badge. Use Bloubs only. The older robot heads are retired: a saved one is drawn as its matching Bloub through [`RETIRED_HEADS`](mobile/link-host/botkin-heads.mjs), and no new surface may draw or name one.

- The ten built-in characters are Brim, Clover, Drip, Dune, Gloop, Mallow, Orbit, Pebble, Ripple and Wisp. The [avatar catalog](avatars/collections.json) adds more.
- Offer the Original, Terracotta, Honey, Fern, Tidepool, Bluebell and Fig palettes or custom colors, and the Oval, Button, Smile, Sleepy, Wink and Curious eyes.
- Draw `BotAvatar` bare, never on a tile. A chosen avatar in a picker gets a ring, not a fill. Show the bot's name where authorship matters.
- Keep the 256-square coordinate system and each silhouette. Animate the eyes apart from the body, from each character's own eye anchors, never a universal center.
- Limit gaze following to about ±6 across and ±5 down in artwork units. Turn it off for touch, Reduce Motion and covered surfaces.
- Hide decorative eyes from assistive technology.

Show a model with its maker's official mark (`modelFamily`), not the plan paying for it. When a family has no mark, use a labeled generic one.

## 6. Adaptive layout

Read the window, never the device name. [geometry.ts](mobile/src/features/face/layout/geometry.ts) and [duoLayout.ts](mobile/src/ui/duoLayout.ts) decide on phones and tablets, and [workPane.ts](desktop/src/desk/workPane.ts) on desktop.

### Calculate the usable surface first

1. **Coalesce.** Read bounds, insets, posture, camera, focus, keyboard and rail together. Reject callbacks from the previous orientation. While a sample disagrees with itself, keep the last safe arrangement or fall back to one safe page.
2. **Clip once.** Intersect with the window and the camera-safe rectangle. Charge a side inset once, at the root. A child in safe coordinates never subtracts the rail again.
3. **Validate the fold.** A vertical band makes a **book** when it covers at least 80% of the safe height with 240 or more points on each side. A horizontal band makes a **tabletop** when it covers at least 80% of the safe width with 180 or more points above and below. Ignore a stale band on a flat display.
4. **Choose a purpose.** A valid fold wins. Otherwise split only for open work, in landscape, at a usable 720 × 500 or more. If a pane would be squeezed, use a sheet or a page of its own.

### Arrangements

| Window | Home | Chat and work |
| --- | --- | --- |
| Phone, upright | One band per bot, the primary largest | One column. Details open as a sheet |
| Phone, on its side, or a folded Duo on its side | Two rows of compact faces, then scroll | One short chat. Work opens as its own view, never a squeezed preview |
| Book | Primary on the first page, the others in order on the second | Chat and composer on the first page, work or detail on the second |
| Tabletop | Three faces above, three below, more in the lower group | Work or profile above, conversation and composer below |
| Open Duo or tablet, upright | Full-width primary, supporting faces in pairs, an odd one full width | One reading measure. The profile is a bounded sheet |
| Open Duo or tablet, on its side | A hero column and unequal supporting cells | Chat near 46% of the width beside a document |
| Desktop, wide | A full-window team portrait | About 42% chat and 58% work, with a divider |
| Desktop, narrow | As a phone or tablet of that size | One live chat. Work becomes a sheet or a page |

- Cap long lines near 720 units. Tables, code, panoramas and interactive cards may use more of the content width.
- Give an inspector such as activity or todos 326 points. A document can ask for more. Never open an empty pane because the screen is large.
- One pane sits beside the chat. The profile, model picker and activity cover the work for a while. Closing one gives back the same item with its zoom, selection and scroll.
- On desktop, keep at least 300 for the chat. The divider follows the pointer without easing, takes arrow keys, resets with Home or a double-click, and cancels with Escape.
- When a window narrows and widens again, bring back the previous split. Never reopen a pane the person closed.
- Never place a name, eyes, a control or moving content across a crease. Remove the gutter once the display lies flat.

### iPhone Duo and the Touch Bar

- Reserve the system's rail on whichever side it reports. Moving the rail changes the free space, not the reading order. Right-to-left follows the content, independent of the rail.
- Center the face in the page that holds the thread, not in the whole display.
- Activity and Todos live in the Touch Bar while it is available, and nowhere else at the same time. Without a rail, keep them reachable in context. The typing bubble always stays in the conversation.
- Take capacity from the system (`workSlots`). Overflow goes to More, and pending input outranks shortcuts.
- Keep the face on one baseline when native items appear. Only a camera moves the header.
- In tabletop with the keyboard up, the transcript takes the upper page and the composer stays below. If they don't fit, use one safe page.

### A fold is not navigation

A fold, turn or resize moves the layout and never the person's place. Keep one mounted chat, one composer and one voice session.

- **Before:** capture the conversation, route, turn, draft, selection, attachments, voice, reading anchor, open work and open logs. Number the transition.
- **During:** move shared elements from where they are now to their new safe bounds. Fade what would cross the crease.
- **After:** commit only the newest transition. Restore focus, selection, scroll and Back. Follow the output if the reader was near the end; otherwise hold their anchor.
- **Interrupted:** cancel the old completion, sample again and redirect. In the background, stop at once and show the current state on return.

### Platforms

- **iPhone and iPad.** Respect the home indicator, cutouts, edge Back and interactive keyboard dismissal. Reflow on window size, including split view and a floating keyboard.
- **Android.** Honor gesture and button navigation, predictive Back, bounded ripple and platform menus. Never imitate an iOS status bar. Back closes transient UI, then the inspector or keyboard, then returns to the same place on Home. Keep the draft, work and open logs when the activity is recreated.
- **Desktop.** Leave window controls and drag regions clear. Cmd/Ctrl+K opens search and Escape unwinds the innermost layer.
- **Watch.** Keep the same bot, state and action words. Lead with the one decision or update that fits at a glance.

### The dock

A product decision made after the specification: on a Mac or Windows PC, the person can keep their bots over other apps. It is off until they turn it on in Settings › Appearance › Dock.

- **Three styles.** Droplet (the default) is one drop of glass. Composer is the primary bot standing on a message box. Roster is every bot, with a number where something waits. All three show the same roster order, status words and poses as Home.
- **Place.** It starts at the top center. A bar slides along the top or a side, or snaps into a bottom corner. The bottom center belongs to the system's own dock. The droplet stays exactly where it is dragged.
- **Opening moves nothing.** The resting glass stays put, and everything opens toward the free side of the screen and never off it.
- **Glass.** A window can't blur or bend the apps behind it, so the dock never pretends to. Panels with text keep at least 92% of their own color, and only a bare face sits on clearer glass. Less transparency makes it solid, and more contrast gives it an outline.
- **Closed is closed.** The keyboard goes back to the app the person came from, and a dock at rest takes no text and sends nothing. The draft stays.
- **A call is never out of sight.** Put aside, it leaves a red mark on the bot it is with, and one click on the mark ends it. When a bot needs an answer, the call says so before its caption.
- **A number leads somewhere.** It opens the thread that waits, and what is read there is read everywhere.
- **Without a pointer.** Every action has a button, Escape takes one step back, and Settings moves the dock without dragging.

## 7. Interaction contracts

### Home

- Phone Home opens Bots by default. Tablets and desktop open the primary bot’s Main chat by default. Respect the Home screen chosen in Settings → Appearance. A link or notification still opens its own destination. When the primary is unavailable, preserve the existing recovery and setup paths.
- On phones, show large pinned avatars across the top. Put the primary first and leave the avatar free of rank badges. Use the bot’s name on both the pin and its expanded row. Show the remaining visible bots in the person’s order, each with an avatar, name, preview and activity time. When recent threads are enabled, tap the count to expand them beneath the bot. Keep previews visible in either state. Channels follows the same layout and stacks every visible agent’s avatar.
- In Main, keep the bot list beside the conversation when there is room. On smaller screens let the person pull it in from the leading edge. Keep the selected chat, scroll position and draft when the window changes size. A fold or work panel takes precedence over an open list.

#### Faces

- The person's order never changes on its own, including when a bot finishes. Reorder only in an explicit edit mode.
- **One to three bots** get the whole canvas in large, distinct regions. Never show an empty "add a bot" tile. **Four to six** start from weights 276 / 152 / 128 / 108 / 94 / 86. **Seven or more** scroll, with no band under about 80 points. Window long rosters with stable keys and keep a searchable list in Bots.
- A tap opens Main. Holding for about 460 ms opens the profile with one light haptic. Scrolling, cancellation or moving more than 9 units cancels the hold. A completed hold consumes the tap. Offer the same route to the keyboard and to assistive technology.
- Use the short states in `faceStatus`. A decision outranks work, and work outranks an unread answer.
- **On a phone or tablet**, nothing is behind Home: a swipe from the leading edge brings in the menu under the finger, and a swipe back puts it away. Everywhere else that edge is Back.

### What needs the person

Show it with the bot that asked: on its band, at the top of Main and on its profile. A channel's page lists its own. Only what no bot on Home carries appears on Home itself.

- Read one list, [faceAttention.ts](desktop/src/shared/faceAttention.ts): decisions, failures, answers, then updates. Each row points at the original, so resolving it once clears it everywhere.
- **Dismiss** sets a decision aside on this device until the end of the day and answers nothing. Offer **Undo**, then **Restore dismissed**. A new or changed prompt shows again.

### Chat

- **What waits.** One pill under the face counts what needs the person and what is new: requests, questions, failures, answers in side threads, feed entries and tucked updates ("2 need you · 3 updates"). It opens one panel, where each is answered or opened. A message is in the chat or in the pill, never both ([chatUpdates.ts](desktop/src/shared/chatUpdates.ts)): one that waits on an answer stays in the chat and isn't counted. With Routines notifications off, a routine's news is under Earlier in the panel and adds nothing to the pill. Nothing from outside the chat is listed over its messages. A request of the chat's own turn stays in the chat.
- **What runs.** A second pill under the face counts the background commands and subagents that run in the chat: "1 running in background". It is there for as long as one runs, also after the reply and after a restart, and it goes with the last one. Its dot stands still, because this work can take hours. It opens a panel with what each does, how long it has worked, and **Stop**, which asks first. One panel is open at a time ([childWork.ts](desktop/src/shared/childWork.ts)). The bot's own turn isn't in it: the bubble shows that.
- **Header.** Float the live face high between the menu and the model mark. In Main, show the bot’s name and optional role in a glass capsule beneath the face. Settings → Chat can hide the entire label. Use the chat canvas behind the controls with no colored header. Keep Todos and Agents in Chat options when space runs out.
- **Scroll.** When reading earlier messages, shrink the face and bring the label alongside it in a single line. Keep the transcript anchored. As content passes under the controls, diffuse it toward the top edge with a mask or a tonal scrim and no visible seam. Test code blocks, bright images and headings under it.
- **Column.** On desktop, messages, what waits on the person and the composer share one centered column of about 760 px (`--chat-column`). A narrower pane uses its full width.
- **Messages.** Assistant text, interim and final, uses the full reading column. Never add a callout rail, an avatar gutter or a narrower cap inside it. The person's messages can be compact bubbles. Keep lists, selection, tables, code, links, cards, copy, retry and attachments.
- **Composer.** Keep the idle Main composer on one line with a call action where available. Keep the draft, plus menu, pasted media, mentions, multi-line growth, voice, Send and Stop. Send wears the bot's color (`send` and `onSend` in `faceTokens.ts`): a darker shade with a white icon in light, a lighter one with a dark icon in dark. The model control belongs to the header only. Return sends only outside text composition.
- **Between bots.** A sideways swipe on plain reading matter moves to the next bot. Cards, code, tables and screen edges keep their own gestures.

### Profile

Tapping the face in a chat and holding its band on Home open the same profile. Closing it returns to where it was opened.

- **Idle:** name, Edit bot, context, relevant plan limits, helpers, todos, the bot's space and recent activity. Leave out empty groups.
- **Working:** put the current assignment first. Each helper shows a name, assignment, status and last result, and can be inspected or messaged without leaving the parent.
- **Waiting:** put the unresolved decision at the top, with the affected object and the original action.
- **Measurements:** context is input used over this chat's effective window; state both numbers. Plan limits belong to the subscription, not the bot. Say used or remaining, the reset time and freshness. A missing reading is unknown, never zero, and never animates.

### Model and reasoning

- Three scopes resolve in order: this chat, the bot's default, the global default. The header edits this chat, Edit bot edits its other chats and Settings edits the person's default. A channel without its own choice uses the Lead's default.
- Name the scope before applying and show where an inherited value comes from. **Use bot default** and **Use global default** remove an override. They never copy today's value.
- Give model and effort equal weight. List only the efforts the model supports. If a saved effort no longer works, explain it and ask for a valid one.
- A running turn keeps its model. A change applies to the next message and leaves a quiet receipt with the old model, the new one and the source.

### The typing bubble

- The bubble is the turn's one live indicator, at the natural end of the open reply. It starts as three dots with an accessible "Working" label.
- When a call starts, its app icon, search globe or bot face appears to the left of the dots. Swap icons in place and keep the dots' beat and the tap target. Drop an icon when its call ends. Don't flash a call that ends at once.
- Show up to three sources and +N for the calls they don't cover. This never limits the parallel work itself.
- Tap to open the run's log in the flow, and tap again to close it. The log has ordered steps, owner, status, timing, retry and a way to interject. Never add another floating pill for the turn. **What runs** is only for work that goes on beside it.
- While reconnecting, say so. Reconcile the run before offering **Try again**. A retry is a new attempt linked to the old one. Never replay a purchase or a message.

### Finishing a turn

- Interim updates are ordinary replies until the turn closes. Then fold them and the work into one line above the final answer, such as "Completed · 3 actions · 1 update". Show elapsed time only when known. After a stop or failure, say **Stopped** or **Needs attention**, never Completed.
- Leave approvals, questions, failures that need attention, playable files and active cards outside the fold.
- A log the person opened stays open. Hold the reading position, text selection, screen-reader focus and reply target.

### Channels

- Creation needs a topic, a description and one or more bots. Preselect the active bot, show the Lead and allow another. Keep the choices when validation fails. A Lead who leaves needs a successor.
- Attribute every contribution. Keep revision history and show simultaneous edits as an explicit conflict.
- Hover or focus previews who wrote a part, and a click pins it. A pointer never changes who an unsent message goes to. Show exactly who will receive it.
- A guest joins through a private browser link for one channel. It has a preview, expires, can be turned off at any time and shows who is a guest. It gives no control over bots, accounts or the repository.
- A repository is optional, under Advanced. Keep managed worktrees current with `origin/main`. Never reset a dirty tree, discard work or force-push a shared branch. Pause on a conflict, missing access or network loss, and name the exact step needed. Say **Synced** only when the recorded base is an ancestor of the result and upstream hasn't moved.

### Settings and management pages

One screen has one job. A person should see at a glance where they are, what is set and what they can do. Take away before you add.

- **Order.** Settings lists its pages in four groups on both apps: Intelligence, You, Bots and people, and System. A page that only one app has sits in the group it belongs to. Name the computer only when there is more than one, or when this one isn't reachable.
- **Name a screen once.** The title says what the page is. The first group doesn't repeat it, and no sentence introduces it.
- **A row is a name and its value.** Add one short help line only for a cost, a privacy effect, a loss, what will run on the computer, or a name that can't say what it does. Say what an unset row follows in its value, not in a sentence.
- **Give each setting one home.** Link to it by name from elsewhere. Don't offer it twice.
- **Everyday first.** Fold expert, rare and diagnostic controls into one `More` at the end of the page ([desktop](desktop/src/SettingsRows.tsx), [phone](mobile/src/ui/More.tsx)), closed until asked. A search for a folded setting opens the fold and goes to it.
- **Keep empty quiet.** An empty list is one line and the button that adds the first item.
- **Order actions by use.** In a menu of actions, put related items together and the destructive one last.
- **Never quiet a problem.** Failures, blocked work, an offline computer and anything waiting for the person stay in sight, outside every fold.

### Configure it by asking

- A control and its conversational equivalent call the same scoped operation and read back the same state. Never let a choice in one chat become an account-wide change by accident.
- **Flows** joins routines and workflows at the surface. Show who runs it, when, the time zone, where it notifies, the last result, the next run and whether it is paused. Keep existing IDs, history and delivery rules.
- **Hooks** stay manageable by asking and have no place in the menu.
- **Marketplace** explains what an item adds, its scope, connection and state, with a way to recover an interrupted sign-in.
- Never show a credential in chat or logs. Confirm every delete, remove, revoke or unpair, including from a menu, swipe or hold.

## 8. Motion

Use one movement to explain one consequence. Every animation can be interrupted at any point and continues from what is on screen. Take the timings from `FACE_MOTION` and the default ease `cubic-bezier(.2, .8, .22, 1)`. A native spring must settle without repeated rebounds.

| Transition | Time | What it explains | If interrupted | Reduce Motion |
| --- | --- | --- | --- | --- |
| Press | 100 ms | The press was felt | Release, drag or cancel | Color only |
| Home to Main | 480 ms | Face moves from band to header | Reverse from current bounds | 100 ms fade |
| Main to Home | 400 ms | The header returns to its band | Cancel if the band is gone | Immediate |
| Profile or sheet | 320 ms | The same face becomes the profile's | Return to the opener, keep scroll | 100 ms fade |
| Switch bots | 300 ms | The next Main | Settle on the nearest committed bot | Cut |
| Tool icon or check | 180 ms | A source or state changed | Snap to the true state | Static |
| Turn finishes, or a selection | 260 ms | Finished work folds around the anchor | An open log stays open | Cut without scrolling |
| Fold or resize | 380 ms, or the system's own transition | The same place in new bounds | The latest one wins | Cut to stable bounds |

- **The handoff.** Acknowledge the press and lift one visual copy of the face (0–90 ms). Expand the band as its neighbors leave by the nearest edge (70–280 ms). Settle into the chat and let messages travel 12–24 points (190–440 ms). Then attach the live face once and hand back control (440–500 ms). The face follows a curve and never stretches with the window. Only one accessible control exists throughout.
- **Face states.** Idle blinks now and then, and rests. Reading moves the gaze slightly, thinking glances up, working makes a small focused change, waiting looks forward and finishing smiles briefly. Sleeping is still. See [faceMoves.ts](desktop/src/shared/faceMoves.ts).
- **Where faces move.** Faces visible on Home make these small movements. The full motion belongs to the bot the person is with: its chat header, profile, page, voice dock and Bot Studio preview. Other lists, pickers and messages hold a still pose.
- **Voice.** React to real speech only while capturing. Otherwise show a static level or a label.
- **Haptics** mark a real change of state. Never scale text or leave a long blank frame.

### Spend frames only where visible

An element may move only when the app is in front, its window and page are showing, part of it is on screen, nothing covers it and motion is allowed (`faceMayMove`, through `useFaceMotion`). Otherwise stop its timers, frame callbacks, meters and loops. Opacity zero is not stopping. On return, draw the current state once and replay nothing. Never use a blanket low frame rate to save power. Follow [Anything that moves](ENERGY.md#anything-that-moves).

## 9. Accessibility

- Give every swipe, hover, hold or drag a visible or announced equivalent. Large type can change the structure but never make a decision unreachable.
- Home announces each bot's name, role and state once and offers **Open profile** as an action. Reading and focus order match the roster in every arrangement.
- On entry, focus the chat title or the last read message. A modal sheet traps focus and returns it on close. Book and tabletop expose both panes in order. Never leave focus behind a header or a rail.
- Do not announce every blink, token or dot.
- Test 200% text, long names, German, Arabic and Chinese, Japanese and Korean. Stack before shrinking. A visually shortened name keeps its full accessible name. Code scrolls sideways on its own, not the whole message.
- Handle stale model information, offline drafts, missing permission, an interrupted request, an expired invite and a deleted bot. Keep what the person wrote, name what failed and offer a way back. Never leave a typing bubble running forever.

## 10. State and verification

### Who owns what

| Owner | State |
| --- | --- |
| Person | Primary bot and roster order |
| Bot | Appearance, defaults and space |
| Conversation | Model override, draft, attachments, history and open disclosures |
| Run | Event cursor, live calls and final receipt |
| Channel | Members, Lead and resources |
| Layout | Nothing |

Derive the accent, effective model and live marks from that state with pure functions. Never call a model from layout, scroll or presence code. Keep drafts per account and conversation, and reading anchors per window.

### Before a visual change is done

- **Windows.** Check 320, 375, 393 and 430 wide phones, both orientations, a tablet, narrow and wide desktop, and just under and over 720 × 500. For Duo work, cover all six postures and both rail sides. The fixtures are in [face-devices.json](mobile/tests/fixtures/face-devices.json).
- **States.** Check light, dark, largest text, Reduce Motion, reduced transparency, increased contrast, an open keyboard, a screen reader and offline.
- **Continuity.** Type a draft, open the log and select something in the work. Then fold, turn or resize mid-animation while a reply streams. Expect one chat, the same draft and selection, and no repeated send.
- **Motion.** Compare 6, 30 and 100 bots with the same faces visible. Hidden faces must run nothing.
- **Upgrades.** Add fields, keep old IDs and links working, and keep the presentation separate from data and running jobs.

A browser or simulator pass does not prove real safe areas, Touch Bar capacity, fold timing, text composition, blur, energy or assistive technology. Name what still needs a device.
