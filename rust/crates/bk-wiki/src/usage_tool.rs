//! The `usage_report` bot tool: read-only, family "usage", found on demand. It answers with the
//! same JSON as the command line (`botkins usage show|turns|chat --json`), so a bot, a person and a
//! script read the same numbers. Follows desktop/desktop/usage-tool.mjs.
//!
//! Who may read what:
//! - turn, chat: this chat, or another chat of this bot. Always.
//! - bot: this bot. Another bot only in the owner's own chat.
//! - workspace: every bot and chat. Only in the owner's own chat.
//!
//! "The owner's own chat" is a turn the owner wrote in a chat of theirs, as `botWritten` says: not
//! a member's, a channel's, a routine's, a task's, a helper's or a panel's.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json, json::truthy, now_ms, time};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, people::is_routine_chat};
use bk_models::usage::{ReportOptions, USAGE_GROUPS, USAGE_RANGES, chat_usage, job_usage, usage_report, usage_turns};
use bk_state::{Bot, Chat, Message, Run, State};

use crate::scene::{Scene, ensure_live};

/// What a report can be about.
pub const USAGE_SCOPES: [&str; 5] = ["turn", "chat", "bot", "workspace", "job"];
const DESCRIPTION: &str = include_str!("usage_description.txt");

/// Why a turn's input is not the owner's own words, or nothing when it is.
fn bot_written(chat: &Chat, run: &Run, message: Option<&Message>) -> Option<&'static str> {
    let set = |value: Value| truthy(&value);
    if set(run.field("hillClimber")) || set(run.field("upkeep")) {
        return Some("own");
    }
    if set(chat.field("temporary")) {
        return Some("temporary");
    }
    if ["helper", "subagent", "hostDispatch"].iter().any(|key| set(chat.field(key))) {
        return Some("helper");
    }
    if !run.field("panelId").is_null() || set(chat.field("panelId")) {
        return Some("panel");
    }
    if set(run.field("proactive")) || run.extra.at("recovery").truthy("proactiveCheck") {
        return Some("proactive");
    }
    if set(run.field("reaction")) {
        return Some("reaction");
    }
    if !run.field("scheduleId").is_null() || is_routine_chat(chat) {
        return Some("routine");
    }
    if set(run.field("taskId")) || set(run.field("taskReviewId")) {
        return Some("task");
    }
    if set(run.field("workflowRunId")) || set(chat.field("workflowId")) {
        return Some("workflow");
    }
    if set(chat.field("channel")) {
        return Some("channel");
    }
    let message = message?;
    if set(message.field("from")) {
        return Some("bot");
    }
    if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
        return Some("member");
    }
    // A group chat speaks for the owner only when the owner wrote it; a member's chat never does.
    if chat.field("createdBy").as_str().is_some_and(|by| !by.is_empty() && by != "owner") {
        return Some("member");
    }
    None
}

/// Whether a turn is the owner's own, in a private chat of theirs (no invited members).
/// `author` is whoever a helper's task was written by.
pub fn owner_turn(ws: &Workspace, state: &State, chat: &Chat, run: &Run, author: Option<&Map>) -> bool {
    let message = match author {
        Some(author) => {
            let mut message = Message::default();
            message.extra.insert("author".into(), Value::Object(author.clone()));
            Some(message)
        }
        None => chat.messages.iter().rev().find(|message| message.role == "user").cloned(),
    };
    if bot_written(chat, run, message.as_ref()).is_some() {
        return false;
    }
    ws.people(state).of(chat).invited.is_empty()
}

/// Whether a non-owner chat (member, shared or channel) is talking in this turn.
fn external_turn(chat: &Chat, author: Option<&Map>) -> bool {
    author.is_some_and(|author| author.filled("memberId").is_some())
        || chat.created_by.as_deref().is_some_and(|by| !by.is_empty())
        || chat.extra.truthy("channel")
}

/// Who asks: the bot, the chat and the run of a turn, and whether the turn is the owner's own.
pub struct Who<'a> {
    pub bot: &'a Bot,
    pub chat: &'a Chat,
    pub run: &'a Run,
    pub owner: bool,
    pub external: bool,
}

/// A report without the samples behind its medians (what a model reads): the medians and their
/// counts are the same.
pub fn without_samples(value: Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.into_iter().map(without_samples).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(key, inner)| !(key == "samples" && inner.is_object() && inner.has("firstTokenMs")))
                .map(|(key, inner)| (key, without_samples(inner)))
                .collect(),
        ),
        other => other,
    }
}

/// The report for one call. Refuses with a sentence when the call is wrong or not allowed.
pub fn usage_answer(state: &State, who: &Who, args: &Value, now: i64, time_zone: Option<&str>) -> Result<Value> {
    answer(state, who, args, now, time_zone).map(without_samples)
}

fn answer(state: &State, who: &Who, args: &Value, now: i64, time_zone: Option<&str>) -> Result<Value> {
    let given = |key: &str| Some(args.at(key)).filter(|value| !value.is_null());
    let scope = given("scope").cloned().unwrap_or_else(|| "chat".into());
    let Some(scope) = scope.as_str().filter(|scope| USAGE_SCOPES.contains(scope)) else {
        return Err(Error::new("scope is turn, chat, bot, workspace or job."));
    };
    let days = given("days").and_then(Value::as_f64).filter(|days| USAGE_RANGES.iter().any(|range| *range as f64 == *days));
    if given("days").is_some_and(|days| days.as_f64().is_none()) || (given("days").is_some() && days.is_none()) {
        return Err(Error::new("days is 1, 7, 30 or 90."));
    }
    let days = days.map_or(30, |days| days as i64);
    let group = given("group").cloned().unwrap_or_else(|| "day".into());
    let Some(group) = group.as_str().filter(|group| USAGE_GROUPS.contains(group)) else { return Err(Error::new("group is day, week or month.")) };
    let options = |bot: Option<&str>| {
        let mut request = json!({"days": days, "now": now, "group": group});
        if let Some(zone) = time_zone {
            request["timeZone"] = zone.into();
        }
        if let Some(bot) = bot {
            request["botId"] = bot.into();
        }
        request
    };
    let report = |bot: Option<&str>| -> Result<Value> {
        let request = options(bot);
        usage_report(state, &ReportOptions::from_json(&request, now))
    };
    match scope {
        "workspace" => {
            if !who.owner {
                return Err(Error::new("The workspace's usage can be read only in the owner's own chat."));
            }
            Ok(json!({"scope": scope, "report": report(None)?}))
        }
        "job" => {
            // A Botkins Router job: this turn's own job by default. Its runs span chats and bots, so another job is the owner's.
            let own = who.run.extra.at("routerPolicy").at("job");
            let job = given("jobId").filter(|job| truthy(job)).or(Some(own).filter(|job| truthy(job)));
            let Some(job) = job else { return Err(Error::new("This turn isn't part of a Botkins Router job. Give jobId.")) };
            if job != own && !who.owner {
                return Err(Error::new("Another job's usage can be read only in the owner's own chat."));
            }
            let Some(Value::Object(found)) = job_usage(state, &js::string(job)) else { return Err(Error::new("There is no Botkins Router job with that id.")) };
            let mut out = Map::new();
            out.insert("scope".into(), scope.into());
            out.extend(found);
            Ok(Value::Object(out))
        }
        "bot" => {
            let bot_id = given("botId").map_or_else(|| who.bot.id.clone(), js::string);
            if (bot_id != who.bot.id || who.external) && !who.owner {
                return Err(Error::new("Another bot's usage can be read only in the owner's own chat."));
            }
            if !state.bots().iter().any(|bot| bot.id == bot_id) {
                return Err(Error::new("There is no bot with that id."));
            }
            Ok(json!({"scope": scope, "botId": bot_id, "report": report(Some(&bot_id))?}))
        }
        _ => {
            let chat_id = given("chatId").map_or_else(|| who.chat.id.clone(), js::string);
            let Some(target) = state.chat(&chat_id) else { return Err(Error::new("There is no chat with that id.")) };
            if chat_id != who.chat.id && (who.external || target.bot_id != who.bot.id) && !who.owner {
                return Err(Error::new("Another bot's chat can be read only in the owner's own chat."));
            }
            if scope == "turn" {
                let turns = usage_turns(state, Some(&chat_id), None, Some(1.0))?;
                // This turn is still working: the one the bot can price is the chat's newest finished turn.
                let mut out = Map::new();
                out.insert("scope".into(), scope.into());
                out.insert("chatId".into(), chat_id.into());
                out.insert("turn".into(), turns.into_iter().next().unwrap_or(Value::Null));
                if !who.run.id.is_empty() {
                    out.insert("working".into(), who.run.id.as_str().into());
                }
                return Ok(Value::Object(out));
            }
            let mut out = Map::new();
            out.insert("scope".into(), scope.into());
            out.insert("chatId".into(), chat_id.as_str().into());
            if let Some(Value::Object(totals)) = chat_usage(state, &chat_id, Some(20.0)) {
                out.extend(totals);
            }
            Ok(Value::Object(out))
        }
    }
}

/// `usage_report`, for a turn that has a chat and a run.
pub struct UsageTools;

impl ToolSource for UsageTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if Scene::of(&ws.read(), turn).is_none_or(|scene| scene.run.is_none()) {
            return Vec::new();
        }
        let parameters = json!({
            "type": "object",
            "properties": {
                "scope": {"type": "string", "enum": USAGE_SCOPES, "description": "What to report. Default chat."},
                "chatId": {"type": "string", "description": "For turn or chat: the chat. Default this chat."},
                "botId": {"type": "string", "description": "For bot: the bot. Default you."},
                "jobId": {"type": "string", "description": "For job: the Botkins Router job (the id of the routed run that began it). Default this turn's."},
                "days": {"type": "integer", "enum": USAGE_RANGES, "description": "For bot or workspace: 1 (today), 7, 30 or 90. Default 30."},
                "group": {"type": "string", "enum": USAGE_GROUPS, "description": "For bot or workspace: group the series by day, week or month. Default day."},
            },
            "additionalProperties": false,
        });
        vec![
            Tool::new("usage_report", DESCRIPTION, parameters, |used: Use| async move {
                ensure_live(&used.ws, &used.turn, true)?;
                let args = if used.args.is_null() { json!({}) } else { used.args.clone() };
                let state = used.ws.read();
                let scene = Scene::of(&state, &used.turn).ok_or_else(|| Error::new(crate::scene::ENDED))?;
                let Some(run) = scene.run.as_ref() else { return Err(Error::new(crate::scene::ENDED)) };
                let author = used.turn.sender.author.as_ref().filter(|_| used.turn.child_id.is_some());
                let owner = owner_turn(&used.ws, &state, &scene.chat, run, author);
                let external = external_turn(&scene.chat, author) || !used.ws.people(&state).of(&scene.chat).invited.is_empty();
                let who = Who { bot: &scene.bot, chat: &scene.chat, run, owner, external };
                let report = usage_answer(&state, &who, &args, now_ms(), Some(&time::local_zone()))?;
                Ok(Answer::Text(js::stringify(&report)))
            })
            .family("usage"),
        ]
    }
}
