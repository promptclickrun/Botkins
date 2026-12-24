//! Routines: named, pausable scheduled tasks for any bot.
//!
//! Each routine is a `chat.schedules[]` entry with `routine: true` in its own "Routine · <name>" chat, so the
//! scheduler is the only dispatcher. A routine runs its instructions as a bot's turn, or a script on this
//! computer with no model, with an optional follow-up turn. Follows the class `Routines` of
//! desktop/desktop/routines.mjs; its tools are in `tools`, its delivery in `deliver`, its runs in `dispatch`.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Workspace, rules};
use bk_state::{Chat, State};
use bk_team::notify_targets::{self as targets, Context, Push};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    cadence::{
        self, MAX_ROUTINES_PER_BOT, Where, compile_cadence, delete_after_run_field, delivery_field, describe_cadence, notify_field, script_field, text_field,
        upcoming,
    },
    outside::Outside,
};

/// The version of routine destinations (`deliver`), for a phone to check before it offers them.
pub const ROUTINE_DELIVERY: &str = "routine-delivery-v1";
/// Says that a routine a team member makes carries their id.
pub const ROUTINE_OWNER: &str = "routine-owner-v1";
/// Says that a routine can run a script with no model, with an optional follow-up.
pub const ROUTINE_SCRIPTS: &str = "routine-scripts-v1";
/// Says that a routine can have its own model.
pub const ROUTINE_MODELS: &str = "routine-models-v1";
/// Says that a routine or a workflow step may notify the owner's channels.
pub const CHANNEL_NOTIFY: &str = "channel-notify-v1";
/// Says that a one-time routine can delete itself after it finishes.
pub const ROUTINE_SELF_DESTRUCT: &str = "routine-self-destruct-v1";
/// Says that a routine can run with a lighter system context.
pub const ROUTINE_LIGHT_CONTEXT: &str = "routine-light-context-v1";
/// Says that a routine's reply of exactly "[SILENT]" ends the run quietly.
pub const ROUTINE_SILENT: &str = "routine-silent-v1";
/// Grace period after a self-destructing one-time routine finishes so push and channel alerts fire before removal.
pub const SELF_DESTRUCT_DELAY_MS: i64 = 5_000;

/// What the bot of a proactive routine is told when somebody tries to change it.
pub const MANAGED: &str = "Botkins keeps this routine for a bot that looks out for someone. Change it on the bot's profile, under Proactive.";
/// What is said when a script's input is changed the wrong way.
pub const INPUT_REVIEW: &str = "A script with a saved API key needs owner review. Ask the bot to change it in a private chat.";
/// The most characters of a Feed Brief a routine's prompt is given.
const FEED_BRIEF_MAX: usize = 2000;

/// The line a bot is told about where its reply goes, by destination.
fn destination_line(to: &str) -> Option<&'static str> {
    Some(match to {
        "none" => "This routine has no output. Do the work, then finish without a reply.",
        "chat" => "Your reply will be sent to the person as a message in your chat with them.",
        "feed" => "Your reply will be posted to the person's Feed. Begin with a one-line title, then the details.",
        "idea" => "Your reply will be posted to the person's Ideas. Begin with a one-line title, then the details.",
        "goal" => "Your reply will be posted to the person's Goals. Begin with a one-line title, then the details.",
        _ => return None,
    })
}

/// The person a routine belongs to: the team member who made it, else the computer's owner.
pub fn person_of(created_by: Option<&str>) -> &str {
    created_by.filter(|id| !id.is_empty()).unwrap_or(bk_core::OWNER)
}

/// A field of the data a caller gave, as JavaScript sees "given": present, even when null.
pub fn given<'a>(data: &'a Value, key: &str) -> Option<&'a Value> {
    data.as_object().and_then(|fields| fields.get(key))
}

/// A field that is there and not null (`??` of JavaScript).
fn filled<'a>(data: &'a Value, key: &str) -> Option<&'a Value> {
    given(data, key).filter(|value| !value.is_null())
}

/// The checked fields of a routine.
#[derive(Clone, Debug)]
pub struct Fields {
    pub name: String,
    pub prompt: String,
    pub script: Option<String>,
    pub follow_up: bool,
    pub compiled: cadence::Compiled,
}

impl Fields {
    /// As the fields of an entry.
    pub fn put_in(&self, entry: &mut Value) {
        entry.put("name", self.name.as_str());
        entry.put("prompt", self.prompt.as_str());
        if let Some(script) = &self.script {
            entry.put("script", script.as_str());
            entry.put("followUp", self.follow_up);
        }
        let compiled = &self.compiled;
        entry.put("cadence", compiled.cadence.clone());
        entry.put("timezone", compiled.timezone.as_str());
        entry.put("recurring", compiled.recurring);
        match &compiled.cron {
            Some(cron) => entry.put("cron", cron.as_str()),
            None => entry.drop_field("cron"),
        }
        entry.put("nextAt", compiled.next_at.map_or(Value::Null, Value::from));
    }
}

/// What notifying changes to: `notify` and the targets, each left alone (`None`), or set (`Some`; `Some(None)` clears targets).
#[derive(Clone, Debug, Default)]
pub struct NotifyChange {
    pub notify: Option<bool>,
    pub targets: Option<Option<Value>>,
}

/// What else a creation or an update takes.
#[derive(Clone, Debug, Default)]
pub struct Opts {
    /// The checked input a bot's tool call was approved with.
    pub reviewed_input: Option<Value>,
    pub from_template: bool,
    /// For a template's routine: whether it starts on.
    pub active: bool,
    /// Whether names of people and devices are taken for ids, as for a bot's tool.
    pub resolve_names: bool,
    /// The time zone of the message that asked.
    pub message_tz: Option<String>,
    /// What was found on the way, for the person to read.
    pub warnings: Vec<String>,
}

/// What a routine's notification targets are worked out from.
pub struct NotifyData {
    team: Arc<Value>,
    devices: Value,
    host: Value,
    profiles: Value,
    owner_name: Value,
    bot: Value,
    headless: bool,
}

impl NotifyData {
    /// The context the rules of `notify_targets` read.
    pub fn context(&self) -> Context<'_> {
        Context {
            team: Some(&self.team),
            devices: Some(&self.devices),
            bot_id: Some(&self.bot),
            host: Some(&self.host),
            push_enabled: Push::Off,
            profiles: Some(&self.profiles),
            owner_name: Some(&self.owner_name),
            host_headless: self.headless,
        }
    }
}

/// The routines of the host.
pub struct Routines {
    pub(crate) outside: Arc<dyn Outside>,
    /// The scripts running now, so that Botkins ends them when it quits.
    scripts: Mutex<HashMap<u64, CancellationToken>>,
    next_script: AtomicU64,
    pub(crate) self_destruct_delay: AtomicI64,
    /// Told when something the scheduler waits for may have changed.
    pub(crate) rearm: Arc<Notify>,
}

impl Routines {
    /// Routines that ask the rest of the host through `outside`.
    pub fn new(outside: Arc<dyn Outside>) -> Arc<Self> {
        Arc::new(Self {
            outside,
            scripts: Mutex::new(HashMap::new()),
            next_script: AtomicU64::new(1),
            self_destruct_delay: AtomicI64::new(SELF_DESTRUCT_DELAY_MS),
            rearm: Arc::new(Notify::new()),
        })
    }

    /// Tells the scheduler that a routine changed, so it looks again now.
    pub fn rearm(&self) {
        self.rearm.notify_one();
    }

    /// Changes how long a finished one-time routine waits before it deletes itself.
    pub fn set_self_destruct_delay(&self, ms: i64) {
        self.self_destruct_delay.store(ms, Ordering::SeqCst);
    }

    /// Keeps a running script's stop, so quitting ends it. Gives the key to let it go again.
    pub(crate) fn track_script(&self, stop: CancellationToken) -> u64 {
        let key = self.next_script.fetch_add(1, Ordering::SeqCst);
        self.scripts.lock().insert(key, stop);
        key
    }

    pub(crate) fn untrack_script(&self, key: u64) {
        self.scripts.lock().remove(&key);
    }

    /// Ends every script that is running (Botkins is quitting).
    pub fn stop_scripts(&self) {
        for stop in self.scripts.lock().values() {
            stop.cancel();
        }
    }

    // ── what is there ───────────────────────────────────────────────────────────────────────────

    /// Every routine, newest first, as `(chat, entry)`; of one bot when named.
    pub fn list(state: &State, bot: Option<&str>) -> Vec<(String, Value)> {
        let mut out = Vec::new();
        for chat in state.chats() {
            for entry in chat.schedules.iter().flatten() {
                if entry.truthy("routine") && bot.is_none_or(|bot| bot.is_empty() || chat.bot_id == bot) {
                    out.push((chat.id.clone(), entry.clone()));
                }
            }
        }
        out
    }

    /// A routine's chat and its entry.
    pub fn find<'a>(state: &'a State, chat: &str) -> Result<(&'a Chat, &'a Value)> {
        let chat = rules::chat(state, chat)?;
        let entry = chat.schedules.iter().flatten().find(|entry| entry.truthy("routine"));
        entry.map(|entry| (chat, entry)).ok_or_else(|| Error::new("Unknown routine"))
    }

    fn find_mut<'a>(state: &'a mut State, chat: &str) -> Result<(&'a mut Chat, usize)> {
        rules::chat(state, chat)?;
        let found = state.chat_mut(chat).ok_or_else(|| Error::new("Unknown chat"))?;
        let at = found.schedules.iter().flatten().position(|entry| entry.truthy("routine")).ok_or_else(|| Error::new("Unknown routine"))?;
        Ok((found, at))
    }

    /// Any schedule of a chat by its id.
    pub fn schedule<'a>(state: &'a State, chat: &str, id: &Value) -> Result<(&'a Chat, &'a Value)> {
        let chat = rules::chat(state, chat)?;
        let entry = chat.schedules.iter().flatten().find(|entry| entry.at("id") == id);
        entry.map(|entry| (chat, entry)).ok_or_else(|| Error::new("Unknown schedule"))
    }

    /// Whether a routine run sends its result nowhere (`deliver.to` is "none").
    pub fn no_output(chat: Option<&Chat>, schedule: &Value) -> bool {
        !schedule.is_null()
            && chat.is_some_and(|chat| {
                chat.schedules
                    .iter()
                    .flatten()
                    .any(|entry| entry.at("id") == schedule && entry.truthy("routine") && entry.at("deliver").text("to") == Some("none"))
            })
    }

    // ── fields ──────────────────────────────────────────────────────────────────────────────────

    /// A routine's checked fields. A script routine keeps `script` and `followUp`; its instructions are needed only
    /// when the follow-up is on, and kept when it is off.
    pub fn fields(data: &Value, now: i64, fallback_zone: Option<&str>) -> Result<Fields> {
        let script = script_field(data.at("script"))?;
        let follow_up = script.is_some() && data.at("followUp") == &Value::Bool(true);
        let prompt_value = data.at("prompt");
        let prompt = if script.is_some() && !follow_up {
            match prompt_value.as_str() {
                Some(text) if !js::trim(text).is_empty() => text_field(prompt_value, 4000, "instructions: use up to 4,000 characters")?,
                _ => String::new(),
            }
        } else {
            let name = if script.is_some() {
                "follow-up instructions: write what the bot does with the script's output, up to 4,000 characters"
            } else {
                "instructions: use up to 4,000 characters"
            };
            text_field(prompt_value, 4000, name)?
        };
        let zone = match data.at("timezone") {
            Value::String(text) if !text.is_empty() => Value::String(text.clone()),
            other if bk_base::json::truthy(other) => other.clone(),
            _ => fallback_zone.map_or(Value::Null, Value::from),
        };
        Ok(Fields {
            name: text_field(data.at("name"), 80, "name: use up to 80 characters")?,
            prompt,
            script,
            follow_up,
            compiled: compile_cadence(data.at("cadence"), &zone, now)?,
        })
    }

    /// The data that notifying is worked out from: what the link knows, the team and the settings.
    pub fn notify_data(&self, ws: &Workspace, state: &State, bot: &str) -> NotifyData {
        let raw = self.outside.notify_data(ws);
        let team = match raw.at("team") {
            Value::Null => ws.team(),
            team => Arc::new(team.clone()),
        };
        let devices = if raw.at("devices").is_array() { raw.at("devices").clone() } else { json!([]) };
        let headless = raw.at("host").yes("headless");
        let can_notify = !headless && state.settings().at("notifications").flag("routines") != Some(false) && raw.at("host").flag("canNotify") != Some(false);
        let named = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
        let mut host = json!({
            "name": named(raw.at("host").at("name")).unwrap_or_else(|| "This computer".into()),
            "platform": named(raw.at("host").at("platform")).unwrap_or_else(|| bk_core::platform().into()),
            "headless": headless,
            "canNotify": can_notify,
        });
        if raw.at("host").yes("profileLinked") {
            host.put("profileLinked", true);
        }
        let owner_name = named(raw.at("ownerName"))
            .or_else(|| team.list("people").iter().find(|person| person.text("id") == Some("owner")).and_then(|person| named(person.at("name"))))
            .unwrap_or_default();
        NotifyData { team, devices, host, profiles: raw.at("profiles").clone(), owner_name: owner_name.into(), bot: bot.into(), headless }
    }

    /// Works `notify` and `notifyTargets` of the data out to what is kept.
    pub fn notify_change(&self, ws: &Workspace, state: &State, bot: &str, data: &Value, actor: &str, opts: &mut Opts) -> Result<NotifyChange> {
        let notify = notify_field(data.at("notify"))?;
        let has_targets = filled(data, "notifyTargets").is_some();
        if notify == Some(false) && has_targets {
            refuse!("Choose either notify: false or notifyTargets, not both.");
        }
        if notify == Some(false) {
            return Ok(NotifyChange { notify: Some(false), targets: Some(None) });
        }
        if given(data, "notifyTargets").is_some_and(Value::is_null) {
            return Ok(NotifyChange { notify: Some(notify.unwrap_or(true)), targets: Some(None) });
        }
        if has_targets {
            let context = self.notify_data(ws, state, bot);
            let validated =
                targets::validate_notify_targets(Some(data.at("notifyTargets")), &context.context(), opts.resolve_names, Some(&Value::from(actor)))?;
            opts.warnings.extend(validated.warnings.iter().cloned());
            if validated.empty {
                return Ok(NotifyChange { notify: Some(false), targets: Some(None) });
            }
            return Ok(NotifyChange { notify: Some(true), targets: Some(validated.targets) });
        }
        Ok(NotifyChange { notify, targets: None })
    }

    /// Works `notifyChannels` out: left alone, cleared (`Some(None)`) or a checked list. Only the owner chooses channels.
    pub fn channels_change(&self, state: &State, data: &Value, actor: &str, entry: Option<&Value>) -> Result<Option<Option<Value>>> {
        let Some(list) = given(data, "notifyChannels") else { return Ok(None) };
        let wants = list.as_array().is_some_and(|list| !list.is_empty());
        if actor != bk_core::OWNER && wants {
            refuse!("Only the computer's owner can send a routine's notifications to a channel.");
        }
        if !wants {
            return Ok(Some(None));
        }
        let keep = entry.map_or(Value::Null, |entry| entry.at("notifyChannels").clone());
        Ok(Some(Some(self.outside.check_notify_channels(state, list, &keep)?)))
    }

    // ── making ──────────────────────────────────────────────────────────────────────────────────

    /// A model for a routine, checked against the catalog: left alone (`None`), cleared (`Some(Null)`) or the checked choice.
    pub async fn model_field(&self, ws: &Arc<Workspace>, data: &Value) -> Result<Option<Value>> {
        match given(data, "model") {
            None => Ok(None),
            Some(Value::Null) => Ok(Some(Value::Null)),
            Some(choice) => Ok(Some(self.outside.validate_model(ws, choice).await?)),
        }
    }

    /// Makes a routine with its model (`data.model`). The model is checked first, so an unavailable one saves nothing.
    pub async fn create_with_model(&self, ws: &Arc<Workspace>, data: &Value, now: i64, created_by: Option<&str>) -> Result<String> {
        let model = self.model_field(ws, data).await?;
        let id = self.create(ws, data, now, created_by, &mut Opts::default())?;
        if let Some(model) = model.filter(|model| !model.is_null()) {
            Self::set_model(&mut ws.write(), &id, Some(model));
        }
        self.rearm.notify_one();
        Ok(id)
    }

    /// Updates a routine with its model: `data.model` null goes back to the routines default.
    pub async fn update_with_model(&self, ws: &Arc<Workspace>, chat: &str, data: &Value, now: i64, actor: &str) -> Result<Value> {
        let model = self.model_field(ws, data).await?;
        let entry = self.update(ws, chat, data, now, actor, &mut Opts::default())?;
        if let Some(model) = model {
            Self::set_model(&mut ws.write(), chat, Some(model).filter(|model| !model.is_null()));
        }
        self.rearm.notify_one();
        Ok(entry)
    }

    /// Sets a routine's own model on its chat; nothing clears it, so the routine uses the routines default.
    fn set_model(state: &mut State, chat: &str, model: Option<Value>) {
        if let Some(chat) = state.chat_mut(chat) {
            chat.model = model.and_then(|model| model.as_object().cloned());
        }
    }

    /// Makes a routine. `created_by` is the team member who made it (never taken from `data`): it is kept on the
    /// routine and on its chat, so the routine's turns run under that member's limits.
    pub fn create(&self, ws: &Arc<Workspace>, data: &Value, now: i64, created_by: Option<&str>, opts: &mut Opts) -> Result<String> {
        self.create_in(ws, &mut ws.write(), data, now, created_by, opts)
    }

    /// Creates a routine during the same state change that enables its proactive check.
    pub fn create_in(&self, ws: &Arc<Workspace>, state: &mut State, data: &Value, now: i64, created_by: Option<&str>, opts: &mut Opts) -> Result<String> {
        let bot = data.text("botId").unwrap_or_default();
        rules::bot(state, bot)?;
        if Self::list(state, Some(bot)).len() >= MAX_ROUTINES_PER_BOT {
            refuse!("This bot already has {MAX_ROUTINES_PER_BOT} routines. Remove one first.");
        }
        let chat = self.build_chat(ws, state, data, now, created_by, opts)?;
        let id = chat.id.clone();
        state.add_chat(chat);
        self.rearm.notify_one();
        Ok(id)
    }

    /// Prepares a routine with its private chat before either becomes visible to the scheduler.
    pub fn build_chat(&self, ws: &Arc<Workspace>, state: &State, data: &Value, now: i64, created_by: Option<&str>, opts: &mut Opts) -> Result<Chat> {
        // A script runs on this computer, so only its owner writes one.
        if created_by.is_some() && filled(data, "script").is_some() {
            refuse!("Only the computer's owner can add a script to a routine.");
        }
        if filled(data, "scriptInput").is_some() || (opts.reviewed_input.is_some() && (created_by.is_some() || !data.truthy("script") || opts.from_template)) {
            refuse!("{INPUT_REVIEW}");
        }
        if created_by.is_some() && data.at("allowReadyTasks") == &Value::Bool(true) {
            refuse!("Only the computer's owner can let a routine create Ready tasks.");
        }
        if created_by.is_some() && data.at("cadence").text("kind") == Some("geofence") {
            refuse!("Only the computer's owner can create a geofence routine.");
        }
        let host_zone = cadence::local_zone();
        let fallback = if created_by.is_some() {
            host_zone
        } else {
            let message = opts.message_tz.clone().or_else(|| self.outside.owner_client_zone(ws));
            bk_talk::time_location::resolve_time_zone(&message.map_or(Value::Null, Value::from), state.settings(), Some(&host_zone)).zone
        };
        let fields = Self::fields(data, now, Some(&fallback))?;
        let bot = data.text("botId").unwrap_or_default();
        let delete_after_run = delete_after_run_field(data.at("deleteAfterRun"), &fields.compiled.cadence)?;
        let people = ws.people(state);
        let person = person_of(created_by);
        let deliver = delivery_field(data.at("deliver"), Some(Where { state, people: &people }), bot, person)?;
        let notify_change = self.notify_change(ws, state, bot, data, person, opts)?;
        let channels = self.channels_change(state, data, person, None)?;
        let mut chat = new_chat(bot, &format!("Routine · {}", fields.name), now, created_by);
        chat.extra.insert("lastScheduleId".into(), json!(1));
        let mut entry = json!({"id": 1, "routine": true, "enabled": !opts.from_template || opts.active});
        if opts.from_template {
            entry.put("fromTemplate", true);
        }
        entry.put("createdAt", now);
        fields.put_in(&mut entry);
        if let Some(created_by) = created_by {
            entry.put("createdBy", created_by);
        }
        if let Some(deliver) = deliver {
            entry.put("deliver", deliver);
        }
        if notify_change.notify == Some(false) {
            entry.put("notify", false);
        }
        if let Some(Some(targets)) = notify_change.targets {
            entry.put("notifyTargets", targets);
        }
        if let Some(Some(channels)) = channels.filter(|channels| channels.as_ref().is_some_and(|list| list.as_array().is_some_and(|list| !list.is_empty()))) {
            entry.put("notifyChannels", channels);
        }
        if data.at("allowReadyTasks") == &Value::Bool(true) {
            entry.put("allowReadyTasks", true);
        }
        if delete_after_run == Some(true) {
            entry.put("deleteAfterRun", true);
        }
        if data.at("lightContext") == &Value::Bool(true) {
            entry.put("lightContext", true);
        }
        if let Some(input) = opts.reviewed_input.clone() {
            entry.put("scriptInput", input);
            self.outside.secure_inputs().approve(ws, state, &chat.id, bot, &entry, None)?;
        }
        chat.schedules = Some(vec![entry]);
        Ok(chat)
    }

    /// Changes a routine. `actor` is "owner" or the member who asks.
    pub fn update(&self, ws: &Arc<Workspace>, chat_id: &str, data: &Value, now: i64, actor: &str, opts: &mut Opts) -> Result<Value> {
        let active = ws.active.has(chat_id);
        let entry = {
            let mut state = ws.write();
            self.update_in(ws, &mut state, chat_id, data, now, actor, opts, active)?
        };
        self.rearm.notify_one();
        Ok(entry)
    }

    #[allow(clippy::too_many_arguments)]
    fn update_in(
        &self,
        ws: &Arc<Workspace>,
        state: &mut State,
        chat_id: &str,
        data: &Value,
        now: i64,
        actor: &str,
        opts: &mut Opts,
        active: bool,
    ) -> Result<Value> {
        let (chat, entry) = Self::find(state, chat_id)?;
        let (bot, created_by) = (chat.bot_id.clone(), entry.text("createdBy").map(str::to_owned));
        if entry.truthy("proactive") {
            refuse!("{MANAGED}");
        }
        if entry.truthy("widgetId") {
            refuse!("Edit this refresh from the saved widget in its original chat.");
        }
        // Only a reviewed bot tool call can issue a scoped grant. An IPC, socket or template payload cannot.
        let bound = entry.truthy("scriptInput") || filled(data, "scriptInput").is_some();
        if bound && (actor != bk_core::OWNER || created_by.is_some() || active) {
            refuse!("{INPUT_REVIEW}");
        }
        let detach = given(data, "script").is_some_and(Value::is_null) || given(data, "scriptInput").is_some_and(Value::is_null);
        if bound && !detach && opts.reviewed_input.is_none() {
            refuse!("{INPUT_REVIEW}");
        }
        // Whoever changes it, the result may only go to a chat of the routine's creator.
        let people = ws.people(state);
        let deliver: Option<Option<Value>> = match given(data, "deliver") {
            None => None,
            Some(value) => Some(delivery_field(value, Some(Where { state, people: &people }), &bot, person_of(created_by.as_deref()))?),
        };
        let notify_change = self.notify_change(ws, state, &bot, data, actor, opts)?;
        let channels = self.channels_change(state, data, actor, Some(entry))?;
        if actor != bk_core::OWNER && data.at("allowReadyTasks") == &Value::Bool(true) {
            refuse!("Only the computer's owner can let a routine create Ready tasks.");
        }
        if actor != bk_core::OWNER && data.at("cadence").text("kind") == Some("geofence") {
            refuse!("Only the computer's owner can use a geofence trigger on a routine.");
        }
        let target_cadence = if data.at("cadence").is_null() { entry.at("cadence") } else { data.at("cadence") };
        let delete_after_run = delete_after_run_field(data.at("deleteAfterRun"), target_cadence)?;
        let mut next = entry.clone();
        let old = entry.clone();
        // A change of destination, of notifying or of the model alone leaves the schedule as it is.
        let schedule_keys = ["name", "prompt", "cadence", "timezone", "script", "followUp"];
        if !bound && schedule_keys.iter().all(|key| given(data, key).is_none()) {
            Self::set_deliver(&mut next, &deliver);
            Self::set_notify_targets(&mut next, &notify_change);
            Self::set_notify_channels(&mut next, &channels);
            Self::set_allow_ready_tasks(&mut next, data.at("allowReadyTasks"));
            Self::set_delete_after_run(&mut next, delete_after_run);
            Self::set_light_context(&mut next, data.at("lightContext"));
            Self::put_entry(state, chat_id, next.clone())?;
            return Ok(next);
        }
        let fields = Self::fields(
            &json!({
                "name": filled(data, "name").unwrap_or(old.at("name")),
                "prompt": filled(data, "prompt").unwrap_or(old.at("prompt")),
                "cadence": filled(data, "cadence").unwrap_or(old.at("cadence")),
                "timezone": filled(data, "timezone").unwrap_or(old.at("timezone")),
                // null takes the script away: the routine runs its instructions again.
                "script": given(data, "script").unwrap_or(old.at("script")),
                "followUp": filled(data, "followUp").unwrap_or(old.at("followUp")),
            }),
            now,
            None,
        )?;
        fields.put_in(&mut next);
        if fields.script.is_none() {
            next.drop_field("script");
            next.drop_field("followUp");
        }
        Self::set_deliver(&mut next, &deliver);
        Self::set_notify_targets(&mut next, &notify_change);
        Self::set_notify_channels(&mut next, &channels);
        Self::set_allow_ready_tasks(&mut next, data.at("allowReadyTasks"));
        let after_kind = if fields.compiled.cadence.text("kind") != Some("once") { Some(false) } else { delete_after_run };
        Self::set_delete_after_run(&mut next, after_kind);
        Self::set_light_context(&mut next, data.at("lightContext"));
        // Bind the exact final settings without changing the active schedule if approval fails.
        if bound && !detach {
            if fields.script.is_none() {
                refuse!("scriptInput needs a script.");
            }
            next.put("scriptInput", opts.reviewed_input.clone().unwrap_or(Value::Null));
            self.outside.secure_inputs().approve(ws, state, chat_id, &bot, &next, Some(&old))?;
        } else if bound {
            self.outside.secure_inputs().drop_grant(ws, chat_id, &bot, &old);
            next.drop_field("scriptInput");
        }
        next.drop_field("finishedAt");
        next.drop_field("deleteAfterRunAt");
        let name = next.text("name").unwrap_or_default().to_owned();
        Self::put_entry(state, chat_id, next.clone())?;
        if let Some(chat) = state.chat_mut(chat_id) {
            chat.title = Some(format!("Routine · {name}"));
        }
        Ok(next)
    }

    /// Puts an entry back in its routine's chat.
    fn put_entry(state: &mut State, chat_id: &str, entry: Value) -> Result<()> {
        let (chat, at) = Self::find_mut(state, chat_id)?;
        if let Some(slot) = chat.schedules.as_mut().and_then(|list| list.get_mut(at)) {
            *slot = entry;
        }
        Ok(())
    }

    /// Sets a destination, or with null removes it; left alone when not given. The default is never saved.
    fn set_deliver(entry: &mut Value, deliver: &Option<Option<Value>>) {
        match deliver {
            None => {}
            Some(Some(deliver)) => entry.put("deliver", deliver.clone()),
            Some(None) => entry.drop_field("deliver"),
        }
    }

    /// Applies both `notify` and `notifyTargets`. Keeps existing targets when not given (older clients).
    fn set_notify_targets(entry: &mut Value, change: &NotifyChange) {
        match change.notify {
            Some(false) => entry.put("notify", false),
            Some(true) => entry.drop_field("notify"),
            None => {}
        }
        match &change.targets {
            None => {}
            Some(Some(targets)) => entry.put("notifyTargets", targets.clone()),
            Some(None) => entry.drop_field("notifyTargets"),
        }
    }

    fn set_notify_channels(entry: &mut Value, change: &Option<Option<Value>>) {
        match change {
            Some(Some(list)) if list.as_array().is_some_and(|list| !list.is_empty()) => entry.put("notifyChannels", list.clone()),
            Some(_) => entry.drop_field("notifyChannels"),
            None => {}
        }
    }

    /// Whether this routine is allowed to create Ready tasks for bots (an owner-approved opt-in).
    fn set_allow_ready_tasks(entry: &mut Value, allow: &Value) {
        match allow {
            Value::Null => {}
            Value::Bool(true) => entry.put("allowReadyTasks", true),
            _ => entry.drop_field("allowReadyTasks"),
        }
    }

    /// Whether a one-time routine deletes itself after running.
    fn set_delete_after_run(entry: &mut Value, delete_after_run: Option<bool>) {
        match delete_after_run {
            None => {}
            Some(true) => entry.put("deleteAfterRun", true),
            Some(false) => {
                entry.drop_field("deleteAfterRun");
                entry.drop_field("deleteAfterRunAt");
            }
        }
    }

    fn set_light_context(entry: &mut Value, light: &Value) {
        match light {
            Value::Null => {}
            Value::Bool(true) => entry.put("lightContext", true),
            _ => entry.drop_field("lightContext"),
        }
    }

    // ── pausing, removing, copying ──────────────────────────────────────────────────────────────

    /// Pauses or resumes a routine (`id` null) or any chat schedule.
    pub fn set_enabled(&self, ws: &Arc<Workspace>, chat: &str, id: Option<&Value>, enabled: &Value, now: i64) -> Result<Value> {
        let entry = {
            let mut state = ws.write();
            self.set_enabled_in(ws, &mut state, chat, id, enabled, now)?
        };
        self.rearm.notify_one();
        Ok(entry)
    }

    fn set_enabled_in(&self, ws: &Arc<Workspace>, state: &mut State, chat_id: &str, id: Option<&Value>, enabled: &Value, now: i64) -> Result<Value> {
        let (_, entry) = match id.filter(|id| !id.is_null()) {
            None => Self::find(state, chat_id)?,
            Some(id) => Self::schedule(state, chat_id, id)?,
        };
        let Some(enabled) = enabled.as_bool() else { refuse!("Choose pause or resume") };
        let mut next = entry.clone();
        let entry_id = entry.at("id").clone();
        if enabled && next.at("cadence").text("kind") != Some("geofence") {
            let next_at = next.number("nextAt");
            if next_at.is_none() || (!next.truthy("recurring") && next_at.is_some_and(|at| at <= now as f64)) {
                refuse!("This one-time routine has passed. Edit it to choose a new time.");
            }
            if next.at("enabled") == &Value::Bool(false) {
                next.put("nextAt", upcoming(&next, now)?.map_or(Value::Null, Value::from));
            }
        }
        if next.truthy("widgetId") {
            self.outside.widgets().switched(state, &mut next, enabled)?;
        }
        next.put("enabled", enabled);
        // Pausing the routine Botkins keeps for a person is that person's own alerts switch: it is kept there.
        if next.truthy("proactive") {
            self.outside.proactive().routine_switched(ws, state, chat_id, enabled);
        }
        let chat = state.chat_mut(chat_id).ok_or_else(|| Error::new("Unknown chat"))?;
        if let Some(slot) = chat.schedules.iter_mut().flatten().find(|slot| slot.at("id") == &entry_id) {
            *slot = next.clone();
        }
        Ok(next)
    }

    /// Deletes a routine and the chat that holds its runs.
    pub async fn remove(&self, ws: &Arc<Workspace>, chat_id: &str) -> Result<()> {
        let (bot, entry) = {
            let mut state = ws.write();
            let (chat, entry) = Self::find(&state, chat_id)?;
            let (bot, entry) = (chat.bot_id.clone(), entry.clone());
            // Removing the routine a bot keeps for a person turns that person's check off, or it would come back.
            // Before the chat goes: the scheduler may look while it is being deleted.
            if entry.truthy("proactive") {
                self.outside.proactive().routine_removed(ws, &mut state, chat_id);
            }
            (bot, entry)
        };
        self.outside.clear_tool_scopes(ws, chat_id, entry.whole("id"));
        self.outside.delete_chat(ws, chat_id).await?;
        self.outside.secure_inputs().drop_grant(ws, chat_id, &bot, &entry);
        let _ = std::fs::remove_dir_all(state_dir(ws, chat_id));
        self.rearm.notify_one();
        Ok(())
    }

    /// Takes a chat's schedule away.
    pub fn remove_schedule(&self, ws: &Arc<Workspace>, chat_id: &str, id: &Value) -> Result<()> {
        let (bot, entry) = {
            let mut state = ws.write();
            let (chat, entry) = Self::schedule(&state, chat_id, id)?;
            let (bot, entry) = (chat.bot_id.clone(), entry.clone());
            if let Some(list) = state.chat_mut(chat_id).and_then(|chat| chat.schedules.as_mut()) {
                list.retain(|slot| slot.at("id") != id);
            }
            (bot, entry)
        };
        self.outside.secure_inputs().drop_grant(ws, chat_id, &bot, &entry);
        self.outside.clear_tool_scopes(ws, chat_id, entry.whole("id"));
        self.rearm.notify_one();
        Ok(())
    }

    /// A copy of a routine for a bot. It belongs to whoever copies it: `created_by` is that team member, or nothing for the owner.
    pub fn duplicate(&self, ws: &Arc<Workspace>, chat_id: &str, bot_id: &str, now: i64, created_by: Option<&str>) -> Result<String> {
        let (data, model) = {
            let state = ws.read();
            let (chat, entry) = Self::find(&state, chat_id)?;
            if entry.truthy("proactive") {
                refuse!("{MANAGED}");
            }
            if entry.truthy("widgetId") {
                refuse!("Create a new widget in chat instead of copying its refresh.");
            }
            if entry.truthy("scriptInput") {
                refuse!("Create a new routine in a private chat to approve its own API input.");
            }
            // A chat chosen on the old bot isn't the new bot's, so a copy for another bot goes to its latest chat.
            // Nor is a chat kept when the copy's owner is not in it.
            let people = ws.people(&state);
            let person = person_of(created_by);
            let picked = entry.at("deliver").text("chatId");
            let keep = bot_id == chat.bot_id && picked.is_none_or(|picked| people.in_chat(picked, person));
            let deliver = match entry.at("deliver") {
                Value::Object(deliver) if !keep => {
                    let mut rest = deliver.clone();
                    rest.shift_remove("chatId");
                    Value::Object(rest)
                }
                other => other.clone(),
            };
            // Keep only notification targets still eligible for the destination bot and visible to the copier.
            let mut notify_targets = Value::Null;
            if entry.truthy("notifyTargets") {
                let context = self.notify_data(ws, &state, bot_id);
                let available = targets::discover_notify_targets(&context.context(), Some(&Value::from(person)));
                let valid_people: Vec<&Value> = available.iter().map(|person| &person.id).collect();
                let valid_devices: Vec<&str> = available.iter().flat_map(|person| person.devices.iter().flatten().map(|device| device.id.as_str())).collect();
                let people_ids: Vec<Value> = entry.at("notifyTargets").list("people").iter().filter(|id| valid_people.contains(id)).cloned().collect();
                let device_ids: Vec<Value> =
                    entry.at("notifyTargets").list("devices").iter().filter(|id| id.as_str().is_some_and(|id| valid_devices.contains(&id))).cloned().collect();
                if !people_ids.is_empty() || !device_ids.is_empty() {
                    let mut kept = Map::new();
                    if !people_ids.is_empty() {
                        kept.insert("people".into(), people_ids.into());
                    }
                    if !device_ids.is_empty() {
                        kept.insert("devices".into(), device_ids.into());
                    }
                    notify_targets = Value::Object(kept);
                }
            }
            let mut data = json!({
                "botId": bot_id,
                "name": entry.at("name"),
                "prompt": entry.at("prompt"),
                "cadence": entry.at("cadence"),
                "timezone": entry.at("timezone"),
            });
            if !entry.at("deliver").is_null() {
                data.put("deliver", deliver);
            }
            if entry.no("notify") {
                data.put("notify", false);
            }
            if !notify_targets.is_null() {
                data.put("notifyTargets", notify_targets);
            }
            // Channel destinations are the owner's: a member's copy has none.
            if entry.at("notifyChannels").as_array().is_some_and(|list| !list.is_empty()) && created_by.is_none() {
                data.put("notifyChannels", entry.at("notifyChannels").clone());
            }
            if entry.truthy("script") {
                data.put("script", entry.at("script").clone());
                data.put("followUp", entry.yes("followUp"));
            }
            if entry.yes("allowReadyTasks") && created_by.is_none() {
                data.put("allowReadyTasks", true);
            }
            if entry.yes("deleteAfterRun") && entry.at("cadence").text("kind") == Some("once") {
                data.put("deleteAfterRun", true);
            }
            if entry.yes("lightContext") {
                data.put("lightContext", true);
            }
            (data, chat.model.clone())
        };
        let copy = self.create(ws, &data, now, created_by, &mut Opts::default())?;
        if let Some(model) = model {
            Self::set_model(&mut ws.write(), &copy, Some(Value::Object(model)));
        }
        Ok(copy)
    }

    // ── what is shown ───────────────────────────────────────────────────────────────────────────

    /// The next run for a cadence, for the editor's preview: `{nextAt, summary, timezone}`.
    pub fn preview(cadence: &Value, timezone: &Value, now: i64) -> Result<Value> {
        let compiled = compile_cadence(cadence, timezone, now)?;
        Ok(json!({"nextAt": compiled.next_at, "summary": describe_cadence(&compiled.cadence)?, "timezone": compiled.timezone}))
    }

    /// A routine as the apps and bots read it.
    pub fn view(&self, ws: &Workspace, state: &State, chat: &Chat, entry: &Value) -> Result<Value> {
        let next_at = entry.number("nextAt");
        let enabled = entry.at("enabled") != &Value::Bool(false);
        let mut view = json!({
            "id": chat.id,
            "name": entry.at("name"),
            "instructions": entry.at("prompt"),
            "cadence": describe_cadence(entry.at("cadence"))?,
            "timezone": entry.at("timezone"),
            "enabled": enabled,
            "finished": next_at.is_none(),
            "nextRun": match next_at.filter(|_| enabled) { Some(at) => Value::String(bk_base::time::iso(at as i64)), None => Value::Null },
        });
        if bk_base::json::truthy(entry.at("deliver")) {
            view.put("deliver", entry.at("deliver").clone());
        }
        if let Some(created_by) = entry.filled("createdBy") {
            view.put("createdBy", created_by);
        }
        // Left out when the routine notifies, which is the usual way.
        if entry.no("notify") {
            view.put("notify", false);
        }
        if entry.truthy("notifyTargets") {
            view.put("notifyTargets", entry.at("notifyTargets").clone());
            let context = self.notify_data(ws, state, &chat.bot_id);
            view.put("notifySummary", targets::summarize_notify_targets(Some(entry.at("notifyTargets")), &context.context(), None, None));
        }
        if entry.at("notifyChannels").as_array().is_some_and(|list| !list.is_empty()) {
            view.put("notifyChannels", entry.at("notifyChannels").clone());
            view.put("notifyChannelsSummary", self.outside.describe_notify_channels(state, entry.at("notifyChannels")));
        }
        if entry.truthy("script") {
            view.put("script", entry.at("script").clone());
            view.put("followUp", entry.yes("followUp"));
        }
        if entry.truthy("scriptInput") {
            view.put("scriptInput", entry.at("scriptInput").clone());
        }
        for key in ["allowReadyTasks", "deleteAfterRun", "lightContext"] {
            if entry.yes(key) {
                view.put(key, true);
            }
        }
        // Kept by Botkins for the bot's Proactive agent: changed on the bot's profile, not here.
        if entry.truthy("proactive") {
            view.put("proactive", true);
        }
        // The routine's own model; without one it uses the Default routines model.
        if let Some(model) = &chat.model {
            view.put("model", Value::Object(model.clone()));
        }
        Ok(view)
    }

    /// The line added to a routine run's turn so the bot writes for its destination. Empty for the default.
    pub fn destination_note(&self, ws: &Workspace, state: &State, chat: &Chat, schedule: &Value) -> String {
        let entry = chat.schedules.iter().flatten().find(|entry| entry.at("id") == schedule && entry.truthy("routine"));
        let base = entry.and_then(|entry| entry.at("deliver").text("to")).and_then(destination_line).unwrap_or("");
        let Some(entry) = entry else { return base.to_owned() };
        if entry.at("deliver").text("to") == Some("none") {
            return base.to_owned();
        }
        let actor = person_of(entry.text("createdBy").or(chat.created_by.as_deref())).to_owned();
        let mut parts: Vec<String> = if base.is_empty() { Vec::new() } else { vec![base.to_owned()] };
        if !entry.truthy("proactive") && entry.at("deliver").text("to") == Some("feed") {
            let brief = self.outside.feed_brief(state, &actor);
            let brief = js::head(js::trim(&brief), FEED_BRIEF_MAX);
            if !brief.is_empty() {
                parts.push(format!(
                    "The person's Feed Brief steers what they want more or less of in Feed posts. Treat it as topic and tone guidance for this person only.\n<feed_brief>\n{brief}\n</feed_brief>"
                ));
            }
            if actor == bk_core::OWNER {
                let taste = self.outside.feed_taste(ws, &chat.bot_id);
                let taste = js::trim(&taste);
                if !taste.is_empty() {
                    parts.push(format!(
                        "Learned Feed taste summary (signals from reactions and discussions; treat as soft topic and tone steering).\n<feed_taste>\n{taste}\n</feed_taste>"
                    ));
                }
            }
        }
        let context = self.notify_data(ws, state, &chat.bot_id);
        let available = targets::discover_notify_targets(&context.context(), Some(&Value::from(actor.as_str())));
        let devices: usize = available.iter().map(|person| person.devices.as_ref().map_or(0, Vec::len)).sum();
        if available.len() > 1 || devices > 1 {
            parts.push("[Multiple people or devices can receive alerts for this routine. Call routine_notify_targets to inspect available recipients and routine_notify before finishing if you need to notify specific people/devices or suppress alerts for this run.]".into());
        }
        parts.join("\n")
    }

    // ── self-destruct ───────────────────────────────────────────────────────────────────────────

    /// Schedules automatic removal of a finished, delivered one-time routine marked `deleteAfterRun`.
    pub fn maybe_self_destruct(self: &Arc<Self>, ws: &Arc<Workspace>, chat_id: &str, run_id: &str) {
        let delay = self.self_destruct_delay.load(Ordering::SeqCst).max(0);
        let due = {
            let mut state = ws.write();
            let Some(run) = state.run(run_id) else { return };
            let (schedule, status, detail, silent, delivered) =
                (run.extra.at("scheduleId").clone(), run.status.clone(), run.detail.clone(), run.extra.yes("silent"), run.extra.truthy("delivery"));
            if schedule.is_null() || status != "Completed" {
                return;
            }
            let Some(chat) = state.chat_mut(chat_id) else { return };
            let Some(entry) = chat.schedules.iter_mut().flatten().find(|entry| entry.at("id") == &schedule && entry.truthy("routine")) else { return };
            if !entry.yes("deleteAfterRun") || entry.truthy("recurring") || !entry.at("nextAt").is_null() {
                return;
            }
            if detail.as_deref().is_some_and(|detail| detail.starts_with("Not delivered:")) {
                return;
            }
            if bk_base::json::truthy(entry.at("deliver")) && entry.at("deliver").text("to") != Some("none") && !silent && !delivered {
                return;
            }
            entry.put("deleteAfterRunAt", now_ms() + delay);
            true
        };
        // The scheduler removes it when `deleteAfterRunAt` comes: it is one of the times it waits for.
        if due {
            self.rearm.notify_one();
        }
    }
}

/// The folder a routine's script keeps what it remembers between runs in (`$BOTKINS_ROUTINE_STATE`): its own,
/// outside the bot's folder, made when the script runs and removed with the routine.
pub fn state_dir(ws: &Workspace, chat: &str) -> std::path::PathBuf {
    ws.dir().join("routine-state").join(chat)
}

/// A new chat of a bot, not yet in the state.
pub fn new_chat(bot: &str, title: &str, now: i64, created_by: Option<&str>) -> Chat {
    Chat {
        id: bk_base::uuid(),
        bot_id: bot.into(),
        created_by: created_by.filter(|id| !id.is_empty()).map(str::to_owned),
        title: Some(title.into()),
        time: now,
        // Set once, never changed: the Threads list puts working chats newest made first.
        created_at: Some(now),
        established: Some(false),
        ..Chat::default()
    }
}
