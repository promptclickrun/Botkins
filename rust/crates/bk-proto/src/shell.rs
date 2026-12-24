//! The desktop app around the host, its *shell*: what it gives the workspace, and what its windows
//! ask.
//!
//! The shell is the Electron app. It has the windows, the icon in the menu bar, the shortcuts, the
//! dialogs, the notifications, the system's key store and the pictures of the screen, and it draws
//! the pages. Everything else is the host's: the shell keeps no data of a person, decides nothing
//! about it, and passes a window's calls on as they are.
//!
//! ## The start
//!
//! The shell starts `botkins-host --root <folder> run --shell` with pipes as its standard input and
//! output. When the input closes, however the shell ended, the host stops. The host prints one line
//! of JSON, [`Started`], and nothing else on its standard output. The shell connects to the socket
//! (it tries again until it answers), says `hello` as `shell` with the secret from the file `boot`,
//! and sends [`ATTACH`].
//!
//! The workspace opens its data only with a shell attached, because the keys to it are wrapped by
//! the system's key store, which is the shell's to ask ([`WRAP`], [`UNWRAP`]). So these can come
//! before `ATTACH` is answered. A workspace that is started again after a crash finds the shell
//! again in the same way: the connection closes, the shell connects anew and attaches anew. Its
//! windows keep what they show meanwhile.
//!
//! ## What a window shows
//!
//! The page takes the whole state (`changed`) and small steps of what lives (`changed-hot`), as
//! desktop/desktop/window-push.mjs has them. Between the workspace and the shell only what changed
//! goes over: [`STATE`] is a patch on the state the shell holds, and the shell gives the page the
//! whole. Nothing is sent while no window is visible.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The line the host prints when the shell may connect.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Started {
    /// The workspace's socket.
    pub socket: String,
    /// The file with the secret of this start. Only its owner can read it.
    pub boot: String,
    pub pid: u32,
    pub version: String,
}

// ── the shell asks the workspace ────────────────────────────────────────────────────────────────

/// The first request: [`Attach`]. It is answered with [`Facts`] when the workspace is open.
pub const ATTACH: &str = "window.attach";

/// What the shell is.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Attach {
    pub version: String,
    pub electron: String,
    pub chrome: String,
    /// An installed copy, not one that is being developed.
    pub packaged: bool,
    /// This copy can replace itself by a newer release ([`UPDATE`]).
    pub updates: bool,
    /// Where the app's own program is, and whether that is among the computer's applications, when
    /// that is known. They tell why a copy can't be replaced.
    pub program: String,
    pub in_applications: Option<bool>,
    /// The system's key store guards the keys. Else they are in files, as on a computer without one.
    pub guarded: bool,
    /// Keys that it opened were wrapped for an earlier version of the app: what holds them is saved
    /// again.
    pub adopted: bool,
    /// The person's Documents folder.
    pub documents: String,
    /// Notifications can be shown.
    pub notifies: bool,
    /// Whether the computer runs on its battery, when that is known.
    pub on_battery: Option<bool>,
    /// What the pictures of the screen can do (`bk_screen::shell`), or nothing without them.
    pub screen: Option<ScreenFeatures>,
    pub window: Seen,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenFeatures {
    pub video: bool,
    pub pointer: bool,
    pub super_key: bool,
    pub permissions: bool,
}

/// An event: how the windows stand now. Sent whenever it changes.
pub const SEEN: &str = "window.seen";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Seen {
    /// There is a main window, if only a hidden one: it can be told something.
    pub open: bool,
    /// Any of the app's own windows is visible.
    pub visible: bool,
    /// The main window is visible and in front.
    pub focused: bool,
    /// Only a dock at rest is visible (desktop/dock-window.mjs): it is there all day, so it hears of changes slowly.
    pub resting: bool,
    /// A page holds a live voice, which can be the dock's with no main window.
    pub voice: bool,
}

/// A call of a page: [`WindowCall`]. Its answer is the call's; its refusal's words are for the page.
/// Bytes in the arguments (a `Uint8Array`) are base64 text here. Bytes in an answer too: in
/// `speak`'s `parts[].audio`, `previewLocalVoiceModel`'s and `previewLiveVoice`'s `audio`, which
/// the page takes as a `Uint8Array`.
pub const CALL: &str = "window.call";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WindowCall {
    /// "main", "quick" (Quick Chat) or "dictation". The shell has checked that the page is its own.
    pub from: String,
    pub name: String,
    #[serde(default)]
    pub args: Vec<Value>,
}

/// Sends the state again, as a new whole ([`STATE`]), whether something changed or not: a page
/// begins. Answered with `{ "seq": … }` once it was sent.
pub const WHOLE: &str = "window.whole";

/// `{ "id": … }`: the page of a custom view (`botkins-app://frame-<id>/`), of whichever computer it
/// is on. Answered with [`Page`], or refused when there is none.
pub const FRAME: &str = "window.frame";
/// `{ "id": … }`: the page of an MCP App's view (`botkins-app://mcpview-<id>/`): [`Page`].
pub const VIEW: &str = "window.view";
/// `{ "id": …, "url": … }`: whether that view may reach this address. Answered with a boolean.
pub const REACHES: &str = "window.reaches";

/// A page that a bot or a server wrote, guarded, with the rules it is shown under.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Page {
    pub html: String,
    pub csp: String,
}

/// `{ "id": …, "path"?: … }`: what a file of a chat is, for a window that plays, copies or shares
/// it: `{ "name", "mime", "size", "version", "path"? }`. `path` is there when the file is on this
/// computer. With a `path` in the request it is asked about a file of this computer by its name.
pub const FILE: &str = "window.file";
/// `{ "id": …, "path"?: …, "version": …, "offset": …, "length": … }`: a piece of that file, as the
/// bytes of the answer. Refused when the file changed since (`version`), or the computer it is on.
pub const FILE_PART: &str = "window.filePart";

/// `{ "id": … }`: a bot's HTML app for a window of its own: `{ "id", "chatId", "title",
/// "sendsAnswers", "html", "csp", "data" }`.
pub const APP: &str = "window.app";

/// An event, `{ "id": text, "did": "click" | "action" | "close", "action"?: index }`: what the person
/// did with a notification.
pub const NOTIFIED: &str = "shell.notified";
/// An event, `{ "name": "crash" | "hang" | "perf.launch", "fields": … }`: something that only the app
/// can see, for the diagnostics (docs/telemetry.md), when the person lets them be sent.
pub const MEASURED: &str = "shell.measured";
/// An event: the computer woke.
pub const RESUMED: &str = "shell.resumed";
/// An event, `{ "on": … }`: the computer runs on its battery, or no more.
pub const BATTERY: &str = "shell.battery";

/// Asks the host to save and stop, because the app ends. Answered when everything is saved; the
/// host's processes end after it.
pub const QUIT: &str = "shell.quit";

// ── the workspace asks the shell ────────────────────────────────────────────────────────────────

/// `{ "text": … }` → `{ "data": … }`: a key, wrapped by the system's key store.
pub const WRAP: &str = "shell.wrap";
/// `{ "data": … }` → `{ "text": … | null, "earlier"?: true }`: null when it can't be opened, never an
/// error for that. `earlier`: only the app's earlier entry in the key store opens it.
pub const UNWRAP: &str = "shell.unwrap";

/// The state changed: [`Patch`]. Answered when the shell has taken it (`true`), so that no more than
/// one is on its way. Refused with the code [`BASE_GONE`] when the shell doesn't hold what it builds
/// on; the whole state follows then.
pub const STATE: &str = "shell.state";
pub const BASE_GONE: &str = "BASE";

/// A change of the state a window shows.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Patch {
    /// The number of the state this makes. It is the state's own field `seq`.
    pub seq: u64,
    /// The state it builds on. 0: none, `set` and `lists` are the whole state.
    pub base: u64,
    /// Fields of the state with their new values.
    pub set: Map<String, Value>,
    /// Fields that are gone.
    pub gone: Vec<String>,
    /// Lists of things with an `id`, of which only some changed: `chats`, `runs` and the like.
    pub lists: Map<String, Value>,
}

/// What a list in [`Patch::lists`] is: `{ "order": [ids], "items": [the changed ones] }`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ListPatch {
    /// All ids in their order. What isn't on it is gone. Absent on the wire for unchanged order.
    /// An open chat with the same base can replace messages with edits [{ at, message }] using
    /// absolute indices in loaded.from..loaded.total. A reset always supplies the full tail.
    pub order: Vec<Value>,
    pub items: Vec<Value>,
}

/// An event: the live parts moved. The message is the page's own (`changed-hot`), `base` and all.
/// It comes only behind the [`STATE`] it builds on.
pub const HOT: &str = "shell.hot";

/// An event, whenever it changes: what the shell needs to know for its own part ([`Facts`]).
pub const FACTS: &str = "shell.facts";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Facts {
    pub version: String,
    /// `settings.appearance`: the paper of a window that opens, light or dark.
    pub appearance: Value,
    /// `settings.background`: whether the app stays on with its window closed, and starts with the
    /// computer.
    pub background: Value,
    pub quick_chat: Value,
    pub hold_dictate: Value,
    /// `settings.dock`: the dock over other apps (desktop/dock-window.mjs).
    pub dock: Value,
    /// There is work to do with the window closed: a turn, a routine, a schedule.
    pub busy: bool,
    /// The computer the windows show, and what else decides where a page's file is ("selection" of
    /// desktop/desktop/remotehosts.mjs). A call that was meant for another one is refused.
    pub selection: Value,
}

/// An event, `{ "channel": …, "value": … }`: told to the main window's page as it is ("prefill",
/// "provider-usage", "live-voice", "hold-dictate-status" …).
pub const TELL: &str = "shell.tell";
/// An event, `{ "chat"?: …, "request"?: …, "settings"?: tab, "item"?: { "kind", "id"? } }`: the main
/// window comes to the front and shows this. An item is something without a chat: a flow that waits
/// ("workflow"), a goal's letter ("goal"), the to-dos ("todos").
pub const SHOW: &str = "shell.show";
/// `{ "op": "stage", "version": … }`: gets that signed release and has it ready to install. `{ "op":
/// "restart" }`: installs it and starts the app again, once the host has stopped. What goes wrong is
/// refused in the updater's own words and code: they aren't for a person.
pub const UPDATE: &str = "shell.update";
/// An event: the system's dictation starts in the field that has the focus.
pub const DICTATE: &str = "shell.dictate";
/// An event, `{ "on": … }`: the main window may talk peer to peer, for a live voice.
pub const PEER_TO_PEER: &str = "shell.peerToPeer";
/// An event, `{ "theme": "light" | "dark" | "system" }`.
pub const THEME: &str = "shell.theme";
/// `{ "setting": … }`: what starts with the computer, and the icon in the menu bar.
pub const BACKGROUND: &str = "shell.background";
/// An event, `{ "id": text, "title", "body", "silent"?, "actions"?: [text] }`: a notification.
pub const NOTIFY: &str = "shell.notify";
/// An event, `{ "title", "text" }`: an error the person has to see.
pub const ERROR: &str = "shell.error";
/// An event, `{ "id"?, "html"?: true, "data"?: …, "closed"?: [ids] }`: a bot changed its app, or it
/// is gone, for the window it is open in.
pub const APP_CHANGED: &str = "shell.app";

/// `{ "url": … }`, `{ "path": … }` or `{ "reveal": … }`: opens it outside the app.
pub const OPEN: &str = "shell.open";
/// `{ "text": … }`.
pub const COPY: &str = "shell.copy";
/// → `{ "paths": […] }`: the files that were copied in a file manager.
pub const COPIED_FILES: &str = "shell.copiedFiles";
/// `{ "options": … }` → `{ "path": … | null }`, as Electron's dialogs take and answer them.
pub const CHOOSE_SAVE: &str = "shell.chooseSave";
/// `{ "options": … }` → `{ "paths": […] | null }`.
pub const CHOOSE_OPEN: &str = "shell.chooseOpen";
/// `{ "options": … }` → `{ "button": index }`.
pub const ASK: &str = "shell.ask";
/// `{ "plan": …, "values": … }`: types saved values into the page that the open chat shows.
/// Stopped when the request is. The values are never written down.
pub const FILL_PAGE: &str = "shell.fillPage";
/// `{ "html": … }` → the document as a PDF, as the answer's bytes.
pub const PDF: &str = "shell.pdf";
/// `{ "html": …, "width": …, "scale"?: 1 | 2 }` → a PNG of the whole page, as the answer's bytes.
pub const PICTURE: &str = "shell.picture";
/// `{ "path": …, "size": … }` → `{ "data": base64, "mime": … }` or null.
pub const THUMBNAIL: &str = "shell.thumbnail";
/// `{ "op": …, … }`: the screen, as `bk_screen::shell` has the messages and their answers.
pub const SCREEN: &str = "shell.screen";
/// → `{ "bytes": … }`: the size of the windows' own cache; with `{ "clear": true }` it is emptied.
pub const CACHE: &str = "shell.cache";
