# Botkins Design System

Botkins is a local-first home for a person's team of bots. Home shows every bot's face and what it needs. A bot's face opens its conversation, and work opens beside the chat.

See [layout and navigation](#7-layout-navigation-and-screen-architecture) for behavior and [STYLE.md](STYLE.md) for names, copy, icons and bot cards.

## 1. Visual direction

- **Give each view one focal point.** Home is the roster of faces. A chat is about one bot, in its colors. An open piece of work gets the larger side of the window.
- **Make space with alignment.** Run columns to the window edges. Separate them with a fine rule. Line up avatars, titles and actions across flat rows. Use a change in type weight or a gap before adding a border.
- **Use depth to explain what moves.** Keep navigation and reading surfaces solid. Let a composer or switch float above the scene. Give a temporary menu a stronger shadow than a selected row. Reserve the strongest separation for a dialog that owns focus.
- **Carry the work across views.** Keep the bot, project, thread, pending decision and draft recognizable. A request can lead straight to its output. Returning to chat should leave the person where they were.
- **Let real state supply the detail.** Show who is working, what changed and what the person can do. Leave breathing room when there is little to show. Only display progress, activity and previews backed by available data.

## 2. Color and themes

### Default theme

**Ink** (`ink`) pairs black and white in light and dark modes. Its default action color follows the ink. Bloubs, status marks, artwork and the work itself supply color. The values below are reference swatches. Use the selected theme's tokens in the app.

| Token | Ink light | Ink dark | Botkins light | Botkins dark | Role |
| --- | --- | --- | --- | --- | --- |
| `canvas` | `#ffffff` | `#000000` | `#fbf1de` | `#251e1a` | Page background |
| `surface` | `#f5f5f3` | `#131313` | `#fff8ea` | `#332820` | Grouped panels, fields, secondary surfaces |
| `sunken` | `#ededea` | `#1a1a1a` | `#f3e6cd` | `#1e1814` | Recessed fills and segmented tracks |
| `raised` | `#ffffff` | `#1e1e1e` | `#fffbf1` | `#3f3229` | Menus, popovers, lifted layers |
| `ink` | `#000000` | `#ffffff` | `#42291f` | `#fff0d6` | Primary text and titles |
| `ink-2` | `#1f1f1f` | `#e8e8e8` | `#5a3f31` | `#ebd9bf` | Softer row titles, neutral badge text |
| `muted` | `#595959` | `#a8a8a8` | `#705746` | `#d3bda3` | Subtitles, timestamps, field labels, footnotes |
| `faint` | `#9a9a98` | `#6e6e6e` | `#a8917b` | `#8f7a69` | Placeholders and disabled marks only (never readable copy) |
| `line` | `#e7e7e4` | `#242424` | `#e7d8bf` | `#47382e` | Row hairlines (inset to text) and resting borders |
| `line-strong` | `#c8c8c4` | `#3d3d3d` | `#cfbca3` | `#695447` | Hover borders, focused fields, selected avatar ring |
| `accent` | `#000000` | `#ffffff` | `#923f26` | `#ef9e78` | Primary action fill, active switch, selected chip |
| `on-accent` | `#ffffff` | `#000000` | `#fff7e8` | `#392117` | Text/icons on `accent` (never hard-code white) |
| `accent-soft` | `#e6e6e3` | `#2b2b2b` | `#f3d8c3` | `#55342a` | Quiet accent fill, active step highlight, hover tint |
| `accent-text` | `#000000` | `#ffffff` | `#923f26` | `#ef9e78` | Ghost buttons and links on `canvas` / `surface` |
| `bubble` | `#ededea` | `#262626` | `#f5ddbd` | `#4b3629` | Person's own message bubble |
| `on-bubble` | `#000000` | `#ffffff` | `#42291f` | `#fff0d6` | Text in the person's message bubble |

### Semantic status tokens

Pair every status color with a word or a recognizable symbol. Use the soft fill for a badge or row and its foreground token for the label.

| Status | Ink light (fg / soft) | Ink dark (fg / soft) | Botkins light (fg / soft) | Botkins dark (fg / soft) |
| --- | --- | --- | --- | --- |
| `success` | `#225c36` / `#e3eee5` | `#93d6a8` / `#12281a` | `#41633d` / `#dde6cb` | `#aec99a` / `#2f3a28` |
| `warning` | `#7a5200` / `#f5ecd6` | `#e9c46a` / `#2b2412` | `#865514` / `#f7e3b9` | `#edc16f` / `#463721` |
| `danger` | `#9b231c` / `#f7e1de` | `#ff9e94` / `#351715` | `#9f3935` / `#f5d8d0` | `#ffab9d` / `#532b27` |
| `info` | `#27536f` / `#e0eaf0` | `#9fcbe6` / `#12232f` | `#3b6a5d` / `#d6e5db` | `#9cc5b8` / `#26382f` |

### All 8 themes

The [desktop palette](desktop/desktop/themes.json) and [phone themes](mobile/src/ui/themes.ts) include Ink, warm Botkins and six tinted themes. Respect separate light and dark preferences, the chosen accent and the contrast setting (0–100).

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

- Pair `accent` with `on-accent` and `bubble` with `on-bubble`. On phone, use `switchColors` and `badgeColors`. In monochrome themes, draw `IconTile` in ink on `sunken`.
- Check [text pairs](mobile/tests/themes.test.ts) at 4.5:1 or better and focus indicators at 3:1 against adjacent colors. Check the least legible part of an image or translucent layer.
- Keep the original colors of authored pages, code, charts, images and live previews. Theme the controls around them.

## 3. Typography

Use the system face for new work. Expect San Francisco on Apple platforms, Segoe UI on Windows and the local system face on Linux and Android. Use the selected family for both display and body text. Rounded is an appearance choice. Honor the optional Botkins pairing of DejaVu Serif and Open Sans for people who chose it.

### Desktop

Use `--font-display` for titles, `--font-body` for text and controls, and `--font-mono` for code, commands and paths. The body starts at `calc(15px * var(--text-scale))` with `1.45` line height. [Text sizes](desktop/src/themes.ts) are Small `0.92`, Default `1.06`, Large `1.1` and Larger `1.2`.

| Role | Size or treatment | Weight | Tracking |
| --- | --- | --- | --- |
| Page title | `clamp(1.7rem, 2.45vw, 2.3rem)`, line height 1.15 | 715 | −0.042em |
| Section heading | Short, close to the content it introduces | 670 | −0.029em |
| Row title | Stronger than its supporting line | 590 | −0.016em |
| Group label | 0.87rem, muted, sentence case | 560 | −0.006em |

Use tabular figures for changing counts. Let titles wrap and controls rearrange before reducing the text size. Keep secondary information readable at the largest setting.

### Phone

Read `<T variant>` or `useTheme().type` from the [phone type scale](mobile/src/ui/theme.ts). The values below are points at the 16pt design size. The selected body size ranges from 13 to 20pt, defaults to 17pt and also respects the phone's text scaling.

| Style | Family | Size / Line height | Weight | Tracking | Use |
| --- | --- | --- | --- | --- | --- |
| `display` | `display` | `32pt / 38pt` | `700` | `-0.4pt` | One main screen headline |
| `title1` | `display` | `26pt / 32pt` | `700` | `-0.3pt` | Page title |
| `title2` | `display` | `21pt / 27pt` | `700` | `-0.2pt` | Section headline |
| `name` | `display` | `17pt / 22pt` | `700` | `0` | Bot name as a title (chat rows, headers) |
| `title3` | `body` | `18pt / 24pt` | `700` | `0` | Card titles |
| `headline` | `body` | `16pt / 22pt` | `600` | `0` | Button labels, emphasized row titles |
| `body` | `body` | `16pt / 24pt` | `400` | `0` | Chat messages and running text |
| `callout` | `body` | `16pt / 22pt` | `400` | `0` | List row titles |
| `subhead` | `body` | `14pt / 20pt` | `400` (`600` on chips/tabs) | `0` | Subtitles, chip labels, small buttons |
| `footnote` | `body` | `13pt / 18pt` | `400` | `0` | Field help text, captions, timestamps |
| `caption` | `body` | `12pt / 16pt` | `600` | `0` | Badges and compact metadata |
| `label` | `body` | `12pt / 16pt` | `700` | `0.6pt` | Uppercase section labels above a Group |
| `mono` | `mono` | `13pt / 19pt` | `400` | `0` | Code, filenames, CLI commands |

## 4. Depth, glass and backdrops

### Desktop surfaces

Start with [the desktop tokens](desktop/src/desk/desktop.css) and [shared component styles](desktop/src/desk/surfaces.css). Apply them to detached windows and popups rendered outside the page as well as the main window.

| Layer | Treatment |
| --- | --- |
| Sidebar and work area | `--desk-ground` mixes 60% surface with canvas. The reading pane uses `--canvas`. A 1px `--desk-line` separates them using 10% ink in light mode and 14% in dark. |
| Selected row | `--active` fill, ink text and a stronger title. Keep the row level with its neighbors. |
| Composer or decision sheet | `--desk-lift` gives a small shadow. Use `--desk-inset` for a fine upper rim. Keep the text area calm over busy imagery. |
| Menu, picker or popover | `--desk-popup` uses 92% raised in light mode and 95% in dark. Pair `--glass-blur` (22px, 1.4 saturation) with `--desk-float` and the inset rim. Anchor to the trigger. |
| Dialog, confirmation or task drawer | Solid `--raised`, fine edge, floating shadow and inset rim. A modal dims the window with a lightly blurred (5px) backdrop. Keep the focused action and scrollable content visible. |

### Liquid Glass

Use the [desktop glass kit](desktop/src/ui/liquid-glass/) or [native iOS Glass](mobile/src/ui/Glass.tsx) where a floating control overlaps changing content. Choose `regular` for bars and switches, `clear` for a lightweight control over media and `elevated` for a floating sheet. Keep highlights on the rim and pointer glare subtle. On phone the enclosing `Tap` owns feedback and haptics.

With Reduce Transparency, replace translucent fills with opaque theme surfaces and remove backdrop blur. Selection, focus and layering must remain clear from tone, outline and position.

### Selectable backdrops

[Desktop appearance](desktop/src/appearance.ts) and [phone backdrops](mobile/src/ui/backdrops.ts) provide these choices for ordinary surfaces such as chat. Keep the [shared contrast veil](desktop/src/shared/backdropVeil.ts) and adapted text over dark Mesh and Botkins backdrops. Briefing and Canvas have their own scenes.

| Id | Name | Description |
| --- | --- | --- |
| `clean` | Clean (default) | Solid theme `canvas` surface |
| `mesh` | Mesh | Soft pools of color and a diagonal sheen |
| `botkins` | Botkins | Ambient indigo, pink, and teal orbs |
| `grid` | Grid | Subtle 28px hairline grid |

## 5. Bloub avatars

Use a bare `BotAvatar` wherever a bot appears, including lists, headers and work. Keep its name visible when authorship matters. New avatars, mockups, marketing and previews use Bloubs exclusively. Existing bots keep their saved legacy looks.

### Built-in Bloubs

The ten [built-in Bloubs](desktop/design/botkins-kit/avatars/) are Brim, Clover, Drip, Dune, Gloop, Mallow, Orbit, Pebble, Ripple and Wisp.

### Marketplace Bloubs

The [avatar catalog](avatars/collections.json) adds 35 Bloubs across three collections.

| Collection | Count | Featured | Faces |
| --- | --- | --- | --- |
| **Bloubs** (`bloubs`) | 15 | Furl, Manta, Ginkgo | `aster`, `bristle`, `bud`, `cairn`, `crimp`, `echo`, `floe`, `furl`, `ginkgo`, `koi`, `lumen`, `manta`, `nimbus`, `nori`, `tassel` |
| **Pocket Bloubs** (`pocket`) | 15 | Mochi, Sprinkle, Chili | `berry`, `boo`, `buzz`, `chili`, `dotty`, `mitten`, `mochi`, `nutmeg`, `peep`, `prickle`, `ribbit`, `smooch`, `spout`, `sprinkle`, `sprout` |
| **Winter Bloubs** (`winter`) | 5 | Bramble, Noel, Lamplight | `bramble`, `flurry`, `lamplight`, `noel`, `topper` |

### Presentation and motion

- Place the Bloub directly on the surface. Mark a picker selection with a 2px `line-strong` ring. Keep the area behind the face free of tiles or fills.
- Offer Original, Terracotta, Honey, Fern, Tidepool, Bluebell and Fig palettes or custom `[shell, accent, faceplate, eyes]` colors. Eye styles are Oval, Button, Smile, Sleepy, Wink and Curious.
- Animate only the bot the person is with, in its profile, active chat header, live turn rail, voice dock or Bot Studio preview. Lists, pickers, messages and sheets hold a still pose with a badge. Label small avatars with their state.
- Honor Reduce Motion, the avatar animation setting and hidden or backgrounded views. Gate repeating motion with `useOnShow` on phone. Open eyes blink every 3.8–5 seconds while animating.

The [phone](mobile/src/ui/avatarEngine.ts) and [desktop](desktop/src/botkins.ts) engines share 21 states.

| Motion | States |
| --- | --- |
| Loop while active | `listening`, `talking`, `thinking`, `planning`, `browsing`, `coding`, `working`, `retrying` |
| Rest on a shared beat with a per-character offset | `idle`, `needs-input`, `waiting`, `pending`, `sleeping` |
| Play once | `completed`, `happy`, `error`, `like`, `love`, `laugh`, `sad`, `wave` |

## 6. Spacing, shape and control sizing

### Spacing scale

| Token | Value | Use |
| --- | --- | --- |
| `space-xs` | `4px` | Icon-to-text inside a badge, label inset |
| `space-sm` | `8px` | Icon-to-label in a button, gap between chips |
| `space-md` | `12px` | Leading avatar/icon to row text |
| `space-lg` | `16px` | Screen side gutter, row/field horizontal padding |
| `space-xl` | `20px` | Large button horizontal padding |
| `space-xxl` | `24px` | Gap between settings groups |
| `space-huge` | `32px` | Gap between major sections |

### Desktop corners

The shared radii are `--radius-sm` (10px), `--radius` (15px), `--radius-lg` (22px) and `--card-radius` (19px). Match the nearest existing component before adding a variant.

| Component | Radius |
| --- | --- |
| Buttons, fields, navigation and menu rows | 11px, 12px for primary actions |
| Work preview and decision choices | 13px preview, 15px choices |
| Menus, pickers and Settings cards | 17px |
| Work tiles and grouped cards | 18px tiles, 19px cards |
| Quick Chat and voice controls | 21px |
| Composer | 22px |
| Modal dialogs, sheets and task drawers | 23px |

Use pills for the workspace switch, short filters, badges and status. Use circles for compact actions such as sending a message. Leave the outside corners of adjoining columns square.

### Phone controls

Use the [phone metrics](mobile/src/ui/theme.ts) in points. Corner radii run from 10 for small controls to 14 for fields, 20 for groups and sheets, and 28 for large floating panels. Use 7 for compact badges and the pill radius for chips.

| Control | Compact | Regular (default) | Large |
| --- | --- | --- | --- |
| `control-button-lg` | `48pt` | `54pt` | `60pt` |
| `control-button-md` | `42pt` | `46pt` | `54pt` |
| `control-button-sm` | `34pt` | `36pt` | `44pt` |
| `control-field` | `44pt` | `50pt` | `58pt` |
| `control-row` | `46pt` | `54pt` | `62pt` |
| `control-chip` | `32pt` | `36pt` | `44pt` |
| `control-segmented` | `36pt` | `40pt` | `48pt` |
| `control-icon` | `40pt` | `40pt` | `48pt` |
| `sheetButton` | `32pt` | `34pt` | `40pt` |
| `control-touch` | `44pt` | `44pt` | `44pt` |

Give smaller controls enough hit slop to reach a 44pt touch target.

## 7. Layout, navigation, and screen architecture

### One screen, one job

A person should see at a glance where they are, what is set and what they can do. Take away before you add.

- **Name a screen once.** The title says what the page is. The first group doesn't repeat it, and no sentence introduces it.
- **A row is a name and its value.** Add one short help line only for a cost, a privacy effect, a loss, what will run on the computer, or a name that can't say what it does. Say what an unset row follows in its value (**Team default**, **Same as Settings**), not in a sentence.
- **Give each setting one home.** Link to it by name from elsewhere. Don't offer it twice.
- **Everyday first.** Put what most people change in sight. Fold expert, rare and diagnostic controls into one `More` at the end of the page ([desktop](desktop/src/SettingsRows.tsx), [phone](mobile/src/ui/More.tsx)), closed until asked. A search for a folded setting opens the fold and goes to it.
- **Keep empty quiet.** An empty list is one line and the button that adds the first item. Hide a section that can't hold anything yet.
- **Order menus by use.** Put what people do most first, related items together and the destructive item last. Fold a long tail under **More**.
- **Never quiet a problem.** Failures, blocked work, an offline computer and anything waiting for the person stay in sight, outside every fold.

### Desktop workspace

**Home** ([FaceHome](desktop/src/face/FaceHome.tsx)) is the roster, in the person's order. Each band has one bot's face, name and state. Pressing it opens the bot's Main chat, and holding it opens its profile. The menu has Bots, Channels, Flows, Marketplace and Settings, with Home first on every other page. Every page uses the same [frame](desktop/src/face/FacePage.tsx).

Put what waits for the person with the bot it belongs to: on its band, at the top of Main and on its profile. A channel's page lists its own. The window itself asks only what no bot on Home carries.

- Order it by [one rule](desktop/src/shared/faceAttention.ts) on both apps: decisions, then failures, answers and updates.
- **Dismiss** puts a decision aside on this device until the end of the day, in every list, band and count. It answers nothing. Offer **Undo** right after, then **Restore dismissed**. A new or changed prompt shows again.
- Keep the name and the header's controls in one line. A name gives way before a control does.

#### Thread layout

- Size the transcript and composer to the chat pane. Keep paragraphs near 78 characters wide and let tables and code use the available width.
- Open context details below the header. Put usage beside cost and model details when they fit. Scroll the details between the close and context actions, allowing for the current draft and rail height.
- Size model dialogs to the window in chat and Settings. Show provider names beside their icons when the picker has room.

#### Work beside a chat

Work opens in [one pane beside the chat](desktop/src/desk/workPane.ts) when the conversation is at least 720 by 500. Smaller than that, it is a sheet or a page of its own. The split starts at 42% for the chat and 58% for the work.

- Drag left to widen the work or right to narrow it. Track the pointer directly, including over an embedded page. Escape cancels a drag.
- Focus the separator and use the arrow keys. Home or a double-click resets it.
- Keep at least 300px for the chat, and keep its header's controls clear of each other at that width. Keep the thread, draft, scroll position and live frame mounted while resizing.

### Other screens

- **Setup** uses the painted coast on the welcome screen. Keep provider choices and the first action legible on a calm surface.
- **Settings** lists its pages at the side: Overview, Intelligence, You, Bots and people, and System. The way out sits beside its title. A page under another shows one back button with that page's name. Name the computer in the corner only when there is more than one, or when this one isn't reachable.
- **Settings, Tasks, Channels and wikis** share the desktop type scale and controls. Use short grouped rows with counts and chevrons for management screens. Give bots and threads flat lists with dividers inset to the text.
- **Quick Chat, voice and popups** carry the selected theme into separate windows. Use the [same layers](#desktop-surfaces) for pickers, command menus, alerts and confirmations. Keep one prominent action per decision and preserve focus, placement and scrolling.
- **Media, simulators and full-screen work** use the available space. Keep frame controls outside the content.

### Phone, tablet and Watch

- **Phone** has the same Home and menu, with no tab bar or drawer. Back always leads to Home.
- **Settings** opens from the gear with a search field and the computer it changes. Below are the same four groups as the desktop's side list, in the same order: Intelligence, You, Bots and people, System. Pages that only the phone has, such as Apple Watch, sit in the group they belong to.
- **Wide and folding devices** use `useShape()`, side safe areas and two panes from 640pt. Keep actions clear of the hinge in book and laptop poses.
- **Watch** keeps the same bot identity, state and action words. Lead with the one decision or update that fits at a glance.

## 8. Interaction and motion

- **Respond on press.** Switch views immediately and load in place with Beacon (`LoadingGrid`) or a skeleton. Keep the scroll anchor and composer steady. Give keyboard focus a visible outline and return focus to the trigger when an overlay closes.
- **Keep progress near the work.** The typing bubble is the turn’s one live indicator in every mode. Put up to three marks for the calls under way to the left of its dots, then +N by call. Drop each mark when its call ends, and keep the dots’ beat. Write no status line above it. The bubble opens the scrolling log above itself, open by default in Full. Off shows just the dots. Interim messages read as replies until the turn closes. Then fold them and the work into one line above the final answer: “Completed · 3 actions · 1 update”, or “Stopped” or “Needs attention”. Keep a log opened by hand open, and never move the reader. Keep decisions, unresolved failures, files and active cards outside the fold. Mark anything waiting for a response with an icon, text and the theme's warning color. Use danger for failures.
- **Keep the plan one tap away.** Show completed todos over total in the chat header. Failed and cancelled steps do not count as completed. On tablets and an unfolded Duo without a Touch Bar, fit Todos and Agents into the active chat header before optional controls. Drop labels before moving individual icons into the chat menu. A ready Duo Touch Bar owns its actions exclusively. Open work beside the chat where it fits, otherwise in a sheet.
- **Distinguish plan states.** In `TodoList` and `TaskDrawer`, use an accent-soft fill, bold title, loader and `NOW` for the active step. Use warning for `BLOCKED` and danger for `FAILED`.
- **Separate context from quota.** Keep the 84px context pill stable while usage changes. It warns at 90% and expands to show a breakdown. Show weekly quota separately when reported.
- **Protect decisions.** Review opens the decision. Approval requires an explicit action. Confirm every delete, remove, revoke or unpair, including from a menu, swipe or long press. Use `HoldMenu` on phone and retain press-and-hold for destructive approvals in the [phone request panel](mobile/src/features/chat/RequestPanel.tsx).

### Motion reference

Use `--desk-ease` for desktop movement. Keep the distance small enough that people can follow the same object through the transition.

| Element | What moves | What stays anchored |
| --- | --- | --- |
| Pressed control | Scale to 0.975 over 120ms, color over 130ms and shadow over 160ms | Hit target and adjacent controls |
| Menu or page heading | Fade in and move up 5px over 160ms for menus and 190ms for headings | Trigger, page body and scroll position |
| Work pane | Enter from 16px to the right over 240ms | Thread, live preview and draft. Resizing follows the pointer without easing. |

With Reduce Motion, show the settled frame immediately. Keep the launch faces, Beacon, loaders and Bloubs still. Verify an interrupted transition, keyboard navigation, the narrowest supported layout, both appearance modes and a large text setting. Check that the same task remains actionable after switching views or closing a popup.
