//! The tools a bot has for Following up: `follow_up_commit` and `follow_up_answer`. Follows `followingTools` of `improvement/following.mjs`.
//!
//! `follow_up_commit` is offered only in the owner's own private chat while Following up is on, and is re-checked when it runs: the switch,
//! the turn, the chat's live private audience and the bot. Nothing is written on a refusal. `follow_up_answer` is offered only when the
//! message that started the turn is the person's direct reply to an alert this bot delivered.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, js, json::json, time};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, rules};
use bk_state::State;

use crate::{
    contract::PART,
    feature::Following,
    runner::{clip, hash, message_at, owns},
};

const OUTCOMES: [&str; 5] = ["intentional", "handled", "corrected", "dismissed", "remind"];

/// The tools of Following up.
pub struct Tools(pub Arc<Following>);

/// `turnLive`: the turn can still do anything, and the chat is still its own (or it is a helper's).
fn turn_live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    turn.is_live() && !ws.is_closing() && (turn.child_id.is_some() || ws.active.is(turn))
}

/// The tool may be used: it is on, the chat is still the owner's own private chat, and the bot is one of the owner's.
fn allowed(following: &Following, ws: &Workspace, state: &State, turn: &Turn) -> bool {
    following.enabled()
        && state.chat(&turn.chat_id).is_some_and(|chat| ws.people(state).is_owner_only(chat))
        && following.store().is_some_and(|matters| matters.owner_work(state).owner_bot_ids.unwrap_or_default().iter().any(|bot| *bot == turn.speaking()))
}

/// The message that started this turn, when it replies to an alert this bot delivered.
fn answers_an_alert(following: &Following, ws: &Workspace, state: &State, turn: &Turn) -> bool {
    let Some(chat) = state.chat(&turn.chat_id) else { return false };
    // Looked for from the end of the chat, and not before the run began: this is asked for every turn, and a history can be
    // very long.
    let index = match state.run(&turn.run_id) {
        Some(run) => rules::message_of_run(chat, run),
        None => message_at(&chat.messages, |m| m.role == "user" && m.run_id.as_deref() == Some(turn.run_id.as_str())),
    };
    let Some(index) = index else { return false };
    following.store().is_some_and(|matters| matters.reply_target(chat, index, owns(ws, state, chat)).is_some())
}

/// `String(value ?? "")`.
fn string_of(args: &Value, key: &str) -> String {
    match args.at(key) {
        Value::Null => String::new(),
        value => js::string(value),
    }
}

fn refuse<T>(text: &str) -> Result<T> {
    Err(Error::new(text))
}

impl ToolSource for Tools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let following = &self.0;
        let state = ws.read();
        if !allowed(following, ws, &state, turn) {
            return Vec::new();
        }
        let mut tools = vec![commit_tool(following.clone())];
        if answers_an_alert(following, ws, &state, turn) {
            tools.push(answer_tool(following.clone()));
        }
        tools
    }
}

fn commit_tool(following: Arc<Following>) -> Tool {
    Tool::new(
        "follow_up_commit",
        "Add a follow-up you yourself commit to, to the person's Goals > Following up. Use only when you promise to check back on something (for example \"I'll follow up until the refund arrives\") or the person asks you to track it. Never for something you merely noticed, a suggestion they dismissed, or an experiment. eventKey names the one underlying thing (an order or refund number): the same eventKey reuses the same row, a different one is a different follow-up. nextCheckAt is an ISO 8601 time.",
        json!({
            "type": "object", "additionalProperties": false, "required": ["title", "next", "nextCheckAt", "eventKey"],
            "properties": {"title": {"type": "string"}, "next": {"type": "string"}, "nextCheckAt": {"type": "string"}, "eventKey": {"type": "string"}},
        }),
        move |used: Use| {
            let following = following.clone();
            async move { commit(&following, &used).map(Answer::Text) }
        },
    )
}

fn commit(following: &Following, used: &Use) -> Result<String> {
    let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
    if !turn_live(ws, turn) {
        return refuse("This turn is no longer active");
    }
    let (matter, created) = {
        let mut state = ws.write();
        if !allowed(following, ws, &state, turn) {
            return refuse("Following up is only for the owner's own private chat.");
        }
        let Some(at) = time::parse(&string_of(args, "nextCheckAt")) else { return refuse("Give nextCheckAt as an ISO 8601 time.") };
        let event_key = js::trim(&string_of(args, "eventKey")).to_lowercase();
        if event_key.is_empty() {
            return refuse("Give eventKey: the one thing this follow-up is about.");
        }
        let Some(mut matters) = following.store() else { return refuse("Following up is only for the owner's own private chat.") };
        let work = matters.owner_work(&state);
        let source_id = format!("commit:{}:{}:{}", turn.chat_id, turn.run_id, &hash(&event_key)[..16]);
        let bot = turn.speaking();
        let made = matters
            .observe(
                &work,
                &json!({"botId": bot, "sourceId": source_id, "evidenceKey": "commitment", "eventKey": hash(&event_key), "sourceRevision": hash(&event_key)}),
            )
            .and_then(|_| {
                matters.track(
                    &work,
                    &json!({"botId": bot, "sourceId": source_id, "title": clip(args.at("title"), 320), "next": clip(args.at("next"), 320), "nextCheckAt": at}),
                )
            });
        matters.flush(&mut state);
        let made = made?;
        (made.at("matter").clone(), made.yes("created"))
    };
    if created {
        ws.mark(PART);
        following.rescheduled();
    }
    let ended = matches!(matter.text("state"), Some("handled" | "stopped"));
    let note = if created {
        "Shown privately in Goals > Following up."
    } else if ended {
        "The person ended this follow-up. Do not restart it."
    } else {
        "Already following up on this; nothing new was added."
    };
    Ok(js::stringify(&json!({"ok": !ended, "matterId": matter.at("matterId"), "created": created, "note": note})))
}

fn answer_tool(following: Arc<Following>) -> Tool {
    Tool::new(
        "follow_up_answer",
        "The person's message that started this turn replies to an alert you sent them. If it clearly answers that alert, record what it means so the next check compares against it: intentional (they confirm it was expected, like a purchase they made), handled (they dealt with it), corrected (they correct a fact in it), dismissed (they don't want to hear about it), remind (they ask to be reminded at a time they say; give that time as remindAt in ISO 8601, and only then). summary is a short note in your words. Don't call it when the message is about something else. One answer covers only that alert, never similar ones.",
        json!({
            "type": "object", "additionalProperties": false, "required": ["outcome", "summary"],
            "properties": {"outcome": {"type": "string", "enum": OUTCOMES}, "summary": {"type": "string"}, "remindAt": {"type": "string"}},
        }),
        move |used: Use| {
            let following = following.clone();
            async move { answer(&following, &used).map(Answer::Text) }
        },
    )
}

fn answer(following: &Following, used: &Use) -> Result<String> {
    let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
    if !turn_live(ws, turn) {
        return refuse("This turn is no longer active");
    }
    let result = {
        let mut state = ws.write();
        if !allowed(following, ws, &state, turn) || !answers_an_alert(following, ws, &state, turn) {
            return refuse("This message doesn't answer one of your alerts.");
        }
        let outcome = string_of(args, "outcome");
        let summary = clip(args.at("summary"), 320);
        if !OUTCOMES.contains(&outcome.as_str()) || summary.is_empty() {
            return refuse("Give an outcome and a short summary.");
        }
        let remind_at = match args.at("remindAt") {
            Value::Null => None,
            Value::String(text) if text.is_empty() => None,
            value => Some(time::parse(&js::string(value))),
        };
        if outcome == "remind" && remind_at.flatten().is_none() {
            return refuse("For remind, give remindAt: the time the person asked for, in ISO 8601.");
        }
        if outcome != "remind" && remind_at.is_some() {
            return refuse("remindAt goes only with remind.");
        }
        let Some(mut matters) = following.store() else { return refuse("This message doesn't answer one of your alerts.") };
        let work = matters.owner_work(&state);
        let mut input = json!({"outcome": outcome, "summary": summary});
        if let Some(at) = remind_at.flatten().filter(|_| outcome == "remind") {
            bk_base::JsonMut::put(&mut input, "remindAt", at);
        }
        let result = match state.chat(&turn.chat_id) {
            Some(chat) => matters.answer_turn(&work, chat, &turn.run_id, owns(ws, &state, chat), &input),
            None => Ok(json!({"applied": false, "reason": "not-found"})),
        };
        matters.flush(&mut state);
        result?
    };
    if result.yes("applied") && !result.yes("replay") {
        ws.mark(PART);
        following.rescheduled();
    }
    if result.yes("applied") {
        let note = match result.whole("remindAt") {
            Some(at) if at != 0 => format!("Recorded. A reminder is scheduled for {}.", time::iso(at)),
            _ => "Recorded against that alert.".to_owned(),
        };
        return Ok(js::stringify(&json!({"ok": true, "note": note})));
    }
    let mut out = json!({"ok": false, "reason": result.at("reason")});
    if result.text("reason") == Some("not-scheduled") {
        bk_base::JsonMut::put(&mut out, "note", "No reminder was set. Tell the person; don't promise one.");
    }
    Ok(js::stringify(&out))
}
