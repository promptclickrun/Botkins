//! Host side of the native completion check. The initial experiment is
//! intentionally restricted to a single standalone, private user request.
use super::*;
use bk_core::objective::{Disposition, Objective, Obligations};
use bk_proto::session::CompletionCheck;

fn standalone(ws: &Workspace, state: &State, open: &Open) -> bool {
    let turn = &open.turn;
    let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return false };
    open.holder.is_chat()
        && matches!(open.hears, Hears::Turn)
        && !turn.recovering
        && turn.child_id.is_none()
        && turn.sender == Sender::default()
        && turn.bot_id == open.bot
        && chat.bot_id == open.bot
        && chat.bot_ids.is_none()
        && ws.people(state).is_owner_only(chat)
        && !rules::is_channel_chat(chat)
        && !rules::is_routine_chat(chat)
        && chat.task_id.is_none()
        && chat.project_id.is_none()
        && chat.workflow_id.is_none()
        && !chat.extra.truthy("temporary")
        && !chat.extra.truthy("helper")
        && !chat.extra.truthy("goal")
        && chat.mode.as_deref() != Some("plan")
        && run.is_working()
        && ordinary_run(run, chat)
        && !crate::session::drafting(run)
        && !run.extra.at("router").at("plan").is_object()
        && !["planTurn", "goalRevision", "reaction", "proactive", "upkeep", "noOutput", "continued"].iter().any(|k| run.extra.truthy(k))
        && chat.messages.len() == 1
        && chat.messages.get(0).is_some_and(|row| {
            row.role == "user"
                && row.run_id.as_deref() == Some(&turn.run_id)
                && row.attachments.as_ref().is_none_or(Vec::is_empty)
                && !["author", "quote", "steeredRunId"].iter().any(|k| row.extra.truthy(k))
        })
}

pub(crate) fn start(ws: &Workspace, open: &Open, message: &mut Map) {
    message.shift_remove("checkCompletion");
    let trial = bk_base::experiments::enabled("shadow") || bk_base::experiments::enabled("templates");
    if (!trial && !bk_base::experiments::enabled("target-guard"))
        || open.begun.native.get().is_none()
        || message.truthy("goal")
        || !message.list("attachments").is_empty()
        || open.turn.instructions().revision() != 0
        || open.turn.parts.get::<Objective>().is_some()
    {
        return;
    }
    let Some(prompt) = message.text("prompt") else { return };
    let Some(task) = Objective::new(prompt) else { return };
    let state = ws.snapshot();
    if standalone(ws, &state, open)
        && state.chat(&open.turn.chat_id).and_then(|chat| chat.messages.get(0)).is_some_and(|row| row.words().trim() == prompt.trim())
    {
        open.turn.parts.put(Arc::new(task));
        if trial {
            message.put("checkCompletion", true);
        }
    }
}

/// A normal true access reply is always safe to interpret as "keep going".
/// The check never creates a tool call, permission, notification or effect.
pub(super) fn check(ws: &Workspace, open: &Open, probe: &Value) -> Value {
    let turn = &open.turn;
    let Some(task) = turn.parts.get::<Objective>() else { return json!(true) };
    let Ok(check) = serde_json::from_value::<CompletionCheck>(probe.clone()) else { return json!(true) };
    if check.results.is_empty() || check.results.len() > 2 || check.generations == 0 {
        return json!(true);
    }
    let state = ws.snapshot();
    let instructions = turn.instructions();
    let pending = ws.children().has_pending(&state, &turn.chat_id, &turn.run_id) || instructions.operations.unsettled();
    let decision = !ws.asks.of_turn(turn).is_empty() || !bk_core::queued(&state, &turn.chat_id).is_empty();
    let changed = ws.is_closing() || !turn.is_live() || check.revision != instructions.revision() || !standalone(ws, &state, open);
    let missing_deliverable =
        state.run(&turn.run_id).is_none_or(|run| ["cards", "a2uiSurfaces", "a2uiUpdatedIds"].iter().any(|k| !run.extra.list(k).is_empty()));
    let active = bk_base::experiments::enabled("templates");
    let obligations = Obligations { revision: check.revision, changed, decision, pending, missing_deliverable };
    let verdict = task.decide(obligations, &check.results, check.confirm && active);
    if let Disposition::Verified(text) = verdict {
        if !check.confirm {
            crate::outcomes::proposed(turn, check.generations);
        }
        if active {
            return json!({"allowed":true,"answer":text});
        }
    }
    json!(true)
}
