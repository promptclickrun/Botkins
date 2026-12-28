//! What is sent: sealed alerts, Live Activity pushes, the cards of a phone, and the generic form an alert has when the relay is not
//! the person's own.

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bk_base::{Json, Map, Value, js, json, json::number};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

use super::{ACTIVITY_STALE_S, ACTIVITY_TYPE, Held, Item, Last, PUSH_AAD, PUSH_INFO, Push, PushHost};
use crate::cards::{self, ALL_CARD, BOT_NAME_MAX, CARD_AAD, CARD_STATUS_GAP_MS, Make, card_marks, card_over, default_look};
use crate::text::{banner_line, clip_text_of, coerce, coerce_opt};

/// The options of one push to a card.
#[derive(Default)]
pub(crate) struct ActivityOptions {
    pub urgent: bool,
    pub dismiss_in: Option<i64>,
    pub stale_in: Option<i64>,
    pub relevance: Option<i64>,
    pub alert: Option<Value>,
}

/// The options of one alert.
pub(crate) struct AlertOptions {
    pub urgent: bool,
    pub expiration: i64,
    pub collapse: Option<String>,
}

impl Default for AlertOptions {
    fn default() -> Self {
        Self { urgent: false, expiration: 900, collapse: None }
    }
}

fn hkdf(secret: &[u8], salt: &[u8], info: &str, length: usize) -> Vec<u8> {
    let mut out = vec![0u8; length];
    Hkdf::<Sha256>::new(Some(salt), secret).expand(info.as_bytes(), &mut out).expect("a valid HKDF length");
    out
}

fn hidden_step(step: &Value) -> bool {
    static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(tool_search|tool_get|toolsearch|tool_call)$").expect("a valid pattern"));
    HIDDEN.is_match(js::trim(&coerce_opt(step.get("name"))))
}

/// What a chat's Live Activity shows now. `previews` off keeps step names out of it.
pub fn activity_state(state: &Value, chat_id: &str, run: Option<&Value>, previews: bool, now: i64) -> Value {
    activity_for(state, chat_id, run, previews, now, None)
}

pub(super) fn activity_for(state: &Value, chat_id: &str, run: Option<&Value>, previews: bool, now: i64, member: Option<&str>) -> Value {
    // Older chat activities show only a generic waiting phase for ordinary approvals.
    // Worker requests also restrict that indication to the originating person.
    let asked = state.list("requests").iter().any(|request| {
        request.text("chatId") == Some(chat_id)
            && (!request.truthy("worker") || member.is_none_or(|person| bk_team::authorize::member_request(request, person)))
    });
    let steps: Vec<&Value> = run.map_or_else(Vec::new, |run| run.list("steps").iter().filter(|step| !hidden_step(step)).collect());
    let current = steps.iter().rev().find(|step| step.text("status") == Some("Running")).or(steps.last()).copied();
    let started_ms = run.map(|run| run.at("time")).filter(|time| !time.is_null()).map_or(now as f64, js::to_number);
    let started = (started_ms / 1000.0).floor();
    let mut out = Map::new();
    out.insert("steps".into(), steps.len().into());
    out.insert("startedAt".into(), number(started));
    let working = run.is_some_and(|run| run.text("status") == Some("Working"));
    if !working {
        let failed = run.is_some_and(|run| run.text("status") != Some("Completed"));
        let finished = run.map(|run| run.at("finished")).filter(|time| !time.is_null()).map_or(now as f64, js::to_number);
        out.insert("phase".into(), if failed { "failed" } else { "done" }.into());
        out.insert("label".into(), if failed { "Stopped" } else { "Done" }.into());
        // When it ended, so the card shows how long it took and stops counting.
        let ended = started.max((finished / 1000.0).floor());
        out.insert("finishedAt".into(), number(ended));
        return Value::Object(out);
    }
    let streaming = bk_base::json::truthy(state.at("streams").at(chat_id));
    let (phase, label): (&str, String) = if asked {
        ("needs-you", "Needs you".into())
    } else if streaming {
        ("working", "Writing".into())
    } else if let Some(step) = current {
        let said = banner_line(&coerce(if step.truthy("label") { step.at("label") } else { step.at("name") }), 180);
        let said = js::head(&said, 60).to_owned();
        ("working", if previews && !said.is_empty() { said } else { "Working".into() })
    } else {
        ("thinking", "Thinking".into())
    };
    out.insert("phase".into(), phase.into());
    out.insert("label".into(), label.into());
    Value::Object(out)
}

/// Whether `run` is a worker turn inside a delegated task chat whose task is created and reviewed by a bot ("one voice per job"). When
/// true, the worker's own completion or failure stays quiet because the reviewing creator bot's reply speaks to the person instead.
pub fn is_creator_reviewed_worker_run(run: &Value, chat: &Value, state: &Value) -> bool {
    if run.is_null() || chat.is_null() || state.is_null() {
        return false;
    }
    let tasks = state.list("tasks");
    if tasks.is_empty() {
        return false;
    }
    let by_id = |id: &Value| tasks.iter().find(|task| !task.is_null() && task.at("id") == id && !id.is_null());
    let task = if run.truthy("taskId") { by_id(run.at("taskId")) } else { None }
        .or_else(|| tasks.iter().find(|task| task.truthy("chatId") && task.at("chatId") == chat.at("id")));
    let Some(task) = task else { return false };
    // Only suppress worker turns in the task's own chat (never the reviewer or orchestrator bot's review turn).
    if task.truthy("chatId") && task.at("chatId") != chat.at("id") {
        return false;
    }
    if matches!(task.text("review"), Some("person" | "auto")) {
        return false;
    }
    let has_bot = |id: &Value| bk_base::json::truthy(id) && id.as_str() != Some("person") && state.list("bots").iter().any(|bot| bot.at("id") == id);
    let epic = {
        let mut seen = vec![task.at("id")];
        let mut at = if task.truthy("parentId") { by_id(task.at("parentId")) } else { None };
        let mut found = None;
        while let Some(parent) = at.filter(|parent| !seen.contains(&parent.at("id"))) {
            seen.push(parent.at("id"));
            if parent.text("kind") == Some("epic") {
                found = Some(parent);
                break;
            }
            at = if parent.truthy("parentId") { by_id(parent.at("parentId")) } else { None };
        }
        found
    };
    let candidates = [task.at("reviewerBotId"), task.at("orchestratorBotId"), epic.map_or(&Value::Null, |epic| epic.at("orchestratorBotId"))];
    if candidates.iter().any(|id| has_bot(id)) {
        return true;
    }
    task.text("review") == Some("creator") && has_bot(task.at("createdBy"))
}

/// Keeps ActivityKit's required fields and routing ids. Rebuilds the state rather than trying to enumerate every place a newer card
/// might put preview text.
fn generic_activity(item: &Item) -> Item {
    let aps = item.body.at("payload").at("aps");
    let content = aps.at("content-state");
    let label = match content.text("phase") {
        Some("thinking") => "Thinking",
        Some("waiting") => "Waiting",
        Some("needs-you") => "Needs you",
        Some("done") => "Done",
        Some("failed") => "Stopped",
        _ => "Working",
    };
    let mut state = Map::new();
    let take = |into: &mut Map, from: &Value, names: &[&str]| {
        for name in names {
            if from.has(name) {
                into.insert((*name).into(), from.at(name).clone());
            }
        }
    };
    take(&mut state, content, &["phase", "steps", "startedAt", "finishedAt"]);
    state.insert("label".into(), label.into());
    state.insert("previewsOff".into(), true.into());
    take(&mut state, content, &["v", "more", "working", "asking", "botkins", "stopped"]);
    if content.at("chats").is_array() {
        let rows: Vec<Value> = content
            .list("chats")
            .iter()
            .map(|chat| {
                let mut row = Map::new();
                take(&mut row, chat, &["id", "bot", "phase", "steps", "startedAt", "finishedAt"]);
                Value::Object(row)
            })
            .collect();
        state.insert("chats".into(), Value::Array(rows));
    }
    let mut next = aps.as_object().cloned().unwrap_or_default();
    next.insert("content-state".into(), Value::Object(state));
    if bk_base::json::truthy(aps.at("attributes")) {
        let attributes = aps.at("attributes");
        let mut kept = Map::new();
        take(&mut kept, attributes, &["chatId", "botId", "card"]);
        kept.insert("botName".into(), "Botkins".into());
        kept.insert("head".into(), "".into());
        kept.insert("palette".into(), "original".into());
        kept.insert("eyes".into(), "oval".into());
        kept.insert("colors".into(), json!([]));
        next.insert("attributes".into(), Value::Object(kept));
    }
    if bk_base::json::truthy(aps.at("alert")) {
        let mut alert = Map::new();
        alert.insert("title".into(), "Botkins".into());
        alert.insert("body".into(), label.into());
        take(&mut alert, aps.at("alert"), &["sound"]);
        next.insert("alert".into(), Value::Object(alert));
    }
    let mut body = item.body.as_object().cloned().unwrap_or_default();
    body.insert("payload".into(), json!({"aps": Value::Object(next)}));
    Item { body: Value::Object(body), route: item.route.clone() }
}

impl<H: PushHost> Push<H> {
    /// Derives the 32-byte push key for `device_id`, or none when the device is gone.
    pub fn push_key(&self, device_id: &str) -> Option<[u8; 32]> {
        let key = self.host.device_key(device_id)?;
        hkdf(&key, device_id.as_bytes(), PUSH_INFO, 32).try_into().ok()
    }

    /// Seals `content` for one phone: base64 of a random nonce and the ChaCha20-Poly1305 box. None when the phone is gone.
    pub fn seal(&self, device_id: &str, content: &Value, aad: &str) -> Option<String> {
        let key = self.push_key(device_id)?;
        let nonce: [u8; 12] = bk_base::random_bytes();
        let sealed = ChaCha20Poly1305::new_from_slice(&key)
            .ok()?
            .encrypt(&nonce.into(), Payload { msg: js::stringify(content).as_bytes(), aad: aad.as_bytes() })
            .ok()?;
        Some(STANDARD.encode([nonce.as_slice(), &sealed].concat()))
    }

    /// Seals `{ probe: 1 }` with the card's authentication for `device_id` and answers the 4-byte fingerprint of the key used (never the
    /// key itself), so phone diagnostics can check that the two sides agree.
    pub fn seal_test(&self, device_id: &str) -> bk_base::Result<Value> {
        let Some(key) = self.push_key(device_id) else { return Err(bk_base::Error::new("This device is not paired.")) };
        let sealed = self.seal(device_id, &json!({"probe": 1}), CARD_AAD);
        let fingerprint: String = Sha256::digest(key).iter().take(4).map(|byte| format!("{byte:02x}")).collect();
        Ok(json!({"sealed": sealed, "fingerprint": fingerprint, "aad": CARD_AAD, "deviceId": device_id, "serverId": self.host.server_id()}))
    }

    /// One sealed alert for a phone.
    pub(crate) fn alert(&self, device_id: &str, record: &Value, content: Value, options: &AlertOptions) -> Item {
        // No thread id and no default collapse id: iOS folds all Botkins alerts into one app-wide stack instead of splitting per chat or
        // replacing unread banners. Callers pass `collapse` only when a newer notice should replace an unread earlier one.
        let kind = content.text("k");
        let wake_chat = content.truthy("c") && matches!(kind, Some("reply" | "routine" | "mention"));
        let body = match kind {
            Some("request" | "reminder") => "A bot needs you",
            Some("task") => "A task needs you",
            Some("update") => "An update is available",
            Some("space") => "A space changed",
            _ => "New message",
        };
        let category = match kind {
            Some("request") => "botkins_request",
            Some("team") => "botkins_team",
            _ => "botkins_message",
        };
        let mut aps = Map::new();
        aps.insert("alert".into(), json!({"title": "Botkins", "body": body}));
        aps.insert("sound".into(), "default".into());
        aps.insert("mutable-content".into(), 1.into());
        if wake_chat {
            aps.insert("content-available".into(), 1.into());
        }
        aps.insert("interruption-level".into(), if options.urgent { "time-sensitive" } else { "active" }.into());
        aps.insert("category".into(), category.into());
        let mut item = Map::new();
        item.insert("token".into(), record.at("token").clone());
        item.insert("env".into(), record.at("env").clone());
        item.insert("type".into(), "alert".into());
        item.insert("priority".into(), 10.into());
        item.insert("expiration".into(), options.expiration.into());
        if let Some(collapse) = options.collapse.as_deref().filter(|collapse| !collapse.is_empty()) {
            item.insert("collapse".into(), URL_SAFE_NO_PAD.encode(hkdf(collapse.as_bytes(), device_id.as_bytes(), "botkins/push/collapse/v1", 24)).into());
        }
        let sealed = self.seal(device_id, &content, PUSH_AAD).map_or(Value::Null, Value::from);
        item.insert("payload".into(), json!({"aps": Value::Object(aps), "b": sealed}));
        let mut route = Map::new();
        for name in ["k", "c", "r", "nj", "ti", "s", "p", "g", "d"] {
            if content.has(name) {
                route.insert(name.into(), content.at(name).clone());
            }
        }
        if bk_base::json::truthy(content.at("a")) {
            let offer = content.at("a");
            let mut one = Map::new();
            for name in ["b", "r"] {
                if offer.has(name) {
                    one.insert(name.into(), offer.at(name).clone());
                }
            }
            route.insert("a".into(), Value::Object(one));
        }
        Item { body: Value::Object(item), route: Some((device_id.to_owned(), Value::Object(route))) }
    }

    /// One push to a chat's card. `stale_in` (seconds) is for a state that is meant to stay, such as "done"; `dismiss_in` (seconds) is
    /// how long an ended card stays.
    pub(crate) fn activity(&mut self, record: &Value, token: &str, event: &str, state: &Value, options: &ActivityOptions) -> Item {
        // Apple applies a card's pushes by their timestamp and drops one that isn't newer than the last. Two pushes in the same second
        // (the last "writing" and the "done") would lose the second one.
        let seconds = (self.now() + 999).div_euclid(1000).max(self.stamp_of(token) + 1);
        self.stamps.retain(|(known, _)| known != token);
        if event != "end" {
            self.stamps.push((token.to_owned(), seconds));
        }
        // The newest tokens are kept; a phone shows a few cards at most.
        while self.stamps.len() > 64 {
            self.stamps.remove(0);
        }
        let stale = options.stale_in.filter(|stale| *stale != 0);
        let mut aps = Map::new();
        aps.insert("timestamp".into(), seconds.into());
        aps.insert("event".into(), event.into());
        aps.insert("content-state".into(), state.clone());
        // Which card the Dynamic Island shows when there are several: the one that needs the person.
        if let Some(relevance) = options.relevance {
            aps.insert("relevance-score".into(), relevance.into());
        }
        if event == "end" {
            aps.insert("dismissal-date".into(), (seconds + options.dismiss_in.unwrap_or(240)).into());
        } else {
            aps.insert("stale-date".into(), (seconds + options.stale_in.unwrap_or(ACTIVITY_STALE_S)).into());
        }
        // Lights the screen and makes the sound, in place of a notification of its own.
        if let Some(alert) = &options.alert {
            let mut alert = alert.as_object().cloned().unwrap_or_default();
            alert.insert("sound".into(), "default".into());
            aps.insert("alert".into(), Value::Object(alert));
        }
        Item::plain(json!({
            "token": token,
            "env": record.at("env"),
            "type": "liveactivity",
            // Apple holds a priority 5 push back: an alert in one would come late.
            "priority": if options.urgent || options.alert.is_some() { 10 } else { 5 },
            "expiration": if stale.is_some() || event == "end" { 3600 } else { 120 },
            "payload": {"aps": Value::Object(aps)},
        }))
    }

    /// A push the phone doesn't show: it wakes the app for a moment.
    pub(crate) fn background(record: &Value, expiration: i64, wake: i64) -> Item {
        Item::plain(
            json!({"token": record.at("token"), "env": record.at("env"), "type": "background", "priority": 5, "expiration": expiration, "payload": {"aps": {"content-available": 1}, "w": wake}}),
        )
    }

    /// The generic form of an item, for a relay that is not the person's own: it carries no words of its own.
    pub(crate) fn generic_item(&self, item: &Item) -> Item {
        match item.kind() {
            "liveactivity" => generic_activity(item),
            "alert" => {
                let aps = item.body.at("payload").at("aps");
                let sealed = item.route.as_ref().and_then(|(device, route)| {
                    let mut content = Map::new();
                    content.insert("t".into(), aps.at("alert").at("title").clone());
                    content.insert("m".into(), aps.at("alert").at("body").clone());
                    for (name, value) in route.as_object().into_iter().flatten() {
                        content.insert(name.clone(), value.clone());
                    }
                    self.seal(device, &Value::Object(content), PUSH_AAD)
                });
                let mut payload = Map::new();
                payload.insert("aps".into(), aps.clone());
                if let Some(sealed) = sealed {
                    payload.insert("b".into(), sealed.into());
                }
                let mut body = item.body.as_object().cloned().unwrap_or_default();
                body.insert("payload".into(), Value::Object(payload));
                Item { body: Value::Object(body), route: item.route.clone() }
            }
            _ => item.clone(),
        }
    }

    /// Starts a Botkin's card from afar when a turn begins and the phone has none for it (the app is closed).
    pub(crate) fn start_card(&mut self, sends: &mut Vec<Item>, device: &Value, record: &Value, state: &Value, bot: Option<&Value>) {
        let Some(bot) = bot.filter(|bot| !bot.is_null()) else { return };
        let device_id = coerce(device.at("id"));
        let card_key = format!("bot:{}", coerce(bot.at("id")));
        let key = format!("{device_id}:{card_key}");
        let prefs = record.at("prefs");
        if !bk_base::json::truthy(prefs.at("activities"))
            || !record.truthy("start")
            || record.at("activities").truthy(&card_key)
            || self.started.has(&key)
            || self.present(&device_id, None)
        {
            return;
        }
        let previews = bk_base::json::truthy(prefs.at("previews"));
        let now = self.now();
        let visible = |chat: &Value| self.may_see_chat(device, Some(chat));
        let look = |_: &Value| None;
        let card = cards::bot_card_for(state, bot.text("id"), &Make::new(now as f64, previews, &visible, &look), device.filled("memberId"));
        let Some(card) = card else { return };
        self.started.add(key);
        // A Botkin with no saved look starts its card with the character the apps give it, not a blank face.
        let look =
            [bot.at("look").clone(), self.saved_look(bot.at("id"))].into_iter().find(|look| !look.is_null()).unwrap_or_else(|| default_look(bot.at("id")));
        let sealed = card.detail.as_ref().and_then(|detail| self.seal(&device_id, detail, CARD_AAD));
        // The name is in the attributes and the alert's title: both cut, so the push stays inside Apple's 4 KB.
        let name = clip_text_of(bot.at("name"), BOT_NAME_MAX);
        let name = if name.is_empty() { "Botkins".to_owned() } else { name };
        let mut content = card.state.as_object().cloned().unwrap_or_default();
        if let Some(sealed) = sealed {
            content.insert("sealed".into(), sealed.into());
        }
        sends.push(Item::plain(json!({
            "token": record.at("start"),
            "env": record.at("env"),
            "type": "liveactivity",
            "priority": 10,
            "expiration": 120,
            "payload": {"aps": {
                "timestamp": now.div_euclid(1000),
                "event": "start",
                "attributes-type": ACTIVITY_TYPE,
                "attributes": {
                    "chatId": "", "botId": bot.at("id"), "botName": name, "head": or_else(look.at("head"), ""), "palette": or_else(look.at("palette"), "original"),
                    "eyes": or_else(look.at("eyes"), "oval"), "colors": if look.at("colors").is_null() { json!([]) } else { look.at("colors").clone() }, "card": "bot",
                },
                "content-state": Value::Object(content),
                "relevance-score": card.relevance,
                "stale-date": now.div_euclid(1000) + ACTIVITY_STALE_S,
                "alert": {"title": name, "body": "Working on it"},
            }},
        })));
    }

    /// Brings the cards up to date on the phones that have one for all Botkins or one per Botkin. A change that matters (a chat needs the
    /// person, a chat ended, a new turn on a card) goes at once; steps, status and thinking at most every `CARD_STATUS_GAP_MS` at priority
    /// 5, and not while the phone is in front (it draws its own cards then). A card whose chats have all ended says so for the hold, then
    /// is ended, and its final state stays a few minutes; one with no chat left to show is ended at once. On the card for all Botkins,
    /// the first update that shows a new request, or that every chat has ended, carries an alert (the island opens, the sound plays);
    /// the request's notification is then not sent, and a finished turn's comes without a sound. Held notifications the card doesn't
    /// answer for are sent as they are.
    pub(crate) fn cards(&mut self, sends: &mut Vec<Item>, targets: &[Value], state: &Value, ended: &[(String, Option<Value>)]) {
        let now = self.now();
        let mut next: Option<i64> = None;
        let later = |at: i64, next: &mut Option<i64>| *next = Some(next.map_or(at, |soonest| soonest.min(at)));
        for device in targets {
            let device_id = coerce(device.at("id"));
            let record = self.record_of(device);
            let mut chimes: Vec<(String, Held)> = self.chimes.remove(&device_id).unwrap_or_default();
            let cards_kind = record.text("cards");
            if !matches!(cards_kind, Some("bots" | "all")) || !bk_base::json::truthy(record.at("prefs").at("activities")) {
                for held in chimes {
                    sends.push(held.1.alert);
                }
                continue;
            }
            let all = cards_kind == Some("all");
            let prefix = format!("{device_id}:");
            // A phone that moved to the card for all Botkins has its Botkins' cards ended.
            if all {
                let keys: Vec<String> = record.at("activities").as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();
                for key in keys.into_iter().filter(|key| key.starts_with("bot:")) {
                    self.end_activity(&device_id, &key);
                }
            }
            let ours = |key: &str| if all { key == ALL_CARD } else { key.starts_with("bot:") };
            let mut keys: Vec<String> = Vec::new();
            for key in record.at("activities").as_object().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
                if ours(&key) && !keys.contains(&key) {
                    keys.push(key);
                }
            }
            for key in self.started.iter().filter(|key| key.starts_with(&prefix)).map(|key| key[prefix.len()..].to_owned()) {
                if ours(&key) && !keys.contains(&key) {
                    keys.push(key);
                }
            }
            for card_key in keys {
                let key = format!("{prefix}{card_key}");
                let token = record.at("activities").text(&card_key).filter(|token| !token.is_empty()).map(str::to_owned);
                let previews = bk_base::json::truthy(record.at("prefs").at("previews"));
                let visible = |chat: &Value| self.may_see_chat(device, Some(chat));
                let look = |bot_id: &Value| {
                    let from_bot =
                        state.list("bots").iter().find(|bot| bot.at("id") == bot_id).map(|bot| bot.at("look").clone()).filter(|look| !look.is_null());
                    from_bot.or_else(|| Some(self.saved_look(bot_id)).filter(|look| !look.is_null()))
                };
                let card = cards::bot_card_for(
                    state,
                    if card_key == ALL_CARD { None } else { Some(&card_key[4..]) },
                    &Make::new(now as f64, previews, &visible, &look),
                    device.filled("memberId"),
                );
                if let Some(expires) = card.as_ref().and_then(|card| card.expires) {
                    later(expires as i64 + 100, &mut next);
                }
                let Some(token) = token else {
                    // A push started this card and the phone hasn't said where its updates go (the app was closed). Once every chat on it
                    // has ended, the app is woken for a moment: it brings the card up to date itself and tells this computer the address.
                    if self.started.has(&key) && card.as_ref().is_none_or(|card| card_over(&card.state)) {
                        self.started.remove(&key);
                        sends.push(Self::background(&record, 600, 1));
                    }
                    continue;
                };
                let Some(card) = card else {
                    self.end_activity(&device_id, &card_key);
                    continue;
                };
                let text = js::stringify(&json!([card.state, card.detail.clone().unwrap_or(Value::Null)]));
                let last = self.sent.get(&key).cloned();
                let over = card_over(&card.state);
                let content = |me: &Self| {
                    let sealed = card.detail.as_ref().and_then(|detail| me.seal(&device_id, detail, CARD_AAD));
                    let mut shown = card.state.as_object().cloned().unwrap_or_default();
                    if let Some(sealed) = sealed {
                        shown.insert("sealed".into(), sealed.into());
                    }
                    Value::Object(shown)
                };
                if over {
                    // Over since this look, or since before this computer knew the card (it just started, or the card's address came
                    // after a short turn): it shows so for a while first.
                    let Some(over_at) = last.as_ref().and_then(|last| last.over_at) else {
                        // Every chat on it has just ended: the card for all Botkins says so with its alert, and a finished turn's
                        // notification then comes without a second sound.
                        let rings =
                            card_key == ALL_CARD
                                && card.state.list("chats").iter().any(|chat| {
                                    ended.iter().any(|(id, bot)| Some(id.as_str()) == chat.text("id") && self.wants(device, "replies", bot.as_ref()))
                                })
                                && !self.present(&device_id, None);
                        let finished: Vec<String> = if card_key == ALL_CARD {
                            card.state
                                .list("chats")
                                .iter()
                                .filter_map(|chat| chat.text("id"))
                                .filter(|id| chimes.iter().any(|(chat, held)| chat == id && held.kind == "finish"))
                                .map(str::to_owned)
                                .collect()
                        } else {
                            Vec::new()
                        };
                        for chat in finished {
                            if let Some(at) = chimes.iter().position(|(id, _)| *id == chat) {
                                let (_, mut held) = chimes.remove(at);
                                if rings && let Some(aps) = held.alert.body.pointer_mut("/payload/aps").and_then(Value::as_object_mut) {
                                    aps.remove("sound");
                                }
                                sends.push(held.alert);
                            }
                        }
                        let stopped = card.state.list("chats").iter().any(|chat| chat.text("phase") == Some("failed"));
                        let alert = rings.then(|| json!({"title": "Botkins", "body": if stopped { "A chat stopped" } else { "All done" }}));
                        let shown = content(self);
                        self.sent.insert(
                            key.clone(),
                            Last {
                                at: now,
                                text,
                                state: Some(shown.clone()),
                                marks: Some(String::new()),
                                over: Some(true),
                                over_at: Some(now),
                                ..Default::default()
                            },
                        );
                        let item = self.activity(
                            &record,
                            &token,
                            "update",
                            &shown,
                            &ActivityOptions {
                                urgent: true,
                                relevance: Some(card.relevance),
                                alert,
                                stale_in: Some((self.over_hold + 999).div_euclid(1000) + 600),
                                ..Default::default()
                            },
                        );
                        sends.push(item);
                        later(now + self.over_hold + 50, &mut next);
                        continue;
                    };
                    if now - over_at >= self.over_hold {
                        let shown = content(self);
                        let item = self.activity(
                            &record,
                            &token,
                            "end",
                            &shown,
                            &ActivityOptions { urgent: true, relevance: Some(card.relevance), ..Default::default() },
                        );
                        sends.push(item);
                        let _ = self.set_activity(&device_id, &Value::from(card_key.as_str()), &Value::Null);
                        continue;
                    }
                    later(over_at + self.over_hold + 50, &mut next);
                    if last.as_ref().is_some_and(|last| last.text == text) {
                        continue;
                    }
                    let shown = content(self);
                    let mut kept = last.unwrap_or_default();
                    kept.at = now;
                    kept.text = text;
                    kept.state = Some(shown.clone());
                    self.sent.insert(key.clone(), kept);
                    let item = self.activity(
                        &record,
                        &token,
                        "update",
                        &shown,
                        &ActivityOptions {
                            relevance: Some(card.relevance),
                            stale_in: Some((self.over_hold + 999).div_euclid(1000) + 600),
                            ..Default::default()
                        },
                    );
                    sends.push(item);
                    continue;
                }
                if last.as_ref().is_some_and(|last| last.text == text) {
                    continue;
                }
                // A request, an end, a row coming or going, or a new title (a rename) goes at once; a status line alone waits for
                // CARD_STATUS_GAP_MS.
                let marks = card_marks(&card);
                // A card that said done and has a new turn to show changes at once. So does one the phone drew while it was in front
                // (set_presence emptied its text).
                let asking: Vec<String> = if card_key == ALL_CARD {
                    card.state
                        .list("chats")
                        .iter()
                        .filter(|chat| chat.text("phase") == Some("needs-you"))
                        .filter_map(|chat| chat.text("id"))
                        .filter(|id| chimes.iter().any(|(chat, held)| chat == id && held.kind == "request"))
                        .map(str::to_owned)
                        .collect()
                } else {
                    Vec::new()
                };
                let urgent = last.as_ref().is_none_or(|last| last.marks.as_deref() != Some(marks.as_str()) || last.over == Some(true) || last.text.is_empty())
                    || !asking.is_empty();
                if !urgent {
                    if self.present(&device_id, None) {
                        continue;
                    }
                    let wait = CARD_STATUS_GAP_MS - (now - last.as_ref().map_or(0, |last| last.at));
                    if wait > 0 {
                        later(now + wait + 50, &mut next);
                        continue;
                    }
                }
                chimes.retain(|(chat, _)| !asking.contains(chat));
                let alert = (!asking.is_empty()).then(|| json!({"title": "Botkins", "body": if asking.len() > 1 { format!("{} bots need you", asking.len()) } else { "A bot needs you".to_owned() }}));
                let shown = content(self);
                self.sent.insert(key.clone(), Last { at: now, text, state: Some(shown.clone()), marks: Some(marks), over: Some(false), ..Default::default() });
                let item =
                    self.activity(&record, &token, "update", &shown, &ActivityOptions { urgent, relevance: Some(card.relevance), alert, ..Default::default() });
                sends.push(item);
            }
            // A notification the card didn't make its sound for (a request it has no room for, a turn that ended while others still
            // work) is sent as it is.
            for held in chimes {
                sends.push(held.1.alert);
            }
        }
        // Nothing else may change before then: look again when a chat drops off, or a held-back update is due.
        if let Some(next) = next {
            self.schedule_card_look(next, now);
        }
    }
}

/// `value ?? fallback`.
fn or_else(value: &Value, fallback: &str) -> Value {
    if value.is_null() { Value::from(fallback) } else { value.clone() }
}
