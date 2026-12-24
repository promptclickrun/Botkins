//! The cards of a turn: a tool with a view gets one, and the window or the phone shows it from what was kept.
//!
//! Follows `card`, `find`, `findCard`, `payload`, `cardOrigin`, `page`, `reaches`, `view`, `origin` and
//! `removeChats` of `desktop/desktop/mcp-apps.mjs`. A card knows the one server it came from and the chat it
//! was made in. Every use of it checks again, at that moment, whether the chat's bot, the person asking and
//! everyone who reads the chat may still use that server.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, refuse};
use bk_core::{Turn, Workspace, people::Sender};
use bk_credentials::recipients::RecipientGrants;
use bk_mcp::{
    hooks::Asked,
    hub::{Hub, Server},
    names::{Fault, clip, server_key},
    upstream::{Alive, Upstream},
};
use bk_state::{Chat, State};
use bk_tools::background::is_composio_server;
use parking_lot::Mutex;

use crate::{
    csp::{view_csp, within},
    store::Kept,
};

/// The largest page of a view, in characters.
pub const MAX_VIEW_HTML: usize = 2_000_000;
/// The largest payload of a card: the tool, its input and its whole result.
pub const MAX_PAYLOAD: usize = 1_000_000;
/// The most views a reply of a bot shows.
pub const MAX_CARDS: usize = 6;
/// The MIME type of a view.
pub const VIEW_MIME: &str = bk_mcp::client::wire::VIEW_MIME;

/// What the host decides that no crate here can: whether an app scope of Composio is narrowed for a turn.
pub trait Scopes: Send + Sync {
    /// Whether any Composio toolkit is off or read-only for this chat (a bot's, a routine's, a Space's, or background sync's).
    /// A read of a resource that can't be attributed to its toolkit is refused while that holds.
    fn composio_narrowed(&self, _asked: &Asked) -> bool {
        false
    }
}

/// What a host that has no narrowing says.
pub struct NoNarrowing;

impl Scopes for NoNarrowing {}

/// How the views are put in.
pub struct Options {
    /// The standing permissions to write to someone, when the host has them.
    pub recipients: Option<Arc<std::sync::Mutex<RecipientGrants>>>,
    pub scopes: Arc<dyn Scopes>,
    /// The time a ticket of a pending approval is measured by.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Default for Options {
    fn default() -> Self {
        Self { recipients: None, scopes: Arc::new(NoNarrowing), now: Arc::new(bk_base::now_ms) }
    }
}

/// The views of the host.
pub struct Views {
    pub(crate) ws: Arc<Workspace>,
    pub(crate) hub: Arc<Hub>,
    pub(crate) kept: Kept,
    pub(crate) recipients: Option<Arc<std::sync::Mutex<RecipientGrants>>>,
    pub(crate) scopes: Arc<dyn Scopes>,
    pub(crate) now: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// A run's id → how many views its calls began to read, shown and quiet, so calls side by side can't pass a limit together.
    started: Mutex<indexmap::IndexMap<String, [Option<usize>; 2]>>,
    /// An approval's ticket → what it was given for.
    pub(crate) tickets: Mutex<indexmap::IndexMap<String, crate::calls::Ticket>>,
}

/// A card, and where it is.
#[derive(Clone, Debug)]
pub struct Found {
    pub chat: Chat,
    pub run_id: String,
    pub card: Value,
}

impl Found {
    pub(crate) fn id(&self) -> &str {
        self.card.text("id").unwrap_or("")
    }

    pub(crate) fn server_name(&self) -> String {
        js::string(self.card.at("server"))
    }
}

/// The server a card came from, if it is still one the caller may use, and what the card kept.
pub struct Origin {
    /// The stored server, when there still is one.
    pub server: Option<Value>,
    pub payload: Value,
}

/// A view's page and the policy it runs under.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page {
    pub html: String,
    pub csp: String,
}

/// What a card is made from.
pub struct NewCard<'a> {
    pub chat_id: &'a str,
    pub run_id: &'a str,
    /// The turn the call was made in.
    pub turn: &'a Arc<Turn>,
    pub server: &'a Server,
    pub upstream: &'a Arc<Upstream>,
    pub tool: &'a Value,
    pub uri: &'a str,
    pub args: &'a Value,
    pub result: &'a Value,
    /// What the model said of showing the view, when it said something.
    pub show: Option<bool>,
    pub alive: &'a Alive,
}

fn plain(error: Fault) -> Error {
    Error::new(error.to_string())
}

/// `Buffer.from(text, "base64").toString("utf8")`: the standard and the URL alphabet, anything else skipped.
fn decode_base64(text: &str) -> String {
    let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
    let (mut bits, mut held) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        held += 6;
        if held >= 8 {
            held -= 8;
            bytes.push((bits >> held) as u8);
            bits &= (1 << held) - 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The text of a value as `str()` of the JavaScript takes it: text, else nothing.
fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

impl Views {
    /// The views of a workspace and the hub of its servers.
    pub fn new(ws: Arc<Workspace>, hub: Arc<Hub>, options: Options) -> Arc<Self> {
        let kept = Kept::new(ws.dir());
        Arc::new(Self {
            ws,
            hub,
            kept,
            recipients: options.recipients,
            scopes: options.scopes,
            now: options.now,
            started: Mutex::new(indexmap::IndexMap::new()),
            tickets: Mutex::new(indexmap::IndexMap::new()),
        })
    }

    /// What is kept on disk for the cards.
    pub fn kept(&self) -> &Kept {
        &self.kept
    }

    pub(crate) fn sender(caller: &str) -> Sender {
        let mut author = bk_base::Map::new();
        if caller != bk_core::OWNER {
            author.put("memberId", caller);
        }
        Sender { author: Some(author), ..Sender::default() }
    }

    /// The turn a use of a card is judged as: the caller's, in the card's chat, with no task of its own.
    pub(crate) fn turn_of(&self, chat: &Chat, run_id: &str, caller: &str) -> Arc<Turn> {
        Turn::new(
            &self.ws,
            bk_core::Begin {
                chat_id: chat.id.clone(),
                run_id: run_id.to_owned(),
                bot_id: chat.bot_id.clone(),
                sender: Self::sender(caller),
                ..Default::default()
            },
        )
    }

    /// Whether a stored server is one this person's turns may use; a chat with no one account sees only the shared ones.
    pub(crate) fn usable_by(&self, id: &str, person: Option<&str>) -> bool {
        match person {
            Some(person) => self.hub.integrations.usable_by(id, person),
            None => self.hub.integrations.servers().iter().any(|server| server.text("id") == Some(id) && !server.truthy("person")),
        }
    }

    /// Reads the view of a tool through the connection that made the call and puts its card on the turn.
    ///
    /// The page, the tool's input and its whole result are kept on this computer; the turn's run gets only the
    /// card's identity. A reply shows at most [`MAX_CARDS`] views, and as many again as one quiet line each: a few lookups never leave
    /// no room for the view the bot means to show.
    pub async fn card(&self, new: NewCard<'_>) -> Result<()> {
        let NewCard { chat_id, run_id, turn, server, upstream, tool, uri, args, result, show, alive } = new;
        let quiet = bk_mcp::show_view::quiet(tool, show);
        {
            let state = self.ws.read();
            let already = || state.run(run_id).map_or(0, |run| run.extra.list("mcpApps").iter().filter(|card| card.truthy("quiet") == quiet).count());
            let mut started = self.started.lock();
            let counts = started.entry(run_id.to_owned()).or_default();
            let count = counts[usize::from(quiet)].unwrap_or_else(already) + 1;
            counts[usize::from(quiet)] = Some(count);
            while started.len() > 256 {
                started.shift_remove_index(0);
            }
            if count > MAX_CARDS {
                return Ok(());
            }
        }
        alive().map_err(plain)?;
        let read = upstream.read(uri, alive).await.map_err(plain)?;
        alive().map_err(plain)?;
        let contents = read.list("contents");
        let item = contents.iter().find(|entry| entry.text("uri") == Some(uri)).or_else(|| contents.first()).unwrap_or(&Value::Null);
        let mime: String = text_of(item.at("mimeType")).to_lowercase().chars().filter(|c| !js::is_space(*c)).collect();
        if item.is_null() || mime != VIEW_MIME {
            refuse!("That isn't an MCP App view.");
        }
        let html = match (item.at("text"), item.at("blob")) {
            (Value::String(text), _) => text.clone(),
            (_, Value::String(blob)) => decode_base64(blob),
            _ => String::new(),
        };
        if js::trim(&html).is_empty() || js::len(&html) > MAX_VIEW_HTML {
            refuse!("The view is empty or too big.");
        }
        let ui = item.at("_meta").at("ui");
        let servers = self.hub.integrations.servers();
        let raw = servers.iter().find(|stored| stored.text("id") == Some(server.id.as_str())).unwrap_or(&server.row);
        let toolkit =
            if is_composio_server(raw, &servers) { bk_tools::scope::composio_toolkit_from_slug(Some(text_of(tool.at("name"))), None) } else { String::new() };
        let (person, audience) = {
            let state = self.ws.read();
            let Some(chat) = state.chat(chat_id) else { refuse!("That view can't be found.") };
            let person = if server.row.truthy("person") {
                self.ws.people(&state).personal_account(chat, &turn.sender, state.run(run_id)).map_or(Value::Null, Value::from)
            } else {
                Value::Null
            };
            (person, json!(self.ws.people(&state).audience(chat)))
        };
        let mut about = bk_base::Map::new();
        about.put("name", tool.at("name").clone());
        if tool.truthy("title") {
            about.put("title", tool.at("title").clone());
        }
        if tool.truthy("description") {
            about.put("description", clip(text_of(tool.at("description")), 2000));
        }
        about.put("inputSchema", if tool.at("inputSchema").is_null() { json!({"type": "object"}) } else { tool.at("inputSchema").clone() });
        if tool.truthy("_meta") {
            about.put("_meta", tool.at("_meta").clone());
        }
        let mut outcome = bk_base::Map::new();
        outcome.put("content", if result.at("content").is_array() { result.at("content").clone() } else { json!([]) });
        if result.truthy("structuredContent") {
            outcome.put("structuredContent", result.at("structuredContent").clone());
        }
        if result.truthy("_meta") {
            outcome.put("_meta", result.at("_meta").clone());
        }
        if result.truthy("isError") {
            outcome.put("isError", true);
        }
        let mut payload = bk_base::Map::new();
        payload.put("server", server.id.clone());
        payload.put("key", server_key(&server.row));
        payload.put("accountScope", json!({"person": person, "audience": audience}));
        payload.put("uri", uri);
        if !toolkit.is_empty() {
            payload.put("toolkit", toolkit);
        }
        payload.put("tool", Value::Object(about));
        payload.put("input", if args.is_null() { json!({}) } else { args.clone() });
        payload.put("result", Value::Object(outcome));
        payload.put("csp", view_csp(ui.at("csp")).to_value());
        if let Some(border) = ui.flag("prefersBorder") {
            payload.put("prefersBorder", border);
        }
        let text = js::stringify(&Value::Object(payload));
        if js::len(&text) > MAX_PAYLOAD {
            refuse!("The result is too big for a view.");
        }
        alive().map_err(plain)?;
        let id = bk_base::uuid();
        self.kept.write(&id, &html, &text)?;
        let named = text_of(tool.at("title"));
        let title = clip(if named.is_empty() { text_of(tool.at("name")) } else { named }, 80);
        let mut shown =
            json!({"id": id, "server": server.name, "tool": tool.at("name"), "title": title, "summary": "Interactive result", "at": bk_base::now_ms()});
        if quiet {
            shown.put("quiet", true);
        }
        let kept = {
            let mut state = self.ws.write();
            let current = self.ws.active.is(turn) && turn.is_live() && turn.chat_id == chat_id && turn.run_id == run_id;
            match state.run_mut(run_id) {
                Some(run) if current && run.chat_id == chat_id => {
                    run.extra.list_mut("mcpApps").push(shown);
                    true
                }
                _ => false,
            }
        };
        if !kept {
            self.kept.remove(&id);
            refuse!("That view can't be found.");
        }
        Ok(())
    }

    /// Whether the turn's run shows views at all: not a proactive check, and not one that asked for none.
    pub fn wants_views(&self, run_id: &str) -> bool {
        self.ws.read().run(run_id).is_some_and(|run| !run.extra.truthy("proactive") && !run.extra.truthy("noViews"))
    }

    /// A card and its chat, for a call from its view.
    pub fn find(&self, chat_id: Option<&str>, card_id: Option<&str>) -> Result<Found> {
        let state = self.ws.read();
        let chat = chat_id.and_then(|id| state.chat(id));
        let (Some(chat), Some(card_id)) = (chat, card_id) else { refuse!("That view can't be found.") };
        match Self::locate(&state, card_id) {
            Some(found) if found.chat.id == chat.id => Ok(found),
            _ => refuse!("That view can't be found."),
        }
    }

    fn locate(state: &State, card_id: &str) -> Option<Found> {
        for run in state.runs().iter().rev() {
            let Some(card) = run.extra.list("mcpApps").iter().find(|item| item.text("id") == Some(card_id)) else { continue };
            if let Some(chat) = state.chat(&run.chat_id) {
                return Some(Found { chat: chat.clone(), run_id: run.id.clone(), card: card.clone() });
            }
        }
        None
    }

    /// The card with this id, wherever it is.
    pub fn find_card(&self, card_id: &str) -> Option<Found> {
        Self::locate(&self.ws.read(), card_id)
    }

    /// What a card kept of the call.
    pub fn payload(&self, card_id: &str) -> Result<Value> {
        self.kept.payload(card_id)
    }

    /// The server a card came from and what it kept, when the caller and everyone who reads the chat may still use it.
    ///
    /// With `using`, the server must also be switched on, on for the bot, in a chat that may use servers at all, and
    /// as it was when the view was made.
    pub fn card_origin(&self, found: &Found, caller: &str, using: bool) -> Result<Origin> {
        let (chat, card) = (&found.chat, &found.card);
        let payload = self.payload(found.id())?;
        let caller = if js::trim(caller).is_empty() { bk_core::OWNER } else { js::trim(caller) };
        let stored = self.hub.integrations.servers().into_iter().find(|item| item.text("id") == payload.text("server"));
        let (bot, off, may_use, account, audience) = {
            let state = self.ws.read();
            let people = self.ws.people(&state);
            let bot = state.bot(&chat.bot_id).map(|bot| bot.extra.get("mcpOff").cloned());
            let off = |id: &str| {
                bot.as_ref().and_then(Option::as_ref).is_some_and(|list| list.as_array().is_some_and(|list| list.iter().any(|item| item.as_str() == Some(id))))
            };
            let off = stored.as_ref().and_then(|server| server.text("id")).is_some_and(off);
            (bot.is_some(), off, people.access(chat, &Sender::default()).mcp, people.personal_account(chat, &Self::sender(caller), None), people.audience(chat))
        };
        let scope = payload.at("accountScope");
        let scoped = scope.truthy_value();
        let no_person = scope.has("person") && scope.at("person").is_null();
        let audience_safe = !scoped
            || no_person
            || scope.at("audience").as_array().is_some_and(|known| audience.iter().all(|id| known.iter().any(|item| item.as_str() == Some(id))));
        let person_safe = !scoped || no_person || scope.text("person").is_some_and(|person| Some(person) == account.as_deref());
        let unscoped_shared = !scoped && audience.len() > 1;
        let refused = !bot
            || (using && (!stored.as_ref().is_some_and(|server| server.yes("enabled")) || off || !may_use))
            || (!scoped && stored.is_none())
            || unscoped_shared
            || stored.as_ref().is_some_and(|server| !self.usable_by(server.text("id").unwrap_or(""), account.as_deref()))
            || !person_safe
            || !audience_safe;
        if refused {
            return Err(Error::new(format!("This chat's bot can't use {} any more.", js::string(card.at("server")))));
        }
        // The server was changed since (another address or program): live calls don't follow it there.
        if using
            && let Some(key) = payload.filled("key")
            && stored.as_ref().map(server_key).as_deref() != Some(key)
        {
            return Err(Error::new(format!("{} has changed since this view was made.", js::string(card.at("server")))));
        }
        Ok(Origin { server: stored, payload })
    }

    /// The page of a card's view as the window serves it, with its policy.
    pub fn page(&self, card_id: &str) -> Result<Page> {
        let Some(found) = self.find_card(card_id) else {
            self.payload(card_id)?;
            refuse!("That view can't be found.");
        };
        let origin = self.card_origin(&found, bk_core::OWNER, false)?;
        Ok(Page { html: self.kept.html(card_id)?, csp: js::string(origin.payload.at("csp").at("header")) })
    }

    /// Whether a card's view may load or reach an address: one of the https or wss origins its server declared.
    pub fn reaches(&self, card_id: &str, address: &str) -> bool {
        let Some(found) = self.find_card(card_id) else { return false };
        let Ok(origin) = self.card_origin(&found, bk_core::OWNER, false) else { return false };
        let csp = origin.payload.at("csp");
        within(csp.list("resourceDomains").iter().chain(csp.list("connectDomains")).filter_map(Value::as_str), address)
    }

    /// What a window or a phone needs to show a card's view: the tool, its input and its result as they were, the
    /// policy, and (`html`) the page itself for a host that has no address to load it from.
    pub fn view(&self, chat_id: Option<&str>, card_id: Option<&str>, html: bool, caller: &str) -> Result<Value> {
        let found = self.find(chat_id, card_id)?;
        let origin = self.card_origin(&found, caller, false)?;
        let payload = origin.payload;
        let mut out = bk_base::Map::new();
        out.put("id", found.card.at("id").clone());
        out.put("server", found.card.at("server").clone());
        out.put("tool", payload.at("tool").clone());
        out.put("input", payload.at("input").clone());
        out.put("result", payload.at("result").clone());
        out.put("csp", json!({"resourceDomains": payload.at("csp").at("resourceDomains"), "connectDomains": payload.at("csp").at("connectDomains")}));
        if payload.has("prefersBorder") {
            out.put("prefersBorder", payload.at("prefersBorder").clone());
        }
        if html {
            out.put("html", self.kept.html(found.id())?);
        }
        Ok(Value::Object(out))
    }

    /// The server a card came from and its connection, if the current caller and live audience may still use it.
    pub(crate) fn origin(&self, found: &Found, caller: &str) -> Result<(Server, Value, Arc<Upstream>)> {
        let origin = self.card_origin(found, caller, true)?;
        let Some(row) = origin.server else { refuse!("This chat's bot can't use {} any more.", found.server_name()) };
        let server = Server::stored(&row);
        let upstream = self.hub.upstream(&server).map_err(plain)?;
        Ok((server, origin.payload, upstream))
    }

    /// Chats are gone: their views go with them.
    pub fn remove_chats(&self, state: &State, chats: &[String]) {
        for run in state.runs().iter().filter(|run| chats.contains(&run.chat_id)) {
            for card in run.extra.list("mcpApps") {
                if let Some(id) = card.text("id") {
                    self.kept.remove(id);
                }
            }
        }
    }
}

/// Whether a value counts as true in a condition (`!scope` of the JavaScript).
trait Truthy {
    fn truthy_value(&self) -> bool;
}

impl Truthy for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}
