//! The hill climber: each bot's self-improvement. After every turn it records friction signals with no
//! model, and then either reviews one lesson locally (with the learning policy in force) or, when the
//! gate says a retro is worth a model turn, runs a silent retro (the earlier mode).
//!
//! Follows `hill-climber.mjs`. This file holds the switches, the admission of turns that may teach, the
//! recorder, the gate and the local review; the retro is in [`crate::retro`], what the apps show and set in
//! [`crate::view`].
//!
//! Only the host owner's words teach a bot. Text a bot wrote (a teammate's ask, a routine's or task's
//! prompt, a panel refresh, a proactive check, a reaction) and a member's words are never lessons.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Json, Result, Value, js, json, time};
use bk_core::{
    Workspace,
    rules::{is_group, message_of_run, place_since},
};
use bk_memory::{guard::is_owner_only_chat, live::Live};
use bk_state::{Chat, Message, Run, State};
use parking_lot::Mutex;

use crate::{
    files,
    lessons::{self, fingerprint, guidance, matching_slots, outcomes, preference, slot_for, valid_lesson},
    links::Links,
    policy::{LearningPolicy, Quiet, Stops},
    retro::Job,
    scoring::{
        COOLDOWN_GAP_MS, COOLDOWN_PER_DAY, COOLDOWN_QUICK_PER_DAY, DAY, HOUR, RECURRENCE_CHATS, RECURRENCE_COUNT, RECURRENCE_DAYS, SIGNAL_DAYS, day_of,
        is_friction, key_of,
    },
    store::{ScoreOptions, Store},
    text::{COSTLY, RULE, bot_written, classify, clip, fold, pattern_key, repair_label, scrub},
};

/// How long the legacy gate waits after a turn before it looks.
pub const GATE_DELAY_MS: u64 = 2_000;
const TURN_DAYS_KEPT: i64 = 180;
/// The most turns that may be admitted and not yet recorded.
const ADMISSIONS_MAX: usize = 256;
/// The most ended turns of one bot that wait to be recorded.
const QUEUE_MAX: usize = 256;

/// Changes one review may make, unless the bot or the computer sets another number (1 to 10).
pub const MAX_CHANGES: i64 = 3;
/// The range of changes per review.
pub const MAX_CHANGES_RANGE: (i64, i64) = (1, 10);

/// A number of changes per review as given: a whole number from 1 to 10, or a clear refusal. Never clamped.
pub fn max_changes_field(value: &Value) -> Result<i64> {
    match json::whole(value).filter(|n| value.is_number() && (MAX_CHANGES_RANGE.0..=MAX_CHANGES_RANGE.1).contains(n)) {
        Some(n) => Ok(n),
        None => Err(bk_base::Error::new(format!("Changes per review is a whole number from {} to {}.", MAX_CHANGES_RANGE.0, MAX_CHANGES_RANGE.1))),
    }
}

pub(crate) fn valid_count(value: &Value) -> Option<i64> {
    json::whole(value).filter(|n| value.is_number() && (MAX_CHANGES_RANGE.0..=MAX_CHANGES_RANGE.1).contains(n))
}

/// Whether a message of a chat may be mined by a review.
pub type Filter<'a> = Box<dyn Fn(&Chat, &Message) -> bool + 'a>;

/// A turn of the owner's own that may teach: what is checked again when it is recorded.
#[derive(Clone, Debug)]
struct Admission {
    chat: String,
    bot: String,
    epoch: i64,
    message_time: Option<i64>,
    content: String,
}

/// The state of the learning of the host.
#[derive(Default)]
pub(crate) struct Inner {
    pub(crate) timers: HashMap<String, tokio::task::JoinHandle<()>>,
    pub(crate) running: HashMap<String, Arc<Job>>,
    admissions: Vec<(String, Admission)>,
    /// The latest unclaimed post-run batch only, never rehydrated from history.
    ready: HashMap<String, Vec<Value>>,
    /// The turns that ended and are not yet recorded, by bot.
    queued: HashMap<String, VecDeque<Facts>>,
    /// The bots whose worker is going.
    working: HashSet<String>,
    /// The feature stopped.
    stopped: bool,
}

/// What a finished turn left, taken out of the state: the rows it adds and what the worker is to write.
struct Facts {
    bot: String,
    chat: String,
    run: String,
    now: i64,
    policy: bool,
    epoch: i64,
    /// The owner's own words: the turn is counted.
    counts: bool,
    /// The destination list and the chat, time and fingerprint it may later check against.
    input: Option<(&'static str, Value)>,
    rows: Vec<Value>,
    /// The batch a local review reads (the learning policy).
    ready: Option<Vec<Value>>,
    repairs: Option<Repairs>,
    /// Whether the bot's gate is to look.
    answers: bool,
}

/// What opens a repair thread: a costly miss, or a correction that came twice within the hour.
struct Repairs {
    label: Option<&'static str>,
    correction: bool,
    index: usize,
    time: Option<i64>,
    quiet: bool,
}

/// Each bot's self-improvement.
pub struct Climber {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) store: Store,
    pub(crate) policy: Arc<LearningPolicy>,
    pub(crate) links: Links,
    pub(crate) inner: Mutex<Inner>,
    pub(crate) me: Weak<Climber>,
    /// Told when a bot's worker has nothing left.
    pub(crate) idle: tokio::sync::Notify,
}

/// What a legacy gate or local review decided to run.
#[derive(Clone, Debug, Default)]
pub struct Plan {
    /// "quick" captures one stated rule, "full" reviews recurring patterns, verdicts and costly misses.
    pub mode: String,
    pub reasons: Vec<String>,
    pub signal: Option<Value>,
    pub through: i64,
    /// The policy's epoch when the plan was made (a local review).
    pub epoch: Option<i64>,
    /// The lessons of a local review.
    pub list: Vec<Value>,
}

impl Stops for Climber {
    fn stop_bot(&self, state: &mut State, bot_id: &str, now: i64) {
        if let Some(timer) = self.inner.lock().timers.remove(bot_id) {
            timer.abort();
        }
        let _ = state;
        let _ = self.store.mark_reviewed(bot_id, now);
    }
}

impl Climber {
    /// The learning of a host, with what its neighbours give.
    pub fn new(ws: &Arc<Workspace>, policy: Arc<LearningPolicy>, links: Links) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            ws: Arc::downgrade(ws),
            store: Store::new(ws.dir()),
            policy,
            links,
            inner: Mutex::new(Inner::default()),
            me: me.clone(),
            idle: tokio::sync::Notify::new(),
        })
    }

    pub(crate) fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    /// What it keeps of each bot, on disk.
    pub fn store(&self) -> &Store {
        &self.store
    }

    /// Whether a review is running, so that the host doesn't count itself idle.
    pub fn busy(&self) -> bool {
        !self.inner.lock().running.is_empty()
    }

    // ── Switches ──

    /// Whether the learning policy decides.
    pub fn policy_on(&self) -> bool {
        self.policy.enabled()
    }

    /// Whether the computer lets bots learn.
    pub fn host_on(&self, state: &State) -> bool {
        if self.policy_on() { self.policy.host_on() } else { state.settings().at("selfImprovement") != &Value::Bool(false) }
    }

    /// Whether automatic learning may collect, review or write for this bot.
    pub fn enabled(&self, state: &State, bot: &str) -> bool {
        if self.policy_on() {
            return self.policy.allows(state, bot) == Some(true);
        }
        state.bot(bot).is_some_and(|found| self.host_on(state) && found.extra.get("learning").is_none_or(|learning| !learning.no("on")))
    }

    /// Still allowed, and learning was not switched off anywhere since this job began (no late write after an opt-out).
    pub fn current(&self, state: &State, bot: &str, epoch: Option<i64>) -> bool {
        self.enabled(state, bot) && (!self.policy_on() || epoch == Some(self.policy.epoch()))
    }

    /// The learning was switched off or on somewhere: queued reviews are dropped and ones running are told to stop.
    pub fn cancel_reviews(&self) {
        let mut inner = self.inner.lock();
        inner.ready.clear();
        for (_, timer) in inner.timers.drain() {
            timer.abort();
        }
        for job in inner.running.values() {
            job.cancel.cancel();
        }
    }

    fn private_turn(&self, live: &Live, chat: &Chat, run: &Run, message: Option<&Message>) -> bool {
        let truthy = |value: Value| json::truthy(&value);
        let Some(message) = message else { return false };
        let chat_flag = |key: &str| truthy(chat.field(key));
        let run_flag = |key: &str| truthy(run.field(key));
        let message_flag = |key: &str| truthy(message.field(key));
        chat.bot_ids.is_none()
            && !chat_flag("group")
            && !chat_flag("isolated")
            && !chat_flag("workflowId")
            && !chat_flag("projectChat")
            && !chat_flag("forkedFrom")
            && !chat_flag("taskId")
            && !chat_flag("routineId")
            && !run_flag("agentOrigin")
            && !run_flag("inbox")
            && run.field("hookChain").as_array().is_none_or(Vec::is_empty)
            && !run_flag("reaction")
            && message.field("author").filled("memberId").is_none()
            && !message_flag("from")
            && !run_flag("recipeEvent")
            && !run_flag("childOf")
            && !message_flag("automatic")
            && !message_flag("taskUpdate")
            && message.field("also").as_array().is_none_or(|also| also.is_empty())
            && !message_flag("proactiveRunId")
            && !message_flag("proactive")
            && !message_flag("sender")
            && !message_flag("agent")
            && chat.id == run.chat_id
            && is_owner_only_chat(live, chat)
            && bot_written(Some(chat), Some(run), Some(message), false).is_none()
    }

    // ── Admission: which turns may teach ──

    /// The run's last message of the person's. A long history is never read from its start: the search begins at the run's own message.
    fn user_message<'a>(chat: &'a Chat, run: &Run) -> Option<(usize, &'a Message)> {
        let from = message_of_run(chat, run)?;
        chat.messages
            .since(from)
            .enumerate()
            .filter(|(_, message)| message.role == "user" && message.run_id.as_deref() == Some(run.id.as_str()))
            .last()
            .map(|(at, message)| (from + at, message))
    }

    /// The mark of a message that waits: the epoch it was made in, when its turn may be learned from.
    pub fn mark(&self, ws: &Workspace, state: &State, chat: &Chat, options: &bk_base::Map) -> Option<Value> {
        if !self.policy_on() || options.truthy("suggestedAction") || self.policy.allows(state, &chat.bot_id) != Some(true) {
            return None;
        }
        if options.at("author").filled("memberId").is_some() || options.truthy("from") || bk_core::people::agent_origin(options).is_some() {
            return None;
        }
        let live = Live::new(ws, state);
        (is_owner_only_chat(&live, chat) && !is_group(chat)).then(|| json!(self.policy.epoch()))
    }

    /// A turn of the owner's own began. `mark` is the waiting message's, when it waited.
    pub fn admit(&self, ws: &Workspace, state: &State, chat: &Chat, run_id: &str, mark: Option<&Value>) {
        if mark.is_some_and(|mark| json::whole(mark) != Some(self.policy.epoch())) {
            return;
        }
        if !self.policy_on() || !self.enabled(state, &chat.bot_id) {
            return;
        }
        let Some(run) = state.run(run_id) else { return };
        let Some((_, message)) = Self::user_message(chat, run) else { return };
        let live = Live::new(ws, state);
        if self.private_turn(&live, chat, run, Some(message)) {
            let mut inner = self.inner.lock();
            inner.admissions.retain(|(id, _)| id != run_id);
            if inner.admissions.len() >= ADMISSIONS_MAX {
                inner.admissions.remove(0);
            }
            inner.admissions.push((
                run_id.to_owned(),
                Admission {
                    chat: chat.id.clone(),
                    bot: chat.bot_id.clone(),
                    epoch: self.policy.epoch(),
                    message_time: message.time,
                    content: fingerprint(&json!([run_id, message.words()])),
                },
            ));
        }
    }

    /// Something else was said in the turn: it is not learned from.
    pub fn exclude(&self, run: &str) {
        self.inner.lock().admissions.retain(|(id, _)| id != run);
    }

    fn admitted(&self, live: &Live, state: &State, chat: &Chat, run: &Run) -> bool {
        let entry = self.inner.lock().admissions.iter().find(|(id, _)| *id == run.id).map(|(_, entry)| entry.clone());
        let Some(entry) = entry else { return false };
        let Some((_, message)) = Self::user_message(chat, run) else { return false };
        entry.chat == chat.id
            && entry.bot == chat.bot_id
            && self.current(state, &chat.bot_id, Some(entry.epoch))
            && self.private_turn(live, chat, run, Some(message))
            && entry.message_time == message.time
            && entry.content == fingerprint(&json!([run.id, message.words()]))
    }

    /// A positive list, not a cursor: opted-out, unmarked legacy, forked and interrupted messages can never
    /// be mined by a later nightly or forced pass.
    pub fn review_filter<'a>(&'a self, state: &'a State, bot: &'a str) -> Filter<'a> {
        self.input_filter(state, bot, false)
    }

    /// Only local memory extraction and its quiet trigger may use classified preferences.
    pub fn memory_filter<'a>(&'a self, state: &'a State, bot: &'a str) -> Filter<'a> {
        self.input_filter(state, bot, true)
    }

    fn input_filter<'a>(&'a self, state: &'a State, bot: &'a str, memory: bool) -> Filter<'a> {
        if !self.policy_on() {
            return Box::new(|_, _| true);
        }
        if !self.enabled(state, bot) {
            return Box::new(|_, _| false);
        }
        let saved = self.store.state(bot);
        let epoch = json::whole(saved.at("inputEpoch"));
        if epoch != Some(self.policy.epoch()) {
            return Box::new(|_, _| false);
        }
        let memory = memory && json::whole(saved.at("memoryInputEpoch")) == epoch;
        Box::new(move |chat, message| {
            let Some(run) = message.run_id.as_deref().filter(|run| !run.is_empty()) else { return false };
            let flag = |key: &str| json::truthy(&message.field(key));
            let input = saved.at("inputs").get(run).or_else(|| saved.at("memoryInputs").get(run).filter(|_| memory));
            let Some(input) = input.and_then(Value::as_array) else { return false };
            chat.bot_id == bot
                && chat.bot_ids.is_none()
                && !json::truthy(&chat.field("projectChat"))
                && !flag("from")
                && !flag("automatic")
                && message.role == "user"
                && message.field("author").filled("memberId").is_none()
                && message.field("also").as_array().is_none_or(|also| also.is_empty())
                && input.first().and_then(Value::as_str) == Some(chat.id.as_str())
                && input.get(1).and_then(Value::as_i64) == message.time
                && self.current(state, bot, epoch)
                && input.get(2).and_then(Value::as_str) == Some(fingerprint(&json!([run, message.words()])).as_str())
        })
    }

    // ── 1. Recorder ──

    /// A turn ended: what it taught is taken out of the state at once, and the files are written by the bot's own worker, one turn
    /// after another, off the state's lock. Failures are logged and the turn goes on.
    pub fn on_turn(self: &Arc<Self>, ws: &Arc<Workspace>, chat: &str, run: &str) {
        let now = time::now_ms();
        let facts = {
            let state = ws.read();
            self.prepare(ws, &state, chat, run, now)
        };
        match facts {
            Ok(Some(facts)) => self.enqueue(ws, facts),
            Ok(None) => {}
            Err(error) => tracing::error!("Hill Climber: {}", error.message()),
        }
    }

    /// Records one finished turn now, on this thread, with the state let go before any file is written. Gives the bot whose gate should
    /// look, or none. The host records through [`Climber::on_turn`]; this is for callers that are off the turn's path.
    pub fn record(self: &Arc<Self>, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, now: i64) -> Result<Option<String>> {
        let facts = {
            let state = ws.read();
            self.prepare(ws, &state, chat_id, run_id, now)?
        };
        match facts {
            Some(facts) => self.apply(ws, facts),
            None => Ok(None),
        }
    }

    /// Everything a recorded turn needs of the state: whether it teaches, who, and the rows it leaves. Nothing is written here.
    fn prepare(&self, ws: &Arc<Workspace>, state: &State, chat_id: &str, run_id: &str, now: i64) -> Result<Option<Facts>> {
        let (Some(chat), Some(run)) = (state.chat(chat_id), state.run(run_id)) else { return Ok(None) };
        let live = Live::new(ws, state);
        let proactive_check = json::truthy(&run.field("recovery").at("proactiveCheck").clone());
        let policy = self.policy_on();
        if policy {
            let eligible = self.admitted(&live, state, chat, run);
            self.exclude(run_id);
            if !eligible || proactive_check || run.status == "Working" {
                return Ok(None);
            }
        }
        if !self.host_on(state) {
            return Ok(None);
        }
        // From the run's own message on: the history before it is not read.
        let from = message_of_run(chat, run);
        let message = from.and_then(|from| chat.messages.get(from).map(|message| (from, message)));
        let reply = chat
            .messages
            .since(from.unwrap_or_else(|| place_since(chat, run.time)))
            .filter(|m| m.run_id.as_deref() == Some(run_id) && m.role == "assistant" && m.bot_id.as_deref().is_some_and(|bot| !bot.is_empty()))
            .last();
        let bot = if is_group(chat) { reply.and_then(|reply| reply.bot_id.clone()).unwrap_or_else(|| chat.bot_id.clone()) } else { chat.bot_id.clone() };
        if !self.enabled(state, &bot) {
            return Ok(None);
        }
        if policy && !self.private_turn(&live, chat, run, message.map(|(_, m)| m)) {
            return Ok(None);
        }
        if policy && let Some((index, _)) = message {
            self.links.replies.link_reply(ws, state, &chat.id, index, &bot);
        }
        let why = bot_written(Some(chat), Some(run), message.map(|(_, m)| m), proactive_check);
        if matches!(why, Some("own" | "temporary" | "helper")) {
            return Ok(None);
        }
        let epoch = self.policy.epoch();
        let mut base = bk_base::Map::new();
        base.insert("t".into(), now.into());
        base.insert("bot".into(), bot.clone().into());
        base.insert("chat".into(), chat.id.clone().into());
        base.insert("run".into(), run.id.clone().into());
        if policy {
            base.insert("epoch".into(), epoch.into());
        }
        let base = Value::Object(base);
        let mut out: Vec<Value> = Vec::new();
        let mut repair_kind: Option<&'static str> = None;
        let mut repair_label_text: Option<&'static str> = None;
        let mut input = None;
        if why.is_none() {
            let message_row = message.map(|(_, m)| m);
            let text = message_row.map(Message::words).unwrap_or_default();
            let folded = fold(text);
            let intent = if policy { preference(&folded) } else { None };
            let kind = classify(text).or(intent.as_ref().map(|_| "preference"));
            let costly = crate::jsre::test(&COSTLY, &folded);
            // Typed lessons have their own Undo. Never duplicate one as an automatic memory.
            if policy && !costly && intent.is_none() && matches!(kind, None | Some("preference")) {
                let target = if kind.is_some() { "memoryInputs" } else { "inputs" };
                input = Some((target, json!([chat.id, message_row.and_then(|m| m.time), fingerprint(&json!([run_id, text]))])));
            }
            if kind.is_some() || costly {
                let signal_kind = kind.unwrap_or("correction");
                let mut signal = base.clone();
                signal["kind"] = signal_kind.into();
                if policy {
                    let label = intent.as_ref().map(|intent| intent.code.as_str()).or_else(|| repair_label(&folded)).unwrap_or(signal_kind);
                    signal["key"] = format!("said:{label}").into();
                    if let Some(intent) = &intent {
                        signal["lesson"] = intent.code.clone().into();
                        signal["rule"] = intent.explicit.into();
                        if !intent.explicit {
                            let slot = slot_for(&intent.code).unwrap_or_default();
                            signal["afterUndo"] = self.last_undo(ws, &bot, slot).map_or(Value::Null, Value::from);
                        }
                    }
                } else {
                    signal["text"] = scrub(&clip(text, 500)).into();
                    // Only a message that was classified can state a rule.
                    if kind.is_some() && crate::jsre::test(&RULE, &folded) {
                        signal["rule"] = true.into();
                    }
                }
                if costly {
                    signal["costly"] = true.into();
                }
                out.push(signal);
                repair_kind = Some(signal_kind);
                if costly {
                    repair_label_text = repair_label(&folded);
                }
            }
        }
        if policy {
            for signal in outcomes(ws, state, &*self.links.board, &bot, run) {
                out.push(merge(&base, &signal));
            }
        } else {
            for step in run.steps.iter().filter(|step| step.status.as_deref() == Some("Failed")) {
                let name = step
                    .name
                    .clone()
                    .filter(|name| !name.is_empty())
                    .or_else(|| step.extra.get("title").map(js::string).filter(|t| !t.is_empty()))
                    .unwrap_or_else(|| "?".into());
                let output = step.output.clone().or_else(|| step.extra.get("error").map(js::string)).unwrap_or_default();
                let mut signal = base.clone();
                signal["kind"] = "tool_failure".into();
                signal["tool"] = clip(&name, 120).into();
                signal["error"] = scrub(&clip(&output, 400)).into();
                out.push(signal);
            }
            if run.status == "Needs you"
                && let Some(detail) = run.detail.as_deref().filter(|detail| !detail.is_empty())
            {
                let mut signal = base.clone();
                signal["kind"] = "error".into();
                signal["error"] = scrub(&clip(detail, 400)).into();
                out.push(signal);
            }
        }
        let rows: Vec<Value> = out
            .iter()
            .map(|signal| {
                let mut row = signal.clone();
                if !row.truthy("key") {
                    row["key"] = pattern_key(signal).into();
                }
                row
            })
            .collect();
        let ready = (policy && out.iter().any(|signal| signal.truthy("lesson"))).then(|| out.clone());
        // §7.6: a content-free repair thread, opened at once (no model call).
        let repairs =
            (why.is_none() && is_owner_only_chat(&live, chat) && (!policy || !out.iter().any(|s| s.truthy("rule") && s.truthy("lesson")))).then(|| {
                let (index, time) = message.map_or((chat.messages.len().saturating_sub(1), None), |(index, m)| (index, m.time));
                Repairs {
                    label: repair_label_text,
                    correction: repair_kind == Some("correction"),
                    index,
                    time,
                    quiet: policy && self.policy.shows_updates(state, &bot) != Some(true),
                }
            });
        Ok(Some(Facts {
            bot: bot.clone(),
            chat: chat.id.clone(),
            run: run_id.to_owned(),
            now,
            policy,
            epoch,
            counts: why.is_none(),
            input,
            rows,
            ready,
            repairs,
            answers: !out.is_empty() || why.is_none(),
        }))
    }

    /// Writes what a turn taught: the counts, the signals and the repair. The state is not held, and is asked for only for a moment.
    fn apply(self: &Arc<Self>, ws: &Arc<Workspace>, facts: Facts) -> Result<Option<String>> {
        let Facts { bot, chat, run, now, policy, epoch, counts, input, rows, ready, repairs, answers } = facts;
        if counts {
            let mut saved = self.store.state(&bot);
            let day = day_of(now);
            if !saved.at("turns").is_object() {
                saved["turns"] = json!({});
            }
            let count = saved.at("turns").at(&day).as_f64().unwrap_or(0.0) + 1.0;
            saved["turns"][day.as_str()] = json::number(count);
            let cutoff = day_of(now - TURN_DAYS_KEPT * DAY);
            if let Some(turns) = saved["turns"].as_object_mut() {
                turns.retain(|d, _| d.as_str() >= cutoff.as_str());
            }
            if let Some((target, input)) = input {
                if json::whole(saved.at("inputEpoch")) != Some(epoch) {
                    saved["inputEpoch"] = epoch.into();
                    saved["inputs"] = json!({});
                }
                // An older host can advance inputEpoch without knowing about memoryInputs.
                if json::whole(saved.at("memoryInputEpoch")) != Some(epoch) {
                    saved["memoryInputEpoch"] = epoch.into();
                    saved["memoryInputs"] = json!({});
                }
                if !saved.at(target).is_object() {
                    saved[target] = json!({});
                }
                saved[target][run.as_str()] = input;
                for inputs in ["inputs", "memoryInputs"] {
                    let Some(inputs) = saved.get_mut(inputs).and_then(Value::as_object_mut) else { continue };
                    inputs.retain(|_, input| !input.get(1).and_then(Value::as_f64).is_some_and(|t| t < (now - SIGNAL_DAYS * DAY) as f64));
                }
            }
            self.store.save_state(&bot, &saved)?;
        }
        for row in &rows {
            self.store.append(&bot, row)?;
        }
        if let Some(repairs) = repairs {
            if let Some(label) = repairs.label {
                self.open_repair(&bot, label, &chat, repairs.index, repairs.time, None, repairs.quiet, now)?;
            } else if repairs.correction {
                let recent: Vec<Value> = self
                    .store
                    .signals(&bot)
                    .into_iter()
                    .filter(|r| {
                        r.text("kind") == Some("correction")
                            && (!policy || json::whole(r.at("epoch")) == Some(epoch))
                            && r.text("chat") == Some(chat.as_str())
                            && r.at("t").as_f64().is_some_and(|t| now as f64 - t <= HOUR as f64 && t <= now as f64)
                    })
                    .collect();
                if recent.len() >= 2 {
                    let refs = self.correction_sources(ws, &bot, &chat, &recent[recent.len().saturating_sub(6)..]);
                    self.open_repair(&bot, "repeated correction", &chat, repairs.index, repairs.time, Some(&refs), repairs.quiet, now)?;
                }
            }
        }
        if let Some(batch) = ready {
            self.inner.lock().ready.insert(bot.clone(), batch);
            self.schedule(ws, &bot, now);
        }
        Ok(answers.then_some(bot))
    }

    /// Where the recent corrections of a chat stand, found from the run each one answered. The state is held for the lookup alone.
    fn correction_sources(&self, ws: &Workspace, bot: &str, chat_id: &str, recent: &[Value]) -> Vec<Value> {
        let state = ws.read();
        let Some(chat) = state.chat(chat_id) else { return Vec::new() };
        let mut refs = Vec::new();
        for sig in recent {
            let Some(run) = sig.text("run").and_then(|id| state.run(id)) else { continue };
            let Some(at) = message_of_run(chat, run) else { continue };
            let time = chat.messages.get(at).and_then(|m| m.time).map_or_else(|| sig.at("t").clone(), Value::from);
            refs.push(json!({"type": "chat", "chatId": chat.id, "message": at, "messageTime": time, "botId": bot}));
        }
        refs
    }

    #[allow(clippy::too_many_arguments)]
    fn open_repair(&self, bot: &str, label: &str, chat: &str, index: usize, time: Option<i64>, refs: Option<&[Value]>, quiet: bool, now: i64) -> Result<()> {
        let made = self.store.open_repair(bot, label, chat, index, time, refs, now)?;
        // Quiet learning: a repair is private history with a content-free receipt, never a notice.
        if made.is_some() && quiet {
            self.policy.quiet_update(bot, &Quiet { kind: Some("repair".into()), ..Quiet::default() })?;
        }
        Ok(())
    }

    // ── The worker of each bot ──

    /// Hands a recorded turn to its bot's worker. Turns of one bot are applied in the order they ended, whichever chat they are in.
    /// A full queue drops the turn (it is only a count and a signal); a stopped feature takes nothing.
    fn enqueue(self: &Arc<Self>, ws: &Arc<Workspace>, facts: Facts) {
        let bot = facts.bot.clone();
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            self.finish(ws, facts);
            return;
        };
        {
            let mut inner = self.inner.lock();
            if inner.stopped {
                return;
            }
            let queue = inner.queued.entry(bot.clone()).or_default();
            if queue.len() >= QUEUE_MAX {
                tracing::warn!("Hill Climber: {bot} has too many turns waiting, one was not recorded");
                return;
            }
            queue.push_back(facts);
            if !inner.working.insert(bot.clone()) {
                return;
            }
        }
        let (me, ws) = (self.clone(), ws.clone());
        runtime.spawn(async move {
            loop {
                let next = {
                    let mut inner = me.inner.lock();
                    let next = if inner.stopped { None } else { inner.queued.get_mut(&bot).and_then(|queue| queue.pop_front()) };
                    if next.is_none() {
                        inner.queued.remove(&bot);
                        inner.working.remove(&bot);
                        me.idle.notify_waiters();
                        return;
                    }
                    next
                };
                let Some(facts) = next else { return };
                let (worker, ws) = (me.clone(), ws.clone());
                // The files are written off the runtime's threads.
                if tokio::task::spawn_blocking(move || worker.finish(&ws, facts)).await.is_err() {
                    tracing::error!("Hill Climber: a turn could not be recorded");
                }
            }
        });
    }

    /// Applies one turn, and in the earlier mode lets the gate look soon.
    fn finish(self: &Arc<Self>, ws: &Arc<Workspace>, facts: Facts) {
        let now = facts.now;
        // The turn listener runs before this worker writes the input. Only wake the quiet
        // scheduler once it can check the fingerprint. No message text leaves the recorder.
        let recorded = facts.policy.then(|| (facts.chat.clone(), facts.epoch));
        match self.apply(ws, facts) {
            Ok(Some(bot)) if !self.policy_on() => self.schedule(ws, &bot, now),
            Ok(Some(_)) => {
                if let Some((chat, epoch)) = recorded
                    && epoch == self.policy.epoch()
                {
                    ws.tell(bk_core::Event::Told { name: "learning.turnRecorded", about: json!({"chat":chat}) });
                }
            }
            Ok(_) => {}
            Err(error) => tracing::error!("Hill Climber: {}", error.message()),
        }
    }

    /// Waits until every turn that ended has been recorded.
    pub async fn settle(&self) {
        loop {
            let waiting = self.idle.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.inner.lock().working.is_empty() {
                return;
            }
            waiting.await;
        }
    }

    /// The feature stops: turns that are waiting are not recorded, and nothing more is taken.
    pub fn stop(&self) {
        {
            let mut inner = self.inner.lock();
            inner.stopped = true;
            inner.queued.clear();
        }
        self.cancel_reviews();
        self.idle.notify_waiters();
    }

    /// Undo also withdraws the old evidence for an inference. Compare identities, not clocks: another chat
    /// and Undo can land in the same millisecond.
    pub fn last_undo(&self, ws: &Workspace, bot: &str, slot: &str) -> Option<String> {
        self.links.upkeep.last_undone(ws, bot, &format!("memory/{bot}/alignment/lessons/{slot}.json"))
    }

    // ── The local review ──

    /// The existing gate and ordered promotion lock own these changes, too. Only review evidence from this
    /// event; history alone never starts or replays work.
    pub fn local_review(&self, ws: &Workspace, bot: &str, now: i64, batch: &[Value]) -> Option<Plan> {
        let epoch = self.policy.epoch();
        let mut list = Vec::new();
        let mut history: Option<Vec<Value>> = None;
        for row in batch {
            let Some(code) = row.filled("lesson") else { continue };
            if json::whole(row.at("epoch")) != Some(epoch) || row.text("bot") != Some(bot) {
                continue;
            }
            let reason = if row.text("kind") == Some("recovery") {
                "verified"
            } else if row.truthy("rule") {
                "owner"
            } else {
                "repeated"
            };
            let mut sources = vec![row.clone()];
            if reason == "repeated" {
                let older_rows = history.get_or_insert_with(|| self.store.signals(bot).into_iter().rev().collect());
                for older in older_rows.iter() {
                    let Some(older_code) = older.filled("lesson") else { continue };
                    if json::whole(older.at("epoch")) != Some(epoch)
                        || older.text("bot") != Some(bot)
                        || older.at("run") == row.at("run")
                        || slot_for(older_code) != slot_for(code)
                    {
                        continue;
                    }
                    let too_old = older.at("t").as_f64().is_none_or(|t| now as f64 - t > (RECURRENCE_DAYS * DAY) as f64);
                    if older_code != code || older.truthy("rule") || row.at("afterUndo") != older.at("afterUndo") || too_old {
                        break;
                    }
                    if older.at("chat") != row.at("chat") {
                        sources.push(older.clone());
                        break;
                    }
                }
                if sources.len() < 2 {
                    continue;
                }
            }
            let evidence: Vec<Value> = sources.iter().map(|s| fingerprint(&json!([bot, s.at("chat"), s.at("run"), s.at("epoch")])).into()).collect();
            list.push(json!({"lesson": {"v": 1, "code": code, "reason": reason, "evidence": evidence}, "sources": sources}));
        }
        let _ = ws;
        if list.is_empty() {
            return None;
        }
        let rule = batch.iter().find(|s| s.truthy("rule") && s.truthy("lesson")).cloned();
        let reasons = list.iter().map(|item| item.at("lesson").text("reason").unwrap_or_default().to_owned()).collect();
        Some(Plan { mode: if rule.is_some() { "quick" } else { "full" }.into(), epoch: Some(epoch), list, through: now, signal: rule, reasons })
    }

    /// The saved lesson of a slot: its path, and its row or none; none for the whole answer when what is there is not a lesson.
    pub fn lesson_at(&self, ws: &Workspace, bot: &str, slot: &str) -> Result<Option<(String, Option<Value>)>> {
        let path = format!("memory/{bot}/alignment/lessons/{slot}.json");
        let full = ws.dir().join(&path);
        let mut at = ws.dir().to_path_buf();
        for part in path.split('/') {
            at.push(part);
            if std::fs::symlink_metadata(&at).is_ok_and(|meta| meta.file_type().is_symlink()) {
                return Err(bk_base::Error::new("Target path traversal refused."));
            }
        }
        let Ok(meta) = bk_base::os::stat(&full) else { return Ok(Some((path, None))) };
        if !meta.is_file() || bk_base::os::MetadataExt::nlink(&meta) != 1 || meta.len() > 1024 {
            return Ok(None);
        }
        let value: Value = serde_json::from_str(&files::read_text(&full).unwrap_or_default()).map_err(|error| bk_base::Error::new(error.to_string()))?;
        Ok(valid_lesson(&value, Some(slot)).then_some((path, Some(value))))
    }

    /// Private context for the owner's request: the lessons of the slots the question matches.
    pub fn recall(&self, ws: &Workspace, state: &State, chat: &Chat, run: &Run, text: &str) -> String {
        if !self.policy_on() || state.settings().at("continuityParts").as_str() == Some("off") {
            return String::new();
        }
        let live = Live::new(ws, state);
        if !self.admitted(&live, state, chat, run) {
            return String::new();
        }
        let question = fold(text);
        let over = preference(&question).and_then(|intent| slot_for(&intent.code));
        let mut lines = Vec::new();
        for slot in matching_slots(&question) {
            if over == Some(slot) {
                continue;
            }
            // Never block an owner turn on a damaged or unavailable slot.
            let Ok(Some((_, Some(row)))) = self.lesson_at(ws, &chat.bot_id, slot) else { continue };
            if let Some(line) = row.filled("code").and_then(guidance) {
                lines.push(line);
            }
        }
        if lines.is_empty() {
            String::new()
        } else {
            format!("\n\n[Private context for this request. Current instructions and permissions take precedence.]\n{}", lines.join("\n"))
        }
    }

    // ── 3. The gate ──

    /// A turn was recorded: looks at once (with the policy: one local pass over a completed turn) or after a moment.
    pub fn schedule(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str, now: i64) {
        if !self.enabled(&ws.read(), bot) {
            return;
        }
        if self.policy_on() {
            // One local pass over a completed turn. The typed path cannot open a background tool session,
            // make permissions broader or publish a skill.
            if let Some(plan) = self.gate(ws, bot, now) {
                self.spawn_retro(ws, bot, plan, now);
            }
            return;
        }
        let mut inner = self.inner.lock();
        if let Some(timer) = inner.timers.remove(bot) {
            timer.abort();
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (me, ws, bot_id) = (self.clone(), ws.clone(), bot.to_owned());
        let timer = runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(GATE_DELAY_MS)).await;
            me.inner.lock().timers.remove(&bot_id);
            if ws.is_closing() {
                return;
            }
            if let Some(plan) = me.gate(&ws, &bot_id, time::now_ms()) {
                me.spawn_retro(&ws, &bot_id, plan, time::now_ms());
            }
        });
        inner.timers.insert(bot.to_owned(), timer);
    }

    fn spawn_retro(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str, plan: Plan, now: i64) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (me, ws, bot) = (self.clone(), ws.clone(), bot.to_owned());
        runtime.spawn(async move {
            let _ = me.retro(&ws, &bot, plan, now).await;
        });
    }

    /// Whether a retro is worth a model turn now, with no model: a plan, or none.
    pub fn gate(&self, ws: &Workspace, bot: &str, now: i64) -> Option<Plan> {
        let state = ws.snapshot();
        if self.policy_on() {
            let batch = self.inner.lock().ready.remove(bot);
            return batch.filter(|_| self.enabled(&state, bot)).and_then(|batch| self.local_review(ws, bot, now, &batch));
        }
        if !self.enabled(&state, bot) || self.inner.lock().running.contains_key(bot) {
            return None;
        }
        let saved = self.store.state(bot);
        let since = saved.at("reviewed").as_f64().unwrap_or(0.0);
        let all: Vec<Value> =
            self.store.signals(bot).into_iter().filter(|r| r.at("t").as_f64().is_some_and(|t| now as f64 - t <= (SIGNAL_DAYS * DAY) as f64)).collect();
        let fresh: Vec<&Value> = all.iter().filter(|r| r.at("t").as_f64().is_some_and(|t| t > since)).collect();
        let mut reasons: Vec<String> = Vec::new();
        // A pattern that came back: 3 times, in 2 chats or more, within 30 days, with something not yet reviewed.
        let mut recent: Vec<(String, usize, Vec<Value>, bool)> = Vec::new();
        for r in &all {
            let t = r.at("t").as_f64().unwrap_or(f64::NAN);
            let kind = r.text("kind").unwrap_or_default();
            if now as f64 - t > (RECURRENCE_DAYS * DAY) as f64 || (!is_friction(kind) && kind != "preference") {
                continue;
            }
            let key = key_of(r);
            let at = recent.iter().position(|(seen, ..)| *seen == key).unwrap_or_else(|| {
                recent.push((key, 0, Vec::new(), false));
                recent.len() - 1
            });
            recent[at].1 += 1;
            if !recent[at].2.contains(r.at("chat")) {
                recent[at].2.push(r.at("chat").clone());
            }
            if t > since {
                recent[at].3 = true;
            }
        }
        let recurring: Vec<&str> = recent
            .iter()
            .filter(|(_, count, chats, fresh)| *fresh && *count >= RECURRENCE_COUNT && chats.len() >= RECURRENCE_CHATS)
            .map(|(key, ..)| key.as_str())
            .collect();
        if !recurring.is_empty() {
            reasons.push(format!("recurring: {}", recurring.iter().take(3).copied().collect::<Vec<_>>().join(", ")));
        }
        if fresh.iter().any(|r| r.truthy("costly")) {
            reasons.push("costly miss".into());
        }
        let ready =
            self.store.score(bot, ScoreOptions { now, window_days: 14, min_turns: 30.0 }).into_iter().filter(|s| s.text("verdict") != Some("wait")).count();
        if ready > 0 {
            reasons.push(format!("{ready} verdict{} ready", if ready == 1 { "" } else { "s" }));
        }
        let today = |key: &str| -> Vec<f64> { saved.list(key).iter().filter_map(Value::as_f64).filter(|t| now as f64 - t < DAY as f64).collect() };
        if !reasons.is_empty() {
            let retros = today("retros");
            if retros.len() < COOLDOWN_PER_DAY && !retros.iter().any(|t| now as f64 - t < COOLDOWN_GAP_MS as f64) {
                return Some(Plan { mode: "full".into(), reasons, through: now, ..Plan::default() });
            }
        }
        // A rule the owner stated outright: one quick capture for each, never again for the same one.
        let captured: Vec<&str> = saved.texts("captured");
        let rule = fresh.iter().find(|r| r.truthy("rule") && !captured.contains(&format!("{}:{}", js::string(r.at("t")), js::string(r.at("run"))).as_str()));
        if let Some(rule) = rule
            && today("quick").len() < COOLDOWN_QUICK_PER_DAY
        {
            return Some(Plan { mode: "quick".into(), reasons: vec!["stated rule".into()], signal: Some((*rule).clone()), through: now, ..Plan::default() });
        }
        None
    }
}

/// `{ ...base, ...signal }`.
pub(crate) fn merge(base: &Value, signal: &Value) -> Value {
    let mut out = base.clone();
    for (key, value) in signal.as_object().into_iter().flatten() {
        out[key.as_str()] = value.clone();
    }
    out
}

/// The day a time falls on, as turn counts key it.
pub fn day(t: i64) -> String {
    day_of(t)
}

/// What the lessons module says of a lesson's slot, for callers that hold only the code.
pub fn slot_of(code: &str) -> Option<&'static str> {
    lessons::slot_for(code)
}
