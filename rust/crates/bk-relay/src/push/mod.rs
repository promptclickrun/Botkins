//! Notifications and Live Activities for paired phones.
//!
//! The computer watches its own state (a reply finished, a bot needs an answer, a turn is under way) and tells the phones that asked
//! to be told. It can't reach Apple itself, so it sends through the relay's push route, signed with the relay key this computer
//! already has. What a notification says never crosses the relay in the clear: the title and the text are sealed with a key only this
//! computer and that phone have, and the phone's notification extension opens them. A Live Activity's state goes to the Lock Screen
//! as Apple delivers it, so what it says in the clear is small: phases, counts, times and the provider.
//!
//! [`Push`] is the memory and the rules, with no clock of its own and no network: each call changes what it remembers, and what is to
//! be sent is left in its outbox ([`Push::take_batches`]). [`service::PushService`] gives it timers and sends the batches.
//!
//! Follows mobile/link-host/push.mjs.

mod build;
pub mod service;
mod watch;

use std::collections::{HashMap, HashSet};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_team::relay_key::RelayKey;
use regex::Regex;

use crate::cards::ALL_CARD;
use crate::text::{coerce, coerce_opt};

pub use build::{activity_state, is_creator_reviewed_worker_run};
pub use watch::Update;

/// What the cleartext part of a sealed notification is authenticated with.
pub const PUSH_INFO: &str = "botkins/push/v1";
/// What a sealed notification is authenticated as.
pub const PUSH_AAD: &str = "botkins-push-v1";
/// The Swift type the phone's Live Activity is declared with. Apple matches a push to it by this name.
pub const ACTIVITY_TYPE: &str = "BotkinActivityAttributes";
/// A finished turn's card stays on the phone, marked done, this long, unless a new turn in the chat takes it over first.
pub const ACTIVITY_LINGER_MS: i64 = 30 * 60_000;
/// A card whose chats have all ended shows so this long before it is ended.
pub const OVER_HOLD_MS: i64 = 60_000;
/// A finished run this watcher never saw working is told only if it ended this recently.
pub const UNSEEN_FINISH_MS: i64 = 5 * 60_000;
/// The relay the notification service defaults to.
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";

pub(crate) const PRESENT_MS: i64 = 45_000;
pub(crate) const ACTIVITY_GAP_MS: i64 = 15_000;
pub(crate) const ACTIVITY_STALE_S: i64 = 15 * 60;
const MAX_ACTIVITIES: usize = 4;
pub(crate) const SEND_TIMEOUT_MS: i64 = 15_000;
const MAX_BOT_IDS: usize = 200;
const MAX_BOT_ID_LEN: usize = 128;
const BOOL_PREFS: [&str; 8] = ["replies", "requests", "routines", "previews", "activities", "updates", "spaces", "goalLetters"];

/// The words a phone with a bad address is told.
const NOT_AN_ADDRESS: &str = "That isn't a notification address.";

/// A phone's notification choices when it made none.
pub fn default_prefs() -> Value {
    json!({
        "replies": true, "requests": true, "routines": true, "previews": true, "activities": true, "updates": true, "spaces": true,
        "goalLetters": false, "bots": {"mode": "all", "ids": []}, "mutedBots": [],
    })
}

fn default_bool(name: &str) -> Option<bool> {
    BOOL_PREFS.contains(&name).then_some(!matches!(name, "goalLetters"))
}

fn is_token(text: &str) -> bool {
    (64..=200).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The token and environment a phone may register, or a plain error.
pub fn clean_target(target: &Value) -> Result<Value> {
    let token = if target.at("token").is_null() { String::new() } else { js::string(target.at("token")) }.to_lowercase();
    if !is_token(&token) {
        return Err(Error::new(NOT_AN_ADDRESS));
    }
    let env = if target.text("env") == Some("sandbox") { "sandbox" } else { "production" };
    let start = (!target.at("start").is_null()).then(|| js::string(target.at("start")).to_lowercase());
    if start.as_deref().is_some_and(|start| !is_token(start)) {
        return Err(Error::new(NOT_AN_ADDRESS));
    }
    let mut out = Map::new();
    out.insert("token".into(), token.into());
    out.insert("env".into(), env.into());
    if let Some(start) = start.filter(|start| !start.is_empty()) {
        out.insert("start".into(), start.into());
    }
    if let Some(cards) = target.text("cards").filter(|cards| matches!(*cards, "all" | "bots")) {
        out.insert("cards".into(), cards.into());
    }
    if let Some(custom) = target.at("customWidget").as_bool() {
        out.insert("customWidget".into(), custom.into());
    }
    Ok(Value::Object(out))
}

fn clean_bot_ids(value: &Value) -> Option<Vec<Value>> {
    let items = value.as_array()?;
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else { continue };
        let id = js::trim(text);
        if id.is_empty() || js::len(id) > MAX_BOT_ID_LEN || id.contains('\0') || out.iter().any(|seen| seen.as_str() == Some(id)) {
            continue;
        }
        out.push(id.into());
        if out.len() >= MAX_BOT_IDS {
            break;
        }
    }
    Some(out)
}

fn clean_bots_filter(value: &Value, fallback: &Value) -> Value {
    let base_mode = if fallback.text("mode") == Some("only") { "only" } else { "all" };
    let base_ids = clean_bot_ids(fallback.at("ids")).unwrap_or_default();
    if !value.is_object() {
        return json!({"mode": base_mode, "ids": base_ids});
    }
    let mode = match value.text("mode") {
        Some("only") => "only",
        Some("all") => "all",
        _ => base_mode,
    };
    let ids = if value.has("ids") { clean_bot_ids(value.at("ids")).unwrap_or(base_ids) } else { base_ids };
    json!({"mode": mode, "ids": ids})
}

/// A phone's choices, cleaned: a choice it never made is the default, and what it sent overrides what it had.
pub fn clean_prefs(prefs: &Value, base: &Value) -> Value {
    let defaults = default_prefs();
    let mut next = defaults.as_object().cloned().unwrap_or_default();
    for name in BOOL_PREFS {
        if let Some(saved) = base.at(name).as_bool() {
            next.insert(name.into(), saved.into());
        }
        if let Some(sent) = prefs.at(name).as_bool() {
            next.insert(name.into(), sent.into());
        }
    }
    let base_bots = clean_bots_filter(base.at("bots"), defaults.at("bots"));
    let base_muted = clean_bot_ids(base.at("mutedBots")).unwrap_or_default();
    next.insert("bots".into(), if prefs.has("bots") && !prefs.at("bots").is_null() { clean_bots_filter(prefs.at("bots"), &base_bots) } else { base_bots });
    next.insert(
        "mutedBots".into(),
        Value::Array(if prefs.has("mutedBots") && !prefs.at("mutedBots").is_null() {
            clean_bot_ids(prefs.at("mutedBots")).unwrap_or(base_muted)
        } else {
            base_muted
        }),
    );
    Value::Object(next)
}

/// Whether per-agent notification filters allow a notification from `bot_id`.
pub fn allows_bot(prefs: &Value, bot_id: Option<&Value>) -> bool {
    let Some(bot_id) = bot_id.filter(|id| bk_base::json::truthy(id)) else { return true };
    if prefs.list("mutedBots").contains(bot_id) {
        return false;
    }
    let filter = prefs.at("bots");
    if filter.text("mode") == Some("only") {
        return filter.list("ids").contains(bot_id);
    }
    true
}

/// The device's person: its member, or the owner.
pub(crate) fn person_of(device: &Value) -> String {
    if device.at("memberId").is_null() { "owner".to_owned() } else { coerce(device.at("memberId")) }
}

/// What a person who is looking at the computer's own window is looking at.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Attention {
    /// Whether the window is in front.
    pub focused: bool,
    /// The chat it shows, when it says.
    pub chat_id: Option<String>,
}

/// What [`Push`] needs from the host it runs in: where phones' notification records are kept, the relay, the app's state, and a clock.
pub trait PushHost: Send + Sync {
    /// The paired devices.
    fn devices(&self) -> Vec<Value>;
    /// A phone's notification record (`{ token, env, start?, prefs, activities, … }`), or none.
    fn push(&self, device_id: &str) -> Option<Value>;
    /// Whether any phone has a notification record. While none has, the state is not looked at.
    fn tells(&self) -> bool {
        true
    }
    /// Saves a phone's notification record. False when nothing changed, so a repeat writes nothing.
    fn set_push(&self, device_id: &str, record: Option<Value>) -> bool;
    /// The relay key pair, made the first time it is needed.
    fn relay_key(&self) -> RelayKey;
    /// The team as saved.
    fn team(&self) -> Value;
    /// The saved looks of the Botkins, by bot id.
    fn looks(&self) -> Value {
        json!({})
    }
    /// The name phones show for this computer.
    fn name(&self) -> String;
    /// This computer's id.
    fn server_id(&self) -> Option<String> {
        None
    }
    /// The phone's pairing key, or none when the phone is gone.
    fn device_key(&self, device_id: &str) -> Option<Vec<u8>>;
    /// The relay's address.
    fn relay_url(&self) -> String;
    /// Whether conversation traffic may use the relay now.
    fn relay_enabled(&self) -> bool;
    /// The app's state.
    fn snapshot(&self) -> Value;
    /// What the person looks at on the computer itself, when the host can tell.
    fn attention(&self) -> Option<Attention> {
        None
    }
    /// Whether a person may see a chat; none when the link has no list of who was invited (a chat is then its starter's alone).
    fn people(&self, _chat: &Value, _person: &str) -> Option<bool> {
        None
    }
    /// A phone's record changed: the phones are told.
    fn changed(&self) {}
    /// A line for the log. Never a key or a token.
    fn log(&self, _line: &str) {}
    /// Now, in milliseconds.
    fn now(&self) -> i64 {
        bk_base::now_ms()
    }
}

/// A card that stays up a while after its work ended: when it ends, the phone, the chat and the order it was last kept in.
pub(crate) type Lingering = (i64, String, String, u64);

/// One thing to send to Apple through the relay, and, for an alert, where it goes and what it opens (for the generic form).
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    /// The item as the relay's push route takes it.
    pub body: Value,
    pub(crate) route: Option<(String, Value)>,
}

impl Item {
    /// An item that is sent as it is, in the generic form too (it names no phone to seal for).
    pub fn plain(body: Value) -> Self {
        Self { body, route: None }
    }

    /// The item's type: "alert", "liveactivity" or "background".
    pub fn kind(&self) -> &str {
        self.body.text("type").unwrap_or_default()
    }
}

/// How a card on a phone was last told to look.
#[derive(Clone, Debug, Default)]
pub(crate) struct Last {
    pub at: i64,
    pub text: String,
    pub phase: Option<String>,
    pub over: Option<bool>,
    pub state: Option<Value>,
    pub marks: Option<String>,
    pub over_at: Option<i64>,
}

/// A notification held for the card for all Botkins.
#[derive(Clone, Debug)]
pub(crate) struct Held {
    pub alert: Item,
    pub kind: &'static str,
}

/// An ordered list of texts that holds each once.
#[derive(Clone, Debug, Default)]
pub(crate) struct Ordered(Vec<String>);

impl Ordered {
    pub fn add(&mut self, key: String) {
        if !self.0.contains(&key) {
            self.0.push(key);
        }
    }
    pub fn has(&self, key: &str) -> bool {
        self.0.iter().any(|one| one == key)
    }
    pub fn remove(&mut self, key: &str) {
        self.0.retain(|one| one != key);
    }
    pub fn iter(&self) -> impl Iterator<Item = &String> {
        self.0.iter()
    }
}

/// The widget stamps of one saved widget: what the last look saw of it.
#[derive(Clone, Debug)]
pub(crate) struct Stamp {
    pub revision: Value,
    pub stale: Value,
    pub items: Value,
    pub updated_at: Value,
    pub fresh_at: Value,
}

/// What phones are told, and what it remembers to tell no one twice.
pub struct Push<H: PushHost> {
    pub(crate) host: H,
    /// "device:chat" → when it was last told what a card shows.
    pub(crate) sent: HashMap<String, Last>,
    /// device id → when it last made a call.
    pub(crate) seen: HashMap<String, i64>,
    /// device id → whether it says it is in front, and the chat it shows.
    pub(crate) front: HashMap<String, (bool, Option<String>)>,
    /// "device:chat" → when a finished turn's card is ended, and for whom.
    pub(crate) lingering: HashMap<String, Lingering>,
    /// How many times a card was told to stay: cards that are due together end in the order they were told to stay.
    pub(crate) stayed: u64,
    /// An activity's token → the timestamp of the last push to it, oldest first.
    pub(crate) stamps: Vec<(String, i64)>,
    /// "device:chat" → a card was started by push, and its own address isn't known yet.
    pub(crate) started: Ordered,
    pub(crate) working: Option<HashMap<String, bool>>,
    pub(crate) asked: HashSet<String>,
    pub(crate) reminded: HashSet<String>,
    pub(crate) mentioned: HashSet<String>,
    pub(crate) waits: Option<HashSet<String>>,
    pub(crate) updating: HashSet<String>,
    pub(crate) widget_stamps: Option<Vec<(String, Stamp)>>,
    /// device id → chat id → the notification held for the card for all Botkins.
    pub(crate) chimes: HashMap<String, Vec<(String, Held)>>,
    pub(crate) over_hold: i64,
    /// When the next look is due.
    pub(crate) look_at: Option<i64>,
    /// When the card timer fires, and the time it was set for.
    pub(crate) card_fire: Option<i64>,
    pub(crate) card_at: i64,
    pub(crate) outbox: Vec<Vec<Item>>,
}

impl<H: PushHost> Push<H> {
    /// Phones' notifications for this host.
    pub fn new(host: H) -> Self {
        Self {
            host,
            sent: HashMap::new(),
            seen: HashMap::new(),
            front: HashMap::new(),
            lingering: HashMap::new(),
            stayed: 0,
            stamps: Vec::new(),
            started: Ordered::default(),
            working: None,
            asked: HashSet::new(),
            reminded: HashSet::new(),
            mentioned: HashSet::new(),
            waits: None,
            updating: HashSet::new(),
            widget_stamps: None,
            chimes: HashMap::new(),
            over_hold: OVER_HOLD_MS,
            look_at: None,
            card_fire: None,
            card_at: 0,
            outbox: Vec::new(),
        }
    }

    /// The host this works in.
    pub fn host(&self) -> &H {
        &self.host
    }

    /// Changes how long a card whose chats have all ended shows so before it is ended (tests).
    pub fn set_over_hold(&mut self, ms: i64) {
        self.over_hold = ms;
    }

    /// What is waiting to be sent, in order: each batch is one send.
    pub fn take_batches(&mut self) -> Vec<Vec<Item>> {
        std::mem::take(&mut self.outbox)
    }

    pub(crate) fn now(&self) -> i64 {
        self.host.now()
    }

    pub(crate) fn say(&self, line: &str) {
        self.host.log(line);
    }

    pub(crate) fn tell_later(&mut self, items: Vec<Item>) {
        if !items.is_empty() {
            self.outbox.push(items);
        }
    }

    // ── What a phone sets ───────────────────────────────────────────────────────────────────────

    /// A phone says where its notifications go and what it wants to hear.
    pub fn register(&mut self, device_id: &str, target: &Value, prefs: &Value) -> Result<()> {
        let before = self.host.push(device_id);
        let clean = clean_target(target)?;
        // An Apple address belongs to one app on one phone. A phone that paired again (or whose old entry was never removed) leaves an
        // entry holding the same address: it would get every alert twice, one sealed with a key the phone no longer has.
        for device in self.host.devices() {
            let id = coerce(device.at("id"));
            if id == device_id {
                continue;
            }
            if let Some(other) = self.host.push(&id)
                && (other.at("token") == clean.at("token") || (clean.has("start") && other.at("start") == clean.at("start")))
            {
                self.host.set_push(&id, None);
            }
        }
        // The newest version this phone was told about stays: registering again doesn't tell it twice.
        let mut record = clean.as_object().cloned().unwrap_or_default();
        let kept = before.as_ref().map_or(Value::Null, |before| before.at("prefs").clone());
        record.insert("prefs".into(), clean_prefs(prefs, &kept));
        record.insert(
            "activities".into(),
            before.as_ref().map_or_else(|| json!({}), |before| if before.at("activities").is_null() { json!({}) } else { before.at("activities").clone() }),
        );
        if let Some(seen) = before.as_ref().map(|before| before.at("updateSeen")).filter(|seen| bk_base::json::truthy(seen)) {
            record.insert("updateSeen".into(), seen.clone());
        }
        if self.host.set_push(device_id, Some(Value::Object(record))) {
            self.host.changed();
        }
        Ok(())
    }

    /// A phone changes its choices.
    pub fn set_prefs(&mut self, device_id: &str, prefs: &Value) -> Result<()> {
        let Some(record) = self.host.push(device_id) else { return Err(Error::new("Turn notifications on first.")) };
        let mut next = record.as_object().cloned().unwrap_or_default();
        next.insert("prefs".into(), clean_prefs(prefs, record.at("prefs")));
        self.host.set_push(device_id, Some(Value::Object(next)));
        self.host.changed();
        Ok(())
    }

    /// A phone turns notifications off.
    pub fn unregister(&mut self, device_id: &str) {
        self.host.set_push(device_id, None);
        self.host.changed();
    }

    /// A Live Activity's own token for a chat, or none when the activity ended.
    pub fn set_activity(&mut self, device_id: &str, chat_id: &Value, token: &Value) -> Result<()> {
        let Some(record) = self.host.push(device_id) else { return Ok(()) };
        let Some(chat) = chat_id.as_str().filter(|chat| !chat.is_empty() && js::len(chat) <= 200) else { return Ok(()) };
        let mut activities: Vec<(String, Value)> =
            record.at("activities").as_object().map(|map| map.iter().map(|(key, value)| (key.clone(), value.clone())).collect()).unwrap_or_default();
        if token.is_null() {
            activities.retain(|(key, _)| key != chat);
        } else {
            let clean = js::string(token).to_lowercase();
            if !is_token(&clean) {
                return Err(Error::new(NOT_AN_ADDRESS));
            }
            activities.retain(|(key, _)| key != chat);
            activities.push((chat.to_owned(), clean.into()));
            // The oldest go first: a phone shows a few activities at most.
            while activities.len() > MAX_ACTIVITIES {
                activities.remove(0);
            }
        }
        let mut next = record.as_object().cloned().unwrap_or_default();
        next.insert("activities".into(), Value::Object(activities.into_iter().collect()));
        self.host.set_push(device_id, Some(Value::Object(next)));
        let key = format!("{device_id}:{chat}");
        self.sent.remove(&key);
        // The card's own address is known now (or the card is gone): no more guessing about it.
        self.started.remove(&key);
        if token.is_null() {
            self.stay(&key, false, device_id, chat);
        }
        // A turn may have moved on, or ended, while the phone was getting its token.
        if !token.is_null() {
            if chat.starts_with("bot:") || chat == ALL_CARD { self.soon() } else { self.catch_up(device_id, chat) }
        }
        Ok(())
    }

    /// A phone says whether the app is in front, and which chat it shows.
    pub fn set_presence(&mut self, device_id: &str, active: &Value, chat_id: &Value) {
        let was = self.front.get(device_id).is_some_and(|front| front.0);
        let active = active == &Value::Bool(true);
        self.front.insert(device_id.to_owned(), (active, chat_id.as_str().map(str::to_owned)));
        let now = self.now();
        self.seen.insert(device_id.to_owned(), now);
        // The phone drew its own cards while it was in front; from now on this computer does, starting with the whole card again:
        // what the phone drew is not what this computer last sent.
        if was && !active {
            let prefix = format!("{device_id}:");
            for (key, last) in &mut self.sent {
                if key.starts_with(&prefix) && !last.text.is_empty() {
                    last.text.clear();
                }
            }
            self.soon();
        }
    }

    /// Any call from a phone shows it is awake.
    pub fn heard(&mut self, device_id: &str) {
        let now = self.now();
        self.seen.insert(device_id.to_owned(), now);
    }

    /// A phone is gone: what is remembered of it goes.
    pub fn forget(&mut self, device_id: &str) {
        self.seen.remove(device_id);
        self.front.remove(device_id);
        let prefix = format!("{device_id}:");
        self.sent.retain(|key, _| !key.starts_with(&prefix));
        self.lingering.retain(|key, _| !key.starts_with(&prefix));
        let gone: Vec<String> = self.started.iter().filter(|key| key.starts_with(&prefix)).cloned().collect();
        for key in gone {
            self.started.remove(&key);
        }
        self.chimes.remove(device_id);
    }

    /// Keeps (or, with false, stops keeping) the time after which a finished turn's card is ended.
    pub(crate) fn stay(&mut self, key: &str, on: bool, device_id: &str, chat_id: &str) {
        self.lingering.remove(key);
        if on {
            let due = self.now() + ACTIVITY_LINGER_MS;
            self.stayed += 1;
            self.lingering.insert(key.to_owned(), (due, device_id.to_owned(), chat_id.to_owned(), self.stayed));
        }
    }

    /// What a device says is on its screen, when it is in front and was heard from lately.
    pub fn front_of(&self, device_id: &str) -> Option<Option<String>> {
        let front = self.front.get(device_id)?;
        (front.0 && self.now() - self.seen.get(device_id).copied().unwrap_or(0) <= PRESENT_MS).then(|| front.1.clone())
    }

    /// The app is open on that phone right now (and, with `chat_id`, showing that chat).
    pub fn present(&self, device_id: &str, chat_id: Option<&str>) -> bool {
        let Some(front) = self.front.get(device_id) else { return false };
        if !front.0 || self.now() - self.seen.get(device_id).copied().unwrap_or(0) > PRESENT_MS {
            return false;
        }
        chat_id.is_none_or(|chat| front.1.as_deref() == Some(chat))
    }

    /// What the phones part shows for a phone: its choices, never a token.
    pub fn view(&self, device_id: &str) -> Option<Value> {
        self.host.push(device_id).map(|record| record.at("prefs").clone())
    }

    /// For the desktop's own page.
    pub fn status(&self) -> Value {
        Value::Array(
            self.host
                .devices()
                .iter()
                .filter_map(|device| {
                    let id = coerce(device.at("id"));
                    let record = self.host.push(&id)?;
                    Some(json!({"deviceId": device.at("id"), "name": device.at("name"), "prefs": record.at("prefs")}))
                })
                .collect(),
        )
    }

    /// Ends a chat's card on a phone now, and forgets its address.
    pub fn end_activity(&mut self, device_id: &str, chat_id: &str) {
        let Some(record) = self.host.push(device_id) else { return };
        let Some(token) = record.at("activities").text(chat_id).filter(|token| !token.is_empty()).map(str::to_owned) else { return };
        let state = self.last_state(device_id, chat_id);
        let item = self.activity(&record, &token, "end", &state, &build::ActivityOptions { dismiss_in: Some(0), ..Default::default() });
        self.tell_later(vec![item]);
        let _ = self.set_activity(device_id, &Value::from(chat_id), &Value::Null);
    }

    /// What a chat's card was last told to show, for a push that only ends it.
    pub(crate) fn last_state(&self, device_id: &str, chat_id: &str) -> Value {
        let last = self.sent.get(&format!("{device_id}:{chat_id}"));
        if let Some(state) = last.and_then(|last| last.state.clone()) {
            return state;
        }
        if let Some(last) = last.filter(|last| !last.text.is_empty())
            && let Ok(state) = serde_json::from_str::<Value>(&last.text)
        {
            return state;
        }
        let now = self.now().div_euclid(1000);
        json!({"steps": 0, "startedAt": now, "phase": "done", "label": "Done", "finishedAt": now})
    }

    /// A chat's card as it is now, for a phone that has just said where the card's updates go: the turn may have moved on, or ended,
    /// while the phone was getting that address.
    pub(crate) fn catch_up(&mut self, device_id: &str, chat_id: &str) {
        let Some(record) = self.host.push(device_id) else { return };
        let Some(token) = record.at("activities").text(chat_id).filter(|token| !token.is_empty()).map(str::to_owned) else { return };
        if !record.at("prefs").truthy("activities") {
            return;
        }
        let state = self.host.snapshot();
        let runs = state.list("runs");
        if runs.iter().any(|run| run.at("chatId").as_str() == Some(chat_id) && run.text("status") == Some("Working")) {
            return self.soon();
        }
        // Nothing is running in the chat: its card is marked done, and ended after the usual while.
        let mut last: Option<&Value> = None;
        for run in runs.iter().filter(|run| run.at("chatId").as_str() == Some(chat_id)) {
            if last.is_none_or(|latest| js::to_number(run.at("time")) > js::to_number(latest.at("time"))) {
                last = Some(run);
            }
        }
        let done_run = last.filter(|run| run.text("status") != Some("Working"));
        let previews = bk_base::json::truthy(record.at("prefs").at("previews"));
        let done = activity_state(&state, chat_id, done_run, previews, self.now());
        let key = format!("{device_id}:{chat_id}");
        let now = self.now();
        self.sent.insert(key.clone(), Last { at: now, text: js::stringify(&done), over: Some(true), ..Default::default() });
        let item = self.activity(
            &record,
            &token,
            "update",
            &done,
            &build::ActivityOptions { urgent: true, stale_in: Some(ACTIVITY_LINGER_MS / 1000 + 60), ..Default::default() },
        );
        self.tell_later(vec![item]);
        self.stay(&key, true, device_id, chat_id);
    }

    // ── Timers ─────────────────────────────────────────────────────────────────────────────────

    /// The app's state changed. Looks a moment later, so a burst of changes is one look.
    pub fn soon(&mut self) {
        self.within(250);
    }

    /// Looks at the state in so many milliseconds, or when a look is due anyway.
    pub fn within(&mut self, ms: i64) {
        if !self.host.tells() {
            // Nobody hears of anything. Whoever is told next is told what happens from then on, as after a start.
            self.look_at = None;
            self.working = None;
            self.waits = None;
            self.widget_stamps = None;
            self.asked.clear();
            self.reminded.clear();
            self.mentioned.clear();
            return;
        }
        let at = self.now() + ms;
        self.look_at = Some(self.look_at.map_or(at, |due| due.min(at)));
    }

    /// When something is next due, in milliseconds: a look, the card timer, or the end of a finished turn's card. None when idle.
    pub fn due(&self) -> Option<i64> {
        [self.look_at, self.card_fire, self.lingering.values().map(|entry| entry.0).min()].into_iter().flatten().min()
    }

    /// Does what is due at `now`. Nothing that throws reaches the caller.
    pub fn tick(&mut self) {
        let now = self.now();
        if self.card_fire.is_some_and(|at| at <= now) {
            self.card_fire = None;
            self.soon();
        }
        let ending: Vec<(String, String)> = {
            let mut due: Vec<(&String, &Lingering)> = self.lingering.iter().filter(|(_, entry)| entry.0 <= now).collect();
            due.sort_by_key(|(_, entry)| (entry.0, entry.3));
            due.into_iter().map(|(_, entry)| (entry.1.clone(), entry.2.clone())).collect()
        };
        for (device, chat) in ending {
            self.lingering.remove(&format!("{device}:{chat}"));
            self.end_activity(&device, &chat);
        }
        if self.look_at.is_some_and(|at| at <= now) {
            self.look_at = None;
            self.look();
        }
    }

    /// Notes what is going on now, so nothing that is already there is announced. Called once, when the link starts.
    pub fn start(&mut self) {
        if self.host.tells() {
            self.look();
        }
    }

    /// Stops the look and the card timer.
    pub fn dispose(&mut self) {
        self.look_at = None;
        self.card_fire = None;
    }

    pub(crate) fn schedule_card_look(&mut self, next: i64, now: i64) {
        if self.card_fire.is_none() || next < self.card_at {
            self.card_at = next;
            self.card_fire = Some(now + (next - now).max(250));
        }
    }

    /// Whether a device wants to hear of this kind of thing, and of this bot.
    pub fn wants(&self, device: &Value, kind: &str, bot_id: Option<&Value>) -> bool {
        let Some(record) = self.host.push(&coerce(device.at("id"))) else { return false };
        // A choice a phone never made (one added since it registered) is the default.
        let prefs = record.at("prefs");
        let chosen = if prefs.at(kind).is_null() { default_bool(kind).map_or(Value::Null, Value::Bool) } else { prefs.at(kind).clone() };
        if chosen != Value::Bool(true) {
            return false;
        }
        if matches!(kind, "replies" | "routines" | "spaces") && bot_id.is_some_and(bk_base::json::truthy) && !allows_bot(prefs, bot_id) {
            return false;
        }
        true
    }

    /// Whether a chat's alerts go to a device: only to the chat's people, the one who started it and those invited.
    pub(crate) fn may_see_chat(&self, device: &Value, chat: Option<&Value>) -> bool {
        let chat = chat.filter(|chat| !chat.is_null());
        let member = device.truthy("memberId");
        if chat.is_some_and(|chat| chat.truthy("hostDispatch")) && (device.text("kind") == Some("gadget") || member) {
            return false;
        }
        let Some(chat) = chat else { return !member };
        let person = person_of(device);
        if let Some(known) = self.host.people(chat, &person) {
            return known;
        }
        let starter = if chat.truthy("createdBy") { coerce(chat.at("createdBy")) } else { "owner".to_owned() };
        starter == person
    }

    pub(crate) fn record_of(&self, device: &Value) -> Value {
        self.host.push(&coerce(device.at("id"))).unwrap_or(Value::Null)
    }

    pub(crate) fn stamp_of(&self, token: &str) -> i64 {
        self.stamps.iter().find(|(known, _)| known == token).map_or(0, |entry| entry.1)
    }

    /// The saved look of a bot.
    pub(crate) fn saved_look(&self, bot_id: &Value) -> Value {
        self.host.looks().at(&coerce_opt(Some(bot_id))).clone()
    }

    /// The compiled word pattern of a version a computer may name in an update notice.
    pub(crate) fn version_pattern() -> &'static Regex {
        static VERSION: std::sync::LazyLock<Regex> =
            std::sync::LazyLock::new(|| Regex::new(r"^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}(?:-[0-9A-Za-z.-]{1,40})?$").expect("a valid pattern"));
        &VERSION
    }
}
