//! Arguments as a phone may send them. A call that stands in for a file or folder dialog is cut to its
//! shape and refused with a sentence when it has another. A message can attach only files this phone
//! uploaded itself; any other attachment is dropped without a word, and the path kept is the file's real
//! one. Who a message is from is never the device's to say as it likes: the context's principal and device
//! kind are what the link itself knows of the caller. It follows `remoteArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use bk_team::filter::clean_avatar;
use bk_team::proactive_rules::normalize_record_types;
use bk_team::settings_sync::is_face_id;
use regex::Regex;

use crate::access::{A, arg, boolean, g, json_len, len, nullish, num, number, obj, parsed_order, plain, refusal, s, text, yes};
use crate::chat_calls::chat_args;
use crate::checks::{clean, re, within};
use crate::context::Context;
use crate::external::external_agent_args;
use crate::files::file_args;
use crate::goals::goal_args;
use crate::guests::guest_args;
use crate::hooks::hook_args;
use crate::market::{catalog_args, claude_artifact_args, image_args, market_args, market_v2_args, mcp_app_args, recipe_market_args, upkeep_args};
use crate::memory::{continuity_memory_args, memory_import_args};
use crate::methods::{
    AVATAR_METHODS, HOOK_MARKET_METHODS, HOOK_METHODS, MAX_MARK_CHATS_READ, PERSONALITY_METHODS, RECIPE_DRAFT_METHODS, is_remote_method, provider_limits,
};
use crate::nodes::node_args;
use crate::people::people_args;
use crate::plugins::{plugin_args, unique};
use crate::projects::{channel_work_args, coordinator_args, decision_args, job_args, notebook_args, pipeline_args, project_artifact_args, router_args};
use crate::providers::{app_update_args, provider_args};
use crate::recipe_drafts::recipe_draft_args;
use crate::shapes::inbox_todo_request;
use crate::simulators::simulator_args;
use crate::spaces::space_args;
use crate::tool_policy::tool_policy_args;
use crate::usage::{chat_goal_change, usage_args};
use crate::workflows::workflow_args;
use crate::workspace_paths::workspace_file_args;

static AVATAR_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9a-f]{48}$"));
static IMPROVEMENT_LIMIT: usize = 4000;

/// `[ ... ]` of the arguments, or the refusal of a call that takes none.
fn takes_none(args: &[Value], sentence: &str) -> Result<Vec<Value>> {
    if args.is_empty() { Ok(Vec::new()) } else { Err(refusal(sentence)) }
}

/// One clean id as the only argument.
fn one_clean(args: &[Value], sentence: &str) -> Result<Vec<Value>> {
    if args.len() == 1 && clean(arg(args, 0)) { Ok(vec![args[0].clone()]) } else { Err(refusal(sentence)) }
}

/// An avatar action: one object, so nothing else rides along.
fn avatar_args(method: &str, args: &[Value]) -> Result<Vec<Value>> {
    let input = arg(args, 0);
    if !plain(input) || args.len() != 1 {
        return Err(refusal("Choose an avatar action."));
    }
    let token = |value: A| text(value).is_some_and(|token| AVATAR_TOKEN.is_match(token));
    Ok(match method {
        "avatars.list" => vec![Value::Object(Map::new())],
        "avatars.generate" => {
            if let Some(refine) = g(input, "refine") {
                if !input.is_some_and(|input| within(input, &["refine"])) || !token(Some(refine)) {
                    return Err(refusal("Choose an avatar preview to refine."));
                }
                return Ok(vec![obj([("refine", refine.clone())])]);
            }
            let description = text(g(input, "description")).filter(|words| !js::trim(words).is_empty() && len(words) <= 200 && !words.contains('\0'));
            let Some(description) = description else { return Err(refusal("Describe the avatar in up to 200 characters.")) };
            vec![obj([("description", s(js::trim(description)))])]
        }
        "avatars.read" => {
            if !is_face_id(g(input, "id")) || !matches!(text(g(input, "format")), Some("drawing" | "layers")) {
                return Err(refusal("Choose a saved avatar."));
            }
            vec![obj([("id", g(input, "id").cloned().unwrap_or(Value::Null)), ("format", g(input, "format").cloned().unwrap_or(Value::Null))])]
        }
        _ => {
            if !token(g(input, "token")) {
                return Err(refusal("Choose an avatar preview."));
            }
            let stage = g(input, "stage").filter(|stage| method == "avatars.result" && matches!(number(Some(stage)), Some(0.0 | 1.0)));
            let token = g(input, "token").cloned().unwrap_or(Value::Null);
            match stage {
                Some(stage) => vec![obj([("token", token), ("stage", stage.clone())])],
                None => vec![obj([("token", token)])],
            }
        }
    })
}

/// A personality call: a bot or none, and a choice or an action.
fn personality_args(method: &str, args: &[Value]) -> Result<Vec<Value>> {
    let (bot, input) = (arg(args, 0), arg(args, 1));
    if bot != Some(&Value::Null) && !clean(bot) {
        return Err(refusal("Choose a bot."));
    }
    let bot = bot.cloned().unwrap_or(Value::Null);
    match method {
        "market.personalityPreview" => {
            if !clean(input) {
                return Err(refusal("Choose a personality from Market."));
            }
            Ok(vec![bot, args[1].clone()])
        }
        "setPersonality" => {
            if !plain(input) {
                return Err(refusal("Choose a personality action."));
            }
            Ok(vec![bot, args[1].clone()])
        }
        _ => Ok(vec![bot]),
    }
}

/// A line of a bounded length with no control character in it, trimmed. `limit` counts the trimmed line.
fn control_free_line(value: A, limit: usize) -> Option<String> {
    let line = js::trim(text(value)?);
    (!line.is_empty() && len(line) <= limit && !line.chars().any(|c| c <= '\u{1f}')).then(|| line.to_owned())
}

/// The calls whose rule is a few lines each. `Ok(None)` means the call is not one of them or goes on as it came.
fn short_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    Ok(Some(match method {
        "inboxTodos" => {
            if args.len() != 1 {
                return Err(refusal("Use one to-do request."));
            }
            vec![inbox_todo_request(first)?]
        }
        // Usage and diagnostics from a paired device always count as the phone's choice, whatever it sends: a phone
        // may turn it off, and back on only what a phone turned off. Never "here".
        "setTelemetry" => vec![Value::Bool(yes(first)), obj([("by", s("phone"))])],
        "hostResources" => takes_none(args, "Computer resources takes no arguments.")?,
        "telemetryStatus" => Vec::new(),
        "botVoiceContext" | "rebuildBotVoiceContext" => one_clean(args, "Choose a bot.")?,
        "markChatsRead" => {
            let chats =
                first.and_then(Value::as_array).filter(|chats| args.len() == 1 && chats.len() <= MAX_MARK_CHATS_READ && chats.iter().all(|id| clean(Some(id))));
            let Some(chats) = chats else { return Err(refusal("Choose valid chats to mark as read.")) };
            vec![Value::Array(unique(chats))]
        }
        "respond" if matches!(text(g(arg(args, 1), "action")), Some("approve" | "today" | "remember" | "deny")) => {
            // `reviewed` is the in-app request panel's word that it showed a script whole: nothing else is let through.
            let answer = arg(args, 1);
            let reviewed = g(answer, "reviewed");
            let stray = answer.and_then(Value::as_object).is_some_and(|map| map.keys().any(|key| key != "action" && key != "reviewed"));
            if args.len() != 2 || !clean(first) || stray || reviewed.is_some_and(|reviewed| reviewed != &Value::Bool(true)) {
                return Err(refusal("Choose one approval action for this request."));
            }
            let mut out = Map::new();
            out.insert("action".into(), g(answer, "action").cloned().unwrap_or(Value::Null));
            if reviewed.is_some() {
                out.insert("reviewed".into(), Value::Bool(true));
            }
            vec![args[0].clone(), Value::Object(out)]
        }
        // A picture is a small square JPEG or PNG as a data URL, or null to take it away.
        "setMyAvatar" => {
            if args.len() > 1 {
                return Err(refusal("Choose one picture."));
            }
            vec![clean_avatar(first)?.map_or(Value::Null, Value::String)]
        }
        // One versioned object; the computer checks every field.
        "improvementRead" | "improvementMutate" => {
            let fine =
                args.len() == 1 && plain(first) && number(g(first, "version")) == Some(1.0) && first.is_some_and(|first| json_len(first) <= IMPROVEMENT_LIMIT);
            if !fine {
                return Err(refusal("Update Botkins on this device to change Following up."));
            }
            vec![args[0].clone()]
        }
        "feedBrief" => takes_none(args, "Feed Brief takes no arguments.")?,
        "setFeedBrief" => {
            if args.len() != 1 || text(first).is_none_or(|brief| len(brief) > 2000) {
                return Err(refusal("Write up to 2,000 characters for your Feed Brief."));
            }
            vec![args[0].clone()]
        }
        "stopHelper" if args.len() != 2 || !clean(first) || !clean(arg(args, 1)) => return Err(refusal("Choose the helper or command to stop.")),
        "changeChatGoal" => {
            if args.len() != 2 || !clean(first) {
                return Err(refusal("Choose a chat."));
            }
            vec![args[0].clone(), chat_goal_change(arg(args, 1))?]
        }
        "routineRuns" => {
            if args.is_empty() || args.len() > 2 || !clean(first) {
                return Err(refusal("Choose a routine."));
            }
            let mut out = vec![args[0].clone()];
            if let Some(limit) = arg(args, 1) {
                let floor = js::to_number(limit).floor();
                let floor = if floor.is_nan() || floor == 0.0 { 500.0 } else { floor };
                out.push(num(floor.clamp(1.0, 500.0)));
            }
            out
        }
        "routineRunDetail" if args.len() != 2 || !clean(first) || !clean(arg(args, 1)) => return Err(refusal("Choose the run to open.")),
        "childWorkDetail" if args.len() != 2 || !clean(first) || !clean(arg(args, 1)) => return Err(refusal("Choose the subagent or teammate to open.")),
        "messageWorker" => {
            if args.len() != 3 || !clean(first) || !clean(arg(args, 1)) {
                return Err(refusal("Choose the subagent to write to."));
            }
            let Some(message) = text(arg(args, 2)).map(js::trim).filter(|message| !message.is_empty()) else { return Err(refusal("Write a message first.")) };
            if len(text(arg(args, 2)).unwrap_or_default()) > 16000 {
                return Err(refusal("Keep a message under 16,000 characters."));
            }
            vec![args[0].clone(), args[1].clone(), s(message)]
        }
        "mainChat" if args.len() != 1 || !clean(first) => return Err(refusal("Choose a bot.")),
        "setProactiveChatMode" if args.len() != 1 || !matches!(text(first), Some("main" | "new")) => {
            return Err(refusal("Choose Main chat or New chat every time."));
        }
        "changeMainFork" => {
            let (id, action, value, expected) = (first, arg(args, 1), arg(args, 2), arg(args, 3));
            // A fork is a new chat. "switch" only reaches a fork a Main chat kept from before.
            let valid = if matches!(text(action), Some("reset" | "clear" | "show")) { nullish(value) } else { text(action) == Some("switch") && clean(value) };
            if !clean(id) || !valid || args.len() > 4 || (!nullish(expected) && !clean(expected)) {
                return Err(refusal("Choose a Main chat and reset."));
            }
            return Ok(None);
        }
        "regenerateChatTitle" => {
            if args.len() != 1 || !clean(first) {
                return Err(refusal("Choose a chat to regenerate its title."));
            }
            args.to_vec()
        }
        "models" => {
            if args.is_empty() || (args.len() == 1 && nullish(first)) {
                return Ok(Some(Vec::new()));
            }
            if args.len() != 1 || !plain(first) || !first.is_some_and(|first| within(first, &["refresh", "provider", "computerUse"])) {
                return Err(refusal("Invalid model list options."));
            }
            let mut out = Map::new();
            if let Some(use_computer) = g(first, "computerUse") {
                let Some(on) = boolean(Some(use_computer)) else { return Err(refusal("Choose whether to list computer-use models.")) };
                if on {
                    out.insert("computerUse".into(), Value::Bool(true));
                }
            }
            if let Some(refresh) = g(first, "refresh") {
                let Some(on) = boolean(Some(refresh)) else { return Err(refusal("Choose whether to refresh models.")) };
                if on {
                    out.insert("refresh".into(), Value::Bool(true));
                }
            }
            if let Some(provider) = g(first, "provider") {
                let line = text(Some(provider)).and_then(|provider| control_free_line(Some(&s(provider)), provider_limits::ID));
                let Some(provider) = line else { return Err(refusal("Choose a valid model provider.")) };
                out.insert("provider".into(), Value::String(provider));
            }
            if out.is_empty() { Vec::new() } else { vec![Value::Object(out)] }
        }
        "setBackgroundSync" => {
            if !matches!(text(first), Some("mcp" | "mac" | "composio")) {
                return Err(refusal("Choose mcp, mac or composio for background sync."));
            }
            let Some(id) = connector_id(arg(args, 1)) else { return Err(refusal("Name the connector for background sync.")) };
            let Some(setting) = text(arg(args, 2)).filter(|setting| matches!(*setting, "allow" | "deny")) else {
                return Err(refusal("Choose allow or deny for background sync."));
            };
            vec![args[0].clone(), s(&id), s(setting)]
        }
        "setSourceRecordTypes" => {
            if !matches!(text(first), Some("mcp" | "composio" | "mac")) {
                return Err(refusal("Choose mcp, mac or composio for record types."));
            }
            let Some(id) = connector_id(arg(args, 1)) else { return Err(refusal("Name the connector for record types.")) };
            let types = normalize_record_types(arg(args, 2))?;
            vec![args[0].clone(), s(&id), types.map_or(Value::Null, |types| Value::Array(types.into_iter().map(Value::String).collect()))]
        }
        "proactiveTraces" => proactive_traces(args)?,
        "proactiveTrace" => {
            let bot = short_clean(first, 200);
            let run = short_clean(arg(args, 1), 200);
            let (Some(bot), Some(run)) = (bot, run) else { return Err(refusal("Choose a bot and proactive run.")) };
            vec![bot.clone(), run.clone()]
        }
        _ => return Ok(None),
    }))
}

/// A clean id of at most `max` characters.
fn short_clean<'a>(value: A<'a>, max: usize) -> Option<&'a Value> {
    value.filter(|value| clean(Some(value)) && value.as_str().is_some_and(|id| len(id) <= max))
}

/// A connector's id for a background setting: a trimmed line of at most 200 characters with no control character.
fn connector_id(value: A) -> Option<String> {
    let id = text(value).map_or("", js::trim);
    (!id.is_empty() && len(id) <= 200 && !id.chars().any(|c| c <= '\u{1f}')).then(|| id.to_owned())
}

/// What a person asks of a bot's proactive traces: a few filters and a limit.
fn proactive_traces(args: &[Value]) -> Result<Vec<Value>> {
    let Some(bot) = short_clean(arg(args, 0), 200) else { return Err(refusal("Choose a bot.")) };
    let raw = arg(args, 1);
    if nullish(raw) {
        return Ok(vec![bot.clone(), Value::Object(Map::new())]);
    }
    if !plain(raw) {
        return Err(refusal("Give trace filters as an object."));
    }
    let no_control = |line: &str| !line.chars().any(|c| c <= '\u{1f}');
    let mut out = Map::new();
    for key in ["runId", "itemId", "cardId", "chatId", "query", "topic", "date", "outcome"] {
        let Some(value) = g(raw, key).filter(|value| !value.is_null()) else { continue };
        if !value.as_str().is_some_and(|line| len(line) <= 200 && no_control(line)) {
            return Err(refusal(&format!("Invalid trace filter: {key}.")));
        }
        out.insert(key.into(), value.clone());
    }
    for key in ["since", "until"] {
        let Some(value) = g(raw, key).filter(|value| !value.is_null()) else { continue };
        let fine = value.is_number() || value.as_str().is_some_and(|line| len(line) <= 64 && no_control(line));
        if !fine {
            return Err(refusal(&format!("Invalid trace time filter: {key}.")));
        }
        out.insert(key.into(), value.clone());
    }
    if let Some(limit) = g(raw, "limit").filter(|limit| !limit.is_null()) {
        if !crate::access::whole(Some(limit), 1.0, 50.0) {
            return Err(refusal("Choose a trace limit from 1 to 50."));
        }
        out.insert("limit".into(), limit.clone());
    }
    Ok(vec![bot.clone(), Value::Object(out)])
}

/// Arguments as a phone may send them: the call is refused when a phone may not make it or when its arguments
/// do not fit its shape, and the rest is cut to that shape, in the same order of fields.
///
/// The arguments are read as `JSON.parse` leaves them, so the keys that look like array positions come first.
pub fn remote_args(method: &str, args: &[Value], context: &Context) -> Result<Vec<Value>> {
    if !is_remote_method(method) {
        return Err(refusal("That can't be done from a phone."));
    }
    let mut args = args.to_vec();
    args.iter_mut().for_each(parsed_order);
    let args = args.as_slice();
    if AVATAR_METHODS.contains(&method) {
        return avatar_args(method, args);
    }
    if let Some(found) = external_agent_args(method, args)? {
        return Ok(found);
    }
    if RECIPE_DRAFT_METHODS.contains(&method) {
        return recipe_draft_args(method, args);
    }
    if PERSONALITY_METHODS.contains(&method) {
        return personality_args(method, args);
    }
    if HOOK_METHODS.contains(&method) || HOOK_MARKET_METHODS.contains(&method) {
        return hook_args(method, args);
    }
    // A chat's workspace files: a whole path that never climbs, a query.
    if let Some(found) = workspace_file_args(method, args)? {
        return Ok(found);
    }
    if let Some(found) = short_args(method, args)? {
        return Ok(found);
    }
    // The shapes of one family of calls each. A call that is none of them goes on as it came.
    macro_rules! first_of {
        ($($call:expr),+ $(,)?) => {
            $(if let Some(found) = $call? {
                return Ok(found);
            })+
        };
    }
    first_of!(
        usage_args(method, args),
        tool_policy_args(method, args),
        workflow_args(method, args),
        chat_args(method, args, context),
        node_args(method, args),
        file_args(method, args),
        plugin_args(method, args),
        market_args(method, args),
        market_v2_args(method, args),
        recipe_market_args(method, args),
        catalog_args(method, args),
        mcp_app_args(method, args),
        claude_artifact_args(method, args),
        image_args(method, args),
        upkeep_args(method, args),
        goal_args(method, args),
        continuity_memory_args(method, args),
        memory_import_args(method, args),
        people_args(method, args),
        simulator_args(method, args),
        provider_args(method, args),
        app_update_args(method, args),
        project_artifact_args(method, args),
        notebook_args(method, args),
        channel_work_args(method, args),
        guest_args(method, args),
        job_args(method, args),
        coordinator_args(method, args),
        decision_args(method, args),
        router_args(method, args),
        pipeline_args(method, args),
        space_args(method, args),
    );
    Ok(args.to_vec())
}
