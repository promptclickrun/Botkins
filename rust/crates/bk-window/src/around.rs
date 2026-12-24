//! What the window asks of the rest of the host: the Link's own records (team, invites, sections,
//! typing), the person's profile, and the pages of the cards. Each is small, so that the window's
//! state can be tried against fakes, and `bk-host` fills them from the real crates.
//!
//! It follows what `appSnapshot` in `desktop/desktop/main.mjs` asks of `link`, `profile` and
//! `runtime`, and what `protocol.handle` asks of `workspace.frames`, `workspace.mcpApps` and the
//! artifact reader.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Map, Result, Value};
use bk_core::{BoxFuture, Marks, Workspace};
use bk_proto::shell::Page;
use bk_state::{Chat, State};

/// A person's own sections of the Chats page, as the Link keeps them.
#[derive(Clone, Debug, Default)]
pub struct Sections {
    /// `[{ id, name, filters? }]` in their order.
    pub list: Value,
    /// The section each chat is in, by chat id.
    pub of: Map,
    /// The sections whose rules match each chat, by chat id.
    pub matched: Value,
}

/// The Link, the profile and the runtime, as the window sees them.
pub trait Around: Send + Sync {
    /// Goes up whenever something the Link keeps changed that a chat or a space shows (invites, sections, the team,
    /// the spaces). It is cheap to ask: what depends on it is made again only when it moved.
    fn revision(&self) -> u64;
    /// The people invited to each chat (`{ chatId: [...] }`).
    fn invites(&self) -> HashMap<String, Vec<Value>>;
    /// Who is typing where, or nothing when the Link has no such part.
    fn typing(&self) -> Option<Value>;
    /// The team (`link.team()`), or nothing without a Link.
    fn team(&self) -> Option<Value>;
    /// Goes up whenever a phone is added, renamed or removed.
    fn phones_revision(&self) -> i64;
    /// How this computer is called.
    fn local_name(&self) -> String;
    /// The id this computer's Link goes by.
    fn server_id(&self) -> Option<String>;
    /// The profile's status (`profile.status({ existing })`), when there is a profile.
    fn profile(&self, existing: bool) -> Option<Value>;
    /// `link.spacesFor("owner", { admin })`, or nothing without a Link.
    fn spaces(&self, admin: Option<bool>) -> Option<Value>;
    /// Whether the Link has Admin mode at all (`link.ownerParts`).
    fn has_admin_mode(&self) -> bool;
    /// What the owner is part of: `link.ownerParts` on the lists `{ chats, runs, bots, panels, board, live, proactive? }`.
    fn cut(&self, parts: &Value) -> Result<Value>;
    /// The owner's chat sections, or nothing when the Link has none: with which of them take each of `chats` by their
    /// rules. The state is held by who asks.
    fn sections(&self, state: &State, chats: &[Value]) -> Option<Sections>;
    /// What waits for the person in a chat (`inboxActions`), or nothing when nothing does.
    fn inbox_actions(&self, state: &State, chat: &Chat) -> Option<Vec<Value>>;
    /// Whether a request for a permission is for an outside agent's turn (`externalPermission`).
    fn external(&self, ws: &Workspace, request: &Value) -> bool;
    /// This computer's own name for its phones and paired computers (`link.renameHost`). Refused while the link is locked.
    fn rename_host(&self, name: &str) -> Result<String>;
    /// Starts pairing a device with this computer: `{ url, …, qr }`.
    fn start_pairing(&self) -> BoxFuture<Result<Value>>;
    /// Ends that pairing.
    fn cancel_pairing(&self);
    /// The picture of an address as a code a device scans (`qrPath`).
    fn qr(&self, url: &str) -> Value;
    /// The devices paired with this computer.
    fn devices(&self) -> Value;
    /// The view of a bot's browser on this computer (`link.screen.tab`).
    fn screen_tab(&self, action: &Value, argument: &Value) -> BoxFuture<Result<Value>>;
    /// Looks at what changed, before the chats are made again: the chats where something that waits
    /// for the person can have come or gone with a turn. `first` is for everything there is.
    fn moved(&self, _ws: &Workspace, _state: &State, _marks: &Marks, _first: bool) -> HashSet<String> {
        HashSet::new()
    }
}

/// The pages of this computer, as the window serves them to its frames.
pub trait Pages: Send + Sync {
    /// The page of a custom view of this computer, guarded.
    fn frame(&self, ws: &Workspace, id: &str) -> Result<String>;
    /// The same for the page that another computer sent (`link.frame.page`).
    fn guarded_frame(&self, html: &str, data: &Value) -> String;
    /// The page of an MCP App's view, with the rules it is shown under.
    fn view(&self, ws: &Workspace, id: &str) -> Result<Page>;
    /// Whether that view may reach this address.
    fn reaches(&self, ws: &Workspace, id: &str, url: &str) -> bool;
    /// What a file of a chat is: `{ name, mime, size, version, path? }`.
    fn file(&self, ws: &Workspace, id: &str, path: Option<&str>) -> Result<Value>;
    /// A piece of that file.
    fn file_part(&self, ws: &Workspace, id: &str, path: Option<&str>, version: &Value, offset: u64, length: u64) -> Result<Vec<u8>>;
    /// A bot's HTML app for a window of its own.
    fn app(&self, ws: &Workspace, id: &str) -> Result<Value>;
}

/// An [`Around`] for a computer without a Link or a profile: nothing is added to the state.
#[derive(Default)]
pub struct Bare;

impl Around for Bare {
    fn revision(&self) -> u64 {
        0
    }
    fn invites(&self) -> HashMap<String, Vec<Value>> {
        HashMap::new()
    }
    fn typing(&self) -> Option<Value> {
        None
    }
    fn team(&self) -> Option<Value> {
        None
    }
    fn phones_revision(&self) -> i64 {
        0
    }
    fn local_name(&self) -> String {
        "This computer".to_owned()
    }
    fn server_id(&self) -> Option<String> {
        None
    }
    fn profile(&self, _existing: bool) -> Option<Value> {
        None
    }
    fn spaces(&self, _admin: Option<bool>) -> Option<Value> {
        None
    }
    fn has_admin_mode(&self) -> bool {
        false
    }
    fn cut(&self, parts: &Value) -> Result<Value> {
        Ok(parts.clone())
    }
    fn sections(&self, _state: &State, _chats: &[Value]) -> Option<Sections> {
        None
    }
    fn inbox_actions(&self, _state: &State, _chat: &Chat) -> Option<Vec<Value>> {
        None
    }
    fn external(&self, _ws: &Workspace, _request: &Value) -> bool {
        false
    }
    fn rename_host(&self, _name: &str) -> Result<String> {
        Err(bk_base::Error::new("This computer's name can't be changed right now."))
    }
    fn start_pairing(&self) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(bk_base::Error::new("Phone access isn't available on this computer.")) })
    }
    fn cancel_pairing(&self) {}
    fn qr(&self, _url: &str) -> Value {
        Value::Null
    }
    fn devices(&self) -> Value {
        Value::Array(Vec::new())
    }
    fn screen_tab(&self, _action: &Value, _argument: &Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(bk_base::Error::new("Screen sharing isn't available on this computer.")) })
    }
}

/// What the lead gives [`crate::install`].
#[derive(Clone)]
pub struct Parts {
    /// The Link, the profile and the runtime.
    pub around: Arc<dyn Around>,
    /// The pages of the cards.
    pub pages: Arc<dyn Pages>,
    /// Makes a chat and a run as the apps have them.
    pub engine: Arc<bk_engine::TurnEngine>,
    /// The other computers (`fleet::open`).
    pub fleet: Arc<bk_fleet::RemoteHosts>,
    /// Told by the other computers whenever what a window shows of them changed (the one given to `fleet::open`).
    pub signal: Arc<crate::fleet::Signal>,
}
