//! Following up in the host: the two calls the owner's devices make, the field they are shown, the tools a bot has, and the checks that
//! ride the schedule clock. Follows `improvement/following.mjs`, with its places in `workspace.mjs` and `runtime.mjs`.
//!
//! Off unless `BOTKINS_ENABLE_FOLLOWING=1` (or the host says so). While it is off nothing is read from or written to the state, no field is
//! shown, no tool is offered, there is no scheduler and so no timer, and the two calls answer that Following up is unsupported.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, Result, Value, json::json};
use bk_core::{BoxFuture, Feature, Registry, Workspace};
use bk_proactive::{agent::Agent, verifier::Upkeep};
use bk_spaces::spaces::Spaces;
use bk_state::{Chat, State};
use parking_lot::{Mutex, MutexGuard};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::{
    contract::{self, Context, access},
    jobs::{Exclusions, FollowUpJobs, Fut, Options as JobOptions, Store},
    matters::{Change, FIELD, Keep, Matters},
    runner::{self, Pass, Posting, Readable, Subject, hash, marked, message_at},
    tools::Tools,
};

/// What it takes from the rest of the host.
pub struct Options {
    /// Whether it is on. Nothing: the person's switch (`BOTKINS_ENABLE_FOLLOWING=1`).
    pub enabled: Option<bool>,
    /// The model of the check, and the calls around it (`ws.upkeep`).
    pub upkeep: Arc<dyn Upkeep>,
    /// The person's rules about what they never want to hear (`ws.proactive`), when the host has them.
    pub exclusions: Option<Arc<dyn Exclusions>>,
    pub keep: Keep,
}

/// The switch of the person: `BOTKINS_ENABLE_FOLLOWING=1`.
pub fn enabled_by_env() -> bool {
    std::env::var("BOTKINS_ENABLE_FOLLOWING").is_ok_and(|value| value == "1")
}

/// What the owner's devices are told while it is off.
fn unsupported() -> Value {
    json!({"version": 1, "status": "unsupported"})
}

/// The host's view of an owner request from the window or a trusted paired device.
pub fn owner_context(matters: &Matters, state: &State) -> Context {
    Context::device(matters.host_id(), matters.owner_work(state).owner_bot_ids.unwrap_or_default())
}

/// `chat:<chatId>:<messageKey>`, where the key is the message's `time`.
pub fn message_source(chat_id: &str, time: i64) -> String {
    format!("chat:{chat_id}:{time}")
}

/// How often the JavaScript host's clock looks.
const CLOCK_MS: i64 = 5_000;

/// Marks of a message no person or bot wrote in this conversation.
const NOT_TRACKABLE: [&str; 7] = ["automatic", "taskResult", "taskUpdate", "recipeEvent", "workflowRunId", "reaction", "agent"];

fn message_key(key: &str) -> bool {
    (1..=16).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_digit())
}

/// A message a person asked to have followed up.
struct Tracked {
    chat_id: String,
    time: i64,
    text: String,
    /// The run it is a reply of, when the bot wrote it in one.
    reply_of: Option<String>,
}

/// The message a Track this names, re-checked now: the owner's own private chat (live audience), a message a person or the chat's bot
/// wrote, and that bot is one of the owner's.
fn tracked_message(ws: &Workspace, state: &State, source_id: &str, bot_id: &str) -> Option<Tracked> {
    let mut parts = source_id.split(':');
    let (kind, chat_id, key, extra) = (parts.next()?, parts.next()?, parts.next().unwrap_or_default(), parts.next());
    if kind != "chat" || chat_id.is_empty() || !message_key(key) || extra.is_some() {
        return None;
    }
    let chat = state.chat(chat_id)?;
    if chat.bot_id != bot_id || !ws.people(state).is_owner_only(chat) {
        return None;
    }
    let at = message_at(&chat.messages, |m| m.time.is_some_and(|time| time.to_string() == key) && matches!(m.role.as_str(), "user" | "assistant"))?;
    let message = chat.messages.get(at)?;
    let text = message.text.as_deref()?;
    let reply_of = message.run_id.clone().filter(|run| message.role == "assistant" && !run.is_empty());
    (!marked(message, &NOT_TRACKABLE)).then(|| Tracked { chat_id: chat.id.clone(), time: message.time.unwrap_or_default(), text: text.to_owned(), reply_of })
}

/// The goal a Following up row may link to: only one the owner can open (`ownerGoalIds`).
fn owner_goal_ids(ws: &Workspace, state: &State, input: &Value) -> Vec<String> {
    let goal = if input.text("type") == Some("linkGoal") { input.text("goalId") } else { None };
    let Some(goal) = goal else { return Vec::new() };
    match ws.get::<Spaces>() {
        Some(spaces) if spaces.goal_item(state, goal, "owner", false, false).is_ok() => vec![goal.to_owned()],
        _ => Vec::new(),
    }
}

/// Following up of one workspace.
pub struct Following {
    enabled: bool,
    matters: Option<Mutex<Matters>>,
    pass: Pass,
    exclusions: Option<Arc<dyn Exclusions>>,
    jobs: OnceLock<Arc<FollowUpJobs>>,
    clock: OnceLock<Box<dyn Fn() + Send + Sync>>,
}

impl Following {
    /// Whether it is on.
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// The store, while it is on. Take the state first, then this.
    pub(crate) fn store(&self) -> Option<MutexGuard<'_, Matters>> {
        self.matters.as_ref().map(Mutex::lock)
    }

    /// What was delivered to the owner under this run of this bot and the matter it was about, both as this host keeps
    /// them. Nothing at all while it is off. Take the state first, then this.
    pub fn delivered(&self, run: &str, bot: &str) -> Option<Option<(Value, Value)>> {
        let store = self.store()?;
        let of = |row: &Value, key: &str, value: &str| row.get(key).and_then(Value::as_str) == Some(value);
        let delivery = store
            .deliveries
            .iter()
            .find(|row| of(row, "deliveryId", run) && of(row, "botId", bot) && of(row, "person", "owner") && of(row, "hostId", store.host_id()));
        Some(delivery.and_then(|delivery| {
            let matter = store.matter(delivery.get("matterId")?.as_str()?)?;
            Some((delivery.clone(), matter.clone()))
        }))
    }

    /// The delivery a message of the owner's own chat answers, when it answers one. Take the state first, then this.
    pub fn answered(&self, chat: &Chat, index: usize, owned: bool) -> Option<String> {
        self.store()?.reply_target(chat, index, owned)?.get("deliveryId")?.as_str().map(str::to_owned)
    }

    /// Runs `act` on the store with the state held for writing, then saves what changed. Nothing while it is off. This is how the host
    /// (and a test) acts on the store directly: take the state first, then the store.
    pub fn with_store<R>(&self, ws: &Workspace, act: impl FnOnce(&mut Matters, &mut State) -> R) -> Option<R> {
        let out = {
            let mut state = ws.write();
            let mut matters = self.store()?;
            let out = act(&mut matters, &mut state);
            matters.flush(&mut state);
            out
        };
        self.rescheduled();
        Some(out)
    }

    /// What the owner may be shown: nothing while it is off.
    fn part(&self, state: &State) -> Value {
        let Some(matters) = self.store() else { return Value::Null };
        let ctx = owner_context(&matters, state);
        let rows = matters.following(&ctx).unwrap_or_else(|error| {
            tracing::error!("Following up rows could not be read: {}", error.message());
            Vec::new()
        });
        json!({"version": 1, "hostId": matters.host_id(), "following": rows})
    }

    /// `improvementRead`.
    pub fn read(&self, ws: &Arc<Workspace>, input: &Value) -> Result<Value> {
        if !self.enabled {
            return Ok(unsupported());
        }
        let state = ws.read();
        let Some(matters) = self.store() else { return Ok(unsupported()) };
        matters.read(&owner_context(&matters, &state), input)
    }

    /// `improvementMutate`.
    pub fn mutate(&self, ws: &Arc<Workspace>, input: &Value) -> Result<Value> {
        if !self.enabled {
            return Ok(unsupported());
        }
        let result = {
            let mut state = ws.write();
            let Some(mut matters) = self.store() else { return Ok(unsupported()) };
            let result = self.mutate_held(ws, &mut state, &mut matters, input);
            matters.flush(&mut state);
            result
        };
        // Matters saves quietly; tell the owner's windows and devices the rows changed.
        if result.as_ref().is_ok_and(|result| result.text("status") == Some("applied")) {
            ws.mark(contract::PART);
            self.rescheduled();
        }
        result
    }

    fn mutate_held(&self, ws: &Arc<Workspace>, state: &mut State, matters: &mut Matters, input: &Value) -> Result<Value> {
        let ctx = owner_context(matters, state);
        if input.text("type") == Some("track") && input.text("hostId") == ctx.host_id.as_deref() {
            // An exact replay goes straight to the store, which returns its first answer.
            let replay = matters.receipts.iter().any(|e| e.at("receipt").at("idempotencyKey") == input.at("idempotencyKey"));
            if !replay {
                let (source_id, bot_id) = (input.text("sourceId").unwrap_or_default(), input.text("botId").unwrap_or_default());
                let Some(found) = tracked_message(ws, state, source_id, bot_id) else {
                    return Ok(json!({"version": 1, "status": "not-found"}));
                };
                // Observing evidence persists it, so validate the whole command first.
                let status = access(&ctx, input);
                if status != "ok" {
                    return Ok(json!({"version": 1, "status": status}));
                }
                // Already watched by the agent's commitment: the person sees that row, not a second one.
                let committed = commitments_of(matters, &found, bot_id).into_iter().filter(|m| matters.visible(&ctx, m)).collect::<Vec<_>>();
                if let Some(first) = committed.first() {
                    let ended = committed.iter().all(|m| matches!(m.text("state"), Some("handled" | "stopped")));
                    return Ok(
                        json!({"version": 1, "status": "conflict", "reason": if ended { "terminal" } else { "revision" }, "currentRevision": first.at("revision")}),
                    );
                }
                matters.observe(
                    &ctx,
                    &json!({
                        "botId": input.at("botId"), "sourceId": input.at("sourceId"), "evidenceKey": "chat-message",
                        "eventKey": hash(&format!("{}:{}", found.chat_id, found.time)), "sourceRevision": hash(&found.text),
                    }),
                )?;
            }
        }
        let mut ctx = ctx;
        ctx.goal_ids = Some(owner_goal_ids(ws, state, input));
        matters.mutate(&ctx, input)
    }

    /// What one watch may be read from right now (the runner's `readable`).
    pub fn readable(&self, ws: &Workspace, subject: Subject) -> Option<Readable> {
        let state = ws.read();
        let matters = self.store()?;
        runner::readable(self.enabled, ws, &state, &matters, subject)
    }

    /// Whether an alert for this bot has a private chat to go to.
    pub fn has_target(&self, ws: &Workspace, matter: &Value, bot_id: &str) -> bool {
        let state = ws.read();
        runner::can_post_to(ws, &state, matter, bot_id)
    }

    /// What changed since this bot last told the person, and since their answer.
    pub fn assess(&self, ws: &Workspace, bot_id: &str, matter_id: &str, source_revision: &str) -> Value {
        let state = ws.read();
        let Some(matters) = self.store() else { return Value::Null };
        let work = matters.owner_work(&state);
        matters.assess(&work, bot_id, matter_id, &Value::from(source_revision))
    }

    fn context(&self, ws: &Workspace) -> Option<Context> {
        if !self.enabled || ws.is_closing() {
            return None;
        }
        let state = ws.read();
        Some(self.store()?.owner_work(&state))
    }

    /// Who is told that the soonest check may have changed: the host's schedule clock, which looks again (`Routines::rearm`). Once.
    pub fn on_schedule(&self, tell: impl Fn() + Send + Sync + 'static) {
        let _ = self.clock.set(Box::new(tell));
    }

    pub(crate) fn rescheduled(&self) {
        if let Some(tell) = self.clock.get() {
            tell();
        }
    }

    /// Starts the private checks that are due, each on its own task, and does not wait for them: a check waits on a model, and the clock
    /// must not. The host's schedule clock calls this (`run_private_jobs`).
    pub fn start_due(self: &Arc<Self>, now: i64) -> Vec<JoinHandle<()>> {
        let Some(jobs) = self.jobs.get() else { return Vec::new() };
        let failed = || tracing::error!("Private follow-up schedule could not be saved or read.");
        let entries = match jobs.schedules() {
            Ok(entries) => entries,
            Err(_) => {
                failed();
                return Vec::new();
            }
        };
        let mut started = Vec::new();
        for entry in entries.into_iter().filter(|entry| entry.next_at <= now) {
            match jobs.claim(entry, now) {
                Ok(Some(claim)) => {
                    let following = self.clone();
                    started.push(tokio::spawn(async move {
                        if claim.check().await.is_err() {
                            failed();
                        }
                        following.rescheduled();
                    }));
                }
                Ok(None) => {}
                Err(_) => failed(),
            }
        }
        started
    }

    /// The private checks that are due, started and awaited. Gives how many there were.
    pub async fn run_due(self: &Arc<Self>, now: i64) -> usize {
        let started = self.start_due(now);
        let count = started.len();
        for run in started {
            if run.await.is_err() {
                tracing::error!("Private follow-up schedule could not be saved or read.");
            }
        }
        count
    }

    /// When the clock should next look (`next_private_job`), if there is anything to wait for. Never sooner than the JavaScript host's
    /// own clock would, so a check that can't commit is not tried over and over.
    pub fn next_job(&self) -> Option<i64> {
        let at = self.jobs.get()?.next_at().ok().flatten()?;
        Some(at.max(bk_base::now_ms() + CLOCK_MS))
    }
}

/// The watches the agent committed to in the turn that wrote this message. Track this on that reply means those, so it never starts
/// another watch beside them.
fn commitments_of(matters: &Matters, found: &Tracked, bot_id: &str) -> Vec<Value> {
    let Some(run) = found.reply_of.as_deref() else { return Vec::new() };
    let prefix = format!("commit:{}:{run}:", found.chat_id);
    let ids: Vec<&str> = matters
        .sources
        .iter()
        .filter(|s| s.text("sourceId").is_some_and(|id| id.starts_with(&prefix)) && s.text("botId") == Some(bot_id))
        .filter_map(|s| s.text("matterId"))
        .collect();
    matters.matters.iter().filter(|m| m.text("matterId").is_some_and(|id| ids.contains(&id))).cloned().collect()
}

impl Feature for Following {
    /// The host stops: a check that is still running is let go.
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        if let Some(jobs) = self.jobs.get() {
            jobs.close();
        }
        Box::pin(async {})
    }
}

/// The scheduler's way into the state.
struct JobStore {
    following: Weak<Following>,
    ws: Weak<Workspace>,
}

impl Store for JobStore {
    fn snapshot(&self) -> Arc<Value> {
        match self.following.upgrade().and_then(|following| following.store().map(|mut matters| matters.snapshot())) {
            Some(held) => held,
            None => Arc::new(Value::Null),
        }
    }

    fn transact(&self, change: Change) -> Result<bool> {
        let (Some(following), Some(ws)) = (self.following.upgrade(), self.ws.upgrade()) else { return Ok(false) };
        let done = {
            let mut state = ws.write();
            let Some(mut matters) = following.store() else { return Ok(false) };
            let done = {
                let mut hooks = Posting { ws: &ws, state: &mut state, on: following.enabled };
                matters.transact(&mut hooks, change)
            };
            matters.flush(&mut state);
            done?
        };
        // Only now, after the save, tell the owner's windows and devices.
        if done {
            ws.mark(contract::PART);
            following.rescheduled();
        }
        Ok(done)
    }

    fn agreed(&self, matter_id: &str, job_id: &str) -> Option<Value> {
        self.following.upgrade()?.store()?.agreed_reminder(matter_id, job_id)
    }
}

/// The person's rules about what they never want to hear, from the Proactive agent.
pub struct ProactiveSilence {
    pub ws: Weak<Workspace>,
    pub agent: Arc<Agent>,
}

impl Exclusions for ProactiveSilence {
    fn preferences(&self, bot_id: &str) -> Option<String> {
        let ws = self.ws.upgrade()?;
        let state = ws.read();
        Some(self.agent.preferences(&ws, &state, bot_id))
    }

    fn silence(&self, bot_id: &str, candidate: &Value, cancel: &CancellationToken) -> Fut<Option<Value>> {
        let (ws, agent) = (self.ws.upgrade(), self.agent.clone());
        let (bot, candidate, cancel) = (bot_id.to_owned(), candidate.clone(), cancel.clone());
        Box::pin(async move {
            let Some(ws) = ws else { return Some(json!({"stage": "error"})) };
            agent.silence(&ws, &bot, &candidate, &cancel).await
        })
    }
}

/// Puts Following up in the workspace and the registry, once, when the host starts. The two calls are always answered; the rest only
/// while it is on.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<Following> {
    let enabled = options.enabled.unwrap_or_else(enabled_by_env);
    let matters = enabled.then(|| {
        let saved = ws.read().key(FIELD).clone();
        let mut matters = Matters::load(&saved, options.keep);
        // Devices may queue changes against this host ID before any row exists: keep it across restarts.
        matters.pin_host();
        matters.flush(&mut ws.write());
        Mutex::new(matters)
    });
    let following = Arc::new(Following {
        enabled,
        matters,
        pass: Pass { upkeep: options.upkeep },
        exclusions: options.exclusions,
        jobs: OnceLock::new(),
        clock: OnceLock::new(),
    });
    let held = following.clone();
    registry.answer(contract::READ, move |call| held.read(&call.ws, call.args.at(0)));
    let held = following.clone();
    registry.answer(contract::MUTATE, move |call| held.mutate(&call.ws, call.args.at(0)));
    if !enabled {
        return following;
    }
    let held = following.clone();
    registry.show(contract::PART, &["improvement", "bots"], move |_, state| held.part(state));
    registry.tools(Arc::new(Tools(following.clone())));
    ws.add_feature(following.clone());
    let host_id = following.store().map(|matters| matters.host_id().to_owned()).unwrap_or_default();
    let (weak_following, weak_ws) = (Arc::downgrade(&following), Arc::downgrade(ws));
    let (context, check_following, check_ws) = (weak_following.clone(), weak_following.clone(), weak_ws.clone());
    let context_ws = weak_ws.clone();
    let open_ws = weak_ws.clone();
    let silence = following.exclusions.clone();
    let jobs = FollowUpJobs::new(JobOptions {
        host_id,
        store: Arc::new(JobStore { following: weak_following, ws: weak_ws.clone() }),
        context: Arc::new(move || {
            let (following, ws) = (context.upgrade()?, context_ws.upgrade()?);
            following.context(&ws)
        }),
        check: Arc::new(move |input, signal| {
            let (following, ws) = (check_following.upgrade(), check_ws.upgrade());
            Box::pin(async move {
                let (Some(following), Some(ws)) = (following, ws) else { return Err(Error::new("Botkins is closing")) };
                runner::check(&following, &ws, &following.pass, input, signal).await
            })
        }),
        open: Arc::new(move || open_ws.upgrade().is_some_and(|ws| !ws.is_closing())),
        exclusions: Arc::new(move || silence.clone()),
        now: bk_base::now_ms,
    });
    match jobs {
        Ok(jobs) => {
            let _ = following.jobs.set(jobs);
        }
        Err(error) => tracing::error!("Following up has no scheduler: {}", error.message()),
    }
    following
}
