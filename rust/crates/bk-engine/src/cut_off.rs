//! The turns that a restart cut off.
//!
//! Their chats are taken before any feature starts, so that nothing a start finds waiting gets in before them: a workflow's
//! step, a task, an answer from an outside agent. They run once every feature is there.
//!
//! Not every one goes on by itself. A call that may have changed something, and whose end nobody saw, is the person's to
//! look at first. So is a reply that nobody has worked on for hours. Those end as interrupted, and can be sent again.

use std::{collections::BTreeSet, sync::Arc};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{Turn, Workspace, rules};
use bk_state::{Chat, Run, State};

use crate::{
    TurnEngine,
    start::{Attempt, Begun, told_again},
};

/// A turn goes on by itself for so long after it was last seen at work.
const GOES_ON_FOR_MS: i64 = 2 * 60 * 60 * 1000;
/// A turn that says nothing for long is noted as at work this often.
const SEEN_EVERY_MS: i64 = 10 * 60 * 1000;

/// Of a run: the calls that had no result when the host ended, `[{ id, name, label, left? }]`. One that goes on in the
/// background (`left`) is noted while the turn runs: its step has the receipt, and looks done.
pub(crate) const OPEN_CALLS: &str = "openCalls";
/// In a run's recovery: the commands in the background whose end is known, `[{ label, output }]`.
pub(crate) const ENDED_JOBS: &str = "endedJobs";
/// In a run's recovery: when its turn was last known to be at work.
pub(crate) const SEEN: &str = "seenAt";
/// In a run's recovery: what it waits for the person with, `[{ id, call? }]` (`bk_core::asks`).
const ASKS: &str = "asks";
/// In a run's recovery: the calls whose question went away without an answer (`bk_core::asks`). They haven't run either.
const UNASKED: &str = "unasked";
/// Calls that only put something to the person. (An approval names the call that waits for it.)
const ASKING: [&str; 2] = ["ask_person", "question"];

/// What a start goes on with once every feature is there.
#[derive(Default)]
pub(crate) struct HeldBack {
    /// The chats whose waiting messages can go.
    pub drains: BTreeSet<String>,
    /// The runs that were at work.
    runs: Vec<String>,
    /// The turns that go on, by chat.
    begun: Vec<(String, Begun)>,
    /// The runs that end, and why.
    ends: Vec<(String, String)>,
}

/// Notes the calls of a run that have no result. It goes with the run until its turn goes on or ends: the host can end again
/// before that, when the steps no longer say it.
pub(crate) fn note_open_calls(run: &mut Run) {
    // An earlier version noted only that the reply waited for a command in the background, not for which.
    let recovery = run.extra.at("recovery");
    let waited = recovery.truthy("waitingShells") && recovery.list(ENDED_JOBS).is_empty();
    let named = |id: &str| run.extra.list(OPEN_CALLS).iter().any(|call| call.text("id") == Some(id));
    let open: Vec<Value> = run
        .steps
        .iter()
        .filter(|step| step.status.as_deref() == Some("Running") || waited && step.extra.truthy("background"))
        .filter(|step| !step.id.starts_with("plugin-note-") && !step.id.starts_with("botkins-note-"))
        .filter(|step| !named(&step.id))
        .map(|step| json!({"id": step.id, "name": step.name, "label": step.label}))
        .collect();
    if !open.is_empty() {
        run.extra.list_mut(OPEN_CALLS).extend(open);
    }
}

/// The first call of a run that may have changed something and has no result ([`OPEN_CALLS`]), as the person knows it.
fn unknown_call(ws: &Workspace, run: &Run) -> Option<String> {
    let recovery = run.extra.at("recovery");
    // One that waits for the person's word hasn't run.
    let waits = |id: &str| recovery.list(ASKS).iter().any(|ask| ask.text("call") == Some(id)) || recovery.texts(UNASKED).contains(&id);
    let call = run.extra.list(OPEN_CALLS).iter().find(|call| {
        let name = call.text("name").unwrap_or_default();
        !call.text("id").is_some_and(waits) && !ASKING.contains(&name) && !ws.policy().only_reads(name)
    })?;
    let what = call.filled("label").or_else(|| call.filled("name")).unwrap_or("a tool");
    Some(js::head(what, 160).to_owned())
}

/// Why a turn whose engine went away doesn't run again by itself, when it doesn't: the engine took a call with it whose end
/// nobody saw. The same rule as for a host that was cut off.
pub(crate) fn taken_along(ws: &Workspace, turn: &Turn) -> Option<String> {
    let what = turn.change_run(&mut ws.write(), |run| {
        note_open_calls(run);
        unknown_call(ws, run)
    });
    Some(format!(
        "Botkins’ engine stopped before “{}” had a result. It may have been done. Check that first, then send the message again if it is still needed.",
        what??
    ))
}

/// Notes a command that goes on in the background. It counts as a call without a result until its end is known.
pub(crate) fn note_left_running(run: &mut Run, id: &str) {
    let Some(step) = run.steps.iter().rfind(|step| step.id == id) else { return };
    let left = json!({"id": step.id, "name": step.name, "label": step.label, "left": true});
    run.extra.list_mut(OPEN_CALLS).push(left);
}

/// Notes how a command in the background ended. A turn that goes on after a restart is told.
pub(crate) fn note_ended(run: &mut Run, id: &str, output: &str) {
    let Some(at) = run.extra.list(OPEN_CALLS).iter().position(|call| call.text("id") == Some(id)) else { return };
    let calls = run.extra.list_mut(OPEN_CALLS);
    let call = calls.remove(at);
    if calls.is_empty() {
        run.extra.shift_remove(OPEN_CALLS);
    }
    if run.extra.at("recovery").is_object() {
        let ended = json!({"id":id, "label": call.at("label"), "output": js::tail(output, 1200)});
        run.extra.object_mut("recovery").list_mut(ENDED_JOBS).push(ended);
    }
}

/// When the turn of a run was last at work, as far as it was saved.
fn last_seen(run: &Run, chat: Option<&Chat>) -> i64 {
    let steps = run.steps.iter().flat_map(|step| [step.finished, step.extra.whole("lastActivity"), step.started]).flatten();
    let written = chat.into_iter().flat_map(|chat| chat.messages.since(rules::message_of_run(chat, run).unwrap_or(chat.messages.len())));
    let written = written.filter(|message| message.run_id.as_deref() == Some(&run.id)).filter_map(|message| message.time);
    steps.chain(written).chain(run.extra.at("recovery").whole(SEEN)).fold(run.time, i64::max)
}

impl TurnEngine {
    /// Takes the chats of the turns that a restart cut off. Until [`Self::resume`] nothing goes on: what a feature finds
    /// waiting as it starts is told after them.
    pub fn take_up(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let mut held = HeldBack::default();
        let mut state = ws.write();
        let working: Vec<(String, String)> = state.runs().iter().filter(|run| run.is_working()).map(|run| (run.id.clone(), run.chat_id.clone())).collect();
        for (run, chat) in working {
            held.runs.push(run.clone());
            if let Some(why) = self.stays(ws, &state, &run, now_ms()) {
                held.ends.push((run, why));
                continue;
            }
            if self.is_busy(ws, &chat) {
                continue;
            }
            let message = self.rejoined(&state, &chat, &run).or_else(|| {
                let (chat, run) = (state.chat(&chat)?, state.run(&run)?);
                ws.inbox().resume_message(&state, run, chat).or_else(|| told_again(chat, run))
            });
            let Some(message) = message else { continue };
            match self.begin(ws, &mut state, &run, message, Attempt::Resumed) {
                Ok(turn) => held.begun.push((chat, Begun { turn: Some(turn), ..Begun::default() })),
                Err(error) => tracing::warn!("A turn could not go on: {error}"),
            }
        }
        *self.held_back.lock() = Some(held);
    }

    /// Goes on with the turns that a restart cut off, and with the messages that waited. Once, when every feature is there.
    pub fn resume(self: &Arc<Self>, ws: &Arc<Workspace>) -> usize {
        if self.held_back.lock().is_none() {
            self.take_up(ws);
        }
        let HeldBack { drains, runs, begun, ends } = self.held_back.lock().take().unwrap_or_default();
        let resumed = begun.len();
        for (chat, begun) in begun {
            self.go(ws, &chat, begun);
        }
        for (run, why) in ends {
            self.end_orphan(ws, &run, "Interrupted", "interrupted", &why);
        }
        for (chat, run) in std::mem::take(&mut *self.ended_unseen.lock()) {
            ws.tell(bk_core::Event::Turn { chat, run });
        }
        // A run that nothing goes on with says so. That its chat has a turn is not enough: it has to be this run's.
        let stranded: Vec<String> = {
            let state = ws.read();
            let left = |run: &&Run| run.is_working() && ws.active.get(&run.chat_id).is_none_or(|turn| turn.run_id != run.id);
            runs.iter().filter_map(|run| state.run(run)).filter(left).map(|run| run.id.clone()).collect()
        };
        for run in stranded {
            self.end_orphan(ws, &run, "Interrupted", "interrupted", "The original message or bot is missing.");
        }
        let mut waiting: Vec<String> = ws.read().key(bk_core::QUEUES).as_object().into_iter().flat_map(Map::keys).cloned().collect();
        waiting.extend(drains.into_iter().filter(|chat| !waiting.contains(chat)).collect::<Vec<_>>());
        for chat in waiting {
            self.drain_now(ws, &chat);
        }
        let reacting: Vec<String> = ws.read().chats().iter().filter(|chat| chat.extra.truthy("pendingReactions")).map(|chat| chat.id.clone()).collect();
        for chat in reacting {
            self.plan_reactions(ws, &chat);
        }
        resumed
    }

    /// Why a turn that was cut off doesn't go on by itself, when it doesn't.
    fn stays(&self, ws: &Workspace, state: &State, run: &str, now: i64) -> Option<String> {
        let run = state.run(run)?;
        if let Some(what) = unknown_call(ws, run) {
            return Some(format!(
                "Botkins closed before “{what}” had a result. It may have been done. Check that first, then send the message again if it is still needed."
            ));
        }
        // A person may take days to answer.
        if !run.extra.at("recovery").list(ASKS).is_empty() {
            return None;
        }
        let late = now - last_seen(run, state.chat(&run.chat_id)) > GOES_ON_FOR_MS;
        late.then(|| "Botkins was closed for more than two hours during this reply. Send the message again if it is still needed.".to_owned())
    }

    /// Notes that the turns under way are at work, now and then: one can wait for hours for its own tests.
    pub(crate) fn note_seen(&self, ws: &Arc<Workspace>, now: i64) {
        let due = |run: &Run| {
            let recovery = run.extra.at("recovery");
            run.is_working() && recovery.is_object() && now - recovery.whole(SEEN).unwrap_or(run.time) >= SEEN_EVERY_MS
        };
        let live = |run: &Run| ws.active.get(&run.chat_id).is_some_and(|turn| turn.run_id == run.id && !turn.state().ended);
        let ids: Vec<String> = ws.read().runs().iter().filter(|run| due(run) && live(run)).map(|run| run.id.clone()).collect();
        if ids.is_empty() {
            return;
        }
        let mut state = ws.write();
        for id in ids {
            if let Some(run) = state.run_mut(&id).filter(|run| run.extra.at("recovery").is_object()) {
                run.extra.object_mut("recovery").put(SEEN, now);
            }
        }
    }
}
