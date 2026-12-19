# Studio and the shared chat pane

A bot can open the pane beside a chat and show a panel in it: a page it wrote (a rich UI), a table, a website, or the Screen panel. This file is the contract between the desktop app (which holds the state and gives bots the tools) and every screen that shows a chat: the desktop window, a paired phone, and another computer paired to this one.

The code is `desktop/sidepane.mjs` (state and tools), `desktop/webviewer.mjs` (the website viewer's guards) and `src/SidePane.tsx` (the pane in the window). The app lists the capability `"side-pane-v1"`.

## MCP Apps on this computer

Open an MCP App in chat, then choose **Open in side pane** to use it in Studio. **Back to chat** returns to the card. Switching views loads the saved page, tool input and result. It does not run the original tool or fetch the page from the server again. An action inside the app still goes through the card's access and approval checks.

The desktop renderer offers the MCP Apps `pip` display mode alongside `inline` when it can serve the card from this computer. The tab belongs to this window, not `chat.pane`. Paired phones and chats hosted on another computer do not receive the tab or the control.

## State

Each chat carries its pane in the app's state, so every client sees the same tabs:

```ts
type Chat = {
  // …
  pane?: {
    panels: PanePanel[];          // the tabs, oldest first. At most 8.
    active: string | null;        // the id of the tab in front, or null for the chat's own Details
    ask?: {                       // the latest time a bot asked something of the pane
      seq: number;                // goes up by one with every ask
      panelId?: string | null;    // the tab to show (null: Details)
      close?: true;               // the bot asked for the pane to close instead
      runId: string;              // the turn that asked
      botId: string;              // the bot that asked
      at: number;                 // when (ms since 1970)
    };
    closed?: { runId: string | null; at: number };   // the person closed the pane (runId: the turn that was running, if any)
  };
};

type PanePanel = {
  id: string;
  kind: "rich_ui" | "table" | "web" | "screen" | "device";
  title: string;                  // for the tab
  botId: string;                  // the bot that opened it
  createdAt: number;
  updatedAt: number;
  pinned?: true;                  // the person pinned it
  unseen?: true;                  // added while the person couldn't see it (pane closed by them, or another tab pinned in front)
  frame?: string;                 // rich_ui: the id of the stored page, the same kind of view as an html block (custom view)
  columns?: string[];             // table
  rows?: string[][];              // table: every row as wide as `columns`
  url?: string;                   // web: an http or https address
  hostId?: string;                // device: "local" or paired Node Host id
  hostName?: string;              // device: human-readable host label
  deviceId?: string;              // device: iOS UDID or Android serial/AVD id
  deviceName?: string;            // device: human-readable simulator name
  platform?: "ios" | "android";   // device: simulator platform
};
```

## What a client does

- **Tabs.** Show the chat's own Details first, then one tab for each panel, with its title and the name or avatar of the bot that opened it (`botId`). `active` says which is in front. A tab with `unseen` gets a mark until the person looks at it.
- **Opening.** When `pane.ask.seq` goes up for the chat that is on the person's screen, and `ask.close` is not set, open the pane and show `ask.panelId`. Only the client the person is using for that chat reacts: a client that doesn't have the chat on screen does nothing, and when the person opens that chat later the tabs are simply there. A client seeing a chat for the first time treats the `seq` it finds as already handled, unless the turn that asked (`ask.runId`) is still running.
- **Closing on request.** When `seq` goes up with `ask.close`, close the pane (the tabs stay).
- **The person's choices go back to the app** through one call, `sidePane(chatId, action, panelId?)`:
  - `"select"` with a panel id, or with no id for Details: the tab the person chose.
  - `"remove"`: the person closed a tab. The panel is gone for every client.
  - `"pin"`, `"unpin"`: a pinned tab is never dropped to make room, and a bot's new panel doesn't take its place in front.
  - `"closed"`: the person closed the pane. For the rest of the running turn no bot opens it again; a new panel waits as a tab with `unseen`.
  - `"opened"`: the person opened the pane themselves.
- **Never reopen in a loop.** A client doesn't open the pane except on a rise of `seq`. The app doesn't raise `seq` while `closed.runId` is the running turn.

## What each kind shows

### Studio on desktop

**Studio** opens work alongside a thread. Open it from the chat header, a decision in **Briefing** or the output on **Canvas**. The view switcher returns to the most recent accessible Studio thread in scope. When there's no thread yet, start one with the existing chat picker. Opening a thread normally leaves Studio closed until the person or a fresh bot request opens it.

- Drag the vertical divider to allocate space. Arrow keys resize in 16-pixel steps. Hold Shift for 48-pixel steps. Double-click or press Home to restore the automatic split. Narrow windows use an adjustable drawer. The device remembers the split and drawer proportions separately, including those of the project chat dock.
- **Focus** temporarily gives Studio the whole work area. **Show chat** restores the split. Desktop and phone preview widths share the same running frame.
- A bot can call `side_pane_show` with an interactive HTML document. A user gesture inside the sandbox can call `window.botkins.sendAnswer(text)` to append an answer to this thread’s draft. The person reviews and sends it. A bot can use `side_pane_update` with the same ID for subsequent revisions.
- `side_pane_close` with an ID removes the calling bot’s item across devices. Removing the last displayed item dismisses Studio, preserving a local view such as Files or Plan if the person is looking at it. Omitting the ID hides Studio and keeps every tab. Automatic dismissal leaves subsequent requests eligible to open Studio.
- Closing Studio yourself keeps its tabs and suppresses new open requests for that turn. Removing an individual tab asks for confirmation because the change affects paired devices.

On desktop, **Thread** is the single-bot Details view (`active: null`). **Plan** shows the thread's checklist and any available project to-dos. **Files** appears when the host supports workspace files. **Activity** shows the selected or latest turn. These local views and **Artifacts** do not count toward the eight bot panels. Group chats omit the single-bot card.

### Details: the bot's card

The bot card (`src/ChatSide.tsx`) shows the bot's name, role and status. Use **Talk** for live voice, **Thread** to start a new thread, or **Bot page** to open its profile. The card also includes **Computer control**, the chat's model and context controls, people, upcoming routines and the three most recent artifacts. Open **Plan** for to-dos.

### Computer

**Computer control** on the card opens the **Computer** tab (`src/ComputerPanel.tsx`), a tab the window keeps for itself as it keeps Artifacts. It is the computer the bots work on, shown in the pane. While the window uses another computer that is online, the tab is that computer's screen, live, in the pane (`ComputerScreen` drawn `inline`): it starts in view mode, **Control** lets the person click, drag, scroll and type when the host permits it, and **Full size** opens the same viewer as a dialog, where the pane then leaves the screen to it so it is never streamed twice. The stream stops while the window is hidden. A team member is not offered the button. On the computer itself there is no second screen to show, so the tab holds what decides computer control there: whether bots may use this computer (Settings › Access's switch and its macOS permissions) and whether a paired phone may see or use its screen (Settings › Phone's rows).

### Artifacts

Open **Artifacts** beside **Details** to see files the bot wrote, uploads to the chat, `MEDIA:` attachments it sent and exports. Group chats also have the Artifacts tab. Select **This chat** or **All of this bot’s chats** and filter by **All**, **Files** or **Media**. Files includes folders. Media includes images, video and audio. Select an item for a quick preview. **Open** or a double-click opens the file in its viewer. **Show in folder** reveals it, and **Go to message** selects the source conversation and message when known.

Markdown files open in the Plan reader from chat, Files, Artifacts and projects. **Save** updates the original on its computer. If the file changed elsewhere, keep your edits with **Download** before reopening it. Download includes unsaved edits and opens the share sheet on iOS. Files over 2 MB are download-only.

PDFs up to 128 MB open in Botkins from chat, Files, Artifacts and projects. Switching Studio tabs keeps the PDF and your edits open beside the chat. Outside a chat, the PDF opens in a sheet. Fill the form fields, or choose **Text**, **Check**, **Date** or **Sign** and select a spot on the page. Draw or type a signature. This adds a visible mark, not a certificate. Previously signed or unsupported forms may open read-only. Open password-protected files in another app.

**Save a copy** writes a separate PDF on the device you're using, even if the source is on a paired computer. **Share** includes the current edits without requiring a save first. Use **Add to draft** in a supported chat to attach the copy without sending it. Desktop uses the system share menu on macOS, a mail draft on supported Linux desktops, or shows the copy in its folder for sharing. Editing is local. It doesn't send the document to a bot or document service.

Each row is labeled **Written**, **Sent**, **Uploaded** or **Exported**. A file the bot writes and later sends appears twice. Each row links to its own source message when available.

Botkins stores the index in the workspace data directory. Successful write and edit tools supply file paths. During a shell command, Botkins watches its working directory and checks recently changed files when the command finishes. Concurrent commands with ambiguous authorship are skipped. In replies, any existing file on the computer resolves in the owner's own chats; in chats started by a team member, a `MEDIA:` reference stays restricted to the bot's own folders or files already shared with that bot. An export without an open chat belongs to its bot when known, otherwise to the primary bot.

Paired clients use the `artifacts-v1` capability (owner-only). `artifacts.list({ botId, chatId?, kind?, folder?, cursor? })` returns up to 50 entries and a cursor. A folder id or folder path lists its direct children without following symlinks outside. `artifacts.read(idOrPath, { offset?, length? })` returns base64 in chunks up to 512 KiB. `artifacts.thumbnail(idOrPath, { size? })` returns a bounded JPEG or PNG, or null when unavailable. `artifacts.resolve({ chatId, paths })` returns an ordered entry or null for up to 20 paths, resolving any existing file on the computer in owner chats. OS open and reveal actions belong to the local desktop.

Existing standalone local paths in chat become clickable after a main-process check. Click opens the file or folder. Executables, application bundles and unfamiliar file types are revealed. Right-click or Command/Ctrl-click opens **Show in folder**, **Preview in Artifacts** and **Copy path**. A remote workspace resolves paths against its own index. Both clients use the [shared path-detection cases](path-detection.json).

| Kind | Desktop window | Phone (suggested) |
| --- | --- | --- |
| `rich_ui` | The stored page in the app's sandboxed frame (`HtmlFrame`): scripts only, no network, the same rules as an html block. Its answers go to this chat's message box. | A sheet with the same view the phone already shows for custom views (`link.frame`). |
| `table` | A table that scrolls in both directions. Cells are plain text. | A sheet with the table. |
| `web` | The website viewer: a guest page with its own in-memory storage, no access to the app, http and https only, no local-network addresses, no new windows, no downloads, no permissions. A bar shows the address, with back, forward, reload and "Open in browser". | The system's in-app browser (a Safari sheet) on the address. |
| `screen` | On this computer, shows the sharing choices from Settings › This computer › Phones. On another paired computer, **Open computer** opens that host's viewer. | Opens the phone's Desktop viewer when the person chooses to watch. |
| `device` | Full-bleed live iOS Simulator or Android Emulator viewer (`DeviceSimulatorPanel`) with host/device switcher, boot/stop, normalized tap/swipe/keyboard/hardware input, and full-window mode. Removes Studio's outer inset margins and metadata bar. | Full-bleed interactive simulator viewer (`PaneDevice`) in the pane sheet with relay-aware frame pacing, touch/swipe input, and hardware buttons. |

On a paired desktop, the person can open the viewer from the Screen tab or the computer card in chat. Showing the tab or offering the card leaves capture off. The viewer uses the selected host's authenticated screen link and plays its live video, with JPEG frames available for older hosts. It starts in view mode. When the host permits control, the person can select **Control** to click, drag, scroll or type. Escape leaves control. Closing the viewer, hiding the window or changing computers stops the session and releases held input. Only a paired owner device can use the viewer.

## The tools a bot gets

Offered in a turn the person is there for (not a routine, a task, a Today panel refresh or a helping teammate).

Bots use chat by default. They open Studio only when keeping something beside the conversation is more useful than showing it in chat. During visible browser automation or interactive desktop work, a bot can offer Screen as a card in chat. Creating the card preserves the selected panel and the open-request sequence. The person can open the card or hold it to close it.

| Tool | Asks first? | Arguments | Answer |
| --- | --- | --- | --- |
| `side_pane_show` | Never | `kind`: `"rich_ui"` \| `"table"` \| `"screen"` \| `"details"` (required); `title`; `html`, `data` (rich_ui); `columns`, `rows` (table) | `{ id, kind, title, opened, note? }` |
| `side_pane_web` | By the chat's approval setting, like any tool that reaches the network | `url` (required); `title`; `id` to send a web panel the bot opened to another address | `{ id, kind: "web", title, url, opened, note? }` |
| `side_pane_update` | Never | `id` (required); `title`; `html`, `data`; `columns`, `rows` | `{ id, kind, title, updated: true }` |
| `side_pane_close` | Never | `id` to close one panel the bot opened; nothing to ask for the pane to close | `{ closed, left }` |
| `side_pane_list` | Never | none | `{ panels: [{ id, kind, title, url?, pinned?, in_front?, yours }], closed_by_person }` |

Rules the tools keep:

- `opened: false` with a `note` when the person closed the pane during this turn: the panel is a tab, and the pane stays closed.
- A bot changes and closes only the panels it opened. The person closes anything.
- A chat keeps at most 8 panels. The oldest one that isn't pinned makes room. One reply shows at most 8.
- A rich UI is limited like an html block (300,000 characters of page, 200,000 of data). A table has at most 12 columns and 200 rows of text, 500 characters a cell.
- A website's address is checked before anything is kept: http or https, no user name or password in it, not on the local network (a name is looked up first). This computer's own addresses (localhost) are allowed, for a site the bot is building.
- `screen` holds no setting. No tool reads or changes who may see or use the screen.

## Secure form fill (`page_fill`)

In a private owner chat, `request_secure_input` with `operation: "page_fill"` and `use_secure_input` can fill login forms without exposing secrets to the model, tool arguments, chat transcript, or logs:

- **Connected browser extension or built-in Chromium tab:** pass optional `target: { browser, tabId }` (matching `browser_*` tools), or omit `target` when exactly one matching browser tab is open on the requested URL's origin. Inspect visible input `name`, `id`, `autocomplete`, or `type` (including dotted names such as `LoginModel.Email` and nameless or formless login fields) with `browser_snapshot`, or omit `fields` on `use_credential(page_fill)` for fail-closed auto-mapping on standard login and TOTP screens. The secure prompt shows the destination origin, browser label, and tab title so the person can pick a saved credential, a password-manager item, or type a value. Values are resolved on the host, delivered over the sealed Link channel (for extensions) or isolated-world CDP with network-boundary protection (for built-in Chromium), never via `browser_eval` or `browser_type`, and return only `{ applied: true, filled, missing }` (plus `stepHint` on step-1 email screens). Both engines re-check the tab's current origin, restrict fills to top-level or same-origin frames, refuse password values into non-password inputs, support optional `submit: true`, zero values after use, and mark the tab secret-bearing until navigation, reload, close, or SPA clearing of filled secret inputs so `browser_eval`, `browser_cdp`, and typing or selecting into filled secret inputs are refused while snapshots redact all `password`/`secret`/`code` fields.
- **Desktop Studio (`side_pane_web`):** when a desktop chat explicitly opens a page in `side_pane_web` and no connected browser tab is targeted, omitting `target` fills that `<webview>` page directly with the same fail-closed auto-mapping and origin-boundary enforcement.

## Not there

Interactive browser automation runs through a connected Botkins Chromium browser extension or the built-in Chromium browser (`browser_*` tools). The website viewer (`side_pane_web`) is for the person to look at a page; a bot can't read or click in it.
