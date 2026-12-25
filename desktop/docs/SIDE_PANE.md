# Work beside a chat

A bot can add a panel to the pane beside a chat: a page it wrote (a rich UI), a table, a website, or the Screen panel. This file is the contract between the desktop app (which holds the state and gives bots the tools) and every screen that shows a chat: the desktop window, a paired phone, and another computer paired to this one.

The code is `desktop/sidepane.mjs` (state and tools), `desktop/webviewer.mjs` (the website viewer's guards) and `src/SidePane.tsx` (the pane in the window). The app lists the capability `"side-pane-v1"`.

## MCP Apps on this computer

Open an MCP App in chat, then choose **Open in side pane** to use it in the work pane. **Back to chat** returns to the card. Switching views loads the saved page, tool input and result. It does not run the original tool or fetch the page from the server again. An action inside the app still goes through the card's access and approval checks.

The desktop renderer offers the MCP Apps `pip` display mode alongside `inline` when it can serve the card from this computer. The app belongs to this window, not `chat.pane`. Paired phones and chats hosted on another computer do not receive the tab or the control.

## State

Each chat carries its pane in the app's state, so every client sees the same tabs:

```ts
type Chat = {
  // …
  pane?: {
    panels: PanePanel[];          // the tabs, oldest first. At most 8.
    active: string | null;        // the id of the tab in front, or null for the chat's own Details
    ask?: {                       // the latest ask of the pane: a bot's to close it, or a person's button to open it
      seq: number;                // goes up by one with every ask
      panelId?: string | null;    // the tab to show (null: Details)
      close?: true;               // a bot asked for the pane to close
      byPerson?: true;            // a button the person pressed asked for the pane to open (a checkout's Show browser)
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
  unseen?: true;                  // added by a bot and not yet looked at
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

- **Tabs.** Show the chat's own Details first, then one tab for each panel, with its title and the name or avatar of the bot that opened it (`botId`). `active` says which is in front. A tab with `unseen` gets a mark until the person looks at it. While the pane is closed, the button that opens it gets the same mark.
- **Opening.** A bot never opens the pane, and neither does opening a chat. The person opens it. When `pane.ask.seq` goes up with `ask.byPerson` for the chat that is on the person's screen, open the pane and show `ask.panelId`. Ignore an ask with neither `close` nor `byPerson`: older hosts sent one for every new panel. A client that doesn't have the chat on screen does nothing. A client seeing a chat for the first time treats the `seq` it finds as already handled.
- **Closing on request.** When `seq` goes up with `ask.close`, close the pane (the tabs stay).
- **The person's choices go back to the app** through one call, `sidePane(chatId, action, panelId?)`:
  - `"select"` with a panel id, or with no id for Details: the tab the person chose.
  - `"remove"`: the person closed a tab. The panel is gone for every client.
  - `"pin"`, `"unpin"`: a pinned tab is never dropped to make room, and a bot's new panel doesn't take its place in front.
  - `"closed"`: the person closed the pane. `side_pane_list` tells the running turn's bot.
  - `"opened"`: the person opened the pane themselves. The tab in front is no longer `unseen`.

## What each kind shows

### The work pane on desktop

Work opens beside the chat (`src/SidePane.tsx`; its rules are in `src/desk/workPane.ts`). There is a pane only while there is something to show.

- **One item, and details over it.** The pane holds one item: a bot's panel, a file, a PDF, a pull request, an app, the chat's **Files** or **Artifacts**, or the computer. The bot's profile, the model, **Chat details**, **Plan**, **Activity**, **Crew**, **Route** and **Agents** lie over it for a while. Closing one gives the same item back with its zoom, selection and scroll. Press the title to open something else.
- **Opening.** The header's work button opens the last item, or the newest panel that isn't a live screen. It shows a dot while a bot's new panel waits. A bot never opens the pane, and a pane the person closed stays closed.
- **Room.** The chat and its work are side by side when the conversation is at least 720 wide and 500 high. Below that the work is a sheet over the chat, or a page of its own when the conversation is under 560 wide or 500 high. The chat and its message box stay mounted at every size.
- **The divider** starts at 42 / 58. Drag it, use the arrow keys (16 pixels, or 48 with Shift), or press Home or double-click for the starting split. The window remembers the share, not the width.
- **Keys.** F6 moves between the message box and the work. Escape closes the innermost thing: a detail, then the pane, then the chat.
- **Authors.** In a channel, a page can mark its parts with `data-author="<bot name or id>"`. Pointing at a part or focusing it shows who made it, and a press keeps it marked. Neither changes the draft or who it goes to. **Write to** adds the bot's @name to the draft.
- **Suggest edits** adds the person's note to the draft. A gesture inside a rich UI can call `window.botkins.sendAnswer(text)` to add an answer. The person reviews and sends both.
- `side_pane_close` with an ID removes the calling bot's item across devices. Without one it closes the pane and keeps the panels. **Remove from this chat** in an item's options asks first, because it changes paired devices.

### Details: the bot's card

The bot card (`src/ChatSide.tsx`) shows the bot's name, role and status. Use **Talk** for live voice, **Thread** to start a new thread, or **Bot page** to open its profile. The card also includes **Computer control**, the chat's model and context controls, people, upcoming routines and the three most recent artifacts. **Plan** has the to-dos.

### Computer

**Computer control** on the card opens **Computer** in the work pane (`src/ComputerPanel.tsx`). It is the computer the bots work on, shown in the pane. While the window uses another computer that is online, it is that computer's screen, live, in the pane (`ComputerScreen` drawn `inline`): it starts in view mode, **Control** lets the person click, drag, scroll and type when the host permits it, and **Full size** opens the same viewer as a dialog, where the pane then leaves the screen to it so it is never streamed twice. The stream stops while the window is hidden. A team member is not offered the button. On the computer itself there is no second screen to show, so it holds what decides computer control there: whether bots may use this computer (Settings › Access's switch and its macOS permissions) and whether a paired phone may see or use its screen (Settings › Phone's rows).

### Artifacts

Open **Artifacts** from the chat's menu or the pane's title to see files the bot wrote, uploads to the chat, `MEDIA:` attachments it sent and exports. Select **This chat** or **All of this bot’s chats** and filter by **All**, **Files** or **Media**. Files includes folders. Media includes images, video and audio. Select an item to see it over the list. **Open** or a double-click opens the file in its viewer. **Show in folder** reveals it, and **Go to message** selects the source conversation and message when known.

An HTML file a bot sends is a card in the chat with a picture of the page. The computer makes the picture when it can. Otherwise the card draws the page, up to 2 MB, only while it is on screen. A page's path on a line of its own gets the same card. Press the card to open the page to the edges of the pane (`src/PageView.tsx`).

- **Phone**, **Tablet** and **Full** set the size it is drawn at: 393 or 834 wide, or the pane. In a narrow pane they are one button. Changing the size, opening **Code** or dragging the divider doesn't load the page again.
- **Versions** lists what the computer kept, newest first, when it has `page-preview-v1` and more than one. An older version says so above the page, with the way back. **Share** and **Options** act on the file as it is now.
- When the bot changes the file, the new page takes the old one's place once it is read.
- Pages up to 16 MB are drawn. A larger one shows the start of its code.

Markdown files open in the Plan reader from chat, Files, Artifacts and projects. **Save** updates the original on its computer. If the file changed elsewhere, keep your edits with **Download** before reopening it. Download includes unsaved edits and opens the share sheet on iOS. Files over 2 MB are download-only.

PDFs up to 128 MB open in Botkins from chat, Files, Artifacts and projects. Opening something else in the pane keeps the PDF and your edits open beside the chat. Outside a chat, the PDF opens in a sheet. Fill the form fields, or choose **Text**, **Check**, **Date** or **Sign** and select a spot on the page. Draw or type a signature. This adds a visible mark, not a certificate. Previously signed or unsupported forms may open read-only. Open password-protected files in another app.

**Save a copy** writes a separate PDF on the device you're using, even if the source is on a paired computer. **Share** includes the current edits without requiring a save first. Use **Add to draft** in a supported chat to attach the copy without sending it. Desktop uses the system share menu on macOS, a mail draft on supported Linux desktops, or shows the copy in its folder for sharing. Editing is local. It doesn't send the document to a bot or document service.

Each row is labeled **Written**, **Sent**, **Uploaded** or **Exported**. A file the bot writes and later sends appears twice. Each row links to its own source message when available.

Botkins stores the index in the workspace data directory. Successful write and edit tools supply file paths. During a shell command, Botkins watches its working directory and checks recently changed files when the command finishes. Concurrent commands with ambiguous authorship are skipped. In replies, any existing file on the computer resolves in the owner's own chats; in chats started by a team member, a `MEDIA:` reference stays restricted to the bot's own folders or files already shared with that bot. An export without an open chat belongs to its bot when known, otherwise to the primary bot.

Paired clients use the `artifacts-v1` capability (owner-only). `artifacts.list({ botId, chatId?, kind?, folder?, cursor? })` returns up to 50 entries and a cursor. A folder id or folder path lists its direct children without following symlinks outside. `artifacts.read(idOrPath, { offset?, length? })` returns base64 in chunks up to 512 KiB. `artifacts.thumbnail(idOrPath, { size? })` returns a bounded JPEG or PNG, or null when unavailable. `artifacts.resolve({ chatId, paths })` returns an ordered entry or null for up to 20 paths, resolving any existing file on the computer in owner chats. OS open and reveal actions belong to the local desktop.

Existing standalone local paths in chat become clickable after a main-process check. Click opens the file or folder. Executables, application bundles and unfamiliar file types are revealed. Right-click or Command/Ctrl-click opens **Show in folder**, **Preview here** and **Copy path**. A remote workspace resolves paths against its own index. Both clients use the [shared path-detection cases](path-detection.json).

| Kind | Desktop window | Phone (suggested) |
| --- | --- | --- |
| `rich_ui` | The stored page in the app's sandboxed frame (`HtmlFrame`): scripts only, no network, the same rules as an html block. Its answers go to this chat's message box. | A sheet with the same view the phone already shows for custom views (`link.frame`). |
| `table` | A table that scrolls in both directions. Cells are plain text. | A sheet with the table. |
| `web` | The website viewer: a guest page with its own in-memory storage, no access to the app, http and https only, no local-network addresses, no new windows, no downloads, no permissions. A bar shows the address, with back, forward, reload and "Open in browser". | The system's in-app browser (a Safari sheet) on the address. |
| `screen` | On this computer, shows the sharing choices from Settings › This computer › Phones. On another paired computer, **Open computer** opens that host's viewer. | Opens the phone's Desktop viewer when the person chooses to watch. |
| `device` | Full-bleed live iOS Simulator or Android Emulator viewer (`DeviceSimulatorPanel`) with host/device switcher, boot/stop, normalized tap/swipe/keyboard/hardware input, and full-window mode. Has its own bar. | Full-bleed interactive simulator viewer (`PaneDevice`) in the pane sheet with relay-aware frame pacing, touch/swipe input, and hardware buttons. |

On a paired desktop, the person can open the viewer from the Screen panel or the computer card in chat. Showing the tab or offering the card leaves capture off. The viewer uses the selected host's authenticated screen link and plays its live video, with JPEG frames available for older hosts. It starts in view mode. When the host permits control, the person can select **Control** to click, drag, scroll or type. Escape leaves control. Closing the viewer, hiding the window or changing computers stops the session and releases held input. Only a paired owner device can use the viewer.

## The tools a bot gets

Offered in a turn the person is there for (not a routine, a task, a Today panel refresh or a helping teammate).

Bots use chat by default. They add a panel only when keeping something beside the conversation is more useful than showing it in chat, and point to it in the reply. During visible browser automation or interactive desktop work, a bot can offer Screen as a card in chat. Creating the card preserves the selected panel. The person can open the card or hold it to close it.

| Tool | Asks first? | Arguments | Answer |
| --- | --- | --- | --- |
| `side_pane_show` | Never | `kind`: `"rich_ui"` \| `"table"` \| `"screen"` \| `"details"` (required); `title`; `html`, `data` (rich_ui); `columns`, `rows` (table) | `{ id, kind, title, opened, note? }` |
| `side_pane_web` | By the chat's approval setting, like any tool that reaches the network | `url` (required); `title`; `id` to send a web panel the bot opened to another address | `{ id, kind: "web", title, url, opened, note? }` |
| `side_pane_update` | Never | `id` (required); `title`; `html`, `data`; `columns`, `rows` | `{ id, kind, title, updated: true }` |
| `side_pane_close` | Never | `id` to close one panel the bot opened; nothing to ask for the pane to close | `{ closed, left }` |
| `side_pane_list` | Never | none | `{ panels: [{ id, kind, title, url?, pinned?, in_front?, yours }], closed_by_person }` |

Rules the tools keep:

- `opened: false` with a `note`: the panel waits as a tab in front (behind a pinned tab, if any), marked `unseen`. The pane doesn't open by itself.
- A bot changes and closes only the panels it opened. The person closes anything.
- A chat keeps at most 8 panels. The oldest one that isn't pinned makes room. One reply shows at most 8.
- A rich UI is limited like an html block (300,000 characters of page, 200,000 of data). A table has at most 12 columns and 200 rows of text, 500 characters a cell.
- A website's address is checked before anything is kept: http or https, no user name or password in it, not on the local network (a name is looked up first). This computer's own addresses (localhost) are allowed, for a site the bot is building.
- `screen` holds no setting. No tool reads or changes who may see or use the screen.

## Secure form fill (`page_fill`)

In a private owner chat, `request_secure_input` with `operation: "page_fill"` and `use_secure_input` can fill login forms without exposing secrets to the model, tool arguments, chat transcript, or logs:

- **Connected browser extension or built-in Chromium tab:** pass optional `target: { browser, tabId }` (matching `browser_*` tools), or omit `target` when exactly one matching browser tab is open on the requested URL's origin. Inspect visible input `name`, `id`, `autocomplete`, or `type` (including dotted names such as `LoginModel.Email` and nameless or formless login fields) with `browser_snapshot`, or omit `fields` on `use_credential(page_fill)` for fail-closed auto-mapping on standard login and TOTP screens. The secure prompt shows the destination origin, browser label, and tab title so the person can pick a saved credential, a password-manager item, or type a value. Values are resolved on the host, delivered over the sealed Link channel (for extensions) or isolated-world CDP with network-boundary protection (for built-in Chromium), never via `browser_eval` or `browser_type`, and return only `{ applied: true, filled, missing }` (plus `stepHint` on step-1 email screens). Both engines re-check the tab's current origin, restrict fills to top-level or same-origin frames, refuse password values into non-password inputs, support optional `submit: true`, zero values after use, and mark the tab secret-bearing until navigation, reload, close, or SPA clearing of filled secret inputs so `browser_eval`, `browser_cdp`, and typing or selecting into filled secret inputs are refused while snapshots redact all `password`/`secret`/`code` fields.
- **Desktop work pane (`side_pane_web`):** when a desktop chat explicitly opens a page in `side_pane_web` and no connected browser tab is targeted, omitting `target` fills that `<webview>` page directly with the same fail-closed auto-mapping and origin-boundary enforcement.

## Not there

Interactive browser automation runs through a connected Botkins Chromium browser extension or the built-in Chromium browser (`browser_*` tools). The website viewer (`side_pane_web`) is for the person to look at a page; a bot can't read or click in it.
