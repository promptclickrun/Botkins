//! Reconciling the actual work with the current grants when a team changes. Follows
//! desktop/desktop/team-revocation.mjs.
//!
//! Broadening a role or renaming someone leaves existing work alone. A reduction also discards already
//! prepared prompts: queued messages, workflow runs, routines and running turns that a person can no longer
//! start or see are cancelled, dropped, paused or stopped.

use std::collections::HashSet;

use bk_base::{Map, Value, js};

use crate::{
    authorize::member_in_chat,
    dynamic::{D, find_id, strict_equals, unique},
    roles::{SCOPE_ACTIONS, has_action, role_of_member},
    work::workflow_visible,
};

/// What `reconcile_team_work` did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    /// Turns stopped.
    pub stopped: usize,
    /// Queued messages dropped.
    pub discarded: usize,
    /// Routines paused.
    pub paused: usize,
    /// Workflow runs cancelled.
    pub cancelled: usize,
}

impl Counts {
    /// As the app counts them.
    pub fn to_value(self) -> Value {
        bk_base::json!({ "stopped": self.stopped, "discarded": self.discarded, "paused": self.paused, "cancelled": self.cancelled })
    }
}

/// The running work of one computer, which this reconciles. The app's workspace is what implements it.
pub trait Work {
    /// `state.chats`, which this changes: it pauses routines.
    fn chats(&mut self) -> &mut Vec<Value>;
    /// The workflow runs, as they are now.
    fn runs(&self) -> Vec<Value>;
    /// Every workflow.
    fn workflows(&self) -> Vec<Value>;
    /// Cancels a workflow run.
    fn cancel_run(&mut self, run_id: &Value);
    /// The queued messages by chat id (`ws.queues`), which this changes: it drops what a person can no longer send.
    fn queues(&mut self) -> &mut Map;
    /// The turn running in a chat: `{ ended, stopped, run: { scheduleId, workflowRunId }, author, also }`.
    fn active(&self, chat_id: &Value) -> Option<Value>;
    /// Marks the running turn so that what it still holds in private is not published.
    fn discard_private_output(&mut self, chat_id: &Value);
    /// Starts to stop the turn. It doesn't wait: when the stop fails, the implementation ends the run by force.
    fn stop(&mut self, chat_id: &Value, run: &Value, discard_private_output: bool);
    /// Saves the workspace.
    fn save(&mut self);
    /// Asks the inbox to look at who may see what again.
    fn recheck_access(&mut self, team: &Value);
}

fn person(id: D) -> bool {
    id.truthy() && !id.is_str("owner")
}

fn who(id: D<'_>) -> &str {
    id.str().unwrap_or("\u{0}")
}

/// Whether a role was narrowed: it has less in a list, loses an action, or changed whether it is isolated.
fn narrowed(previous: Option<&Value>, current: Option<&Value>) -> bool {
    let (previous, current) = (D(previous), D(current));
    if !previous.truthy() {
        return false;
    }
    if !current.truthy() || previous.g("isolated").truthy() != current.g("isolated").truthy() {
        return true;
    }
    for field in ["projects", "bots", "pages", "workflows"] {
        let usual = |held: D| match held.0.filter(|value| !value.is_null()) {
            Some(value) => value.clone(),
            None if field == "projects" => Value::Array(Vec::new()),
            None => "all".into(),
        };
        let (from, to) = (usual(previous.g(field)), usual(current.g(field)));
        if to.as_str() == Some("all") {
            continue;
        }
        let to_list = to.as_array().map_or(&[][..], Vec::as_slice);
        if from.as_str() == Some("all") || from.as_array().is_some_and(|from| from.iter().any(|value| !to_list.contains(value))) {
            return true;
        }
    }
    let (before, after) = (previous.g("perms").0.unwrap_or(&Value::Null), current.g("perms").0.unwrap_or(&Value::Null));
    SCOPE_ACTIONS.iter().any(|(scope, actions)| actions.iter().any(|action| has_action(before, scope, action) && !has_action(after, scope, action)))
}

fn schedule_allowed(team: &Value, chat: &Value, maker: D) -> bool {
    let maker = who(maker);
    let role = role_of_member(team, maker);
    let perms = role.and_then(|role| role.get("perms")).unwrap_or(&Value::Null);
    member_in_chat(team, chat, maker)
        && has_action(perms, "routines", "use")
        && (has_action(perms, "routines", "create") || has_action(perms, "routines", "manage"))
}

fn audience_changed(before: Option<&Value>, current: &Value, chat_id: D) -> bool {
    let Some(before) = before else {
        return false;
    };
    let list = |team: &Value| {
        let held = D::of(team).g("chats").by(chat_id).arr().map(<[Value]>::to_vec).unwrap_or_default();
        let mut held = unique(&held);
        held.sort_by(|a, b| js::string(a).encode_utf16().cmp(js::string(b).encode_utf16()));
        js::stringify(&Value::Array(held))
    };
    list(before) != list(current)
}

/// Brings the work in line with the grants of `team`, after the team was `before`. Returns what it changed.
pub fn reconcile_team_work(work: &mut dyn Work, before: Option<&Value>, team: &Value) -> Counts {
    let before = before.filter(|before| D(Some(before)).truthy());
    let mut counts = Counts::default();
    let reduced: HashSet<String> = D(before)
        .g("members")
        .list()
        .iter()
        .filter(|member| {
            let id = D::of(member).g("id");
            narrowed(before.and_then(|before| role_of_member(before, who(id))), role_of_member(team, who(id)))
        })
        .map(|member| js::string(D::of(member).g("id").0.unwrap_or(&Value::Null)))
        .collect();
    let is_reduced = |id: D| reduced.contains(&js::string(id.0.unwrap_or(&Value::Null)));
    // The chats by id: a repeated id keeps its first place and its last chat.
    let by_id = |chats: &[Value]| -> Vec<(Value, Value)> {
        let mut out: Vec<(Value, Value)> = Vec::new();
        for chat in chats {
            let id = D::of(chat).g("id").0.cloned().unwrap_or(Value::Null);
            match out.iter_mut().find(|(held, _)| *held == id) {
                Some(slot) => slot.1 = chat.clone(),
                None => out.push((id, chat.clone())),
            }
        }
        out
    };
    let snapshot = by_id(work.chats());
    let chat_of = |id: &Value| snapshot.iter().find(|(held, _)| held == id).map(|(_, chat)| chat);
    let lost = |chat: &Value, id: D| person(id) && (is_reduced(id) || !member_in_chat(team, chat, who(id)));
    let invalid = |chat: &Value, item: D| {
        let author = item.g("author").g("memberId");
        lost(chat, D::of(chat).g("createdBy"))
            || (author.truthy()
                && (lost(chat, author)
                    || !has_action(role_of_member(team, who(author)).and_then(|role| role.get("perms")).unwrap_or(&Value::Null), "agents", "chat")))
            || item.g("also").list().iter().any(|id| {
                let id = D::of(id);
                person(id) && (is_reduced(id) || role_of_member(team, who(id)).is_none())
            })
    };

    let mut aborted: Vec<Value> = Vec::new();
    let workflows = Value::Array(work.workflows());
    for run in work.runs() {
        let run_d = D::of(&run);
        let id = run_d.g("teamMemberId");
        if !person(id) || !(run_d.g("status").is_str("running") || run_d.g("status").is_str("waiting_approval")) {
            continue;
        }
        let role = role_of_member(team, who(id));
        let wanted = find_id(D(Some(&workflows)), run_d.g("workflowId"));
        let sees = |chat_id: &Value| chat_of(chat_id).is_some_and(|chat| member_in_chat(team, chat, who(id)));
        let perms = role.and_then(|role| role.get("perms")).unwrap_or(&Value::Null);
        if has_action(perms, "workflows", "use") && role.is_some_and(|role| workflow_visible(role, wanted, &sees)) && !is_reduced(id) {
            continue;
        }
        let run_id = run_d.g("id").0.cloned().unwrap_or(Value::Null);
        work.cancel_run(&run_id);
        aborted.push(run_id);
        counts.cancelled += 1;
    }

    // Remove queued work before stopping a turn can drain the next message.
    let queued: Vec<String> = work.queues().keys().cloned().collect();
    for chat_id in queued {
        let key = Value::from(chat_id.as_str());
        let Some(chat) = chat_of(&key) else {
            continue;
        };
        let items = work.queues().get(&chat_id).and_then(Value::as_array).cloned().unwrap_or_default();
        let remaining: Vec<Value> = items.iter().filter(|item| !invalid(chat, D::of(item))).cloned().collect();
        if items.len() == remaining.len() {
            continue;
        }
        counts.discarded += items.len() - remaining.len();
        if remaining.is_empty() {
            work.queues().shift_remove(&chat_id);
        } else {
            work.queues().insert(chat_id, Value::Array(remaining));
        }
    }

    for (chat_id, _) in &snapshot {
        let Some(at) = work.chats().iter().rposition(|chat| D::of(chat).g("id").0 == Some(chat_id)) else {
            continue;
        };
        let chat = work.chats()[at].clone();
        let chat_d = D::of(&chat);
        let mut paused = Vec::new();
        for (index, entry) in chat_d.g("schedules").list().iter().enumerate() {
            let entry = D::of(entry);
            let maker = if entry.g("createdBy").nullish() { chat_d.g("createdBy") } else { entry.g("createdBy") };
            if !person(maker) || entry.g("enabled").is_false() || schedule_allowed(team, &chat, maker) {
                continue;
            }
            if before.is_some() && !is_reduced(maker) && !before.is_some_and(|before| schedule_allowed(before, &chat, maker)) {
                continue;
            }
            paused.push(index);
        }
        if !paused.is_empty() {
            if let Some(entries) = work.chats()[at].get_mut("schedules").and_then(Value::as_array_mut) {
                for index in &paused {
                    if let Some(entry) = entries.get_mut(*index).and_then(Value::as_object_mut) {
                        entry.insert("enabled".into(), false.into());
                        entry.insert("nextAt".into(), Value::Null);
                    }
                }
            }
            counts.paused += paused.len();
        }
        let Some(task) = work.active(chat_id) else {
            continue;
        };
        let task_d = D::of(&task);
        if task_d.g("ended").truthy() {
            continue;
        }
        let run = task_d.g("run");
        let current = work.chats()[at].clone();
        let lost_run = !run.g("scheduleId").nullish()
            && D::of(&current).g("schedules").list().iter().any(|entry| D::of(entry).g("id") == run.g("scheduleId") && D::of(entry).g("enabled").is_false());
        let moved = audience_changed(before, team, D(Some(chat_id)));
        // A Stop already in flight keeps its active task until the provider finishes. It must not publish
        // that task's buffered private output into an audience added during the shutdown.
        if moved {
            work.discard_private_output(chat_id);
        }
        if task_d.g("stopped").truthy() {
            continue;
        }
        let workflow_run = run.g("workflowRunId");
        if invalid(&current, task_d) || aborted.iter().any(|id| strict_equals(D(Some(id)), workflow_run)) || lost_run || moved {
            counts.stopped += 1;
            work.stop(chat_id, run.0.unwrap_or(&Value::Null), moved);
        }
    }
    if counts.discarded > 0 || counts.paused > 0 {
        work.save();
    }
    work.recheck_access(team);
    counts
}
