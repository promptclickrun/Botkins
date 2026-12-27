//! Which day a bot dreams of and what the owner did that day (`pickDreamTargetDate`, `collectOwnerDayActivity`,
//! `findQuietClosableRepairs`, `pruneOldDreams` of `dreaming.mjs`).

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Json, Result, Value, js, json, time};
use bk_learning::text::{fold, repair_label, scrub};
use bk_memory::{
    files::is_safe_path,
    guard::{continuity_text_hash, is_bot_id, is_owner_only_chat},
};
use bk_models::usage::day_key;
use bk_state::{Chat, Message, Rows};

use super::{
    DREAM_MAX_NIGHTS, REPAIR_QUIET_CLOSE_MS,
    files::{daily_records, erased_hashes, safe_read},
};
use crate::{
    memory::{Env, holds_up_for, owner_lines, owner_typed, with_env},
    runner::{Upkeep, bot_written},
};

/// `YYYY-MM-DD` of a moment in a time zone; UTC when the zone is not one.
pub fn local_date_string(ts: i64, zone: &str) -> String {
    if time::zone(zone).is_some() { day_key(ts, Some(zone)) } else { time::iso(ts).chars().take(10).collect() }
}

/// The day before a `YYYY-MM-DD`, or nothing when it is not one.
pub fn previous_date_string(day: &str) -> String {
    if !is_day(day) {
        return String::new();
    }
    let Some(start) = time::parse(&format!("{day}T00:00:00.000Z")) else {
        // A day that does not exist rolls over as `Date.UTC` does; only well-formed days are given here.
        return String::new();
    };
    time::iso(start - 86_400_000).chars().take(10).collect()
}

/// `^\d{4}-\d{2}-\d{2}$`.
pub fn is_day(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10 && bytes.iter().enumerate().all(|(at, byte)| if at == 4 || at == 7 { *byte == b'-' } else { byte.is_ascii_digit() })
}

fn local_hour(ts: i64, zone: &str) -> i64 {
    if time::zone(zone).is_some() { i64::from(time::in_zone(ts, Some(zone)).hour()) % 24 } else { (ts.div_euclid(3_600_000)).rem_euclid(24) }
}

/// The relative path of a night's dream.
pub fn dream_rel_path(bot_id: &str, day: &str) -> String {
    format!("memory/{bot_id}/dreams/{day}.md")
}

fn set(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// A chat the owner has alone with this bot: no routine, task, panel, helper or channel.
fn is_personal_owner_chat(env: &Env, chat: &Chat, bot_id: &str) -> bool {
    if bot_id.is_empty() || (chat.bot_id != bot_id && !chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot_id))) {
        return false;
    }
    if ["temporary", "helper", "panelId", "proactiveCheck", "taskId", "workflowId", "channel"].iter().any(|key| set(&chat.field(key))) {
        return false;
    }
    if bk_core::people::is_routine_chat(chat) {
        return false;
    }
    is_owner_only_chat(env.ground, chat)
}

fn live_daily(env: &Env, bot_id: &str, day: &str, erased: &HashSet<String>, host_key: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let reviewable = std::cell::OnceCell::new();
    for rec in daily_records(&env.dir(), bot_id, day) {
        if set(rec.at("tombstone")) {
            continue;
        }
        if env.policy_on() && rec.number("learningEpoch") != Some(env.links.policy.epoch() as f64) {
            continue;
        }
        if !holds_up_for(env, &rec, &|chat, msg| reviewable.get_or_init(|| env.links.hill.review_filter(env.state, bot_id))(chat, msg)) {
            continue;
        }
        if rec.at("source").text("type") == Some("chat") {
            let chat = env.ground.chats().iter().find(|chat| Some(chat.id.as_str()) == rec.at("source").text("chatId"));
            if !chat.is_some_and(|chat| is_personal_owner_chat(env, chat, bot_id)) {
                continue;
            }
        }
        if !erased.is_empty() {
            let declared = rec.filled("textHash").is_some_and(|hash| erased.contains(hash));
            let computed = rec.filled("text").is_some_and(|text| erased.contains(&continuity_text_hash(text, host_key)));
            if declared || computed {
                continue;
            }
        }
        out.push(rec);
    }
    out
}

/// One message of a day's chat, as the dream reads it.
#[derive(Clone, Debug)]
pub struct DayMessage {
    pub owner: bool,
    pub index: usize,
    pub time: i64,
    pub text: String,
}

/// One chat of the day.
#[derive(Clone, Debug)]
pub struct DayChat {
    pub chat_id: String,
    pub title: String,
    pub messages: Vec<DayMessage>,
}

/// Every zone's midnight falls on one of these.
const QUARTER_MS: i64 = 15 * 60 * 1000;

/// Tells of moments whether they are on one of these days.
struct OnDays<'a> {
    days: Vec<&'a str>,
    zone: &'a str,
    /// Messages close together are of one day, and naming the day of a moment is the most of the work here.
    quarter: Option<(i64, bool)>,
}

impl<'a> OnDays<'a> {
    fn new(days: Vec<&'a str>, zone: &'a str) -> Self {
        Self { days, zone, quarter: None }
    }

    fn has(&mut self, time: i64) -> bool {
        let at = time.div_euclid(QUARTER_MS);
        match self.quarter {
            Some((held, same)) if held == at => same,
            _ => {
                let same = self.days.contains(&local_date_string(time, self.zone).as_str());
                self.quarter = Some((at, same));
                same
            }
        }
    }
}

/// The messages of yesterday and today in the owner's own chats with a bot, found among all that was ever said in them.
#[derive(Default)]
pub(crate) struct Lately(HashMap<String, Lines>);

/// The rows of a chat, and which of them to look at: each with what the dream shows of it, when that is made already.
#[derive(Clone)]
struct Lines {
    rows: Rows<Message>,
    at: Vec<(usize, Option<String>)>,
}

/// What the dream shows of a message: without secrets, and cut.
fn shown_text(message: &Message) -> String {
    let text = js::trim(message.text.as_deref().unwrap_or_default());
    if message.role == "user" {
        return js::head(&scrub(&owner_lines(text).join("\n")), 600).to_owned();
    }
    js::head(&scrub(text), 500).to_owned()
}

impl Lately {
    /// Looks for them. The state must not be held: it is only for the moment it takes to say which chats there are.
    pub(crate) fn look(upkeep: &Arc<Upkeep>, bot_id: &str, now: i64, zone: &str) -> Result<Self> {
        let chats: Vec<(String, Rows<Message>)> = with_env(upkeep, |env| {
            let own = env.ground.chats().iter().filter(|chat| is_personal_owner_chat(env, chat, bot_id));
            Ok(own.map(|chat| (chat.id.clone(), chat.messages.clone())).collect())
        })?;
        let today = local_date_string(now, zone);
        let yesterday = previous_date_string(&today);
        let mut days = OnDays::new(vec![&today, &yesterday], zone);
        let mut found = HashMap::new();
        for (id, rows) in chats {
            let lines: Vec<usize> = rows.scan_from(0).filter(|(_, message)| message.time.is_some_and(|time| days.has(time))).map(|(at, _)| at).collect();
            // From now on they are in memory with these rows.
            let at = lines.into_iter().map(|at| (at, rows.get(at).map(shown_text))).collect();
            found.insert(id, Lines { rows, at });
        }
        Ok(Self(found))
    }

    /// What to look at in a chat. When something in it changed since, that is all of it.
    fn of(&self, chat: &Chat) -> Lines {
        match self.0.get(&chat.id) {
            Some(lines) if lines.rows.version() == chat.messages.version() => lines.clone(),
            _ => Lines { rows: chat.messages.clone(), at: (0..chat.messages.len()).map(|at| (at, None)).collect() },
        }
    }
}

fn owner_chat_turns(env: &Env, bot_id: &str, day: &str, zone: &str, erased: &HashSet<String>, host_key: &str, lately: &Lately) -> (Vec<DayChat>, Vec<Value>) {
    let (mut turns, mut refs) = (Vec::new(), Vec::new());
    let reviewable = env.links.hill.review_filter(env.state, bot_id);
    let mut that_day = OnDays::new(vec![day], zone);
    let runs = std::cell::OnceCell::new();
    for chat in env.ground.chats() {
        if !is_personal_owner_chat(env, chat, bot_id) {
            continue;
        }
        let (mut owner_refs, mut messages) = (Vec::new(), Vec::new());
        let Lines { rows, at } = lately.of(chat);
        for (index, shown) in at {
            let Some(message) = rows.get(index) else { continue };
            let Some(time) = message.time else { continue };
            if !that_day.has(time) || !reviewable(chat, message) {
                continue;
            }
            let text = js::trim(message.text.as_deref().unwrap_or_default());
            if text.is_empty() || (!erased.is_empty() && erased.contains(&continuity_text_hash(text, host_key))) {
                continue;
            }
            if message.role == "user" {
                let run = message
                    .run_id
                    .as_deref()
                    .and_then(|id| runs.get_or_init(|| env.state.runs().iter().rev().map(|run| (run.id.as_str(), run)).collect::<HashMap<_, _>>()).get(id))
                    .map(|run| (*run).clone())
                    .unwrap_or_else(|| bk_state::Run { id: message.run_id.clone().unwrap_or_else(|| "archived".into()), ..bk_state::Run::default() });
                if bot_written(chat, &run, message, false).is_some() || !owner_typed(message) {
                    continue;
                }
                let text = shown.unwrap_or_else(|| shown_text(message));
                if text.is_empty() {
                    continue;
                }
                owner_refs.push(json!({"type": "chat", "chatId": chat.id.as_str(), "message": index, "messageTime": time, "botId": bot_id}));
                messages.push(DayMessage { owner: true, index, time, text });
            } else if message.role == "assistant" {
                if message.bot_id.as_deref().is_some_and(|id| !id.is_empty() && id != bot_id) {
                    continue;
                }
                messages.push(DayMessage { owner: false, index, time, text: shown.unwrap_or_else(|| shown_text(message)) });
            }
        }
        if !owner_refs.is_empty() {
            refs.extend(owner_refs);
            let title = if env.policy_on() {
                "Chat".to_owned()
            } else {
                js::head(&scrub(chat.title.as_deref().filter(|title| !title.is_empty()).unwrap_or("Chat")), 80).to_owned()
            };
            turns.push(DayChat { chat_id: chat.id.clone(), title, messages });
        }
    }
    (turns, refs)
}

/// Whether the owner did anything with this bot on a day.
pub(crate) fn has_owner_activity(env: &Env, bot_id: &str, day: &str, zone: &str, host_key: &str, lately: &Lately) -> bool {
    if !is_bot_id(bot_id) || day.is_empty() {
        return false;
    }
    let erased = erased_hashes(&env.dir(), host_key);
    if !live_daily(env, bot_id, day, &erased, host_key).is_empty() {
        return true;
    }
    !owner_chat_turns(env, bot_id, day, zone, &erased, host_key, lately).1.is_empty()
}

/// The day to dream of: yesterday when it has not been, else today for a late night or a direct run.
#[allow(clippy::too_many_arguments)]
pub(crate) fn pick_target_date(
    env: &Env,
    bot_id: &str,
    now: i64,
    zone: &str,
    allow_existing: bool,
    host_key: &str,
    trigger: &str,
    lately: &Lately,
) -> Option<String> {
    let today = local_date_string(now, zone);
    let yesterday = previous_date_string(&today);
    let dreamt = |day: &str| safe_read(&env.dir(), &dream_rel_path(bot_id, day)).is_some();
    let allow_today = trigger != "nightly" || local_hour(now, zone) < 6;
    let candidates: Vec<&String> = if allow_today { vec![&yesterday, &today] } else { vec![&yesterday] };
    for day in candidates {
        if !day.is_empty() && !dreamt(day) && has_owner_activity(env, bot_id, day, zone, host_key, lately) {
            return Some(day.clone());
        }
    }
    if allow_existing {
        for day in [&today, &yesterday] {
            if !day.is_empty() && has_owner_activity(env, bot_id, day, zone, host_key, lately) {
                return Some(day.clone());
            }
        }
    }
    None
}

/// What the owner did with a bot on a day.
pub struct DayActivity {
    pub date: String,
    pub used_daily_log: bool,
    pub daily_entries: Vec<Value>,
    pub turns: Vec<DayChat>,
    pub owner_refs: Vec<Value>,
    pub signals: Vec<Value>,
    pub erased: HashSet<String>,
}

pub(crate) fn owner_day_activity(env: &Env, bot_id: &str, day: &str, zone: &str, host_key: &str, lately: &Lately) -> DayActivity {
    let erased = erased_hashes(&env.dir(), host_key);
    let daily_entries = live_daily(env, bot_id, day, &erased, host_key);
    let (turns, owner_refs) = owner_chat_turns(env, bot_id, day, zone, &erased, host_key, lately);
    let owner_chats: HashSet<&str> = env.ground.chats().iter().filter(|chat| is_personal_owner_chat(env, chat, bot_id)).map(|chat| chat.id.as_str()).collect();
    let signals = env
        .links
        .hill
        .signals(bot_id)
        .into_iter()
        .filter(|signal| {
            if env.policy_on() && (signal.number("epoch") != Some(env.links.policy.epoch() as f64) || set(signal.at("lesson"))) {
                return false;
            }
            let Some(at) = signal.at("t").as_f64() else { return false };
            let chat = signal.get("chat").filter(|chat| !chat.is_null()).or_else(|| signal.get("chatId"));
            local_date_string(at as i64, zone) == day && chat.and_then(Value::as_str).is_some_and(|chat| owner_chats.contains(chat))
        })
        .filter(|signal| !(set(signal.at("text")) && signal.text("text").is_some_and(|text| erased.contains(&continuity_text_hash(text, host_key)))))
        .map(|signal| {
            let chat = signal.get("chat").filter(|chat| !chat.is_null()).or_else(|| signal.get("chatId")).cloned().unwrap_or(Value::Null);
            let shown = |key: &str, max: usize| match signal.at(key) {
                Value::Null => String::new(),
                other => js::head(&scrub(&js::string(other)), max).to_owned(),
            };
            json!({"t": signal.at("t").clone(), "chatId": chat, "kind": signal.at("kind").clone(), "costly": set(signal.at("costly")), "key": shown("key", 120), "text": shown("text", 200)})
        })
        .collect();
    DayActivity { date: day.to_owned(), used_daily_log: !daily_entries.is_empty(), daily_entries, turns, owner_refs, signals, erased }
}

/// Dreams past the last thirty nights go. Gives the names removed.
pub(crate) fn prune_old_dreams(env: &Env, bot_id: &str, max_nights: usize) -> Vec<String> {
    if !is_bot_id(bot_id) {
        return Vec::new();
    }
    let keep = if max_nights >= 1 { max_nights } else { DREAM_MAX_NIGHTS };
    let dir = env.dir().join("memory").join(bot_id).join("dreams");
    if !is_safe_path(&env.dir(), &dir, true) || !dir.exists() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file() && !kind.is_symlink()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.strip_suffix(".md").is_some_and(is_day))
        .collect();
    names.sort_by(|a, b| b.cmp(a));
    let mut removed = Vec::new();
    for name in names.into_iter().skip(keep) {
        let full = dir.join(&name);
        if is_safe_path(&env.dir(), &full, false) && std::fs::remove_file(&full).is_ok() {
            removed.push(name);
        }
    }
    removed
}

/// Open repairs that went seven days with no sign of the thing happening again.
pub(crate) fn quiet_closable_repairs(env: &Env, bot_id: &str, open: &[Value], now: i64) -> Vec<Value> {
    if open.is_empty() {
        return Vec::new();
    }
    let signals = env.links.hill.signals(bot_id);
    let mut closable = Vec::new();
    for repair in open {
        let Some(id) = repair.filled("id").filter(|_| repair.text("status") == Some("open")) else { continue };
        let Some(opened) = repair.text("openedAt").and_then(time::parse) else { continue };
        let mut last = opened;
        for signal in &signals {
            let Some(at) = signal.at("t").as_f64().filter(|at| *at > opened as f64) else { continue };
            let matches = if repair.text("label") == Some("repeated correction") {
                signal.text("kind") == Some("correction")
            } else {
                set(signal.at("costly")) && repair_label(&fold(signal.text("text").unwrap_or_default())) == repair.text("label")
            };
            if matches && at > last as f64 {
                last = at as i64;
            }
        }
        if now - last >= REPAIR_QUIET_CLOSE_MS {
            closable.push(json!({"id": id, "status": "repaired", "closedAt": time::iso(now), "changed": "Closed after 7 quiet days with no recurrence."}));
        }
    }
    closable
}
