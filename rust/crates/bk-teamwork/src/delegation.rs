//! Named helpers use the normal teammate session, run ledger and child-work
//! mailbox. A job is one request. A thread identifies its durable conversation.
use super::*;
use crate::children::terminal;
use bk_core::{Begin, people::Sender};
use tokio_util::sync::CancellationToken;

/// Said beside a job that still runs, so that nothing polls for it.
pub(super) const LATER: &str = "You are free to go on or finish. The reply starts a new turn in this chat. Never sleep or poll. If the person asked you to wait, use action wait with job_id.";

#[derive(Clone, Copy)]
pub(super) enum Request<'a> {
    Wait,
    Start,
    Continue(&'a Value),
    Person(&'a Value),
}

impl Request<'_> {
    pub(super) fn asynchronous(self) -> bool {
        !matches!(self, Self::Wait)
    }

    pub(super) fn person(self) -> bool {
        matches!(self, Self::Person(_))
    }

    pub(super) fn prior(&self) -> Option<&Value> {
        match self {
            Self::Continue(previous) | Self::Person(previous) => Some(previous),
            _ => None,
        }
    }
}

fn unavailable() -> Error {
    Error::new("That teammate thread isn't available here.")
}

fn entry_for<'a>(state: &'a State, chat: &str, key: &str, id: &str) -> Option<(&'a Run, &'a Value)> {
    if id.is_empty() {
        return None;
    }
    state
        .runs()
        .iter()
        .filter(|run| run.chat_id == chat)
        .flat_map(|run| run.extra.list("teamwork").iter().filter(move |row| row.yes("delegated") && row.text(key) == Some(id)).map(move |row| (run, row)))
        .max_by_key(|(_, row)| row.at("started").as_i64())
}

fn continuation(prior: &Value, text: &str) -> Value {
    json!({"teammate":prior.at("botId"),"message":text,"session":prior.text("session").unwrap_or("chat")})
}

/// Separate threads for one specialist must be able to run concurrently.
/// Use the helper's existing per-chat route records and session cleanup.
pub(super) fn threaded(chat: &Chat, helper: &Helper, thread: &str) -> Holder {
    let slug = format!("thread-{thread}");
    let base = Place::Chat { chat: chat.id.clone(), bot: helper.id.clone() };
    Holder { session_id: format!("{}-m-{slug}", helper_session_id(chat, &helper.id)), place: Place::Route { base: Box::new(base), slug }, fresh: false }
}

pub(super) fn direct_prompt(text: &str) -> String {
    format!("[The person wrote to you directly while you work.]\n{text}")
}

impl HelperRequest {
    // Register *before* handing the text to the harness. The worker may
    // ask to read it before that RPC has returned and its row has been saved.
    // An overlapping message joins the serialized follow-up path.
    fn begin_steer(&self) -> Option<tokio_util::sync::DropGuard> {
        let mut current = self.steering.lock();
        if current.as_ref().is_some_and(|done| !done.is_cancelled()) {
            return None;
        }
        let done = tokio_util::sync::CancellationToken::new();
        *current = Some(done.clone());
        Some(done.drop_guard())
    }

    /// The workspace writer must see this worker's update before the
    /// harness samples again. Never wait holding a turn or workspace lock.
    pub async fn steer_recorded(&self, turn: &Turn) -> bool {
        let Some(done) = self.steering.lock().clone() else { return false };
        tokio::select! {
            biased;
            () = turn.cancel.cancelled() => false,
            () = done.cancelled() => true,
        }
    }
}

impl Hub {
    /// The tool contract never accepts a caller, bot id for a continuation,
    /// session key, saved permissions or delivery destination from the model.
    pub async fn delegate(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, args: Value) -> Result<String> {
        if !turn_live(ws, &self.children, &turn.chat_id, turn) || discarded(turn) || !turn.is_live() {
            return Err(unavailable());
        }
        let action = args.text("action").unwrap_or("start");
        // It belongs to the wait of this call, so take it before any set-up: a message from the
        // person during that time ends the wait too.
        let wait = args.yes("wait").then(|| child_wait_signal(turn));
        if action == "start" {
            if args.has("job_id") || args.has("thread_id") {
                return Err(Error::new("To resume a thread use action continue."));
            }
            let receipt = self.ask_inner(ws, turn, call, args, Request::Start).await?;
            return self.started(ws, turn, call, receipt, wait).await;
        }
        if action == "wait" && args.filled("job_id").is_none() {
            let signal = child_wait_signal(turn);
            let jobs = self.unread_jobs(ws, turn);
            if jobs.is_empty() {
                return Err(Error::new("No teammate reply is pending in this chat."));
            }
            self.job_ends(&jobs, &signal).await;
            // One that may no longer be read must not take the others along: they count as read now.
            let jobs: Vec<Value> = jobs.iter().filter_map(|id| self.read_job(ws, turn, call, id).ok()).collect();
            return if jobs.is_empty() { Err(unavailable()) } else { Ok(json_text(&json!({"jobs": jobs}))) };
        }
        let (key, id) = match action {
            "continue" => ("threadId", args.filled("thread_id")),
            "wait" | "inspect" | "cancel" => ("id", args.filled("job_id")),
            _ => return Err(Error::new("Use start, wait, inspect, continue or cancel.")),
        };
        let id = id.ok_or_else(unavailable)?;
        let entry = {
            let state = ws.read();
            let (_, entry) = entry_for(&state, &turn.chat_id, key, id).ok_or_else(unavailable)?;
            if !self.delegation_allowed(ws, &state, turn, entry) {
                return Err(unavailable());
            }
            entry.clone()
        };
        if action == "continue" {
            if entry.truthy("remote") {
                return Err(Error::new("Start a new request for a teammate on another computer."));
            }
            let text = args.text("message").unwrap_or_default();
            let receipt = self.ask_inner(ws, turn, call, continuation(&entry, text), Request::Continue(&entry)).await?;
            return self.started(ws, turn, call, receipt, wait).await;
        }
        if action == "cancel" && self.stop_child(ws, &turn.chat_id, id) {
            return Ok(json_text(&json!({"job_id":id,"thread_id":entry.at("threadId"),"status":"cancelling"})));
        }
        if action == "wait" {
            self.job_ends(&[id.to_owned()], &child_wait_signal(turn)).await;
        }
        Ok(json_text(&self.read_job(ws, turn, call, id)?))
    }

    /// The answer of a call that started a job: its receipt, or with `wait` what the job came to.
    /// The same request again gives the first job, which can have ended already.
    async fn started(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, receipt: String, wait: Option<CancellationToken>) -> Result<String> {
        let sent: Value = serde_json::from_str(&receipt).map_err(|_| unavailable())?;
        // An outside agent answers through its Inbox. There is no local job to wait for.
        let Some(id) = sent.filled("job_id").filter(|_| !sent.truthy("external")) else { return Ok(receipt) };
        match &wait {
            Some(signal) => self.job_ends(&[id.to_owned()], signal).await,
            // A new job's receipt, whether or not a quick worker is done by now.
            None if sent.has("note") => return Ok(receipt),
            None => {}
        }
        Ok(json_text(&self.read_job(ws, turn, call, id)?))
    }

    /// The jobs of this chat whose results its bot has not read, as far as this turn may read them.
    fn unread_jobs(&self, ws: &Workspace, turn: &Arc<Turn>) -> Vec<String> {
        let state = ws.read();
        let Some(chat) = state.chat(&turn.chat_id) else { return Vec::new() };
        let rows = chat.extra.list("childWork").iter().filter(|row| row.yes("delegated")).filter_map(|row| row.filled("id"));
        rows.filter(|id| entry_for(&state, &turn.chat_id, "id", id).is_some_and(|(_, entry)| self.delegation_allowed(ws, &state, turn, entry)))
            .map(str::to_owned)
            .collect()
    }

    /// Waits until the jobs ended, no longer than an inline ask waits, or until the person writes
    /// to the parent. The workers go on either way.
    async fn job_ends(&self, ids: &[String], signal: &CancellationToken) {
        let running: Vec<CancellationToken> = ids.iter().filter_map(|id| self.children.get(id)).map(|live| live.done).collect();
        let all = async {
            for done in &running {
                done.cancelled().await;
            }
        };
        let _ = bounded(all, self.children.wait(), Some(signal)).await;
    }

    /// What a job came to so far, with today's access. A result read here is not told to the chat
    /// again: that turn would only repeat what the parent already used.
    fn read_job(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, id: &str) -> Result<Value> {
        let entry = {
            let state = ws.read();
            let (_, entry) = entry_for(&state, &turn.chat_id, "id", id).ok_or_else(unavailable)?;
            if discarded(turn) || !self.delegation_allowed(ws, &state, turn, entry) {
                return Err(unavailable());
            }
            entry.clone()
        };
        let mut result = self.delegation_status(ws, &entry);
        if !terminal(&entry) {
            result.put("note", LATER);
        } else if ws.active.get(&turn.chat_id).is_some_and(|active| Arc::ptr_eq(&active, turn)) && !turn.state().ended {
            self.received(ws, call, &turn.chat_id, id, false);
        }
        Ok(result)
    }

    /// Why a subagent tool has no worker of this name, when it is the name of a teammate's job.
    pub(crate) fn teammate_job(&self, ws: &Workspace, turn: &Arc<Turn>, name: &str) -> Option<Error> {
        let state = ws.read();
        let (_, entry) = entry_for(&state, &turn.chat_id, "id", name).or_else(|| entry_for(&state, &turn.chat_id, "threadId", name))?;
        let id = entry.filled("id").filter(|_| self.delegation_allowed(ws, &state, turn, entry))?;
        Some(Error::new(format!("That is a teammate's job. Use delegate_teammate with action wait and job_id \"{id}\".")))
    }

    /// The existing worker view can steer the specialist directly. A busy
    /// thread whose harness cannot steer gets a serialized follow-up instead.
    pub(crate) async fn message_delegation(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        chat: &str,
        id: &str,
        text: &str,
        author: Option<Map>,
    ) -> Result<Option<Value>> {
        let sender = Sender { author, ..Default::default() };
        let (owner, previous) = {
            let state = ws.read();
            let Some((_, clicked)) = entry_for(&state, chat, "id", id) else { return Ok(None) };
            let (run, entry) = entry_for(&state, chat, "threadId", clicked.filled("threadId").ok_or_else(unavailable)?).ok_or_else(unavailable)?;
            if entry.truthy("remote") || !self.delegation_authorized(ws, &state, run, &sender, entry) {
                return Err(unavailable());
            }
            let owner = Begin {
                chat_id: chat.to_owned(),
                run_id: run.id.clone(),
                bot_id: entry.filled("fromBotId").ok_or_else(unavailable)?.into(),
                sender,
                ..Default::default()
            };
            (owner, entry.clone())
        };
        if js::trim(text).is_empty() || js::len(text) > MESSAGE_MAX {
            return Err(Error::new("Write a message of up to 16,000 characters."));
        }
        let id = previous.filled("id").ok_or_else(unavailable)?;
        let live = self.children.get(id).filter(|live| live.chat == chat && live.turn.is_live());
        if let Some(live) = &live {
            let steer = live.turn.state().steer.clone();
            if let Some(steer) = steer
                && let Some(request) = live.turn.parts.get::<HelperRequest>()
                && let Some(_recorded) = request.begin_steer()
            {
                // If delivery is uncertain or the scope changed after
                // admission, prevent this child from consuming the steer.
                let instructions = live.turn.instructions();
                let _updating = instructions.order.lock().await;
                let interrupted = live.turn.cancel.clone().drop_guard();
                let prompt = direct_prompt(text);
                if steer(json!({"prompt":prompt,"attachments":[]})).await? {
                    instructions.advance();
                    let safe = (self.ports.scrub)(text);
                    let mut state = ws.write();
                    if !self.delegation_authorized(ws, &state, state.run(&owner.run_id).ok_or_else(unavailable)?, &owner.sender, &previous) {
                        return Err(unavailable());
                    }
                    let entry = state
                        .run_mut(&owner.run_id)
                        .and_then(|run| run.extra.list_mut("teamwork").iter_mut().find(|e| e.text("id") == Some(id)))
                        .ok_or_else(unavailable)?;
                    entry.list_mut("steers").push(json!({"role":"user","text":safe,"time":now_ms()}));
                    interrupted.disarm();
                    return Ok(Some(json!({"delivery":"steer","job_id":id,"thread_id":previous.at("threadId")})));
                }
                interrupted.disarm();
            }
        }
        let turn = Turn::new(ws, owner);
        let reply = self.ask_inner(ws, &turn, "", continuation(&previous, text), Request::Person(&previous)).await?;
        let mut sent: Value = serde_json::from_str(&reply).map_err(|_| unavailable())?;
        sent.put("delivery", if live.is_some() { "queue" } else { "follow-up" });
        Ok(Some(sent))
    }
}
