//! The person's other computers in the control calls (`control-remote.mjs`): the computer this terminal is
//! focused on (`botkins hosts focus`), or every computer in one view (`botkins hosts unified on`), where an
//! id of another computer is scoped, `rh~<host>~<id>`. `bk-fleet` keeps the connections and makes the calls;
//! here is which computer a call is about, and how a turn there is followed to its reply.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Json, Map, Result, Value, js, json, now_ms};
use bk_fleet::{RemoteHosts as Fleet, parse_scoped_id, remote_live::Unsub, scope_id};
use bk_team::silent_reply::{is_silent_message, visible_stream};
use parking_lot::Mutex;
use regex::Regex;

use crate::{
    api::{Req, coded, truth, typed, view},
    chat::mark,
    control::{Counter, WAIT},
};

/// What a host says whose other computers these calls can't reach.
const ELSEWHERE: &str = "Chats on other computers aren't supported from this terminal yet.";
/// How long a focused computer may take to send its first state.
const CONNECT: Duration = Duration::from_secs(10);
/// A send that the computer has not shown by now is asked for by its messages.
const SYNC_FALLBACK_MS: i64 = 6_000;
/// And one it has not shown by now is given up on.
const SYNC_TIMEOUT_MS: i64 = 15_000;
const PENDING_TTL_MS: i64 = 10 * 60_000;
const PAGE_TTL_MS: i64 = 60_000;
const MESSAGE_PAGES: usize = 5;
/// No more sends and fetched pages than this are kept; the oldest go first.
const MOST_SENDS: usize = 1000;
const MOST_PAGES: usize = 32;

// ── What a host's state says about a chat ───────────────────────────────────────────────────────

/// The chats of a computer that run a turn now.
pub fn working_ids(snapshot: &Value) -> HashSet<String> {
    let mut ids = HashSet::new();
    for key in ["streams", "intents"] {
        ids.extend(snapshot.at(key).as_object().into_iter().flatten().map(|(id, _)| id.clone()));
    }
    for (id, entry) in snapshot.at("compactions").as_object().into_iter().flatten() {
        if entry.text("status") == Some("compacting") {
            ids.insert(id.clone());
        }
    }
    for run in snapshot.list("runs") {
        if let Some(id) = run.filled("chatId").filter(|_| run.text("status") == Some("Working")) {
            ids.insert(id.to_owned());
        }
    }
    ids
}

pub fn chat_working(snapshot: &Value, raw: &str) -> bool {
    !raw.is_empty()
        && (snapshot.at("streams").has(raw)
            || snapshot.at("intents").has(raw)
            || snapshot.at("compactions").at(raw).text("status") == Some("compacting")
            || snapshot.list("runs").iter().any(|run| run.text("chatId") == Some(raw) && run.text("status") == Some("Working")))
}

/// How many messages a chat of another computer has, as far as is known.
pub fn chat_count(chat: &Value) -> u64 {
    let loaded = chat.at("loaded").number("total").unwrap_or(0.0);
    let summary = chat.number("count").or_else(|| chat.number("messageCount")).unwrap_or(0.0);
    let held = chat.list("messages").len() as f64;
    loaded.max(summary).max(held).max(0.0) as u64
}

/// The runs of a page and of the state, by id: a detailed or finished one before a summary that still works.
fn merge_runs(page: &[Value], state: &[Value]) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, &Value> = HashMap::new();
    for run in page.iter().chain(state) {
        if !run.truthy("id") {
            continue;
        }
        let id = js::string(run.at("id"));
        let better = match by_id.get(&id) {
            None => {
                order.push(id.clone());
                true
            }
            Some(held) => (!held.truthy("steps") && run.truthy("steps")) || (held.text("status") == Some("Working") && run.text("status") != Some("Working")),
        };
        if better {
            by_id.insert(id, run);
        }
    }
    order.iter().filter_map(|id| by_id.get(id).map(|run| (*run).clone())).collect()
}

/// The tools of one turn of a chat, by name, each once.
fn tool_names(runs: &[Value], chat: &str, run_id: &Value) -> Vec<Value> {
    if !truth(run_id) {
        return Vec::new();
    }
    let Some(run) = runs.iter().rfind(|run| run.text("chatId") == Some(chat) && run.at("id") == run_id) else { return Vec::new() };
    let mut names: Vec<String> = Vec::new();
    let mut keep = |name: &Value| {
        let name = typed(name);
        if !name.is_empty() && bk_talk::tool_kind::tool_kind(&name).is_some() && !names.contains(&name) {
            names.push(name);
        }
    };
    let steps = run.list("steps");
    for step in steps {
        keep(step.at("name"));
    }
    if steps.iter().all(|step| bk_talk::tool_kind::tool_kind(&typed(step.at("name"))).is_none()) {
        for used in run.list("usedTools") {
            keep(used);
        }
    }
    names.into_iter().map(Value::String).collect()
}

/// A whole number as JavaScript writes it.
fn whole(number: f64) -> Value {
    if number.fract() == 0.0 { json!(number as i64) } else { json!(number) }
}

/// The slash commands the other computer handles without a turn of a model.
fn runs_nothing(text: &str, main: bool) -> bool {
    static RESET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^/(?:new|clear)\s*$").expect("a fixed pattern"));
    static OTHERS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^/(?:reload-tools\s*$|cost(?:\s+\S+)?\s*$|pair(?:\s+[\s\S]*)?$|compact(?:\s|$))").expect("a fixed pattern"));
    let text = js::trim(text);
    (main && RESET.is_match(text)) || OTHERS.is_match(text)
}

// ── What is kept between the calls ──────────────────────────────────────────────────────────────

/// A message sent to another computer, until its reply is read.
#[derive(Clone)]
struct Sent {
    chat: String,
    id: String,
    text: Option<String>,
    before: f64,
    slash: bool,
    at: i64,
}

#[derive(Default)]
struct Held {
    sends: HashMap<String, Sent>,
    latest: HashMap<String, String>,
    /// A chat's messages as they were asked for when its computer did not send them by itself.
    pages: HashMap<String, (Value, i64)>,
    /// Since when a chat waits for such a page.
    waits: HashMap<String, i64>,
}

impl Held {
    fn prune(&mut self) {
        let cutoff = now_ms() - PENDING_TTL_MS;
        let old: Vec<String> = self.sends.values().filter(|sent| sent.at < cutoff).map(|sent| sent.id.clone()).collect();
        for id in old {
            self.forget(&id);
        }
        let cutoff = now_ms() - PAGE_TTL_MS;
        self.pages.retain(|_, (_, at)| *at >= cutoff);
        self.waits.retain(|_, since| *since >= cutoff);
    }

    fn forget(&mut self, id: &str) {
        if let Some(sent) = self.sends.remove(id)
            && self.latest.get(&sent.chat).is_some_and(|latest| latest == id)
        {
            self.latest.remove(&sent.chat);
        }
    }

    fn keep(&mut self, sent: Sent) {
        if self.sends.len() >= MOST_SENDS
            && let Some(oldest) = self.sends.values().min_by_key(|sent| sent.at).map(|sent| sent.id.clone())
        {
            self.forget(&oldest);
        }
        self.sends.insert(sent.id.clone(), sent);
    }

    fn page(&mut self, chat: &str, page: Value) {
        if !self.pages.contains_key(chat)
            && self.pages.len() >= MOST_PAGES
            && let Some(oldest) = self.pages.iter().min_by_key(|(_, (_, at))| *at).map(|(chat, _)| chat.clone())
        {
            self.pages.remove(&oldest);
        }
        self.pages.insert(chat.to_owned(), (page, now_ms()));
    }
}

/// What the calls keep about the other computers: the sends that wait for their reply, and the
/// subscription that wakes a command line that waits when one of them changes. One for each host.
#[derive(Default)]
pub struct Elsewhere {
    held: Mutex<Held>,
    changes: Mutex<Option<Unsub>>,
}

impl Elsewhere {
    /// Makes a change on another computer count as a change, once.
    pub fn follow_changes(&self, fleet: &Fleet, counter: &Arc<Counter>) {
        let mut changes = self.changes.lock();
        if changes.is_none() {
            let counter = Arc::downgrade(counter);
            *changes = Some(fleet.on_change(Arc::new(move || {
                if let Some(counter) = counter.upgrade() {
                    counter.bump();
                }
            })));
        }
    }

    pub fn stop(&self) {
        let changes = self.changes.lock().take();
        if let Some(unfollow) = changes {
            unfollow();
        }
    }
}

// ── The other computers as one call sees them ───────────────────────────────────────────────────

/// One computer: `{ id, name, state, capabilities, … }`, its state as a window reads it, and whether
/// the command line names its things by scoped ids (the unified view).
pub struct Entry {
    pub host: Value,
    pub snapshot: Value,
    pub scoped: bool,
}

impl Entry {
    pub fn id(&self) -> &str {
        self.host.text("id").unwrap_or("")
    }

    pub fn name(&self) -> String {
        js::string(self.host.at("name"))
    }

    /// An id of this computer as the command line gives it.
    pub fn scope(&self, raw: &Value) -> Value {
        match raw.as_str() {
            Some(raw) if self.scoped => json!(scope_id(self.id(), raw)),
            _ => raw.clone(),
        }
    }

    pub fn bots(&self) -> &[Value] {
        self.snapshot.list("bots")
    }

    pub fn chats(&self) -> &[Value] {
        self.snapshot.list("chats")
    }

    pub fn chat(&self, raw: &str) -> Option<&Value> {
        self.chats().iter().find(|chat| chat.text("id") == Some(raw))
    }

    /// The name of one of its bots, or null.
    pub fn bot_name(&self, id: &Value) -> Value {
        self.bots().iter().find(|bot| bot.at("id") == id).map_or(Value::Null, |bot| bot.at("name").clone())
    }
}

/// A message as it was sent to a chat of another computer.
pub struct Outgoing<'a> {
    pub id: &'a str,
    pub text: &'a str,
    /// How many messages the chat had.
    pub before: u64,
    /// The chat is a bot's Main chat.
    pub main: bool,
    /// An agent's identity is on it.
    pub from: bool,
}

/// A chat of another computer that a call names.
pub struct Target {
    pub host_id: String,
    pub raw_id: String,
    /// The id as the command line gives it back.
    pub chat_id: String,
    pub entry: Entry,
}

/// The other computers for one call.
pub struct Remote<'a> {
    req: &'a Req,
    fleet: Option<Fleet>,
}

pub(crate) fn assert_reachable(host: &Value, during_turn: bool) -> Result<()> {
    let name = js::string(host.at("name"));
    match host.text("state") {
        Some("revoked") => Err(coded("UNAVAILABLE", format!("{name} no longer knows this computer. Pair again to use it."))),
        Some("offline") if during_turn => Err(coded("OFFLINE", format!("{name} went offline before the turn finished."))),
        Some("offline") => Err(coded("OFFLINE", format!("{name} is offline."))),
        _ => Ok(()),
    }
}

fn key(host: &str, raw: &str) -> String {
    format!("{host}\0{raw}")
}

impl<'a> Remote<'a> {
    pub fn of(req: &'a Req) -> Result<Self> {
        let held = req.terminal.remote();
        let fleet = held.as_ref().and_then(|remote| remote.fleet());
        // A host that has other computers but no way to reach them never answers for them with this one.
        if fleet.is_none() && held.is_some_and(|remote| remote.is_unified() || (!req.terminal.in_app() && remote.in_use().is_some())) {
            return Err(coded("UNSUPPORTED", ELSEWHERE));
        }
        if let Some(fleet) = &fleet {
            req.elsewhere.follow_changes(fleet, &req.counter);
        }
        Ok(Self { req, fleet })
    }

    pub fn unified(&self) -> bool {
        self.fleet.as_ref().is_some_and(Fleet::is_unified)
    }

    /// The computer this terminal is focused on. In the app the window's choice of a computer is the
    /// window's own: a bot's shell there always means this computer.
    pub fn focused(&self) -> Option<Value> {
        if self.req.terminal.in_app() || self.unified() {
            return None;
        }
        self.fleet.as_ref()?.in_use().ok().flatten()
    }

    /// This computer's name in the unified view.
    pub fn local_name(&self) -> String {
        self.req.terminal.link().status().filled("name").unwrap_or("This computer").to_owned()
    }

    pub fn is_local_chat(&self, id: &str) -> bool {
        !id.is_empty() && self.req.ws.read().chat(id).is_some()
    }

    fn own_settings(&self) -> Value {
        self.req.ws.read().settings().clone()
    }

    fn fleet(&self) -> Result<&Fleet> {
        self.fleet.as_ref().ok_or_else(|| coded("UNAVAILABLE", "That computer is not connected."))
    }

    /// Every computer of the unified view; none when it is off.
    pub fn entries(&self) -> Vec<Entry> {
        let Some(fleet) = self.fleet.as_ref().filter(|fleet| fleet.is_unified()) else { return Vec::new() };
        let own = self.own_settings();
        fleet.unified_entries(&own).into_iter().map(|(host, snapshot)| Entry { host, snapshot, scoped: true }).collect()
    }

    fn focused_entry(&self, host: Value) -> Result<Entry> {
        let own = self.own_settings();
        Ok(Entry { host, snapshot: self.fleet()?.snapshot(&own), scoped: false })
    }

    /// The focused computer as it stands, without waiting for it.
    pub fn focused_now(&self) -> Option<Entry> {
        self.focused_entry(self.focused()?).ok()
    }

    /// How each computer of the unified view is doing.
    pub fn hosts_status(&self) -> Vec<Value> {
        self.fleet.as_ref().map(Fleet::unified_hosts_status).unwrap_or_default()
    }

    /// The computer of this id, when it is in view.
    pub fn entry(&self, host_id: &str) -> Option<Entry> {
        if self.unified() {
            return self.entries().into_iter().find(|entry| entry.id() == host_id);
        }
        let host = self.focused().filter(|host| host.text("id") == Some(host_id))?;
        self.focused_entry(host).ok()
    }

    /// The focused computer, once it has sent its state.
    pub async fn ready(&self) -> Result<Entry> {
        let until = tokio::time::Instant::now() + CONNECT;
        loop {
            let revision = self.req.counter.revision();
            let Some(host) = self.focused() else {
                return Err(coded("UNAVAILABLE", "This terminal is no longer focused on that computer. Try again."));
            };
            assert_reachable(&host, false)?;
            let sent = self.fleet()?.followed(host.text("id").unwrap_or(""));
            if host.text("state") == Some("online") && sent.is_some_and(|sent| sent.bots.is_some() || sent.chats || sent.live) {
                return self.focused_entry(host);
            }
            let left = until.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() || self.req.cancel.is_cancelled() {
                return Err(coded("UNAVAILABLE", format!("{} is still connecting. Try again in a moment.", js::string(host.at("name")))));
            }
            self.req.counter.wait_for_change(revision, left, &self.req.cancel).await;
        }
    }

    /// Asks a computer to send a chat's messages as they come.
    pub fn follow(&self, host_id: &str, raw_id: &str) {
        if let Some(fleet) = &self.fleet {
            fleet.follow_chat(host_id, raw_id);
        }
    }

    /// One of the app's calls, made on another computer.
    pub async fn call(&self, host_id: &str, name: &str, args: Vec<Value>) -> Result<Value> {
        Ok(self.fleet()?.call_host(host_id, name, args).await?.into_json())
    }

    /// The computer of the unified view that keeps what has this scoped id, when it is paired but left out.
    pub fn refuse_excluded(&self, host_id: &str) -> Result<()> {
        let known = self.fleet.as_ref().and_then(|fleet| fleet.list().into_iter().find(|host| host.text("id") == Some(host_id)));
        if let Some(known) = known.filter(|known| known.get("included") == Some(&json!(false))) {
            let name = js::string(known.at("name"));
            return Err(coded(
                "UNAVAILABLE",
                format!("{name} is excluded from unified view. Include it with `botkins hosts include {} on`.", js::quoted(&name)),
            ));
        }
        Ok(())
    }

    /// Refuses a scoped id of a computer that is not in view.
    pub fn refuse_inactive(&self, reference: &Value, kind: &str) -> Result<()> {
        let wanted = typed(reference);
        let Some(parsed) = parse_scoped_id(&wanted) else { return Ok(()) };
        match self.focused() {
            Some(focused) if focused.text("id") != Some(parsed.host_id.as_str()) => Err(coded(
                "NOT_FOUND",
                format!(
                    "That {kind} is on another computer, and this terminal is focused on {}. Run `botkins hosts unified on` or `botkins hosts focus` to switch.",
                    js::string(focused.at("name"))
                ),
            )),
            None if !self.unified() => Err(coded(
                "NOT_FOUND",
                format!(
                    "Unified view is off, so remote {kind} {} isn't active. Run `botkins hosts unified on` or `botkins hosts focus <host>`.",
                    js::quoted(&wanted)
                ),
            )),
            _ => Ok(()),
        }
    }

    /// The chat of another computer that a `chat.*` call names by its id; nothing when the chat is this computer's.
    pub async fn target(&self, chat: &Value) -> Result<Option<Target>> {
        let wanted = typed(chat);
        let parsed = parse_scoped_id(&wanted);
        if self.unified() {
            let Some(parsed) = parsed else { return Ok(None) };
            let Some(entry) = self.entry(&parsed.host_id) else {
                self.refuse_excluded(&parsed.host_id)?;
                return Err(coded("NOT_FOUND", format!("No connected computer matches {}. See `botkins hosts list`.", js::quoted(&wanted))));
            };
            let during_turn = self.sent(&key(entry.id(), &parsed.raw_id), None).is_some();
            assert_reachable(&entry.host, during_turn)?;
            return Ok(Some(Target { host_id: entry.id().to_owned(), raw_id: parsed.raw_id, chat_id: wanted, entry }));
        }
        match self.focused() {
            // This computer's own chat, by its exact id: a routine's own chat stays here while focused.
            Some(_) if parsed.is_none() && self.is_local_chat(&wanted) => Ok(None),
            Some(focused) => {
                if parsed.as_ref().is_some_and(|parsed| focused.text("id") != Some(parsed.host_id.as_str())) {
                    self.refuse_inactive(chat, "chat")?;
                }
                let entry = self.ready().await?;
                let raw_id = parsed.map_or(wanted, |parsed| parsed.raw_id);
                Ok(Some(Target { host_id: entry.id().to_owned(), chat_id: raw_id.clone(), raw_id, entry }))
            }
            None => {
                self.refuse_inactive(chat, "chat")?;
                Ok(None)
            }
        }
    }

    /// The bot that `reference` names among these computers: which computer, and the bot.
    pub fn find_bot<'e>(&self, reference: &Value, entries: &'e [Entry]) -> Result<Option<(&'e Entry, Value)>> {
        let wanted = typed(reference);
        if wanted.is_empty() {
            return Ok(None);
        }
        let by_id = |entry: &'e Entry, id: &str| entry.bots().iter().find(|bot| bot.text("id") == Some(id)).map(|bot| (entry, bot.clone()));
        if let Some(parsed) = parse_scoped_id(&wanted) {
            return Ok(entries.iter().find(|entry| entry.id() == parsed.host_id).and_then(|entry| by_id(entry, &parsed.raw_id)));
        }
        if let [only] = entries
            && let Some(found) = by_id(only, &wanted)
        {
            return Ok(Some(found));
        }
        let lower = wanted.to_lowercase();
        let mut named: Vec<(&Entry, Value)> = entries
            .iter()
            .flat_map(|entry| entry.bots().iter().map(move |bot| (entry, bot)))
            .filter(|(_, bot)| !bot.truthy("hidden") && bot.text("name").unwrap_or("").to_lowercase() == lower)
            .map(|(entry, bot)| (entry, bot.clone()))
            .collect();
        if named.len() > 1 {
            return Err(coded("AMBIGUOUS", format!("More than one bot is called {wanted} across your computers. Use its id (see `botkins bots list`).")));
        }
        Ok(named.pop())
    }

    // ── Sends and their replies ─────────────────────────────────────────────────────────────────

    pub fn new_message_id() -> String {
        format!("cli_{}", bk_base::uuid().replace('-', "").get(..16).unwrap_or_default())
    }

    /// Remembers a message that was sent to a chat, so that reading it waits for the reply.
    pub fn record_send(&self, target: &Target, message: Outgoing) {
        let Outgoing { id, text, before, main, from } = message;
        let chat = key(&target.host_id, &target.raw_id);
        let mut held = self.req.elsewhere.held.lock();
        held.prune();
        held.pages.remove(&chat);
        held.waits.remove(&chat);
        held.keep(Sent {
            chat: chat.clone(),
            id: id.to_owned(),
            text: Some(text.to_owned()),
            before: before as f64,
            slash: !from && runs_nothing(text, main),
            at: now_ms(),
        });
        held.latest.insert(chat, id.to_owned());
    }

    /// The send this chat still waits for: the one of `explicit`, else the newest.
    fn sent(&self, chat: &str, explicit: Option<&str>) -> Option<Sent> {
        let mut held = self.req.elsewhere.held.lock();
        match explicit {
            Some(id) => {
                if !held.sends.contains_key(id) {
                    held.prune();
                    held.keep(Sent { chat: chat.to_owned(), id: id.to_owned(), text: None, before: 0.0, slash: false, at: now_ms() });
                }
                held.sends.get(id).cloned()
            }
            None => held.latest.get(chat).and_then(|id| held.sends.get(id)).cloned(),
        }
    }

    fn settle(&self, chat: &str, id: &str) {
        let mut held = self.req.elsewhere.held.lock();
        held.sends.remove(id);
        if held.latest.get(chat).is_some_and(|latest| latest == id) {
            held.latest.remove(chat);
        }
    }

    // ── Messages ────────────────────────────────────────────────────────────────────────────────

    /// The newest messages of a chat of another computer, asked of that computer: `(count, messages)`.
    pub async fn messages(&self, host: &str, raw: &str, last: usize, role: Option<&str>) -> Result<(Value, Vec<Value>)> {
        let shows = |message: &Value| {
            let said = message.text("role");
            !message.truthy("interim")
                && !is_silent_message(message)
                && matches!(said, Some("user" | "assistant"))
                && role.is_none_or(|role| said == Some(role))
        };
        let size = (last * 4).clamp(60, 200);
        let mut before = json!(9_007_199_254_740_991_u64);
        let mut total = json!(0);
        let mut collected: Vec<(f64, Value)> = Vec::new();
        let mut runs: Vec<Value> = Vec::new();
        for page_number in 0..MESSAGE_PAGES {
            let page = self.call(host, "link.messages", vec![json!(raw), before.clone(), json!(size)]).await?;
            if !page.is_object() {
                return Err(coded("NOT_FOUND", "That chat is no longer available on the remote computer."));
            }
            let items = page.list("messages");
            if page_number == 0 {
                total = if page.number("total").is_some() { page.at("total").clone() } else { json!(items.len()) };
            }
            let from = page.number("from").unwrap_or(0.0);
            runs.extend(page.list("runs").iter().cloned());
            let mut older: Vec<(f64, Value)> = items.iter().enumerate().map(|(at, message)| (from + at as f64, message.clone())).collect();
            older.append(&mut collected);
            collected = older;
            if collected.iter().filter(|(_, message)| shows(message)).count() >= last || from <= 0.0 || items.is_empty() {
                break;
            }
            before = whole(from);
        }
        let entry = self.entry(host);
        let runs = merge_runs(&runs, entry.as_ref().map_or(&[], |entry| entry.snapshot.list("runs")));
        let mut kept: Vec<Value> = collected
            .iter()
            .filter(|(_, message)| shows(message))
            .map(|(index, message)| {
                let tools = if message.text("role") == Some("assistant") { tool_names(&runs, raw, message.at("runId")) } else { Vec::new() };
                let set = |name: &str| message.truthy(name).then(|| message.at(name).clone());
                view([
                    ("index", Some(whole(*index))),
                    ("role", Some(message.at("role").clone())),
                    ("text", Some(if message.at("text").is_null() { json!("") } else { message.at("text").clone() })),
                    ("time", message.number("time").filter(|time| *time != 0.0).map(|time| json!(bk_base::time::iso(time as i64)))),
                    ("tools", (!tools.is_empty()).then(|| Value::Array(tools))),
                    ("router", set("router")),
                    ("from", set("from")),
                    ("author", set("author")),
                ])
            })
            .collect();
        let from = kept.len().saturating_sub(last);
        Ok((total, kept.split_off(from)))
    }

    /// A chat of another computer as `chat.read` shows it. With `wait`, answers once it differs from what the
    /// caller has (`seen`). A send of this command line is waited for until the computer shows its turn, so
    /// that a reply is never reported done before it is there.
    pub async fn read(&self, host_id: &str, raw_id: &str, options: &Value, scoped: bool) -> Result<Value> {
        let scoped = scoped && self.unified();
        let chat_id = if scoped { scope_id(host_id, raw_id) } else { raw_id.to_owned() };
        let chat = key(host_id, raw_id);
        let explicit = options.filled("clientMessageId");
        let pending = self.sent(&chat, explicit);
        let after = options.number("after").filter(|after| after.fract() == 0.0).unwrap_or(0.0);
        self.follow(host_id, raw_id);
        let reading =
            Reading { remote: self, host_id, raw_id, chat_id: &chat_id, chat: &chat, scoped, pending: pending.as_ref(), turn_only: explicit.is_some(), after };

        let mut shown = reading.view(None)?;
        reading.note_wait(&shown);
        if let Some(seen) = options.text("seen").filter(|_| options.truthy("wait")) {
            let until = tokio::time::Instant::now() + WAIT;
            let mut revision = self.req.counter.revision();
            while mark(&shown.public) == seen && tokio::time::Instant::now() < until && !self.req.cancel.is_cancelled() {
                let now = now_ms();
                let fetched = self.req.elsewhere.held.lock().pages.get(&chat).map_or(0, |(_, at)| *at);
                let needs_page = shown.waiting_for_page || (shown.awaiting_sync && pending.as_ref().is_some_and(|sent| now - sent.at >= SYNC_FALLBACK_MS));
                if needs_page && now - fetched >= 1500 {
                    {
                        let mut held = self.req.elsewhere.held.lock();
                        let page = held.pages.get(&chat).map_or(Value::Null, |(page, _)| page.clone());
                        held.page(&chat, page);
                    }
                    match reading.fetch_page().await {
                        Ok(Some(next)) => shown = next,
                        Ok(None) => {}
                        Err(error) if error.code() == Some("NOT_FOUND") => return Err(error),
                        // The computer's own state says why (and throws at once when it is offline or gone).
                        Err(_) => shown = reading.view(None)?,
                    }
                    reading.note_wait(&shown);
                    if mark(&shown.public) != seen {
                        break;
                    }
                }
                reading.check_timeout(&shown)?;
                let left = until.saturating_duration_since(tokio::time::Instant::now());
                if left.is_zero() {
                    break;
                }
                let step = if shown.waiting_for_page || shown.awaiting_sync { left.min(Duration::from_millis(1500)) } else { left };
                revision = self.req.counter.wait_for_change(revision, step.max(Duration::from_millis(1)), &self.req.cancel).await;
                shown = reading.view(None)?;
                reading.note_wait(&shown);
            }
        }

        if !shown.public.yes("working") {
            self.req.elsewhere.held.lock().waits.remove(&chat);
            if let Some(sent) = &pending {
                self.settle(&chat, &sent.id);
            }
        }
        let mut public = shown.public;
        let seen = mark(&public);
        if let Some(map) = public.as_object_mut() {
            map.insert("seen".into(), json!(seen));
        }
        Ok(public)
    }
}

/// One `chat.read` of a chat of another computer.
struct Reading<'r, 'a> {
    remote: &'r Remote<'a>,
    host_id: &'r str,
    raw_id: &'r str,
    chat_id: &'r str,
    chat: &'r str,
    scoped: bool,
    pending: Option<&'r Sent>,
    /// The caller named its send, and wants that turn's replies alone.
    turn_only: bool,
    after: f64,
}

struct Shown {
    public: Value,
    /// The send, or its run, is not in the computer's state yet.
    awaiting_sync: bool,
    waiting_for_page: bool,
}

impl Reading<'_, '_> {
    /// The chat as the computer's state (and, when that is behind, a page asked of it) has it now.
    fn view(&self, asked: Option<&Value>) -> Result<Shown> {
        let (raw, pending) = (self.raw_id, self.pending);
        let Some(entry) = self.remote.entry(self.host_id) else {
            let known = self.remote.fleet.as_ref().and_then(|fleet| fleet.list().into_iter().find(|host| host.text("id") == Some(self.host_id)));
            let name = known.map_or_else(|| self.host_id.to_owned(), |host| js::string(host.at("name")));
            return Err(coded("UNAVAILABLE", format!("{name} is no longer connected in the current view.")));
        };
        assert_reachable(&entry.host, pending.is_some())?;
        let snapshot = &entry.snapshot;
        let chat = entry.chat(raw);
        let connecting = entry.host.text("state") == Some("connecting");

        let held = {
            let mut held = self.remote.req.elsewhere.held.lock();
            let caught_up = held.pages.get(self.chat).is_some_and(|(page, _)| {
                let pages = page.number("total").unwrap_or(page.list("messages").len() as f64);
                page.is_object() && chat.and_then(|chat| chat.at("loaded").number("total")).is_some_and(|total| total >= pages)
            });
            if caught_up {
                held.pages.remove(self.chat);
            }
            held.pages.get(self.chat).map(|(page, _)| page.clone())
        };
        let page = asked.cloned().or(held).filter(truth);

        if chat.is_none() && page.is_none() {
            if pending.is_some() || connecting {
                let public = view([
                    ("chatId", Some(json!(self.chat_id))),
                    ("hostId", Some(json!(self.host_id))),
                    ("hostName", Some(entry.host.at("name").clone())),
                    ("working", Some(json!(true))),
                    ("stream", Some(json!(""))),
                    ("messages", Some(json!([]))),
                    ("count", Some(json!(0))),
                    ("run", Some(Value::Null)),
                ]);
                return Ok(Shown { public, awaiting_sync: true, waiting_for_page: false });
            }
            return Err(coded("NOT_FOUND", format!("No chat {} is available on {}.", self.chat_id, entry.name())));
        }
        let loaded = chat.map(|chat| chat.at("loaded")).filter(|loaded| truth(loaded));
        let use_page =
            page.as_ref().filter(|page| loaded.is_none_or(|loaded| page.number("total").is_some_and(|total| total >= loaded.number("total").unwrap_or(0.0))));
        // Where the messages shown start, and how many the chat has as far as they say.
        let page_loaded: Option<(f64, f64)> = match use_page {
            Some(page) => Some((page.number("from").unwrap_or(0.0), page.number("total").unwrap_or(page.list("messages").len() as f64))),
            None => loaded.map(|loaded| (loaded.number("from").unwrap_or(0.0), loaded.number("total").unwrap_or(0.0))),
        };
        let messages: &[Value] = match use_page {
            Some(page) => page.list("messages"),
            None => chat.map_or(&[], |chat| chat.list("messages")),
        };
        let from = page_loaded.map_or(0.0, |(from, _)| from);
        let summary = chat.and_then(|chat| chat.number("count")).unwrap_or(0.0);
        let count = page_loaded.map_or(0.0, |(_, total)| total).max(summary).max(from + messages.len() as f64);
        let page_stale = page_loaded.is_none_or(|(_, total)| summary > 0.0 && total < summary);
        let runs = merge_runs(use_page.map_or(&[], |page| page.list("runs")), snapshot.list("runs"));

        let cid = pending.map(|sent| sent.id.as_str());
        let text = pending.and_then(|sent| sent.text.as_deref());
        let queued_for_me = cid.is_some_and(|cid| {
            snapshot
                .at("queued")
                .list(raw)
                .iter()
                .any(|item| item.text("clientMessageId") == Some(cid) || (!item.truthy("clientMessageId") && text.is_some() && item.text("text") == text))
        });
        let mut heard =
            cid.and_then(|cid| messages.iter().position(|message| message.text("role") == Some("user") && message.text("clientMessageId") == Some(cid)));
        if cid.is_some() && heard.is_none() && page_loaded.is_some() && !page_stale && text.is_some() {
            // For an older computer that keeps no `clientMessageId` on a person's message.
            let before = pending.map_or(0.0, |sent| sent.before);
            for (at, message) in messages.iter().enumerate().rev() {
                if from + (at as f64) < before {
                    break;
                }
                if message.text("role") == Some("user") && !message.truthy("clientMessageId") && message.text("text") == text {
                    heard = Some(at);
                    break;
                }
            }
        }
        let heard_run = heard.and_then(|at| {
            let message = &messages[at];
            let run = if message.at("runId").is_null() { message.at("steeredRunId") } else { message.at("runId") };
            truth(run).then(|| run.clone())
        });
        let awaiting_send = pending.is_some_and(|sent| !sent.slash) && heard.is_none() && !queued_for_me;

        let stream_working = snapshot.at("streams").has(raw) || snapshot.at("intents").has(raw);
        let of_chat =
            |run: &&Value| run.text("chatId") == Some(raw) && chat.is_none_or(|chat| !chat.truthy("main") || run.at("forkId") == chat.at("activeFork"));
        let active_run = runs.iter().find(|run| of_chat(run) && run.text("status") == Some("Working"));
        let run = match &heard_run {
            Some(id) => runs.iter().find(|run| run.at("id") == id),
            None => runs.iter().find(of_chat),
        };
        let replied = heard_run
            .as_ref()
            .is_some_and(|id| messages.iter().any(|message| message.text("role") != Some("user") && !message.truthy("interim") && message.at("runId") == id));
        // `link.messages` leaves out a run that works: a message that names its run, with neither the run
        // nor a reply yet, is a turn that still runs or has not arrived.
        let awaiting_run = pending.is_some() && heard_run.is_some() && run.is_none() && !replied;
        let compaction = Some(snapshot.at("compactions").at(raw)).filter(|held| !held.is_null());
        let compacting = compaction.is_some_and(|held| held.text("status") == Some("compacting"));
        let turn_working = match &heard_run {
            Some(_) => run.map_or(stream_working || awaiting_run, |run| run.text("status") == Some("Working")),
            None => stream_working || active_run.is_some(),
        };
        let waiting_for_page = !turn_working && !compacting && !queued_for_me && page_stale;
        let working = awaiting_send || awaiting_run || queued_for_me || turn_working || compacting || waiting_for_page || connecting;

        let heard_at = heard.map_or(-1.0, |at| from + at as f64);
        let turn = heard_run.as_ref().filter(|_| self.turn_only);
        let messages: Vec<Value> = messages
            .iter()
            .enumerate()
            .map(|(at, message)| (from + at as f64, message))
            .filter(|(_, message)| !message.truthy("interim") && !is_silent_message(message))
            .filter(|(index, message)| match turn {
                Some(run) => message.text("role") != Some("user") && (message.at("runId") == run || (!message.truthy("runId") && *index > heard_at)),
                None => *index >= self.after,
            })
            .map(|(index, message)| {
                view([
                    ("index", Some(whole(index))),
                    ("role", message.get("role").cloned()),
                    ("text", Some(if message.at("text").is_null() { json!("") } else { message.at("text").clone() })),
                    ("from", message.truthy("from").then(|| message.at("from").clone())),
                ])
            })
            .collect();

        let request = snapshot.list("requests").iter().find(|request| request.text("chatId") == Some(raw));
        let request = request.map(|request| {
            let held = request.truthy("dispatch") || request.truthy("review");
            let id = if self.scoped { request.text("id").map(|id| json!(scope_id(self.host_id, id))) } else { None };
            view([
                ("id", id.or_else(|| request.get("id").cloned())),
                ("kind", request.get("kind").cloned()),
                ("title", request.get("title").cloned()),
                ("group", request.truthy("group").then(|| request.at("group").clone())),
                ("external", request.yes("external").then(|| json!(true))),
                ("dispatch", request.truthy("dispatch").then(|| json!(true))),
                ("review", request.truthy("review").then(|| json!(true))),
                ("detail", request.get("detail").filter(|_| held).cloned()),
                ("label", request.get("label").filter(|_| held).cloned()),
            ])
        });
        let stream = if turn_working { visible_stream(snapshot.at("streams").text(raw)) } else { String::new() };
        let intent = snapshot.at("intents").filled(raw).filter(|_| turn_working).map(|intent| json!(intent));
        let mut public = Map::new();
        public.insert("chatId".into(), json!(self.chat_id));
        public.insert("hostId".into(), json!(self.host_id));
        public.insert("hostName".into(), entry.host.at("name").clone());
        public.insert("working".into(), json!(working));
        public.insert("stream".into(), json!(stream));
        if !stream.is_empty() {
            public.insert("provisional".into(), json!(true));
        }
        if let Some(intent) = intent {
            public.insert("intent".into(), intent);
        }
        if let Some(compaction) = compaction.filter(|held| truth(held)) {
            public.insert("compaction".into(), compaction.clone());
        }
        public.insert("messages".into(), Value::Array(messages));
        public.insert("count".into(), whole(count));
        if let Some(request) = request {
            public.insert("request".into(), request);
        }
        public.insert("run".into(), run.cloned().unwrap_or(Value::Null));
        Ok(Shown { public: Value::Object(public), awaiting_sync: awaiting_send || awaiting_run, waiting_for_page })
    }

    /// Asks the computer for the chat's messages when it has not sent them by itself.
    async fn fetch_page(&self) -> Result<Option<Shown>> {
        let page = self.remote.call(self.host_id, "link.messages", vec![json!(self.raw_id), json!(9_007_199_254_740_991_u64), json!(60)]).await?;
        if page.is_null() {
            self.give_up();
            let name = self.remote.entry(self.host_id).map(|entry| entry.name()).unwrap_or_default();
            return Err(coded("NOT_FOUND", format!("No chat {} is available on {name}.", self.chat_id)));
        }
        if !page.is_object() {
            return Ok(None);
        }
        self.remote.req.elsewhere.held.lock().page(self.chat, page.clone());
        self.view(Some(&page)).map(Some)
    }

    fn give_up(&self) {
        if let Some(sent) = self.pending {
            self.remote.settle(self.chat, &sent.id);
        }
        let mut held = self.remote.req.elsewhere.held.lock();
        held.pages.remove(self.chat);
        held.waits.remove(self.chat);
    }

    fn note_wait(&self, shown: &Shown) {
        let mut held = self.remote.req.elsewhere.held.lock();
        if shown.waiting_for_page {
            held.waits.entry(self.chat.to_owned()).or_insert_with(now_ms);
        } else {
            held.waits.remove(self.chat);
        }
    }

    fn check_timeout(&self, shown: &Shown) -> Result<()> {
        let now = now_ms();
        let send = shown.awaiting_sync && self.pending.is_some_and(|sent| now - sent.at >= SYNC_TIMEOUT_MS);
        let since = self.remote.req.elsewhere.held.lock().waits.get(self.chat).copied();
        let page = shown.waiting_for_page && since.is_some_and(|since| now - since >= SYNC_TIMEOUT_MS);
        if !send && !page {
            return Ok(());
        }
        self.give_up();
        Err(coded("TIMEOUT", format!("Timed out waiting for {} to sync this chat.", js::string(shown.public.at("hostName")))))
    }
}
