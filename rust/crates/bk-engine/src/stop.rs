//! Stopping a turn, a helper of it, or a tool that hangs; and ending the runs nothing is behind any
//! more.
//!
//! A stopped turn ends at once, whatever the harness does: its wait for the model is taken back, and
//! what it leaves open is put away. No turn ends for being quiet.
//!
//! Follows `stop`, `stopHelper`, `checkWatchdog` and `timeOutStep` in desktop/desktop/workspace.mjs.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Map, Result, Value, json, now_ms, refuse};
use bk_core::{Turn, Workspace, queued};
use bk_proto::session::call;
use bk_state::Run;
use tokio_util::sync::CancellationToken;

use crate::{TurnEngine, harness::Failure, harness::Open, options};

/// How long a run may say it works with no turn behind it.
const ORPHAN_GRACE_MS: i64 = 60_000;
/// How often runs are looked after while any works.
const WATCH: Duration = Duration::from_secs(15);

/// A step of a turn is being stopped: how it ends is held back until that is known.
#[derive(Default)]
pub(crate) struct Stopping(parking_lot::Mutex<Vec<String>>);

impl TurnEngine {
    pub(crate) fn stop_soon(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, release: Option<String>) {
        let (engine, ws, id) = (self.clone(), ws.clone(), id.to_owned());
        tokio::spawn(async move {
            let mut options = Map::new();
            options.set("releaseQueueItemId", release);
            let _ = engine.stop_chat(&ws, &id, &options).await;
        });
    }

    /// Stops a chat's turn because somebody in it may no longer have it. With `discard` nothing of
    /// what still comes is shown: the chat has other people now.
    pub fn stop_for_access(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, discard: bool) {
        let (engine, ws, id) = (self.clone(), ws.clone(), id.to_owned());
        tokio::spawn(async move {
            let mut options = Map::new();
            options.set("discardPrivateOutput", discard.then_some(true));
            if let Err(error) = engine.stop_chat(&ws, &id, &options).await {
                tracing::warn!("a turn that is no longer allowed could not be stopped: {error}");
            }
        });
    }

    /// Stops what a chat works on.
    ///
    /// `options`: `releaseQueueItemId`, the waiting message that goes next; `externalTaskRequestId`,
    /// the only outside request to stop; `discardPrivateOutput`, when the chat's people changed and
    /// nothing of what comes may be shown.
    pub(crate) async fn stop_chat(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, options: &Map) -> Result<()> {
        let turn = ws.active.get(id);
        let request = options.at("externalTaskRequestId");
        if (!request.is_null() || (turn.is_none() && !options.truthy("releaseQueueItemId"))) && ws.tasks().stop_external(ws, id, request) {
            return Ok(());
        }
        ws.dispatches().stop(ws, id);
        self.stop_turn(ws, id, turn, options).await
    }

    /// Stops only what one message set off ("stop-submission-v1"): the turn it began, or its place
    /// among the messages that wait. True when its turn is stopped, "unqueued", or false when it has
    /// neither: it was never sent, or has ended.
    pub(crate) async fn stop_submission(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, submission: &Value) -> Result<Value> {
        let Some(wanted) = options::client_message_id(submission) else { return Ok(json!(false)) };
        let turn = ws.active.get(id);
        let Some(own) = turn.as_ref().filter(|turn| turn.state().more.text("clientMessageId") == Some(wanted)) else {
            let item =
                queued(&ws.read(), id).iter().find(|item| item.text("clientMessageId") == Some(wanted)).and_then(|item| item.text("id")).map(str::to_owned);
            let delivering = turn.and_then(|turn| turn.state().delivering.clone());
            let Some(item) = item.filter(|item| delivering.as_ref() != Some(item)) else { return Ok(json!(false)) };
            self.unqueue(ws, id, &item);
            return Ok(json!("unqueued"));
        };
        if !own.state().stopped {
            let own = Some(own.clone());
            self.stop_turn(ws, id, own, &Map::new()).await?;
        }
        Ok(json!(true))
    }

    async fn stop_turn(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, turn: Option<Arc<Turn>>, options: &Map) -> Result<()> {
        let Some(turn) = turn else {
            // Nothing works in memory: runs that say so are ended.
            let orphans: Vec<String> = ws.read().runs().iter().filter(|run| run.chat_id == id && run.is_working()).map(|run| run.id.clone()).collect();
            for run in &orphans {
                self.end_orphan(ws, run, "Stopped", "stopped", "");
            }
            if orphans.is_empty() && !queued(&ws.read(), id).is_empty() {
                self.drain_soon(ws, id);
            }
            return Ok(());
        };
        {
            let mut state = turn.state();
            state.stopped = true;
            if options.truthy("discardPrivateOutput") {
                state.more.put("discardPrivateOutput", true);
            }
        }
        turn.change_run(&mut ws.write(), |run| run.extra.put("stopRequested", true));
        ws.asks.cancel(ws, Some(id), false);
        ws.children().stop_all(ws, &turn);
        // Everything the turn waits for ends with this, and the turn after it.
        turn.cancel.cancel();
        let session = self.open.lock().values().find(|open| Arc::ptr_eq(&open.turn, &turn)).map(|open| open.id.clone());
        if let Some(session) = session {
            let _ = self.harness.call(call::ABORT, json!({"sessionId": session}), CancellationToken::new()).await;
        }
        ws.mark("live");
        Ok(())
    }

    /// Stops one helper or background command of a chat's turn, and leaves the turn working.
    pub async fn stop_helper(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, helper: &str) -> Result<()> {
        if helper.is_empty() {
            refuse!("Choose a helper or a command to stop.");
        }
        if let Some(stopping) = ws.servers().stop_task(ws, id, helper) {
            return stopping.await;
        }
        if ws.children().stop(ws, id, helper) {
            return Ok(());
        }
        if let Some(stopped) = self.stop_job(ws, id, helper).await {
            return stopped;
        }
        let turn = ws.active.get(id);
        let called = turn.as_ref().and_then(|turn| {
            turn.run(&ws.read(), |run| {
                run.extra.list("calls").iter().find(|call| call.text("id") == Some(helper)).map(|call| call.text("status") == Some("running"))
            })
            .flatten()
        });
        match called {
            Some(false) => refuse!("That agent already answered."),
            Some(true) => return self.stop_chat(ws, id, &Map::new()).await,
            None => {}
        }
        if ws.tasks().stop_handed(ws, id, helper)? {
            return Ok(());
        }
        let Some(turn) = turn.filter(|turn| turn.is_live()) else { refuse!("This chat isn't working on a turn right now.") };
        let found = turn.run(&ws.read(), |run| {
            let agent = run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(helper)).map(|agent| agent.text("status") == Some("Running"));
            let step =
                run.steps.iter().rev().find(|step| step.id == helper && step.extra.truthy("background")).map(|step| step.status.as_deref() == Some("Running"));
            agent.or(step)
        });
        match found.flatten() {
            None => refuse!("That isn't a helper or a background command of this turn."),
            Some(false) => refuse!("That helper already finished."),
            Some(true) => {}
        }
        let session = self.open.lock().values().find(|open| Arc::ptr_eq(&open.turn, &turn)).cloned();
        let Some(session) = session else { refuse!("That can't be stopped on its own right now. Stop the whole turn instead.") };
        if !self.can_stop(&session.id, &[helper.to_owned()]).await.contains(&helper.to_owned()) {
            refuse!("That can't be stopped on its own right now. Stop the whole turn instead.");
        }
        let stopping = turn.parts.get_or_put(Stopping::default);
        {
            let mut held = stopping.0.lock();
            if held.iter().any(|id| id == helper) {
                refuse!("That is being stopped already.");
            }
            held.push(helper.to_owned());
        }
        let answer = self.harness.call(call::STOP_HELPER, json!({"sessionId": session.id, "id": helper}), CancellationToken::new()).await;
        stopping.0.lock().retain(|id| id != helper);
        answer.map_err(Failure::from)?;
        let now = now_ms();
        turn.change_run(&mut ws.write(), |run| {
            for agent in run.extra.list_mut("agents").iter_mut().filter(|agent| agent.text("id") == Some(helper)) {
                agent.drop_field("stoppable");
                agent.put("status", "Stopped");
                agent.put("finished", now);
                agent.put("detail", "Stopped by you");
            }
            let of = |step: &bk_state::Step| step.id == helper || step.extra.text("agentId") == Some(helper);
            let steps: Vec<usize> =
                (0..run.steps.len()).filter(|at| run.steps.get(*at).is_some_and(|step| of(step) && step.status.as_deref() == Some("Running"))).collect();
            for at in steps {
                if let Some(step) = run.steps.get_mut(at) {
                    step.extra.shift_remove("stoppable");
                    step.status = Some("Stopped".into());
                    step.finished = Some(now);
                }
            }
        });
        Ok(())
    }

    async fn can_stop(&self, session: &str, ids: &[String]) -> Vec<String> {
        let answer = self.harness.call(call::CAN_STOP, json!({"sessionId": session, "ids": ids}), CancellationToken::new()).await.unwrap_or_default();
        answer.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect()
    }

    /// Marks the helpers and background commands that can be stopped alone, while they run.
    pub(crate) fn mark_stoppable(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, open: &Arc<Open>) {
        let (engine, ws, turn, session) = (self.clone(), ws.clone(), turn.clone(), open.id.clone());
        tokio::spawn(async move {
            let running = |run: &Run| {
                let agents = run.extra.list("agents").iter().filter(|agent| agent.text("status") == Some("Running") || agent.truthy("stoppable"));
                let steps = run.steps.iter().filter(|step| step.extra.truthy("background") || step.extra.truthy("stoppable"));
                agents.filter_map(|agent| agent.text("id").map(str::to_owned)).chain(steps.map(|step| step.id.clone())).collect::<Vec<_>>()
            };
            let ids = turn.run(&ws.read(), running).unwrap_or_default();
            if ids.is_empty() {
                return;
            }
            let can = engine.can_stop(&session, &ids).await;
            let stands = |id: &str, running: bool| (running && (can.iter().any(|held| held == id) || ws.children().is_live(id))).then_some(true);
            let differs = |run: &Run| {
                let agents =
                    run.extra.list("agents").iter().any(|agent| {
                        agent.truthy("stoppable") != stands(agent.text("id").unwrap_or_default(), agent.text("status") == Some("Running")).is_some()
                    });
                agents
                    || run.steps.iter().any(|step| {
                        step.extra.truthy("stoppable")
                            != stands(&step.id, step.extra.truthy("background") && step.status.as_deref() == Some("Running")).is_some()
                    })
            };
            if !turn.run(&ws.read(), differs).unwrap_or(false) {
                return;
            }
            turn.change_run(&mut ws.write(), |run| {
                for agent in run.extra.list_mut("agents") {
                    let stands = stands(agent.text("id").unwrap_or_default(), agent.text("status") == Some("Running"));
                    agent.set("stoppable", stands);
                }
                for at in 0..run.steps.len() {
                    let Some(step) = run.steps.get(at) else { continue };
                    let stands = stands(&step.id, step.extra.truthy("background") && step.status.as_deref() == Some("Running"));
                    if step.extra.truthy("stoppable") != stands.is_some()
                        && let Some(step) = run.steps.get_mut(at)
                    {
                        step.extra.set("stoppable", stands);
                    }
                }
            });
        });
    }

    /// Looks after the runs that work, for as long as any does: one with no turn behind it is ended,
    /// so the person can try again, and a tool that hangs past the person's own limit is ended.
    pub(crate) async fn watch(self: Arc<Self>, ws: Arc<Workspace>) {
        let mut orphans: Map = Map::new();
        let mut follow = ws.notices.follow();
        loop {
            let working = ws.read().runs().iter().any(Run::is_working);
            if !working {
                // Nothing to look after until a run starts.
                orphans.clear();
                loop {
                    tokio::select! {
                        () = ws.closing().cancelled() => return,
                        there = follow.changed() => if !there { return },
                    }
                    if ws.notices.take(&follow).has("runs") {
                        break;
                    }
                }
                continue;
            }
            tokio::select! {
                () = ws.closing().cancelled() => return,
                () = tokio::time::sleep(WATCH) => {}
            }
            self.look_after(&ws, &mut orphans, now_ms());
            self.note_seen(&ws, now_ms());
        }
    }

    fn look_after(self: &Arc<Self>, ws: &Arc<Workspace>, orphans: &mut Map, now: i64) {
        let mut gone = Vec::new();
        let mut hung = Vec::new();
        {
            let state = ws.read();
            let limit = state.settings().number("toolCallTimeoutMinutes").unwrap_or(30.0);
            let mut seen = Vec::new();
            for run in state.runs().iter().filter(|run| run.is_working()) {
                seen.push(run.id.clone());
                let Some(turn) = ws.active.get(&run.chat_id).filter(|turn| turn.run_id == run.id && !turn.state().ended) else {
                    let since = orphans.whole(&run.id).unwrap_or(now);
                    orphans.put(&run.id, since);
                    if now - since >= ORPHAN_GRACE_MS {
                        gone.push(run.id.clone());
                    }
                    continue;
                };
                orphans.shift_remove(&run.id);
                // Never while it waits for the person.
                let waits = ws.asks.views().iter().any(|view| view.text("chatId") == Some(&run.chat_id) && !view.truthy("detached"));
                if limit <= 0.0 || run.extra.truthy("scriptRunning") || waits {
                    continue;
                }
                if let Some(step) = timed_out(ws, run, now, (limit * 60_000.0) as i64) {
                    hung.push((turn, step, limit));
                }
            }
            orphans.retain(|id, _| seen.contains(id));
        }
        for run in gone {
            self.end_orphan(ws, &run, "Interrupted", "interrupted", "The session behind this turn is no longer running. Try again.");
        }
        for (turn, step, limit) in hung {
            let (engine, ws) = (self.clone(), ws.clone());
            tokio::spawn(async move { engine.time_out(&ws, &turn, &step, limit).await });
        }
    }

    /// Ends one tool call that ran past the limit, and tells the model why. Only when that can't be
    /// done does the whole turn end.
    async fn time_out(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, step: &str, limit: f64) {
        let first = {
            let mut state = ws.write();
            if !ws.active.is(turn) || ws.compute().owns(&turn.run_id, step) {
                return;
            }
            turn.change_run(&mut state, |run| {
                let step = run.steps.find_last_mut(|held| held.id == step)?;
                (step.status.as_deref() == Some("Running") && !step.extra.truthy("timingOut")).then(|| {
                    step.extra.put("timingOut", true);
                    step.name.clone().filter(|name| !name.is_empty()).unwrap_or_else(|| "A tool".into())
                })
            })
        };
        let Some(Some(name)) = first else { return };
        let count = bk_base::js::number(limit);
        let unit = if limit == 1.0 { "minute" } else { "minutes" };
        let error = format!("Took longer than {count} {unit}");
        let reason = format!(
            "{name} was stopped: it ran for {count} {unit} without any output or progress. If it was meant to take this long, run it in the background or with a timeout; otherwise find out why it hangs."
        );
        let session = self.open.lock().values().find(|open| Arc::ptr_eq(&open.turn, turn)).map(|open| open.id.clone());
        let ended = match session {
            Some(session) => {
                let params = json!({"sessionId": session, "id": step, "reason": reason});
                self.harness.call(call::CANCEL_TOOL, params, CancellationToken::new()).await.is_ok_and(|ended| ended == Value::Bool(true))
            }
            None => false,
        };
        let mut state = ws.write();
        if !ws.active.is(turn) {
            return;
        }
        let still = turn.change_run(&mut state, |run| {
            let Some(step) = run.steps.find_last_mut(|held| held.id == step) else { return false };
            step.extra.shift_remove("timingOut");
            let running = step.status.as_deref() == Some("Running");
            if running {
                step.status = Some("Failed".into());
                step.finished = Some(now_ms());
                step.output = Some(match step.output.as_deref().filter(|output| !output.is_empty()) {
                    Some(output) => format!("{output}\n{error}"),
                    None => error.clone(),
                });
            }
            running
        });
        if ended || still != Some(true) {
            return;
        }
        turn.change_run(&mut state, |run| run.ending = Some("timed-out".into()));
        turn.state().more.put("cutBy", format!("{name} took longer than {count} {unit} without progress."));
        drop(state);
        ws.compute().cancel_run(&turn.run_id);
        turn.cancel.cancel();
    }
}

/// The first step that ran past the limit with nothing to show for it.
fn timed_out(ws: &Workspace, run: &Run, now: i64, limit: i64) -> Option<String> {
    let at_of = |step: &bk_state::Step| step.finished.or_else(|| step.extra.whole("lastActivity")).or(step.started).unwrap_or(0);
    let nested = |value: &Value| value.whole("finished").or_else(|| value.whole("lastActivity")).or_else(|| value.whole("started")).unwrap_or(0);
    let steps: Vec<&bk_state::Step> = run.steps.iter().collect();
    for step in &steps {
        // A command in the background can outlive any step.
        if step.status.as_deref() != Some("Running") || step.extra.truthy("background") || ws.compute().owns(&run.id, &step.id) {
            continue;
        }
        let mut last = step.extra.whole("lastActivity").or(step.started).unwrap_or(run.time);
        if last == 0 {
            continue;
        }
        let children = steps.iter().filter(|child| child.extra.text("agentId") == Some(&step.id)).map(|child| at_of(child));
        last = children.fold(last, i64::max);
        let name = step.name.as_deref().unwrap_or_default();
        for ask in run.extra.list("teamwork") {
            let working = matches!(ask.text("status"), Some("working" | "waiting"));
            let bound = ask.filled("toolCallId");
            // A later call can wait for a job that another one started.
            let own =
                bound == Some(&step.id) || (bound.is_none() && working && name == "ask_teammate") || (ask.yes("delegated") && name == "delegate_teammate");
            if own && working {
                last = ask.list("steps").iter().map(nested).fold(last, i64::max);
            }
        }
        if matches!(name, "subagent_run" | "subagent_wait") {
            for agent in run.extra.list("agents").iter().filter(|agent| agent.text("status") == Some("Running")) {
                let of = steps.iter().filter(|sub| sub.extra.text("agentId") == agent.text("id")).map(|sub| at_of(sub));
                last = of.fold(last, i64::max);
            }
        }
        if now - last >= limit {
            return Some(step.id.clone());
        }
    }
    None
}
