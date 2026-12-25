//! One managed routine per bot and recipient: who a bot looks out for, their gate state, their routine, and what they are shown.
//!
//! Follows the first half of the `Proactive` class of `proactive.mjs`: settings, gates, routines, views, scope, snoozes,
//! receipts, the person's own switches and what they choose on an alert. The check itself (wake, prompt, decide, finish)
//! is in [`crate::check`].
//!
//! A bot looks out for several people: each has their own check, with their own scope, routine, gate state and
//! delivery, so what is built from one person's evidence reaches only that person.
//!
//! State is held only briefly and never across an `await`: methods that read take `&State`, those that change it
//! take `&mut State` (a held [`bk_core::Workspace::write`], which saves when it is dropped).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time};
use bk_core::people::person_name;
use bk_core::{Workspace, aside};
use bk_memory::ground::{Alone as NoNeighbours, Neighbours};
use bk_memory::live::{Effect, Effects, Live};
use bk_memory::preferences::{DEFAULT_PREFERENCES, PREFERENCES_FILE, TELL, merge_tell_me, section_text, set_section, upgrade_preferences};
use bk_memory::profile_files::{read_profile, write_profile};
use bk_state::{Chat, State};
use bk_team::proactive_rules::{Asked, proactive_chats, proactive_manages, proactive_patch, proactive_sees, proactive_start};
use parking_lot::Mutex;

use crate::hours::{active_day, day_of, next_eligible, pause_reason};
use crate::learning::learning_view;
use crate::outside::{Alone, Around};
use crate::settings::{bot_proactive_field, default_bot_proactive, migrate_proactive};
use crate::signals::Scope;
use crate::traces::{Store, append_trace};
use crate::util::num;
use crate::verifier::Upkeep;

/// The owner.
pub const OWNER: &str = "owner";
/// "Not now" on an alert: what it was about is not raised again for this long.
pub const SNOOZE: i64 = 24 * 60 * 60 * 1000;
/// How long the yes/no silence check may take. With no answer by then the alert is dropped.
pub const SILENCE_TIMEOUT: i64 = 60_000;
/// Says that this computer has the Proactive agent, for a window or phone to check before it shows it.
pub const PROACTIVE: &str = "proactive-agent-v2";
/// Says it learns from ratings.
pub const PROACTIVE_LEARNING: &str = "proactive-learning-v1";
/// A bot looks out for several people (`people`), waits for its setup steps (`setUp`), and an alert carries actions (`proactiveAct`).
pub const PROACTIVE_TEAM: &str = "proactive-team-v1";
/// The things a person may do with an alert.
pub const ACTIONS: [&str; 3] = ["take", "alternative", "later"];
/// How long what was seen is remembered.
pub const SEEN_DAYS: i64 = 14;
pub(crate) const LOG_SIZE: usize = 50;
pub(crate) const ALERTS_KEPT: usize = 30;

/// What the owner may read of one check, not written yet.
pub struct Trace {
    pub(crate) bot: String,
    pub(crate) input: Value,
    pub(crate) at: i64,
    /// Why a wake was skipped, when it was.
    pub(crate) skipped: Option<String>,
}

/// Takes the traces away again that were written while their bot was deleted with all its files.
fn clear_deleted(ws: &Workspace, bot: &str) {
    // Held, so that no bot of that id comes meanwhile.
    let state = ws.read();
    if state.bot(bot).is_none() && crate::traces::is_bot_id(bot) {
        let _ = Store { dir: ws.dir(), known: &|_| true }.clear(bot);
        // Only when it is empty.
        let _ = std::fs::remove_dir(ws.dir().join("memory").join(bot));
    }
}

/// The cron line of a check every `minutes`.
pub fn cron_every(minutes: i64) -> String {
    if minutes < 60 { format!("*/{minutes} * * * *") } else { format!("0 */{} * * *", minutes as f64 / 60.0) }
}

/// The name of the routine Botkins keeps for one bot and one person, within a routine name's 80 characters. It is never a
/// notification's title.
pub fn routine_name(bot_name: Option<&str>, person: &str, team: &Value) -> String {
    let who = if person == OWNER {
        "you".to_owned()
    } else {
        Some(person_name(team, person)).filter(|name| !name.is_empty()).unwrap_or_else(|| "a member".to_owned())
    };
    js::trim(js::head(&format!("{} looks out for {who}", bot_name.unwrap_or("This bot")), 80)).to_owned()
}

/// Compare completed sweeps, not ticks: the host may have slept through the whole window.
pub fn exited_quiet_hours(around: &dyn Around, quiet: &Value, last: i64, now: i64, zone: &str) -> bool {
    if !quiet.yes("enabled") || quiet.at("from") == quiet.at("to") {
        return false;
    }
    // The ordinary interval is at most 12 hours, so only these local dates can matter.
    let mut days = vec![day_of(now, zone)];
    let before = day_of(last, zone);
    if before != days[0] {
        days.push(before);
    }
    days.iter().any(|day| around.zoned_time(day, quiet.text("to").unwrap_or_default(), zone).is_some_and(|end| last < end && end <= now))
}

/// A person who may be handed the id of a chat, as the team document tells it.
fn person_value(person: &str) -> Value {
    Value::String(person.to_owned())
}

/// Bot configuration, one person's gate and the like are plain JSON in the state.
pub(crate) fn config<'a>(state: &'a State, bot: &str) -> Option<&'a Value> {
    state.settings().at("proactive").at("bots").get(bot)
}

pub(crate) fn held<'a>(state: &'a State, bot: &str, person: &str) -> Option<&'a Value> {
    state.key("proactive").at("bots").at(bot).at("people").get(person)
}

/// One person's gate state for a bot, made when first needed: what was raised, the last look around, today's alerts, the log.
pub(crate) fn gate_mut<'a>(state: &'a mut State, bot: &str, person: &str) -> &'a mut Value {
    let people = state.key_mut("proactive").object_mut("bots").object_mut(bot).object_mut("people");
    let gate = people.entry(person.to_owned()).or_insert_with(|| json!({}));
    if !gate.is_object() {
        *gate = json!({});
    }
    gate.object_mut("seen");
    gate.list_mut("log");
    gate
}

/// Every person's gate state, for every bot: `(bot, person)`.
pub(crate) fn gates(state: &State) -> Vec<(String, String)> {
    state
        .key("proactive")
        .at("bots")
        .as_object()
        .into_iter()
        .flatten()
        .flat_map(|(bot, held)| held.at("people").as_object().into_iter().flatten().map(move |(person, _)| (bot.clone(), person.clone())))
        .collect()
}

pub(crate) fn gate_at<'a>(state: &'a State, bot: &str, person: &str) -> &'a Value {
    held(state, bot, person).unwrap_or(&Value::Null)
}

/// How old a stamp is, against the clock.
fn older_than(at: &Value, now: i64, span: i64) -> bool {
    at.as_f64().is_some_and(|at| now as f64 - at > span as f64)
}

/// The Proactive agent: the state is in the workspace, what is only in memory is here.
pub struct Agent {
    pub(crate) around: Arc<dyn Around>,
    pub(crate) upkeep: Arc<dyn Upkeep>,
    pub(crate) neighbours: Arc<dyn Neighbours>,
    /// The people whose Feed Brief change already has a check queued.
    pub(crate) brief_queued: Mutex<HashSet<String>>,
    /// Why a bot's last wake was skipped, by bot; `None` once one went ahead.
    wake_blocks: Mutex<HashMap<String, Option<String>>>,
    status_cache: Mutex<HashMap<String, (String, Value)>>,
    geofences: Mutex<Vec<(String, Value)>>,
    /// The checks that are running, by run: what only lives in memory (reads, recall hits) goes with them.
    pub(crate) running: Mutex<HashMap<String, crate::check::Check>>,
    /// What a saved preferences file asks of the neighbours, which may need the state: kept for [`Agent::replay`].
    later: Mutex<Vec<Effect>>,
}

impl Agent {
    pub(crate) fn new(around: Arc<dyn Around>, upkeep: Arc<dyn Upkeep>, neighbours: Arc<dyn Neighbours>) -> Self {
        Agent {
            around,
            upkeep,
            neighbours,
            brief_queued: Mutex::new(HashSet::new()),
            wake_blocks: Mutex::new(HashMap::new()),
            status_cache: Mutex::new(HashMap::new()),
            geofences: Mutex::new(Vec::new()),
            running: Mutex::new(HashMap::new()),
            later: Mutex::new(Vec::new()),
        }
    }

    /// Saves a bot's preferences file over `before`, while the caller holds the state.
    pub(crate) fn save_preferences(&self, ground: &Live, bot: &str, text: &str, before: &str) -> std::result::Result<(), String> {
        let effects = Effects::new(&*self.neighbours);
        write_profile(ground, &effects, bot, PREFERENCES_FILE, text, Some(before))?;
        self.later.lock().extend(effects.asked());
        Ok(())
    }

    /// Asks the neighbours for what the saves asked. Call it with no state held.
    pub fn replay(&self, ws: &Workspace) {
        let asked = std::mem::take(&mut *self.later.lock());
        if !asked.is_empty() {
            // The apps show "Tell me about" from the file: a save of it alone changes what they hold, with no change of the state.
            ws.notices.mark("proactive");
        }
        for effect in asked {
            match effect {
                Effect::ReleaseBotSessions { bot_id, busy } => self.neighbours.release_bot_sessions(&bot_id, busy),
                Effect::StaleForBot(bot) => self.neighbours.stale_for_bot(&bot),
                Effect::ScheduleVoiceContext(bot) => self.neighbours.schedule_voice_context(&bot),
                // A profile file's save asks for nothing else.
                _ => {}
            }
        }
    }

    /// An agent with nothing around it, for tests.
    #[doc(hidden)]
    pub fn alone() -> Self {
        struct Nothing;
        impl Upkeep for Nothing {
            fn resolve_model<'a>(&'a self, _bot: &'a str, _pass: &'a Value) -> crate::util::Fut<'a, Result<Option<Value>, Error>> {
                Box::pin(async { Ok(None) })
            }
            fn run_pass<'a>(
                &'a self,
                _call: &'a crate::verifier::PassCall<'a>,
                _request: &'a crate::verifier::PassRequest,
            ) -> crate::util::Fut<'a, Result<crate::verifier::PassReply, Error>> {
                Box::pin(async { Err(Error::new("No model.")) })
            }
        }
        Agent::new(Arc::new(Alone), Arc::new(Nothing), Arc::new(NoNeighbours))
    }

    // ── Settings of the computer, of a bot and of a person ──

    /// The state, brought to the current shape. Saved in an earlier shape (one bot was the agent, then one person per bot),
    /// it is brought over once.
    pub fn migrate(&self, state: &mut State) {
        let (settings, held) = migrate_proactive(state.settings().at("proactive"), state.key("proactive"));
        state.settings_mut().put("proactive", settings);
        *state.key_mut("proactive") = held;
    }

    /// Who is shown the chats of an agent: "main" or "new".
    pub fn chat_mode(&self, state: &State, person: &str) -> &'static str {
        if state.key("proactive").list("newChatPeople").iter().any(|who| who.as_str() == Some(person)) { "new" } else { "main" }
    }

    /// Sets where a person's alerts go: their Main chat, or a new chat every time.
    pub fn set_chat_mode(&self, state: &mut State, mode: &str, person: &str) -> Result<()> {
        if mode != "main" && mode != "new" {
            return Err(Error::new("Choose Main chat or New chat every time."));
        }
        let mut people: Vec<Value> = state.key("proactive").list("newChatPeople").to_vec();
        let at = people.iter().position(|who| who.as_str() == Some(person));
        match (mode, at) {
            ("new", None) => people.push(person_value(person)),
            ("main", Some(at)) => {
                people.remove(at);
            }
            _ => {}
        }
        state.key_mut("proactive").put("newChatPeople", people);
        Ok(())
    }

    /// The chat an alert goes in, resolved only at delivery: setup and silent wakes never create a chat.
    pub fn chat_target(&self, state: &mut State, bot: &str, person: &str) -> Result<String> {
        if self.chat_mode(state, person) == "main" {
            let main = self.around.main_chat(state, bot, person)?;
            // A link from before private Main chats could still hold an invitation.
            if !self.around.invited(state, &main) {
                return Ok(main);
            }
        }
        let name = state.bot(bot).map(|bot| bot.name.clone()).ok_or_else(|| Error::new("Unknown bot"))?;
        self.around.create_chat(state, bot, &format!("Signal from {name}"), (person != OWNER).then_some(person))
    }

    /// The computer's switch.
    pub fn master(&self, state: &State) -> bool {
        state.settings().at("proactive").yes("enabled")
    }

    pub fn zone(&self, state: &State) -> String {
        bk_talk::time_location::resolve_owner_host_time_zone(state.settings(), Some(&time::local_zone())).zone
    }

    /// Whether a bot may look out for a person: the owner always, a member while their role sees the bot.
    pub fn eligible(&self, ws: &Workspace, person: &str, bot: &str) -> bool {
        person == OWNER || proactive_sees(Some(&ws.team()), Some(&person_value(person)), Some(&json!(bot)))
    }

    /// Whether a person may set a bot's agent up and change what its people share: the owner, or a member whose role manages the bot.
    pub fn manages(&self, ws: &Workspace, person: &str, bot: &str) -> bool {
        person == OWNER || proactive_manages(Some(&ws.team()), Some(&person_value(person)), Some(&json!(bot)))
    }

    /// Whether a bot's check for one person runs now: the computer's switch is on, the bot's is, its setup steps were
    /// finished, that person is on, and their role still sees the bot.
    pub fn active(&self, ws: &Workspace, state: &State, bot: &str, person: &str) -> bool {
        let Some(config) = config(state, bot) else { return false };
        self.master(state) && config.yes("enabled") && config.yes("setUp") && config.at("people").at(person).yes("on") && self.eligible(ws, person, bot)
    }

    /// The routine entry Botkins keeps for a bot and a person, with its chat.
    pub fn routine<'a>(&self, state: &'a State, bot: &str, person: &str) -> Option<(&'a Chat, &'a Value)> {
        let id = held(state, bot, person)?.filled("chatId")?;
        let chat = state.chat(id)?;
        let entry = chat.schedules.iter().flatten().find(|entry| entry.truthy("routine") && entry.truthy("proactive"))?;
        Some((chat, entry))
    }

    /// Whose routine a chat is: `(bot, person)` when Botkins keeps it for a bot's agent.
    pub fn owns(&self, state: &State, chat: &Chat) -> Option<(String, String)> {
        let person = chat.person();
        (held(state, &chat.bot_id, person)?.text("chatId") == Some(chat.id.as_str())).then(|| (chat.bot_id.clone(), person.to_owned()))
    }

    /// The chats Botkins keeps for the agents' routines: nobody's to hear of.
    pub fn own_chats(&self, state: &State) -> HashSet<String> {
        gates(state).into_iter().filter_map(|(bot, person)| held(state, &bot, &person)?.filled("chatId").map(str::to_owned)).collect()
    }

    /// Takes one person out of a bot's agent: their gate state and routine. The routine's chat keeps its history.
    pub fn drop_person(&self, state: &mut State, bot: &str, person: &str) {
        if person == OWNER {
            self.wake_blocks.lock().remove(bot);
        }
        let chat = self.routine(state, bot, person).map(|(chat, _)| chat.id.clone());
        if let Some(chat) = chat.and_then(|id| state.chat_mut(&id))
            && let Some(schedules) = chat.schedules.as_mut()
        {
            schedules.retain(|entry| !entry.truthy("proactive"));
        }
        if let Some(bots) = state.key_mut("proactive").get_mut("bots").and_then(Value::as_object_mut) {
            if let Some(people) = bots.get_mut(bot).and_then(|bot| bot.get_mut("people")).and_then(Value::as_object_mut) {
                people.shift_remove(person);
            }
            if let Some(receipts) = bots.get_mut(bot).and_then(|bot| bot.get_mut("recommendations")).and_then(Value::as_object_mut) {
                receipts.shift_remove(person);
            }
        }
    }

    /// Takes a bot's settings, everyone's gate state and every routine away.
    pub fn drop_bot(&self, state: &mut State, bot: &str) {
        self.wake_blocks.lock().remove(bot);
        let people: Vec<String> =
            state.key("proactive").at("bots").at(bot).at("people").as_object().into_iter().flatten().map(|(person, _)| person.clone()).collect();
        for person in people {
            self.drop_person(state, bot, &person);
        }
        if let Some(bots) = state.key_mut("proactive").get_mut("bots").and_then(Value::as_object_mut) {
            bots.shift_remove(bot);
        }
        if let Some(bots) = state.settings_mut().get_mut("proactive").and_then(|settings| settings.get_mut("bots")).and_then(Value::as_object_mut) {
            bots.shift_remove(bot);
        }
    }

    /// Brings every routine in step with its settings: one for each person a set-up bot looks out for, with the bot's cadence,
    /// that person's destination and whether they are notified; paused while the computer's switch, the bot's or the person's
    /// is off, or their role no longer sees the bot. A bot that was deleted loses its settings, and a person who was taken out
    /// loses their routine.
    pub fn sync(&self, ws: &Workspace, state: &mut State, now: i64) {
        let mut ids: Vec<String> = state.settings().at("proactive").at("bots").as_object().into_iter().flatten().map(|(id, _)| id.clone()).collect();
        for (id, _) in state.key("proactive").at("bots").as_object().into_iter().flatten() {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        for id in ids {
            // One bot that can't be brought in step is left for the next look: the others still are.
            if let Err(error) = self.sync_bot(ws, state, &id, now) {
                tracing::warn!(bot = id, "Proactive routine: {error}");
            }
        }
    }

    /// Whether every routine agrees with its settings as they stand now: false when a role or the team changed, a bot was
    /// renamed, or a saved routine still has an earlier name, until `sync`. It changes and saves nothing, so the scheduler can
    /// ask often.
    pub fn in_step(&self, ws: &Workspace, state: &State) -> bool {
        let team = ws.team();
        let mut zone: Option<String> = None;
        for (bot_id, config) in state.settings().at("proactive").at("bots").as_object().into_iter().flatten() {
            let Some(bot) = state.bot(bot_id) else { return false };
            for (person, _) in config.at("people").as_object().into_iter().flatten() {
                let found = self.routine(state, bot_id, person);
                let active = self.active(ws, state, bot_id, person);
                if active != found.is_some_and(|(_, entry)| !entry.no("enabled")) {
                    return false;
                }
                if let Some((_, entry)) = found.filter(|_| active) {
                    let zone = zone.get_or_insert_with(|| self.zone(state));
                    if entry.text("name") != Some(routine_name(Some(&bot.name), person, &team).as_str()) || entry.text("timezone") != Some(zone.as_str()) {
                        return false;
                    }
                }
            }
        }
        true
    }

    fn sync_bot(&self, ws: &Workspace, state: &mut State, bot: &str, now: i64) -> Result<()> {
        if config(state, bot).is_none() || state.bot(bot).is_none() {
            self.drop_bot(state, bot);
            return Ok(());
        }
        let config_people: Vec<String> = config(state, bot)
            .map(|config| config.at("people").as_object().into_iter().flatten().map(|(person, _)| person.clone()).collect())
            .unwrap_or_default();
        let gate_people: Vec<String> =
            state.key("proactive").at("bots").at(bot).at("people").as_object().into_iter().flatten().map(|(person, _)| person.clone()).collect();
        for person in gate_people.iter().filter(|person| !config_people.contains(person)) {
            self.drop_person(state, bot, person);
        }
        for person in &config_people {
            self.sync_person(ws, state, bot, person, now)?;
        }
        Ok(())
    }

    /// Where one person's alerts go: the bot's choice, or their chat when their role has no Feed.
    pub fn deliver_for(&self, ws: &Workspace, config: &Value, person: &str) -> String {
        let deliver = config.text("deliver").unwrap_or("chat");
        if deliver == "feed" && person != OWNER && !bk_core::people::member_can_spaces(&ws.team(), person, "view") {
            "chat".to_owned()
        } else {
            deliver.to_owned()
        }
    }

    fn sync_person(&self, ws: &Workspace, state: &mut State, bot_id: &str, person: &str, now: i64) -> Result<()> {
        let Some(config) = config(state, bot_id).cloned() else { return Ok(()) };
        let created_by = (person != OWNER).then_some(person);
        let mut found = self.routine(state, bot_id, person).map(|(chat, _)| (chat.id.clone(), chat.created_by.clone()));
        if let Some((chat_id, maker)) = found.clone().filter(|(_, maker)| maker.as_deref() != created_by) {
            // A routine in someone else's chat is not this person's: the chat keeps its history but is no longer the agent's.
            let _ = maker;
            if let Some(schedules) = state.chat_mut(&chat_id).and_then(|chat| chat.schedules.as_mut()) {
                schedules.retain(|entry| !entry.truthy("proactive"));
            }
            gate_mut(state, bot_id, person).drop_field("chatId");
            found = None;
        }
        if !self.active(ws, state, bot_id, person) {
            if let Some(entry) = found.and_then(|(chat, _)| entry_mut(state, &chat))
                && !entry.no("enabled")
            {
                entry.put("enabled", false);
            }
            return Ok(());
        }
        let bot_name = state.bot(bot_id).map(|bot| bot.name.clone()).unwrap_or_default();
        let name = routine_name(Some(&bot_name), person, &ws.team());
        let zone = self.zone(state);
        let deliver = json!({"to": self.deliver_for(ws, &config, person)});
        let every = config.whole("every").unwrap_or(30);
        let fields = json!({
            "name": name,
            "prompt": format!("Botkins writes this run's instructions each time {bot_name} checks."),
            "cadence": {"kind": "custom", "cron": cron_every(every)},
            "timezone": zone,
            "deliver": deliver,
            "botId": bot_id,
        });
        let chat_id = match found {
            Some((chat_id, _)) => chat_id,
            None => {
                let chat_id = self.around.routine_create(state, &fields, now, created_by)?;
                gate_mut(state, bot_id, person).put("chatId", chat_id.clone());
                // The routine that was just made has one schedule, and it is the agent's.
                if let Some(entry) = state.chat_mut(&chat_id).and_then(|chat| chat.schedules.as_mut()).and_then(|entries| entries.first_mut()) {
                    entry.put("proactive", true);
                }
                chat_id
            }
        };
        let stale = state
            .chat(&chat_id)
            .and_then(|chat| chat.schedules.iter().flatten().find(|entry| entry.truthy("routine") && entry.truthy("proactive")))
            .is_some_and(|entry| {
                entry.text("cron") != fields.at("cadence").text("cron")
                    || entry.text("timezone") != Some(zone.as_str())
                    || entry.text("name") != Some(name.as_str())
                    || entry.number("openingAt").is_some_and(|at| at > now as f64)
            });
        if stale {
            let more = self.around.routine_fields(&fields, now);
            if let Some(entry) = entry_mut(state, &chat_id) {
                for (key, value) in more.as_object().into_iter().flatten() {
                    entry.put(key, value.clone());
                }
            }
            if let Some(chat) = state.chat_mut(&chat_id) {
                chat.title = Some(format!("Routine · {name}"));
            }
        }
        let silent = config.at("people").at(person).no("notify");
        if let Some(entry) = entry_mut(state, &chat_id) {
            entry.put("deliver", deliver);
            // "Who gets notified": a person with notify off still gets the alert, with no notification.
            if silent {
                entry.put("notify", false);
            } else {
                entry.drop_field("notify");
            }
            if entry.no("enabled") {
                entry.put("enabled", true);
            }
        }
        self.schedule_opening(ws, state, bot_id, &chat_id, now);
        Ok(())
    }

    /// Keep the managed clock ticking when closed so a skip is observable. A narrow window between cron ticks must still get a
    /// wake, without a second timer or another routine.
    pub fn schedule_opening(&self, _ws: &Workspace, state: &mut State, bot: &str, chat_id: &str, now: i64) {
        let Some(entry) = entry_mut(state, chat_id) else { return };
        entry.drop_field("openingAt");
        let next_at = entry.number("nextAt");
        let Some(next_at) = next_at.filter(|at| *at > now as f64) else { return };
        let Some(config) = config(state, bot).cloned() else { return };
        if !config.at("activeHours").yes("enabled") {
            return;
        }
        let zone = self.zone(state);
        let quiet = state.settings().at("notifications").at("quietHours").clone();
        let quiet = quiet.as_object().is_some().then_some(&quiet);
        if pause_reason(Some(config.at("activeHours")), quiet, now, &zone).is_none() {
            return;
        }
        let Some(opening) = next_eligible(&config, quiet, now, &zone) else { return };
        if (opening as f64) < next_at
            && let Some(entry) = entry_mut(state, chat_id)
        {
            entry.put("nextAt", opening);
            entry.put("openingAt", opening);
        }
    }

    /// Whether this bot is inside the hours the person set.
    pub fn in_hours(&self, state: &State, bot: &str, now: i64) -> bool {
        let Some(hours) = config(state, bot).map(|config| config.at("activeHours")).filter(|hours| hours.yes("enabled")) else { return true };
        active_day(hours, now, &self.zone(state)).is_some()
    }

    /// What the check's status is shown as: its zone, why it is paused or when it runs next.
    pub fn check_status(&self, ws: &Workspace, state: &State, bot: &str, person: &str, now: i64, zone: &str) -> Value {
        let Some((chat, entry)) = self.routine(state, bot, person).filter(|(_, entry)| !entry.no("enabled")).filter(|_| self.active(ws, state, bot, person))
        else {
            return json!({"zone": zone, "paused": "off"});
        };
        if ws.active.has(&chat.id) {
            return json!({"zone": zone, "paused": "busy"});
        }
        let config = config(state, bot).cloned().unwrap_or(Value::Null);
        let quiet_value = state.settings().at("notifications").at("quietHours");
        let quiet = quiet_value.as_object().is_some().then_some(quiet_value);
        let hours = config.at("activeHours");
        if !hours.yes("enabled") && !quiet.is_some_and(|quiet| quiet.yes("enabled")) {
            let mut status = json!({"zone": zone});
            if let Some(next_at) = entry.get("nextAt") {
                status.put("nextAt", next_at.clone());
            }
            return status;
        }
        // Snapshots can be requested on every streamed token. Only solve a window once per minute.
        let key = json!([zone, now.div_euclid(60_000), entry.get("nextAt"), config.at("every"), hours, quiet]).to_string();
        if let Some((held, status)) = self.status_cache.lock().get(&chat.id)
            && *held == key
        {
            return status.clone();
        }
        let paused = pause_reason(Some(hours), quiet, now, zone);
        let start = if paused.is_some() && hours.yes("enabled") { now } else { (entry.whole("nextAt").unwrap_or(0)).max(now) };
        let next_at = next_eligible(&config, quiet, start, zone);
        let mut status = json!({"zone": zone});
        if let Some(paused) = paused {
            status.put("paused", paused);
        }
        if let Some(next_at) = next_at {
            status.put("nextAt", next_at);
        }
        self.status_cache.lock().insert(chat.id.clone(), (key, status.clone()));
        status
    }

    /// Changes a bot's Proactive agent for `by`: "owner", or the team member who asks (the link has checked that their role sees
    /// the bot; the team is checked again here). `patch` changes only what it names. The rule itself is `proactive_patch`
    /// (the link's `proactive-rules.mjs`, which the demo computer uses too). Gives the bot's entry as `by` is shown it.
    pub fn set_bot(&self, ws: &Arc<Workspace>, state: &mut State, bot_id: &str, patch: &Value, by: &str) -> Result<Value> {
        if state.bot(bot_id).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        let team = ws.team();
        let held_config = config(state, bot_id).cloned();
        let member = by != OWNER;
        if member && !proactive_sees(Some(&team), Some(&person_value(by)), Some(&json!(bot_id))) {
            return Err(Error::new("Your team role can't see this bot."));
        }
        let mut patch = patch.clone();
        if patch.is_null() {
            if !member {
                self.drop_bot(state, bot_id);
                return Ok(Value::Null);
            }
            if held_config.as_ref().is_none_or(|config| config.at("people").at(by).is_null()) {
                return Ok(if held_config.is_some() { self.view(ws, state, bot_id, by, time::now_ms(), &self.zone(state)) } else { Value::Null });
            }
            patch = json!({"people": {by: null}});
        }
        // A bot a member sets up never looks around the computer's own accounts, and tasks are the owner's alone.
        let start = held_config.clone().unwrap_or_else(|| proactive_start(Some(&default_bot_proactive()), Some(&person_value(by))));
        let by_value = person_value(by);
        let bot_value = json!(bot_id);
        let change = proactive_patch(&Asked { patch: Some(&patch), start: Some(&start), by: Some(&by_value), team: Some(&team), bot_id: Some(&bot_value) })?;
        let mut base = start.clone();
        for name in &change.cleared {
            base.drop_field(name);
        }
        let mut next = bot_proactive_field(&Value::Object(change.set), &base)?;
        // The rules live in PROACTIVE_PREFERENCES.md now. A device from before it still sends them as `instructions`: they become
        // the file's "Tell me about", and the saved string stays empty.
        if let Some(rules) = patch.text("instructions")
            && js::trim(rules) != self.rules_of(ws, state, bot_id)
        {
            self.replace_rules(ws, state, bot_id, rules)?;
        }
        next.put("instructions", "");
        state.settings_mut().object_mut("proactive").object_mut("bots").insert(bot_id.to_owned(), next.clone());
        let watches_context = next.list("watch").iter().any(|item| item.as_str() == Some("context"));
        let sweeps = next.whole("sweepHours").unwrap_or(0) > 0;
        let people: Vec<String> =
            state.key("proactive").at("bots").at(bot_id).at("people").as_object().into_iter().flatten().map(|(person, _)| person.clone()).collect();
        for person in people {
            let gate = gate_mut(state, bot_id, &person);
            if !watches_context {
                gate.drop_field("contextKey");
            }
            let review = gate.at("review").clone();
            if (!watches_context && !review.list("refs").is_empty()) || (!sweeps && review.truthy("tools")) {
                gate.drop_field("review");
            }
        }
        self.sync_bot(ws, state, bot_id, time::now_ms())?;
        self.around.rearm();
        // The answer goes to the device that called: what another person's check did is not part of it.
        let mut own = self.view(ws, state, bot_id, by, time::now_ms(), &self.zone(state));
        own.fields().shift_remove("activity");
        Ok(own)
    }

    /// Removing a person's routine turns that person's check off, or it would come back at the next change.
    pub fn routine_removed(&self, state: &mut State, chat: &str) {
        let Some((bot, person, chat_id)) = state.chat(chat).map(|chat| (chat.bot_id.clone(), chat.person().to_owned(), chat.id.clone())) else { return };
        if held(state, &bot, &person).is_none_or(|gate| gate.text("chatId") != Some(chat_id.as_str())) {
            return;
        }
        if let Some(entry) = state
            .settings_mut()
            .get_mut("proactive")
            .and_then(|settings| settings.get_mut("bots"))
            .and_then(|bots| bots.get_mut(&bot))
            .and_then(|config| config.get_mut("people"))
            .and_then(|people| people.get_mut(&person))
        {
            entry.put("on", false);
        }
        gate_mut(state, &bot, &person).drop_field("chatId");
    }

    /// Pausing or resuming a person's routine from Routines is their own switch (`on`): the routine then stays as they left it.
    pub fn routine_switched(&self, ws: &Workspace, state: &mut State, chat: &str, enabled: bool) {
        let Some((bot, person)) = state.chat(chat).and_then(|chat| self.owns(state, chat)) else { return };
        let Some(entry) = state
            .settings_mut()
            .get_mut("proactive")
            .and_then(|settings| settings.get_mut("bots"))
            .and_then(|bots| bots.get_mut(&bot))
            .and_then(|config| config.get_mut("people"))
            .and_then(|people| people.get_mut(&person))
        else {
            return;
        };
        entry.put("on", enabled);
        if enabled && let Some(id) = self.routine(state, &bot, &person).map(|(chat, _)| chat.id.clone()) {
            self.schedule_opening(ws, state, &bot, &id, time::now_ms());
        }
    }

    /// What one person's check did, without the keys of what it raised or anything it learned from.
    pub fn activity(&self, ws: &Workspace, state: &State, bot: &str, person: &str, now: i64, zone: &str) -> Value {
        let gate = held(state, bot, person).cloned().unwrap_or(Value::Null);
        let mut out = Map::new();
        for (key, value) in gate.as_object().into_iter().flatten() {
            if !["seen", "localSeen", "told", "alerts", "contextKey", "discoveryKey", "overflow", "learning", "review"].contains(&key.as_str()) {
                out.insert(key.clone(), value.clone());
            }
        }
        let day = day_of(now, zone);
        let pings = if gate.text("day") == Some(day.as_str()) { gate.whole("pings").unwrap_or(0) } else { 0 };
        out.put("day", day);
        out.put("pings", pings);
        out.put("checkStatus", self.check_status(ws, state, bot, person, now, zone));
        if (gate.at("review").truthy("at") || gate.truthy("review"))
            && let Some(at) = gate.at("review").get("at")
        {
            out.put("nextReviewAt", at.clone());
        }
        let learning = match self.around.learning_policy() {
            Some(_) => self.learning_for(state, bot, &json!({"person": person, "learningEpoch": self.around.learning_policy()}), None),
            None => gate.get("learning").cloned(),
        };
        out.put("learning", learning_view(learning.as_ref()));
        Value::Object(out)
    }

    /// A bot's entry as `viewer` is shown it, or null. The owner: the settings with everyone in `people`, the owner's own activity
    /// beside them, and each other person's under `activity`. A member: the shared settings, their own entry and their own activity.
    pub fn view(&self, ws: &Workspace, state: &State, bot: &str, viewer: &str, now: i64, zone: &str) -> Value {
        let Some(stored) = config(state, bot) else { return Value::Null };
        // `instructions` reads back as the file's "Tell me about", so a device from before the file shows the rules it saved.
        let mut config = stored.clone();
        config.put("alertPolicy", "agent");
        config.put("instructions", self.rules_of(ws, state, bot));
        if viewer != OWNER {
            let mine = config.at("people").get(viewer).map(|entry| json!({viewer: entry})).unwrap_or_else(|| json!({}));
            config.put("people", mine);
            merge(&mut config, self.activity(ws, state, bot, viewer, now, zone));
            return config;
        }
        // A person added while paused has settings but no gate or routine yet. Include their own zero count and paused status
        // without creating either on a read.
        let others: Vec<String> =
            config.at("people").as_object().into_iter().flatten().map(|(person, _)| person.clone()).filter(|person| person != OWNER).collect();
        merge(&mut config, self.activity(ws, state, bot, OWNER, now, zone));
        if !others.is_empty() {
            let activity: Map = others.iter().map(|person| (person.clone(), self.activity(ws, state, bot, person, now, zone))).collect();
            config.put("activity", Value::Object(activity));
        }
        config
    }

    /// The text of a bot's "Tell me about", as the rules string a device from before the file reads.
    pub fn rules_of(&self, ws: &Workspace, state: &State, bot: &str) -> String {
        section_text(&self.preferences(ws, state, bot), TELL)
    }

    /// A bot's PROACTIVE_PREFERENCES.md, or "" when it has none or it can't be read.
    pub fn preferences(&self, ws: &Workspace, state: &State, bot: &str) -> String {
        read_profile(&Live::new(ws, state), bot, PREFERENCES_FILE).unwrap_or_default()
    }

    /// Writes a bot's "Tell me about" with `rules` merged in, keeping the rest of the file.
    pub fn set_rules(&self, ws: &Workspace, state: &State, bot: &str, rules: &str) -> Result<()> {
        let ground = Live::new(ws, state);
        let before = read_profile(&ground, bot, PREFERENCES_FILE).map_err(Error::new)?;
        let after = merge_tell_me(&before, rules);
        if after != before {
            self.save_preferences(&ground, bot, &after, &before).map_err(Error::new)?;
        }
        Ok(())
    }

    /// "Tell me about" replaced with what an older phone sent as the rules string. The rest of the file is kept.
    pub fn replace_rules(&self, ws: &Workspace, state: &State, bot: &str, rules: &str) -> Result<()> {
        let ground = Live::new(ws, state);
        let before = read_profile(&ground, bot, PREFERENCES_FILE).map_err(Error::new)?;
        let after = set_section(if js::trim(&before).is_empty() { DEFAULT_PREFERENCES } else { &before }, TELL, rules);
        if after != before {
            self.save_preferences(&ground, bot, &after, &before).map_err(Error::new)?;
        }
        Ok(())
    }

    /// Each bot's rules string from before PROACTIVE_PREFERENCES.md moves into the file's "Tell me about", word for word, once: the
    /// file is merged into, never replaced, and the string is emptied only when the file holds it. A bot whose file can't be
    /// written keeps its string and is tried again at the next start.
    pub fn move_preferences(&self, ws: &Workspace, state: &mut State) {
        for (bot, person) in gates(state) {
            gate_mut(state, &bot, &person).drop_field("coverageGaps");
        }
        let bots: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
        for bot in bots {
            let ground = Live::new(ws, state);
            let previous = match read_profile(&ground, &bot, PREFERENCES_FILE) {
                Ok(previous) => previous,
                Err(error) => {
                    tracing::warn!("Proactive preferences: {error}");
                    continue;
                }
            };
            let text = upgrade_preferences(&previous);
            if text != previous
                && let Err(error) = self.save_preferences(&ground, &bot, &text, &previous)
            {
                tracing::warn!("Proactive preferences: {error}");
                continue;
            }
            let Some(rules) =
                config(state, &bot).and_then(|config| config.filled("instructions")).map(str::to_owned).filter(|rules| !js::trim(rules).is_empty())
            else {
                continue;
            };
            if let Err(error) = self.set_rules(ws, state, &bot, &rules) {
                tracing::warn!("Proactive preferences: {error}");
                continue;
            }
            if let Some(config) = state.settings_mut().get_mut("proactive").and_then(|settings| settings.get_mut("bots")).and_then(|bots| bots.get_mut(&bot)) {
                config.put("instructions", "");
            }
        }
    }

    /// The part the link sends: the computer's switch, and each bot that has settings.
    pub fn views(&self, ws: &Workspace, state: &State) -> Value {
        let ids: Vec<String> = state.settings().at("proactive").at("bots").as_object().into_iter().flatten().map(|(id, _)| id.clone()).collect();
        let now = time::now_ms();
        let zone = if ids.is_empty() { String::new() } else { self.zone(state) };
        let bots: Map = ids.iter().map(|id| (id.clone(), self.view(ws, state, id, OWNER, now, &zone))).collect();
        let mut out = json!({"enabled": self.master(state), "bots": Value::Object(bots), "chatMode": self.chat_mode(state, OWNER)});
        if !state.key("proactive").list("newChatPeople").is_empty() {
            out.put("newChatPeople", state.key("proactive").at("newChatPeople").clone());
        }
        out
    }

    /// What a person may hear of from Botkins. The owner: their own chats' runs and questions, their tasks, and every request
    /// only the owner can answer (an approval or a secure input, from any chat). A member: the runs and questions of the chats they
    /// are part of, for bots their role sees. A proactive agent's own chats are nobody's.
    pub fn scope<'a>(&'a self, ws: &'a Workspace, state: &'a State, person: &'a str) -> ScopeOf<'a> {
        ScopeOf { agent: self, ws, state, person, own: self.own_chats(state) }
    }

    /// True while this is still that person's private routine and their check still runs. A role change, reset, invitation or
    /// pause can happen while a source or the model is answering.
    pub fn current(&self, ws: &Workspace, state: &State, chat: &Chat, person: &str, now: i64) -> bool {
        self.active(ws, state, &chat.bot_id, person)
            && self.routine(state, &chat.bot_id, person).is_some_and(|(found, _)| found.id == chat.id)
            && chat.person() == person
            && !self.around.invited(state, &chat.id)
            && self.in_hours(state, &chat.bot_id, now)
    }

    /// The keys a person's agents already raised, or are working on, and plain reminders already sent. In-progress runs reserve
    /// their inputs so two bots of the same person do not wake on the same change concurrently.
    pub fn processed(&self, state: &State, person: &str, sweep: bool, mut keys: HashSet<String>) -> HashSet<String> {
        for (bot, who) in gates(state) {
            if who != person {
                continue;
            }
            let gate = gate_at(state, &bot, &who);
            keys.extend(gate.at("seen").as_object().into_iter().flatten().map(|(key, _)| key.clone()));
            if !sweep {
                keys.extend(gate.at("localSeen").as_object().into_iter().flatten().map(|(key, _)| key.clone()));
            }
        }
        keys.extend(state.key("proactive").at("reminders").at(person).at("sent").as_object().into_iter().flatten().map(|(key, _)| key.clone()));
        keys
    }

    /// The keys of the checks of a person that are running now.
    pub fn in_flight(&self, state: &State, person: &str) -> HashSet<String> {
        let mut keys = HashSet::new();
        for run in state.runs().iter().filter(|run| run.is_working()) {
            let check = run.extra.at("recovery").at("proactiveCheck");
            if check.text("person") == Some(person) {
                keys.extend(check.texts("keys").into_iter().map(str::to_owned));
            }
        }
        keys
    }

    /// The keys one of a person's agents alerted them about, and the ones they answered "Not now" while that still holds: a plain
    /// reminder for the same thing would be a second ping.
    pub fn told(&self, state: &mut State, person: &str, now: i64) -> HashSet<String> {
        let mut keys: HashSet<String> = self
            .snoozes(state, person, now)
            .iter()
            .filter(|(_, until)| until.as_f64().is_some_and(|until| until > now as f64))
            .map(|(key, _)| key.clone())
            .collect();
        for (bot, who) in gates(state) {
            if who == person {
                keys.extend(gate_at(state, &bot, &who).at("told").as_object().into_iter().flatten().map(|(key, _)| key.clone()));
            }
        }
        keys.extend(self.in_flight(state, person));
        keys
    }

    /// How long one of a person's running agents needs to get to a kind of thing first ("runs" or "requests"), in minutes: 0 when none watches it.
    pub fn watching(&self, ws: &Workspace, state: &State, person: &str, kind: &str) -> i64 {
        let mut longest = 0;
        for (bot, config) in state.settings().at("proactive").at("bots").as_object().into_iter().flatten() {
            if config.list("watch").iter().any(|item| item.as_str() == Some(kind)) && self.active(ws, state, bot, person) {
                longest = longest.max(config.whole("every").unwrap_or(0));
            }
        }
        longest
    }

    /// What a person asked to hear of again later, by key: until when it is held back. Old entries are let go.
    pub fn snoozes(&self, state: &mut State, person: &str, now: i64) -> Map {
        let snoozed = state.key_mut("proactive").object_mut("snoozed");
        let Some(held) = snoozed.get_mut(person).and_then(Value::as_object_mut) else { return Map::new() };
        held.retain(|_, until| !older_than(until, now, 2 * SNOOZE));
        held.clone()
    }

    /// How many alerts a gate sent today; a new day starts again from none.
    pub fn alerts_today(&self, state: &mut State, bot: &str, person: &str, now: i64) -> i64 {
        let day = day_of(now, &self.zone(state));
        let gate = gate_mut(state, bot, person);
        if gate.text("day") != Some(day.as_str()) {
            gate.put("day", day);
            gate.put("pings", 0);
        }
        gate.whole("pings").unwrap_or(0)
    }

    /// Whether the person was already told of something by these keys (a "Not now" still holding, or a sent reminder).
    pub fn received(&self, state: &mut State, person: &str, keys: &[String]) -> bool {
        let now = time::now_ms();
        let snoozed = self.snoozes(state, person, now);
        keys.iter().any(|key| snoozed.at(key).as_f64().is_some_and(|until| until > now as f64))
            || gates(state).iter().any(|(bot, who)| who == person && keys.iter().any(|key| gate_at(state, bot, who).at("told").has(key)))
            || keys.iter().any(|key| state.key("proactive").at("reminders").at(person).at("sent").has(key))
    }

    /// What the person was told, so it is not said again.
    pub fn receipt(&self, state: &mut State, bot: &str, person: &str, keys: &[String], at: i64) {
        let told = gate_mut(state, bot, person).object_mut("told");
        for key in keys {
            told.put(key, at);
        }
    }

    /// Whether a bot's agent exists for a person at all (a gate or settings for them).
    pub fn manages_person(&self, state: &State, bot: &str, person: &str) -> bool {
        config(state, bot).is_some_and(|config| config.at("people").has(person))
    }

    /// Under the learning policy, off stops proactive training too.
    pub fn learning_off(&self, state: &State, bot: &str, person: &str) -> bool {
        self.around.learning_policy().is_some() && (person != OWNER || !self.around.hill_climber_enabled(state, bot))
    }

    /// The same thing a person was handed for every alert of theirs, newest first.
    pub fn alerts(&self, state: &State, bot: &str, person: &str) -> Vec<Value> {
        held(state, bot, person)
            .map(|gate| gate.list("alerts"))
            .unwrap_or(&[])
            .iter()
            .map(|alert| {
                let mut out = self.alert_of(&json!({"id": alert.at("runId")}), None);
                out.put("at", alert.at("at").clone());
                for key in ["chosen", "selected"] {
                    if bk_base::json::truthy(alert.at(key)) {
                        out.put(key, alert.at(key).clone());
                    }
                }
                out
            })
            .collect()
    }

    /// What an alert carries: the run, the labels of its offers and the deadline.
    pub fn alert_of(&self, run: &Value, check: Option<&Value>) -> Value {
        let mut out = json!({"runId": run.at("id")});
        if let Some(check) = check {
            for (key, name) in [("offer", "offer"), ("alternative", "alternative")] {
                if bk_base::json::truthy(check.at(key)) {
                    out.put(name, check.at(key).at("label").clone());
                }
            }
            if let Some(deadline) = check.number("deliveryDeadlineAt").filter(|at| *at > 0.0 && *at <= 8.64e15) {
                out.put("deadlineAt", num(deadline));
            }
        }
        out
    }

    /// Skips a wake and says why in the owner's trace once, never again for the same reason: the trace file belongs to the owner.
    /// The state must not be held.
    pub fn skip_wake(&self, ws: &Workspace, bot: &str, person: &str, trigger: &str, now: i64, reason: &str) {
        if let Some(trace) = self.skipped(bot, person, trigger, now, reason) {
            self.keep_trace(ws, &trace);
        }
    }

    /// The trace of a wake that is skipped, for who has the state: [`Agent::keep_trace`] writes it when the state is free.
    pub(crate) fn skipped(&self, bot: &str, person: &str, trigger: &str, now: i64, reason: &str) -> Option<Box<Trace>> {
        if person != OWNER {
            return None;
        }
        let mut blocks = self.wake_blocks.lock();
        if blocks.get(bot).is_some_and(|held| held.as_deref() == Some(reason)) {
            return None;
        }
        let first = blocks.insert(bot.to_owned(), Some(reason.to_owned())).is_none();
        let input = json!({"at": now, "person": person, "firstSkip": first, "wakeReason": trigger, "outcome": "deferred", "filters": [{"name": reason, "result": "defer"}]});
        Some(Box::new(Trace { bot: bot.to_owned(), input, at: now, skipped: Some(reason.to_owned()) }))
    }

    /// Writes a trace in the bot's file. That takes a while for a bot with many, so the state must not be held, and another thread
    /// answers meanwhile. Best effort: a trace that cannot be written must neither wake the bot nor disrupt a delivery.
    pub(crate) fn keep_trace(&self, ws: &Workspace, trace: &Trace) {
        let Trace { bot, input, at, skipped } = trace;
        let kept = aside(|| {
            let state = ws.snapshot();
            let known = |id: &str| state.bot(id).is_some();
            let kept = append_trace(&Store { dir: ws.dir(), known: &known }, bot, input, *at);
            clear_deleted(ws, bot);
            kept
        });
        let Err(error) = kept else { return };
        tracing::debug!("Proactive trace: {error}");
        let mut blocks = self.wake_blocks.lock();
        if skipped.is_some() && blocks.get(bot) == Some(skipped) {
            // The next one with this reason is written then.
            if input.yes("firstSkip") {
                blocks.remove(bot)
            } else {
                blocks.insert(bot.clone(), None)
            };
        }
    }

    /// Marks that a wake went ahead.
    pub(crate) fn wake_went_ahead(&self, bot: &str) {
        self.wake_blocks.lock().insert(bot.to_owned(), None);
    }

    pub(crate) fn geofences(&self) -> &Mutex<Vec<(String, Value)>> {
        &self.geofences
    }

    /// Whether a person may take an alert's offer with a bot.
    pub(crate) fn may_chat(&self, ws: &Workspace, person: &str) -> bool {
        proactive_chats(Some(&ws.team()), Some(&person_value(person)))
    }
}

/// What a person may hear of: whether a request or a run is theirs.
pub struct ScopeOf<'a> {
    agent: &'a Agent,
    ws: &'a Workspace,
    state: &'a State,
    person: &'a str,
    own: HashSet<String>,
}

impl ScopeOf<'_> {
    pub fn theirs(&self, chat: &str) -> bool {
        !self.own.contains(chat)
            && self.agent.around.in_chat(self.state, chat, self.person)
            && (self.person == OWNER
                || proactive_sees(Some(&self.ws.team()), Some(&person_value(self.person)), self.state.chat(chat).map(|chat| json!(chat.bot_id)).as_ref()))
    }

    /// Whether a run's chat is the person's.
    pub fn run(&self, run: &Value) -> bool {
        self.theirs(run.text("chatId").unwrap_or_default())
    }

    /// Whether a task is theirs to hear of: the owner's alone.
    pub fn task(&self, _task: &Value) -> bool {
        self.person == OWNER
    }

    /// Whether a request is theirs to hear of.
    pub fn request(&self, request: &Value) -> bool {
        let chat = request.text("chatId").unwrap_or_default();
        let owners_to_answer = matches!(request.text("kind"), Some("permission" | "secure"));
        if self.person == OWNER { self.theirs(chat) || (!self.own.contains(chat) && owners_to_answer) } else { self.theirs(chat) && !owners_to_answer }
    }

    /// As the signals take it.
    pub fn as_signals<'b>(&'b self, run: &'b dyn Fn(&Value) -> bool, task: &'b dyn Fn(&Value) -> bool, request: &'b dyn Fn(&Value) -> bool) -> Scope<'b> {
        Scope { run, task, request }
    }
}

/// The routine entry of a person's chat, to change.
fn entry_mut<'a>(state: &'a mut State, chat: &str) -> Option<&'a mut Value> {
    entry_mut_any(state, chat)
}

fn entry_mut_any<'a>(state: &'a mut State, chat: &str) -> Option<&'a mut Value> {
    state.chat_mut(chat)?.schedules.as_mut()?.iter_mut().find(|entry| entry.truthy("routine") && entry.truthy("proactive"))
}

/// Puts the fields of `more` in `into`, an existing one keeping its place.
fn merge(into: &mut Value, more: Value) {
    if let Value::Object(more) = more {
        for (key, value) in more {
            into.put(&key, value);
        }
    }
}
