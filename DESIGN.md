# Botkins Design System

Botkins is a local-first home for a person's own team of AI bots on desktop, phone, and watch. Every surface stays quiet, native, and high-contrast so the Bloub characters and live status signals carry the color.

This document is the visual and interaction specification for `promptclickrun/Botkins` (current baseline: `v0.17.34`, December 2026) and mirrors the live Claude Design System (`https://claude.ai/artifact/AX5mro3YQb87q279Xjfwp9`). For voice, microcopy, iconography, and A2UI card rules, see `STYLE.md`.

---

## 1. Visual direction

- **Quiet chrome, lively characters.** The interface wears neutral high-contrast grounds by default (Ink) and lets Bloub avatars and semantic status tones supply color.
- **Native Apple-first typography.** San Francisco (`system-ui`) is the default UI face, paired with **SF Rounded** (`ui-rounded`) for friendly display and rounded identity contexts, and **SF Mono** (`ui-monospace`) for code. Drop the older retro blocky and serif-headline look.
- **Tactile Liquid Glass over real depth.** Floating controls, overlays, and bars use Liquid Glass (`0kzh/glisse`-inspired `.blg-*` on desktop, native `Glass` on iOS) refracting selectable canvas backdrops (`Clean`, `Mesh`, `Botkins`, `Grid`).
- **Simple, grouped screens.** Follow the Channels pattern: one short grouped list of rows with counts and a chevron, with details one tap deeper. Never let long lists grow inline on top-level pages.
- **Instant feedback, safe removals.** Cabin Light guides a glint home at launch. Beacon sweeps the lighthouse beam while a view loads. Reduce Motion keeps both still. Every delete, remove, or revoke asks for confirmation before running.
- **Modular by default.** A person chooses light/dark mode, separate light and dark color themes, contrast (0 to 100), font, text size, control size, and backdrop. Build strictly with semantic tokens so every screen works across all 8 themes in both modes.

---

## 2. Color and themes

### Default theme: Ink

**Ink** (`ink`) is the default theme (`DEFAULT_THEME`). It is pure black on white by day and white on black at night (`mono: true`). The action color is the ink itself, so only Bloub avatars and status indicators add color.

| Token | Ink light | Ink dark | Botkins light | Botkins dark | Role |
| --- | --- | --- | --- | --- | --- |
| `canvas` | `#ffffff` | `#000000` | `#fbf1de` | `#251e1a` | Page background |
| `surface` | `#f5f5f3` | `#131313` | `#fff8ea` | `#332820` | Cards, Group panels, fields, composer |
| `sunken` | `#ededea` | `#1a1a1a` | `#f3e6cd` | `#1e1814` | Side menu, secondary fills, segmented track |
| `raised` | `#ffffff` | `#1e1e1e` | `#fffbf1` | `#3f3229` | Menus, popovers, lifted layers |
| `ink` | `#000000` | `#ffffff` | `#42291f` | `#fff0d6` | Primary text and titles |
| `ink-2` | `#1f1f1f` | `#e8e8e8` | `#5a3f31` | `#ebd9bf` | Softer row titles, neutral badge text |
| `muted` | `#595959` | `#a8a8a8` | `#705746` | `#d3bda3` | Subtitles, timestamps, field labels, footnotes |
| `faint` | `#9a9a98` | `#6e6e6e` | `#a8917b` | `#8f7a69` | Placeholders and disabled marks only (never readable copy) |
| `line` | `#e7e7e4` | `#242424` | `#e7d8bf` | `#47382e` | Row hairlines (inset to text) and resting borders |
| `line-strong` | `#c8c8c4` | `#3d3d3d` | `#cfbca3` | `#695447` | Focus rings, hover borders, selected avatar ring |
| `accent` | `#000000` | `#ffffff` | `#923f26` | `#ef9e78` | Primary action fill, active switch, selected chip |
| `on-accent` | `#ffffff` | `#000000` | `#fff7e8` | `#392117` | Text/icons on `accent` (never hard-code white) |
| `accent-soft` | `#e6e6e3` | `#2b2b2b` | `#f3d8c3` | `#55342a` | Quiet accent fill, active step highlight, hover tint |
| `accent-text` | `#000000` | `#ffffff` | `#923f26` | `#ef9e78` | Ghost buttons and links on `canvas` / `surface` |
| `bubble` | `#ededea` | `#262626` | `#f5ddbd` | `#4b3629` | Person's own message bubble |
| `on-bubble` | `#000000` | `#ffffff` | `#42291f` | `#fff0d6` | Text in the person's message bubble |

### Semantic status tokens

Every status carries a label or icon in addition to color. Never rely on color alone.

| Status | Ink light (fg / soft) | Ink dark (fg / soft) | Botkins light (fg / soft) | Botkins dark (fg / soft) |
| --- | --- | --- | --- | --- |
| `success` | `#225c36` / `#e3eee5` | `#93d6a8` / `#12281a` | `#41633d` / `#dde6cb` | `#aec99a` / `#2f3a28` |
| `warning` | `#7a5200` / `#f5ecd6` | `#e9c46a` / `#2b2412` | `#865514` / `#f7e3b9` | `#edc16f` / `#463721` |
| `danger` | `#9b231c` / `#f7e1de` | `#ff9e94` / `#351715` | `#9f3935` / `#f5d8d0` | `#ffab9d` / `#532b27` |
| `info` | `#27536f` / `#e0eaf0` | `#9fcbe6` / `#12232f` | `#3b6a5d` / `#d6e5db` | `#9cc5b8` / `#26382f` |

### All 8 themes

Alongside **Ink** (default) and **Botkins** (warm oat/clay), six OKLCH themes (`mobile/src/ui/themes.ts`, `desktop/desktop/themes.json`) tint the page, sidebar, lines, and bubbles toward one hue while automatically pushing every text token to at least 4.6:1 contrast (verified by `mobile/tests/themes.test.ts`):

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

Rules:
- Never assume white reads on `accent`. Always pair `accent` with `on-accent`, use `switchColors(colors, on)` for switches, and `badgeColors(theme)` for tab badges.
- When `mono` is true (Ink), `IconTile` draws in ink on `sunken`; only semantic status indicators stay colored.
- Support the 0 to 100 contrast slider (`withContrast`) and separate light/dark theme picks.

---

## 3. Typography

### Canonical families

Standardize all Botkins surfaces, mockups, and brand materials on **San Francisco** and **SF Rounded**, with **SF Mono** for code:

| Role | Token | Font stack | Use |
| --- | --- | --- | --- |
| Display / Rounded | `--font-display` | `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif` | Screen headlines, page titles, bot names, friendly hero display |
| Body / UI | `--font-body` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif` | Messages, rows, buttons, labels, metadata, settings |
| Code / Mono | `--font-mono` | `ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Cascadia Mono", monospace` | Code blocks, paths, commands, identifiers |

- In the app (`mobile/src/ui/fonts.ts`, `desktop/desktop/themes.json`), `"system"` (**San Francisco** on Apple, **Segoe UI** on Windows, **System** on Android) is `DEFAULT_FONT`.
- **SF Rounded** (`"rounded"`) is a first-class appearance option alongside San Francisco and the preferred rounded display feel for Botkins surfaces.
- DejaVu Serif and Open Sans are retired from the brand standard. They remain in code only as the optional legacy `"botkins"` user choice and must not be used for new designs, mockups, or site copy.
- Never hard-code a `fontFamily` in a screen; always read from `<T variant>` / `useTheme().type` (mobile) or `--font-display` / `--font-body` / `--font-mono` (desktop).

### Type scale

Base scale at 16px body (mobile scales across 13 to 20pt; desktop multiplies by `--text-scale`: Small `0.92`, Default `1`, Large `1.1`, Larger `1.2`):

| Style | Family | Size / Line height | Weight | Tracking | Use |
| --- | --- | --- | --- | --- | --- |
| `display` | `display` | `32px / 38px` | `700` | `-0.4px` | One main screen headline |
| `title1` | `display` | `26px / 32px` | `700` | `-0.3px` | Page title |
| `title2` | `display` | `21px / 27px` | `700` | `-0.2px` | Section headline |
| `name` | `display` | `17px / 22px` | `700` | `0` | Bot name as a title (chat rows, headers) |
| `title3` | `body` | `18px / 24px` | `700` | `0` | Card titles |
| `headline` | `body` | `16px / 22px` | `600` | `0` | Button labels, emphasized row titles |
| `body` | `body` | `16px / 24px` | `400` | `0` | Chat messages and running text |
| `callout` | `body` | `16px / 22px` | `400` | `0` | List row titles |
| `subhead` | `body` | `14px / 20px` | `400` (`600` on chips/tabs) | `0` | Subtitles, chip labels, small buttons |
| `footnote` | `body` | `13px / 18px` | `400` | `0` | Field help text, captions, timestamps |
| `caption` | `body` | `12px / 16px` | `600` | `0` | Badges and compact metadata |
| `label` | `body` | `12px / 16px` | `700` | `0.6px` | Uppercase section labels above a Group |
| `mono` | `mono` | `13px / 19px` | `400` | `0` | Code, filenames, CLI commands |

---

## 4. Liquid Glass and backdrops

### Liquid Glass kit

Desktop ships the `0kzh/glisse`-inspired `.blg-*` kit (`desktop/src/ui/liquid-glass/`), paired with native `Glass` (`mobile/src/ui/Glass.tsx`) on iOS.

- **Three materials:**
  - `regular`: everyday floating controls and bars (`blur(20px) saturate(1.55)` on desktop; 66% light / 64% dark surface mix).
  - `clear`: lightweight pills floating directly over rich media or backdrops (`blur(14px) saturate(1.75)`).
  - `elevated`: sheets, modals, and popovers (`blur(28px) saturate(1.6)` with `--blg-shadow`).
- **Lighting and physics:** Directional specular top-rim highlight (`--blg-rim-top`), subtle bottom inset (`--blg-rim-bottom`), pointer-tracked radial specular glare on interactive desktop surfaces, and tactile spring curves (`--blg-spring-tactile`, `--blg-spring-glide`).
- **Accessibility:** Automatically falls back to opaque `--surface` with no backdrop blur under `prefers-reduced-transparency` and disables motion under `prefers-reduced-motion`.
- **Ownership:** On mobile, `Glass` only draws the material; the enclosing `Tap` owns press feedback and haptics.

### Selectable backdrops

Backdrops sit behind screens (`mobile/src/ui/backdrops.ts`, `desktop/src/appearance.ts`) so Liquid Glass visibly refracts them:

| Id | Name | Description |
| --- | --- | --- |
| `clean` | Clean (default) | Solid theme `canvas` surface |
| `mesh` | Mesh | Vibrant multi-color blobs and diagonal sheen (favored with Liquid Glass) |
| `botkins` | Botkins | Ambient indigo, pink, and teal orbs |
| `grid` | Grid | Subtle 28px hairline grid |

---

## 5. Avatars: Bloubs only

**All canonical Botkins avatars are Bloubs.** The 20 legacy non-Bloub illustrated heads are retired from the design system and must not be used in new features, mockups, marketing assets, or design-system previews.

### Built-in Bloubs (10)

Bundled in the core kit (`desktop/design/botkins-kit/avatars/` and the Claude Design System `Botkins` asset group):

`Brim`, `Clover`, `Drip`, `Dune`, `Gloop`, `Mallow`, `Orbit`, `Pebble`, `Ripple`, `Wisp`.

### Marketplace Bloubs (35 across 3 collections)

Published in `avatars/collections.json` and served via the Botkins avatar marketplace (`avatars-staging.botkins.app`):

| Collection | Count | Featured | Faces |
| --- | --- | --- | --- |
| **Bloubs** (`bloubs`) | 15 | Furl, Manta, Ginkgo | `aster`, `bristle`, `bud`, `cairn`, `crimp`, `echo`, `floe`, `furl`, `ginkgo`, `koi`, `lumen`, `manta`, `nimbus`, `nori`, `tassel` |
| **Pocket Bloubs** (`pocket`) | 15 | Mochi, Sprinkle, Chili | `berry`, `boo`, `buzz`, `chili`, `dotty`, `mitten`, `mochi`, `nutmeg`, `peep`, `prickle`, `ribbit`, `smooch`, `spout`, `sprinkle`, `sprout` |
| **Winter Bloubs** (`winter`) | 5 | Bramble, Noel, Lamplight | `bramble`, `flurry`, `lamplight`, `noel`, `topper` |

### Presentation and customization rules

- **Always bare.** Draw a Bloub directly on the canvas or surface. Never place it inside a colored square, tile, or tinted card. A chosen avatar in a picker gets a `2px` `line-strong` ring, never a background fill.
- **Palettes and customization.** 7 named palettes (`Original`, `Terracotta`, `Honey`, `Fern`, `Tidepool`, `Bluebell`, `Fig`) or 4 custom colors in `[shell, accent, faceplate, eyes]` order, plus 6 eye styles (`Oval`, `Button`, `Smile`, `Sleepy`, `Wink`, `Curious`).
- **21 live animation states (`mobile/src/ui/avatarEngine.ts`, `desktop/src/botkins.ts`):**
  - **Looping activities (8):** `listening`, `talking`, `thinking`, `planning`, `browsing`, `coding`, `working`, `retrying`.
  - **Rest beats (5):** `idle`, `needs-input`, `waiting`, `pending`, `sleeping` (sync to a shared wall-clock beat with a per-character offset).
  - **One-shot outcomes and reactions (8):** `completed`, `happy`, `error`, `like`, `love`, `laugh`, `sad`, `wave`.
- **Active-bot-only motion.** Only the bot you are currently with moves: its own bot page (`/bot/[id]`), the active chat header, the rail's live segment during a turn (its dot and shimmering words), the live voice dock, and the Bot Studio look preview (`LookStage`). Every list, picker, sheet, message bubble, Work card, and Home row holds still in its state pose with its badge.
- **Accessibility and visibility.** Show the state in words beside small avatars. Reduce Motion, the avatar animation toggle, and backgrounded/hidden views (`useOnShow`) still every avatar. Open eyes blink naturally on a 3.8 to 5 second per-character cycle when animating.

---

## 6. Spacing, shape, and control sizing

### Spacing scale

| Token | Value | Use |
| --- | --- | --- |
| `space-xs` | `4px` | Icon-to-text inside a badge, label inset |
| `space-sm` | `8px` | Icon-to-label in a button, gap between chips |
| `space-md` | `12px` | Leading avatar/icon to row text |
| `space-lg` | `16px` | Screen side gutter, row/field horizontal padding |
| `space-xl` | `20px` | Large button horizontal padding |
| `space-xxl` | `24px` | Gap between Groups on settings screens, desktop top bar padding |
| `space-huge` | `32px` | Gap between major sections, desktop hero gap |

### Corner radii

- **Phone:** `radius-sm` `10px` (small buttons), `radius-md` `14px` (buttons, fields, segmented track), `radius-lg` `20px` (Group cards, sheets), `radius-xl` `28px` (large floating panels), `radius-pill` `999px` (chips, composer, status pills), `radius-badge` `7px` (badges).
- **Desktop:** One step tighter: `radius-desktop-sm` `8px`, `radius-desktop-md` `12px`, `radius-desktop-lg` `18px`.

### Control heights (regular, compact, large)

| Control | Compact | Regular (default) | Large |
| --- | --- | --- | --- |
| `control-button-lg` | `48px` | `54px` | `60px` |
| `control-button-md` | `42px` | `46px` | `54px` |
| `control-button-sm` | `34px` | `36px` | `44px` |
| `control-field` | `44px` | `50px` | `58px` |
| `control-row` | `46px` | `54px` | `62px` |
| `control-chip` | `32px` | `36px` | `44px` |
| `control-segmented` | `36px` | `40px` | `48px` |
| `control-icon` | `36px` | `40px` | `44px` |
| `control-touch` | `44px` | `44px` | `44px` |

Every interactive target under `44px` receives hit slop up to `44px`.

---

## 7. Layout, navigation, and screen architecture

### Channels-style grouped simplicity

- **Grouped settings and hubs:** Use `Group` cards (`surface`, `radius-lg`, no border) holding short rows with an `IconTile`, concise title, optional count/status value, and chevron. Details live one tap deeper on a dedicated screen. Never expand long management lists inline on a hub screen.
- **Flat lists for bots and chats:** Use `<Group flat>` straight on `canvas` with a faint `line` divider starting at the text column. Never wrap bot or chat lists in bordered cards.
- **One main action per screen:** One `primary` button (`accent` / `on-accent`). Everything else is quieter (`secondary`, `glass`, `ghost`, row, or icon button).

### Navigation

- **Mobile tab bar** — The start screen (Inbox or Main) and All stay on the bar. Arrange every tab in Settings › Tabs or All › Arrange tabs. Choose up to three more from Threads, Projects, Spaces, Work and Market. A new Inbox layout shows Threads, Inbox, Projects and All when available. Keep tab labels to one short word so the iOS Liquid Glass selection pill fits. Hold and drag a bot in Inbox to change its position independently of the carousel.
- **Settings (pushed page, not a tab):** Opened from the gear icon on All and the bot list. Top card summarizes the fleet ("3 of 4 online · 2 updates ready") and opens **Settings › Computers** (with **Update all** and one dedicated page per computer). Sections below: `You`, `Bots`, `Connections`, `This phone`, plus `Usage`, `Experimental`, `Send feedback`, and `About`, filtered by live search.
- **Desktop:** 52px top bar holding only the main action (pages title themselves), content max width `1100px` with `clamp(24px, 4vw, 64px)` side gutter.
- **iPhone Duo and iPad (`useShape()`):** Respect side-rail safe areas (`shape.left`/`shape.right`, never hard-code tab bar height), split into two panes at `>= 640pt` (`shape.wide`), and keep interactive targets out of the hinge band (`shape.fold`) in book and laptop poses.

---

## 8. Interaction and motion rules

- **Instant press response + loading grid:** Buttons, tabs, and filter chips switch and respond on the frame they are pressed. When data needs time to load, transition immediately and show `LoadingGrid` (or skeleton shimmer) in place instead of freezing the press.
- **Mandatory confirmation before destructive removal:** Every delete, remove, revoke, or unpair action must show an explicit confirmation popup before executing, even when reached from a swipe action, long-press `HoldMenu`, or overflow menu. Destructive approvals in `RequestPanel` turn red and require press-and-hold.
- **Legible plan and task steps:** Every `in_progress` step in `TodoList` / `TaskDrawer` shows an `accent-soft` fill, bold title, spinning `LoaderCircle` (static at `0deg` under Reduce Motion), and uppercase `NOW` pill. `blocked` and `failed` rows use `warning-soft`/`BLOCKED` and `danger-soft`/`FAILED`. Summary line reads `Step N of M · <title>` for one active step or `K running · D of M done` for parallel steps.
- **Context and quota indicators:** Context pill stays fixed-width (`84px`) across normal, nearly full (red warning at `>= 90%`), and unavailable (`N/A`) states, expanding cleanly to a breakdown bar. Weekly plan quota sits separately and never invents numbers the provider did not report.
- **Hold menus:** Always use `HoldMenu` on mobile for press-and-hold menus so a long press never double-fires a tap or breaks list unmounting.
- **Restrained motion:** Short springs (segmented thumb scales to `1.04` on press), minimal entrance animations, and `useOnShow` gating on any repeating loop.
