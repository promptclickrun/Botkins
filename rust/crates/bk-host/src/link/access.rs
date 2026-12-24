//! A role got smaller, or a chat's people changed: what somebody may no longer do stops.
//!
//! The rules are `bk-team`'s; here they are given the workspace. Follows `reconcileTeamWork` in
//! desktop/desktop/team-revocation.mjs.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::Workspace;
use bk_engine::TurnEngine;
use bk_state::{Doc, Docs, State};
use bk_team::revocation::{Counts, Work, reconcile_team_work};
use bk_workflows::Workflows;

struct AtWork<'a> {
    ws: &'a Arc<Workspace>,
    engine: &'a Arc<TurnEngine>,
    workflows: &'a Arc<Workflows>,
    chats: Vec<Value>,
    queues: Map,
    before: (Vec<Value>, Map),
    /// The turns to stop, and whether nothing of what they still say is shown. They are stopped
    /// last: a turn that ends sends the next message that waits, and that may be one to take back.
    stops: Vec<(String, bool)>,
}

/// The chats that can have work of somebody's, as far as the rules read them.
fn chats(ws: &Workspace, state: &State) -> Vec<Value> {
    let queues = state.key("queues");
    let of_workflows: HashSet<&str> = state.docs(Docs::Workflows).iter().filter_map(|workflow| workflow.text("chatId")).collect();
    let concerned = |chat: &&bk_state::Chat| {
        chat.schedules.as_ref().is_some_and(|entries| !entries.is_empty())
            || queues.get(&chat.id).is_some()
            || of_workflows.contains(&*chat.id)
            || ws.active.get(&chat.id).is_some()
    };
    state.chats().iter().filter(concerned).map(|chat| Value::Object(chat.to_map())).collect()
}

/// Stops what `team` no longer allows of what `before` did.
pub fn narrow(ws: &Arc<Workspace>, engine: &Arc<TurnEngine>, workflows: &Arc<Workflows>, before: Option<&Value>, team: &Value) -> Counts {
    let (chats, queues) = {
        let state = ws.read();
        (chats(ws, &state), state.key("queues").as_object().cloned().unwrap_or_default())
    };
    let mut work = AtWork { ws, engine, workflows, before: (chats.clone(), queues.clone()), chats, queues, stops: Vec::new() };
    let counts = reconcile_team_work(&mut work, before, team);
    for (chat, discard) in work.stops {
        engine.stop_for_access(ws, &chat, discard);
    }
    counts
}

impl Work for AtWork<'_> {
    fn chats(&mut self) -> &mut Vec<Value> {
        &mut self.chats
    }

    fn runs(&self) -> Vec<Value> {
        let state = self.ws.read();
        state.docs(Docs::WorkflowRuns).iter().filter(|run| matches!(run.text("status"), Some("running" | "waiting_approval"))).cloned().collect()
    }

    fn workflows(&self) -> Vec<Value> {
        self.ws.read().docs(Docs::Workflows).to_vec()
    }

    fn cancel_run(&mut self, run: &Value) {
        if let Some(id) = run.as_str()
            && let Err(error) = self.workflows.cancel_run(id)
        {
            tracing::warn!(run = id, "a workflow that is no longer allowed could not be stopped: {error}");
        }
    }

    fn queues(&mut self) -> &mut Map {
        &mut self.queues
    }

    fn active(&self, chat: &Value) -> Option<Value> {
        let turn = self.ws.active.get(chat.as_str()?)?;
        let (schedule, workflow) = {
            let state = self.ws.read();
            let run = state.run(&turn.run_id);
            let field = |name: &str| run.map(|run| run.extra.at(name).clone()).filter(|value| !value.is_null());
            (field("scheduleId"), field("workflowRunId"))
        };
        let (ended, stopped) = {
            let state = turn.state();
            (state.ended, state.stopped)
        };
        let mut run = json!({"id": turn.run_id});
        run.set("scheduleId", schedule);
        run.set("workflowRunId", workflow);
        let mut shown = json!({"ended": ended, "stopped": stopped, "run": run, "also": turn.sender.also});
        shown.set("author", turn.sender.author.clone().map(Value::Object));
        Some(shown)
    }

    fn discard_private_output(&mut self, chat: &Value) {
        if let Some(turn) = chat.as_str().and_then(|chat| self.ws.active.get(chat)) {
            turn.state().more.put("discardPrivateOutput", true);
        }
    }

    fn stop(&mut self, chat: &Value, _run: &Value, discard_private_output: bool) {
        if let Some(chat) = chat.as_str() {
            self.stops.push((chat.to_owned(), discard_private_output));
        }
    }

    /// Keeps what was taken away: messages that waited, and routines that are paused now.
    fn save(&mut self) {
        let gone = |queue: &str| -> Vec<String> {
            let left: HashSet<&str> = self.queues.get(queue).and_then(Value::as_array).into_iter().flatten().filter_map(|item| item.text("id")).collect();
            let had = self.before.1.get(queue).and_then(Value::as_array).into_iter().flatten().filter_map(|item| item.text("id"));
            had.filter(|id| !left.contains(id)).map(str::to_owned).collect()
        };
        for chat in self.before.1.keys() {
            let gone = gone(chat);
            if !gone.is_empty() {
                self.engine.discard_waiting(self.ws, chat, &gone);
            }
        }
        let paused: Vec<(&str, HashSet<String>)> = self
            .chats
            .iter()
            .zip(&self.before.0)
            .filter(|(now, before)| now != before)
            .filter_map(|(now, before)| {
                let was = |id: &Value| before.list("schedules").iter().any(|entry| entry.at("id") == id && !entry.no("enabled"));
                let ids = now.list("schedules").iter().filter(|entry| entry.no("enabled") && was(entry.at("id"))).map(|entry| entry.at("id").to_string());
                Some((now.text("id")?, ids.collect()))
            })
            .collect();
        if paused.is_empty() {
            return;
        }
        let mut state = self.ws.write();
        for (chat, ids) in paused {
            let Some(chat) = state.chat_mut(chat) else { continue };
            for entry in chat.schedules.iter_mut().flatten().filter(|entry| ids.contains(&entry.at("id").to_string())) {
                entry.put("enabled", false);
                entry.put("nextAt", Value::Null);
            }
        }
    }

    fn recheck_access(&mut self, _team: &Value) {
        for feature in self.ws.every_feature() {
            feature.access_changed(self.ws);
        }
    }
}
