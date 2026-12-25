//! The commands that run in the background.
//!
//! A call can leave its command running: a server, a long test. The call has its receipt then and the turn goes on, or ends,
//! and the command may outlive the turn, the engine and the host. So each is kept with the run that started it, and is
//! asked after for as long as it runs: first the engine that started it, which knows how it ended, and for one that the
//! engine doesn't know (any more), the ledger of the computer's commands.
//!
//! The list of what works for the person (`childWork`) is made of these, and [`TurnEngine::stop_job`] ends one.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Result, Value, json, now_ms, refuse};
use bk_core::{BACKGROUND_JOBS as JOBS, Turn, Workspace};
use bk_proto::session::call;
use bk_state::{Run, State};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::TurnEngine;

/// How often a command is asked after while the engine that started it answers. One look costs one local request.
const EVERY: Duration = Duration::from_secs(2);
/// And without that engine: the processes of the computer are looked through for it.
const EVERY_WITHOUT_ENGINE: Duration = Duration::from_secs(10);
/// The engine's word for a command may take a moment to be there.
const FRESH_MS: i64 = 5000;

/// What is kept in memory of them.
#[derive(Default)]
pub(crate) struct Jobs {
    /// One began, or is known to have ended.
    changed: Notify,
    /// Those that are being stopped, by call.
    stopping: Mutex<Vec<String>>,
}

/// One that runs, as far as it takes to ask after it.
struct Open {
    chat: String,
    run: String,
    id: String,
    session: String,
    since: i64,
    /// What the engine said of its end within the turn: "error" or "cancelled", empty for an end it said nothing of.
    said: Option<String>,
}

/// How a command ended.
struct Ended {
    status: &'static str,
    detail: Option<String>,
    at: i64,
}

fn open_in(state: &State) -> Vec<Open> {
    let mut open = Vec::new();
    for run in state.runs() {
        for job in run.extra.list(JOBS).iter().filter(|job| job.text("status") == Some("Running")) {
            let text = |key: &str| job.text(key).unwrap_or_default().to_owned();
            let said = job.truthy("over").then(|| text("said"));
            open.push(Open {
                chat: run.chat_id.clone(),
                run: run.id.clone(),
                id: text("id"),
                session: text("session"),
                since: job.whole("started").unwrap_or(0),
                said,
            });
        }
    }
    open
}

fn change<T>(run: &mut Run, id: &str, how: impl FnOnce(&mut Value) -> T) -> Option<T> {
    run.extra.list_mut(JOBS).iter_mut().rev().find(|job| job.text("id") == Some(id) && job.text("status") == Some("Running")).map(how)
}

/// The step of the call that started a command: the turn's own, or a teammate's.
fn describe(run: &Run, id: &str) -> Map {
    let mut said = Map::new();
    let mut put = |label: Option<&str>, input: Option<&str>, agent: Option<&str>| {
        said.set("label", label.filter(|label| !label.is_empty()));
        let command = input.and_then(|input| serde_json::from_str::<Value>(input).ok());
        said.set("command", command.as_ref().and_then(|input| input.filled("command")).map(str::to_owned));
        said.set("agentId", agent);
    };
    if let Some(step) = run.steps.iter().rfind(|step| step.id == id) {
        put(step.label.as_deref(), step.input.as_deref(), step.extra.text("agentId"));
        return said;
    }
    for ask in run.extra.list("teamwork") {
        if let Some(step) = ask.list("steps").iter().rfind(|step| step.text("id") == Some(id)) {
            put(step.text("label"), step.text("input"), ask.text("id"));
            return said;
        }
    }
    said
}

/// How the engine says a command ended.
fn ending(answer: &Value, now: i64) -> Ended {
    let at = answer.whole("at").unwrap_or(now);
    match (answer.whole("exit"), answer.filled("signal")) {
        (Some(0), _) => Ended { status: "Done", detail: None, at },
        (Some(code), _) => Ended { status: "Failed", detail: Some(format!("Ended with exit code {code}.")), at },
        (None, Some(signal)) => Ended { status: "Failed", detail: Some(format!("Ended by {signal}.")), at },
        (None, None) => Ended { status: "Done", detail: None, at },
    }
}

impl TurnEngine {
    /// Writes down what a session says of its commands in the background: one goes on without its call (`left`), or has ended.
    pub(crate) fn job_told(&self, ws: &Workspace, turn: &Turn, session: &str, left: bool, data: &Value) {
        let Some(id) = data.filled("toolCallId") else { return };
        let mut state = ws.write();
        let Some(run) = state.run_mut(&turn.run_id) else { return };
        if left {
            let mut job = json!({"id": id, "session": session, "started": now_ms(), "status": "Running"});
            // It runs since its call began, not since that let it go.
            if let Some(started) = run.steps.iter().rfind(|step| step.id == id).and_then(|step| step.started) {
                job.put("started", started);
            }
            if let Some(fields) = job.as_object_mut() {
                fields.extend(describe(run, id));
            }
            run.extra.list_mut(JOBS).push(job);
        } else {
            // How it ended is asked next: the engine's message says only that it did.
            let said = data.text("state").unwrap_or_default().to_owned();
            change(run, id, |job| {
                job.put("over", true);
                job.put("said", said);
            });
        }
        drop(state);
        self.jobs.changed.notify_one();
    }

    /// Asks after the commands in the background, for as long as any runs. Without one it waits and does nothing.
    pub(crate) async fn mind_jobs(self: Arc<Self>, ws: Arc<Workspace>) {
        loop {
            let open = open_in(&ws.read());
            let wait = if open.is_empty() { None } else { Some(self.look_at(&ws, open).await) };
            tokio::select! {
                () = ws.closing().cancelled() => return,
                () = self.jobs.changed.notified() => {}
                () = async { match wait { Some(wait) => tokio::time::sleep(wait).await, None => std::future::pending().await } } => {}
            }
        }
    }

    /// Looks once at each of these, and says when to look again.
    async fn look_at(&self, ws: &Arc<Workspace>, open: Vec<Open>) -> Duration {
        let asked: Vec<Value> = open.iter().map(|job| json!({"sessionId": job.session, "id": job.id})).collect();
        // A harness that isn't there yet, or that didn't answer, says nothing about a command.
        let Ok(answers) = self.harness.call(call::JOBS, json!({"jobs": asked}), CancellationToken::new()).await else { return EVERY_WITHOUT_ENGINE };
        let mut known = false;
        let mut ended = Vec::new();
        for (at, job) in open.into_iter().enumerate() {
            let answer = answers.get(at).unwrap_or(&Value::Null);
            if answer.truthy("running") {
                known = true;
                continue;
            }
            let now = now_ms();
            let how = if answer.is_object() && !answer.truthy("gone") {
                ending(answer, now)
            } else {
                let fresh = job.said.is_none() && now - job.since < FRESH_MS;
                if fresh || ws.compute().runs(&job.chat, &job.id).await {
                    known |= fresh;
                    continue;
                }
                match job.said.as_deref() {
                    Some("error") => Ended { status: "Failed", detail: None, at: now },
                    Some("cancelled") => Ended { status: "Stopped", detail: None, at: now },
                    Some(_) => Ended { status: "Done", detail: None, at: now },
                    None => Ended { status: "Done", detail: Some("It ended while Botkins wasn't watching, so its result isn't known.".into()), at: now },
                }
            };
            ended.push((job, how));
        }
        if !ended.is_empty() {
            let mut state = ws.write();
            for (job, how) in ended {
                // One that is being stopped is written down by whoever stops it.
                if self.jobs.stopping.lock().contains(&job.id) {
                    continue;
                }
                end(&mut state, &job.run, &job.id, how);
            }
        }
        if known { EVERY } else { EVERY_WITHOUT_ENGINE }
    }

    /// Ends one command in the background of a chat, whichever of its turns started it. Nothing when the chat has none by
    /// this id. It is told as stopped only once it is gone.
    pub(crate) async fn stop_job(&self, ws: &Arc<Workspace>, chat: &str, id: &str) -> Option<Result<()>> {
        let (run, session, runs) = {
            let state = ws.read();
            let found = state.runs().iter().filter(|run| run.chat_id == chat).find_map(|run| {
                let job = run.extra.list(JOBS).iter().rfind(|job| job.text("id") == Some(id))?;
                Some((run.id.clone(), job.text("session").unwrap_or_default().to_owned(), job.text("status") == Some("Running")))
            });
            found?
        };
        Some(self.end_job(ws, chat, id, &run, &session, runs).await)
    }

    async fn end_job(&self, ws: &Arc<Workspace>, chat: &str, id: &str, run: &str, session: &str, runs: bool) -> Result<()> {
        if !runs {
            refuse!("That command already finished.");
        }
        {
            let mut stopping = self.jobs.stopping.lock();
            if stopping.iter().any(|held| held == id) {
                refuse!("That is being stopped already.");
            }
            stopping.push(id.to_owned());
        }
        // The ledger first: it ends everything the command started. The engine then lets go of it, and ends the ones that
        // the ledger doesn't have.
        ws.compute().stop_tool(chat, id).await;
        let ended = self.harness.call(call::STOP_JOB, json!({"sessionId": session, "id": id}), CancellationToken::new()).await;
        let still = ws.compute().runs(chat, id).await
            || ended != Ok(Value::Bool(true)) && {
                let answer = self.harness.call(call::JOBS, json!({"jobs": [{"sessionId": session, "id": id}]}), CancellationToken::new()).await;
                answer.is_ok_and(|answers| answers.get(0).is_some_and(|answer| answer.truthy("running")))
            };
        if !still {
            end(&mut ws.write(), run, id, Ended { status: "Stopped", detail: Some("Stopped by you".into()), at: now_ms() });
        }
        self.jobs.stopping.lock().retain(|held| held != id);
        self.jobs.changed.notify_one();
        if still {
            refuse!("That command is still running. Try again in a moment.");
        }
        Ok(())
    }
}

fn end(state: &mut State, run: &str, id: &str, how: Ended) {
    let Some(run) = state.run_mut(run) else { return };
    change(run, id, |job| {
        for key in ["over", "said"] {
            job.drop_field(key);
        }
        job.put("status", how.status);
        job.put("finished", how.at);
        job.set("detail", how.detail);
    });
}
