//! Where a call goes in the unified view, and what a computer's new snapshot tells the person. It
//! follows `hostListRoute`, `routeUnifiedCall` and `diffRemoteNotifications` of
//! `desktop/desktop/unified-hosts.mjs`.
//!
//! The rule that matters: only an explicit entity id (or an explicit `hostId` field) picks a
//! computer. Words a person typed, a form's values and the notes of a project never do, and a
//! missing computer never falls back to another one.

use std::collections::HashMap;

use bk_base::js;
use bk_base::json::{self, Json, Map, Value};
use bk_base::{Error, Result};
use bk_methods::methods::{CHANNEL_WORK_METHODS, PERSONALITY_METHODS, SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS};
use bk_team::settings_sync::is_computer_use_settings_call;

use crate::ids::{LEARNING_POLICY_METHODS, LOCAL_HOST_ID, host_of_id, parse_scoped_id, scope_id, unscope_id};
use crate::js::has_text;
use crate::owner_calls::{owner_calls, owner_route};
use crate::rescope::{find_host_in_value, unscope_value_for_host};
use crate::scope::{scope_channel_bots, scope_request};
use crate::tables::{FIRST_ID_ONLY_ROUTED, HOST_SCOPED_CALLS, PEOPLE_GRAPH_CALLS, SETTINGS_ONLY};

/// One call to one computer.
#[derive(Clone, Debug, PartialEq)]
pub struct HostCall {
    /// The computer.
    pub host_id: String,
    /// The call's name.
    pub name: String,
    /// Its arguments, with that computer's own ids.
    pub args: Vec<Value>,
}

/// Where a call goes.
#[derive(Clone, Debug, PartialEq)]
pub enum Route {
    /// This computer.
    Local {
        /// The arguments, possibly changed.
        args: Vec<Value>,
    },
    /// Another computer.
    Remote {
        /// Which.
        host_id: String,
        /// The call's name.
        name: String,
        /// The arguments, with that computer's own ids.
        args: Vec<Value>,
    },
    /// Several computers, each with its own part (a batch such as `markChatsRead`).
    Fanout {
        /// One call for each computer, in the order the computers first appear.
        calls: Vec<HostCall>,
    },
    /// Nowhere, with what to tell the person.
    Unavailable {
        /// The computer in question.
        host_id: String,
        /// The sentence.
        error: String,
    },
}

impl Route {
    /// The route as the window reads it: `{ kind, ... }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        match self {
            Route::Local { args } => {
                out.insert("kind".into(), "local".into());
                out.insert("args".into(), Value::Array(args.clone()));
            }
            Route::Remote { host_id, name, args } => {
                out.insert("kind".into(), "remote".into());
                out.insert("hostId".into(), host_id.clone().into());
                out.insert("name".into(), name.clone().into());
                out.insert("args".into(), Value::Array(args.clone()));
            }
            Route::Fanout { calls } => {
                out.insert("kind".into(), "fanout".into());
                let calls = calls
                    .iter()
                    .map(|call| {
                        let mut one = Map::new();
                        one.insert("hostId".into(), call.host_id.clone().into());
                        one.insert("name".into(), call.name.clone().into());
                        one.insert("args".into(), Value::Array(call.args.clone()));
                        Value::Object(one)
                    })
                    .collect();
                out.insert("calls".into(), Value::Array(calls));
            }
            Route::Unavailable { host_id, error } => {
                out.insert("kind".into(), "unavailable".into());
                out.insert("hostId".into(), host_id.clone().into());
                out.insert("error".into(), error.clone().into());
            }
        }
        Value::Object(out)
    }
}

/// Where Settings applies and which computers are connected.
#[derive(Clone, Debug)]
pub struct RouteOptions<'a> {
    /// The computer Settings applies to.
    pub settings_host: &'a str,
    /// The computers that are connected; none given means all.
    pub available_host_ids: Option<&'a [String]>,
}

impl Default for RouteOptions<'_> {
    fn default() -> Self {
        Self { settings_host: LOCAL_HOST_ID, available_host_ids: None }
    }
}

/// A model-list call's computer and its arguments without the host option.
#[derive(Clone, Debug, PartialEq)]
pub struct HostListRoute {
    /// The computer named.
    pub host_id: String,
    /// The arguments for it.
    pub args: Vec<Value>,
}

/// Model lists asked for one computer by name: where the option sits in each call's arguments.
const HOST_LIST_CALLS: [(&str, usize); 4] = [("models", 0), ("providers", 1), ("providerUsage", 0), ("consumeProviderResetCredit", 0)];

fn arg(args: &[Value], at: usize) -> &Value {
    static NULL: Value = Value::Null;
    args.get(at).unwrap_or(&NULL)
}

fn plain_object(value: &Value) -> Option<&Map> {
    value.as_object()
}

/// `{ hostId, args }` when a model-list call names its computer, else nothing. The host option is
/// taken out of the arguments: a computer is never sent another computer's id.
pub fn host_list_route(name: &str, args: &[Value]) -> Option<HostListRoute> {
    // A composer can edit its computer's default without switching the Settings computer. The id slot
    // is null on the wire for defaults. Entity writes still route by their id.
    if name == "setModel" && !matches!(arg(args, 0).as_str(), Some("bot" | "chat" | "botBackup")) && has_text(arg(args, 1).at("hostId")) {
        let mut next = vec![args[0].clone(), Value::Null];
        next.extend(args.iter().skip(2).cloned());
        return Some(HostListRoute { host_id: arg(args, 1).text("hostId").unwrap_or_default().to_owned(), args: next });
    }
    let (_, at) = HOST_LIST_CALLS.iter().find(|(own, _)| *own == name)?;
    let at = *at;
    let option = plain_object(arg(args, at)).filter(|option| has_text(option.at("hostId")))?;
    let host_id = option.text("hostId").unwrap_or_default().to_owned();
    let mut rest = option.clone();
    rest.shift_remove("hostId");
    let mut next: Vec<Value> = args.to_vec();
    if matches!(name, "providerUsage" | "consumeProviderResetCredit" | "models") {
        if rest.is_empty() {
            // The slot becomes `undefined`: gone at the end, null before another argument.
            if at + 1 >= next.len() {
                next.truncate(at);
            } else {
                next[at] = Value::Null;
            }
        } else {
            next[at] = Value::Object(rest);
        }
    } else {
        next.truncate(at);
    }
    Some(HostListRoute { host_id, args: next })
}

fn agent_policy_route(name: &str, args: &[Value]) -> Option<HostListRoute> {
    if name == "learningPolicy" && has_text(arg(args, 0)) {
        return Some(HostListRoute { host_id: host_of_id(arg(args, 0).as_str().unwrap_or_default()), args: Vec::new() });
    }
    if name != "setLearningPolicy" || !json::truthy(arg(args, 0).at("agent")) {
        return None;
    }
    let first = arg(args, 0);
    let agent = first.at("agent");
    let bot_id = agent.text("botId").unwrap_or_default();
    let mut new_agent = agent.as_object().cloned().unwrap_or_default();
    if has_text(agent.at("botId")) {
        new_agent.insert("botId".into(), unscope_id(bot_id).into());
    }
    let mut new_first = first.as_object().cloned().unwrap_or_default();
    new_first.insert("agent".into(), Value::Object(new_agent));
    Some(HostListRoute { host_id: host_of_id(bot_id), args: vec![Value::Object(new_first)] })
}

fn is_settings_wallet_call(name: &str) -> bool {
    WALLET_PROFILE_METHODS.contains(&name) || SHOP_WALLET_METHODS.contains(&name) || LEARNING_POLICY_METHODS.contains(&name)
}

/// Whether a host-level settings call routes before its arguments are read.
fn is_settings_only(name: &str) -> bool {
    if SETTINGS_ONLY.contains(&name) {
        return true;
    }
    if !owner_calls().contains(&name) {
        return false;
    }
    let Some(route) = owner_route(name) else { return false };
    // Grants and audit can name scoped entities, unlike host-level vault forms.
    route.capability == "node-remote-v1" || (route.capability == "credentials-v1" && !HOST_SCOPED_CALLS.contains(&name))
}

fn is_remote_settings(settings_host: &str) -> bool {
    !settings_host.is_empty() && settings_host != LOCAL_HOST_ID
}

fn to(host_id: &str, name: &str, args: Vec<Value>) -> Route {
    if host_id == LOCAL_HOST_ID { Route::Local { args } } else { Route::Remote { host_id: host_id.to_owned(), name: name.to_owned(), args } }
}

fn to_settings(options: &RouteOptions, name: &str, args: &[Value]) -> Route {
    if is_remote_settings(options.settings_host) {
        Route::Remote { host_id: options.settings_host.to_owned(), name: name.to_owned(), args: args.to_vec() }
    } else {
        Route::Local { args: args.to_vec() }
    }
}

fn connected(options: &RouteOptions, host_id: &str) -> bool {
    options.available_host_ids.is_none_or(|ids| ids.iter().any(|id| id == host_id))
}

fn unavailable(host_id: &str, error: &str) -> Route {
    Route::Unavailable { host_id: host_id.to_owned(), error: error.to_owned() }
}

const SAME_COMPUTER: &str = "A channel can only be bound to a bot on the same computer.";

fn id_host(value: &Value) -> String {
    value.as_str().map_or_else(|| LOCAL_HOST_ID.to_owned(), host_of_id)
}

fn unscope_value(value: &Value) -> Value {
    value.as_str().map_or_else(|| value.clone(), |id| Value::String(unscope_id(id)))
}

fn rest_args(args: &[Value], from: usize) -> impl Iterator<Item = Value> + '_ {
    args.iter().skip(from).cloned()
}

/// Splits a list of ids by the computer that owns each; each computer's call has its own ids.
fn fan_out(name: &str, ids: &[Value]) -> Route {
    let mut groups: Vec<(String, Vec<Value>)> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for id in ids {
        let Some(text) = id.as_str().filter(|text| !text.is_empty()) else { continue };
        let host = host_of_id(text);
        let at = *seen.entry(host.clone()).or_insert_with(|| {
            groups.push((host, Vec::new()));
            groups.len() - 1
        });
        groups[at].1.push(Value::String(unscope_id(text)));
    }
    Route::Fanout { calls: groups.into_iter().map(|(host_id, ids)| HostCall { host_id, name: name.to_owned(), args: vec![Value::Array(ids)] }).collect() }
}

/// What `{ ...value }` and a rest pattern make of a value: an object's own fields; a list's or a
/// text's places as keys; nothing for the rest.
fn rest_of(value: &Value) -> Map {
    match value {
        Value::Object(object) => object.clone(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect(),
        Value::String(text) => text.chars().enumerate().map(|(index, c)| (index.to_string(), Value::String(c.to_string()))).collect(),
        _ => Map::new(),
    }
}

fn without(object: &Map, keys: &[&str]) -> Map {
    let mut out = object.clone();
    for key in keys {
        out.shift_remove(*key);
    }
    out
}

fn trimmed(text: &str) -> String {
    js::trim(text).to_owned()
}

/// A channel goes to the computer of the channel, or of its Lead when it is made. Its name and what
/// it is for are private text, also when they look like ids.
fn route_channel(name: &str, args: &[Value], options: &RouteOptions) -> Route {
    let edits = name == "updateTopicChannel";
    let bots = arg(args, usize::from(edits)).as_array();
    let target = if edits { arg(args, 0) } else { bots.and_then(|bots| bots.first()).unwrap_or(&Value::Null) };
    let host = id_host(target);
    if host != LOCAL_HOST_ID && !connected(options, &host) {
        return unavailable(&host, "That computer is not connected.");
    }
    let here = |id: &Value| has_text(id) && id_host(id) == host;
    let Some(bots) = bots.filter(|bots| has_text(target) && !bots.is_empty() && bots.iter().all(here)) else {
        return unavailable(&host, "Choose agents on the same computer as the channel.");
    };
    let bots = Value::Array(bots.iter().map(unscope_value).collect());
    let mut next = if edits { vec![unscope_value(target), bots] } else { vec![bots] };
    next.extend(rest_args(args, next.len()));
    if host == LOCAL_HOST_ID { Route::Local { args: next } } else { Route::Remote { host_id: host, name: name.to_owned(), args: next } }
}

/// Resolves how a call is routed when the unified view is on. A batch call is split by owner. An
/// error is a call that mixes computers where it must not (a channel and a bot of another one).
pub fn route_unified_call(name: &str, args: &[Value], options: &RouteOptions) -> Result<Route> {
    let settings_host = options.settings_host;
    let mut args: Vec<Value> = args.to_vec();

    // Only remoteWindow's guarded, bound route may carry personal titles.
    if name == "inboxTodos" {
        return Ok(unavailable(settings_host, "Reopen My to-dos on that computer."));
    }
    if name == "improvementRead" || name == "improvementMutate" {
        return Ok(unavailable(settings_host, "Open one computer to use Following up."));
    }
    if name == "createTopicChannel" || name == "updateTopicChannel" {
        return Ok(route_channel(name, &args, options));
    }
    // Wallet form values never select a computer. Model lists can explicitly name theirs.
    let library_only = PERSONALITY_METHODS.contains(&name) && args.first() == Some(&Value::Null);
    let avatar_setting = name == "setModel" && arg(&args, 0).as_str() == Some("avatar");
    let target = agent_policy_route(name, &args).or_else(|| host_list_route(name, &args)).or_else(|| {
        (library_only || avatar_setting || is_settings_wallet_call(name) || is_computer_use_settings_call(name, &args))
            .then(|| HostListRoute { host_id: settings_host.to_owned(), args: args.clone() })
    });
    if let Some(target) = target {
        if target.host_id == LOCAL_HOST_ID {
            return Ok(Route::Local { args: target.args });
        }
        if !connected(options, &target.host_id) {
            return Ok(unavailable(&target.host_id, "That computer is not connected."));
        }
        return Ok(Route::Remote { host_id: target.host_id, name: name.to_owned(), args: target.args });
    }

    // Only the panel or decision target determines the computer. Don't inspect or rewrite answers,
    // notes, SQL or form data. A missing computer must not fall back to the primary.
    // A channel's shared work goes by the channel, never by its words.
    if FIRST_ID_ONLY_ROUTED.contains(&name) || PERSONALITY_METHODS.contains(&name) || CHANNEL_WORK_METHODS.contains(&name) {
        let parsed = arg(&args, 0).as_str().and_then(parse_scoped_id);
        let Some(parsed) = parsed else { return Ok(Route::Local { args }) };
        if !connected(options, &parsed.host_id) {
            return Ok(unavailable(&parsed.host_id, "Computer is not connected."));
        }
        if name == "changeChatGoal" && json::truthy(arg(&args, 1).at("agent")) {
            let mut second = arg(&args, 1).as_object().cloned().unwrap_or_default();
            second.insert("agent".into(), unscope_value_for_host(arg(&args, 1).at("agent"), &parsed.host_id));
            args = vec![args[0].clone(), Value::Object(second)];
        }
        if name == "channelWork.update" {
            let mut next = vec![args[0].clone()];
            next.extend(rest_args(&args, 1).map(|mut part| {
                scope_channel_bots(&mut part, &|id: &str| match parse_scoped_id(id) {
                    Some(held) if held.host_id == parsed.host_id => held.raw_id,
                    _ => id.to_owned(),
                });
                part
            }));
            args = next;
        }
        if name == "channelWork.resolveConflict" {
            // The call takes the channel and the branch's chat.
            let chat = args.get(1).map_or(Value::Null, |chat| chat.as_str().map_or_else(|| chat.clone(), |id| unscope_id(id).into()));
            args = vec![args[0].clone(), chat];
        }
        // A notebook's task filter is a task of the same computer.
        if name == "projectNotebook"
            && has_text(arg(&args, 1).at("task"))
            && parse_scoped_id(arg(&args, 1).text("task").unwrap_or_default()).is_some_and(|task| task.host_id == parsed.host_id)
        {
            let mut second = arg(&args, 1).as_object().cloned().unwrap_or_default();
            second.insert("task".into(), unscope_id(arg(&args, 1).text("task").unwrap_or_default()).into());
            args = vec![args[0].clone(), Value::Object(second)];
        }
        let mut next = vec![Value::String(parsed.raw_id)];
        next.extend(rest_args(&args, 1));
        return Ok(Route::Remote { host_id: parsed.host_id, name: name.to_owned(), args: next });
    }

    // Multi-computer batch calls: partition the ids by owner.
    if matches!(name, "markChatsRead" | "reorderBots" | "link.chats.orderSections")
        && let Some(ids) = arg(&args, 0).as_array()
    {
        return Ok(fan_out(name, ids));
    }

    if name == "channelRemoteBots" {
        let first = arg(&args, 0);
        let mut target_host = if settings_host.is_empty() { LOCAL_HOST_ID.to_owned() } else { settings_host.to_owned() };
        if first.is_object() && has_text(first.at("hostId")) {
            target_host = first.text("hostId").unwrap_or_default().to_owned();
        } else if has_text(first) {
            target_host = parse_scoped_id(first.as_str().unwrap_or_default()).map_or_else(|| LOCAL_HOST_ID.to_owned(), |parsed| parsed.host_id);
        }
        return Ok(if target_host == LOCAL_HOST_ID {
            Route::Local { args: Vec::new() }
        } else {
            Route::Remote { host_id: target_host, name: name.to_owned(), args: Vec::new() }
        });
    }
    if name == "channelBind" && args.len() >= 2 {
        let connection_host = id_host(arg(&args, 0));
        let raw_options = arg(&args, 2);
        let remote_bot_host = match raw_options {
            Value::String(text) => trimmed(text),
            Value::Object(object) if has_text(object.at("botHostId")) => trimmed(object.text("botHostId").unwrap_or_default()),
            _ => String::new(),
        };
        if !remote_bot_host.is_empty() {
            let raw_bot_id = if has_text(arg(&args, 1)) { unscope_id(arg(&args, 1).as_str().unwrap_or_default()) } else { String::new() };
            let first = unscope_value(arg(&args, 0));
            let next = if remote_bot_host == connection_host {
                vec![first, raw_bot_id.into()]
            } else {
                let extra = match raw_options {
                    Value::String(_) => {
                        let mut object = Map::new();
                        object.insert("botHostId".into(), remote_bot_host.clone().into());
                        Value::Object(object)
                    }
                    other => {
                        let mut object = other.as_object().cloned().unwrap_or_default();
                        object.insert("botHostId".into(), remote_bot_host.clone().into());
                        Value::Object(object)
                    }
                };
                vec![first, raw_bot_id.into(), extra]
            };
            return Ok(to(&connection_host, name, next));
        }
        if has_text(arg(&args, 1)) && id_host(arg(&args, 1)) != connection_host {
            return Err(Error::new(SAME_COMPUTER));
        }
    }
    if name == "channelUpdate" && arg(&args, 1).is_object() {
        let connection_host = id_host(arg(&args, 0));
        let patch = arg(&args, 1).as_object().cloned().unwrap_or_default();
        if has_text(patch.at("botHostId")) {
            let remote_bot_host = trimmed(patch.text("botHostId").unwrap_or_default());
            let mut next_patch = patch.clone();
            if has_text(patch.at("botId")) {
                next_patch.insert("botId".into(), unscope_id(patch.text("botId").unwrap_or_default()).into());
            }
            if remote_bot_host == connection_host {
                next_patch = without(&next_patch, &["botHostId", "botName", "botHostName"]);
            }
            let mut next = vec![unscope_value(arg(&args, 0)), Value::Object(next_patch)];
            next.extend(rest_args(&args, 2));
            return Ok(to(&connection_host, name, next));
        }
        if has_text(patch.at("botId")) && id_host(patch.at("botId")) != connection_host {
            return Err(Error::new(SAME_COMPUTER));
        }
    }
    if name == "channelAdd" && arg(&args, 0).is_object() {
        let input = arg(&args, 0).as_object().cloned().unwrap_or_default();
        let kind = if input.at("kind").is_null() { String::new() } else { js::string(input.at("kind")) };
        let is_remote_imessage = kind.to_lowercase() == "imessage" && has_text(input.at("botHostId"));
        if is_remote_imessage {
            let target_host = if has_text(input.at("hostId")) {
                input.text("hostId").unwrap_or_default().to_owned()
            } else if settings_host.is_empty() {
                LOCAL_HOST_ID.to_owned()
            } else {
                settings_host.to_owned()
            };
            let mut next_input = without(&input, &["hostId"]);
            if has_text(next_input.at("botId")) {
                next_input.insert("botId".into(), unscope_id(next_input.text("botId").unwrap_or_default()).into());
            }
            if trimmed(&js::string(next_input.at("botHostId"))) == target_host {
                next_input = without(&next_input, &["botHostId", "botName", "botHostName"]);
            }
            let mut next = vec![Value::Object(next_input)];
            next.extend(rest_args(&args, 1));
            return Ok(to(&target_host, name, next));
        }
        let target_host = if has_text(input.at("hostId")) {
            input.text("hostId").unwrap_or_default().to_owned()
        } else if has_text(input.at("botId")) {
            host_of_id(input.text("botId").unwrap_or_default())
        } else if settings_host.is_empty() {
            LOCAL_HOST_ID.to_owned()
        } else {
            settings_host.to_owned()
        };
        if has_text(input.at("hostId")) && has_text(input.at("botId")) && id_host(input.at("botId")) != target_host {
            return Err(Error::new(SAME_COMPUTER));
        }
        let mut next = vec![Value::Object(without(&input, &["hostId"]))];
        next.extend(rest_args(&args, 1));
        if target_host == LOCAL_HOST_ID {
            return Ok(Route::Local { args: next });
        }
        let Value::Array(unscoped) = unscope_value_for_host(&Value::Array(next), &target_host) else { unreachable!("a list stays a list") };
        return Ok(Route::Remote { host_id: target_host, name: name.to_owned(), args: unscoped });
    }
    if name == "channelsList" || (name == "channelPairList" && !has_text(arg(&args, 0))) || (name == "channelLogs" && !has_text(arg(&args, 0))) {
        // Reads without a connection id go to the Settings computer (never broadcast secrets).
        return Ok(to_settings(options, name, &args));
    }

    // Device simulator calls: `args[0].hostId` is the simulator target ON the chat's computer
    // ("local", "all", or a paired node host id), NOT the Botkins computer receiving this call. Route by
    // `args[0].chatId` when present (else the Settings computer) and leave `args[0].hostId` alone.
    if name.starts_with("simulators.") {
        let first = plain_object(arg(&args, 0));
        let chat_id = first.and_then(|first| first.text("chatId")).filter(|chat_id| !chat_id.is_empty());
        let target_host = match chat_id {
            Some(chat_id) => host_of_id(chat_id),
            None if !settings_host.is_empty() => settings_host.to_owned(),
            None => LOCAL_HOST_ID.to_owned(),
        };
        let next = if name == "simulators.open" && first.is_some() {
            let first = first.cloned().unwrap_or_default();
            let mut object = first.clone();
            if let Some(chat_id) = chat_id {
                let next_chat_id = if target_host == LOCAL_HOST_ID { chat_id.to_owned() } else { unscope_id(chat_id) };
                object.insert("chatId".into(), next_chat_id.into());
            }
            let mut next = vec![Value::Object(object)];
            next.extend(rest_args(&args, 1));
            next
        } else if name == "simulators.hosts" || name == "simulators.install" {
            Vec::new()
        } else if let (Some(first), Some(_)) = (first, chat_id) {
            let mut next = vec![Value::Object(without(first, &["chatId"]))];
            next.extend(rest_args(&args, 1));
            next
        } else {
            args.clone()
        };
        return Ok(to(&target_host, name, next));
    }

    // The owner's relationships graph routes strictly by the Settings computer BEFORE any argument is
    // read, so free-text facts or scoped-looking words can never redirect or change the call.
    if PEOPLE_GRAPH_CALLS.contains(&name) {
        return Ok(to_settings(options, name, &args));
    }

    // An explicit `hostId` on a creation payload (`addBot({ ..., hostId })`, `createProject(...)`).
    if let Some(first) = plain_object(arg(&args, 0)).filter(|first| has_text(first.at("hostId"))) {
        let target_host = first.text("hostId").unwrap_or_default().to_owned();
        let mut next = vec![Value::Object(without(first, &["hostId"]))];
        next.extend(rest_args(&args, 1));
        if target_host == LOCAL_HOST_ID {
            return Ok(Route::Local { args: next });
        }
        let Value::Array(unscoped) = unscope_value_for_host(&Value::Array(next), &target_host) else { unreachable!("a list stays a list") };
        return Ok(Route::Remote { host_id: target_host, name: name.to_owned(), args: unscoped });
    }

    // `testProjectRouting(projectId, message, model?)` routes by the project only, never by the message.
    if name == "testProjectRouting" {
        let project_id = arg(&args, 0);
        let target_host = if has_text(project_id) { id_host(project_id) } else { LOCAL_HOST_ID.to_owned() };
        if target_host == LOCAL_HOST_ID {
            return Ok(Route::Local { args });
        }
        let mut next = vec![unscope_value(project_id), arg(&args, 1).clone()];
        if args.len() > 2 {
            next.push(args[2].clone());
        }
        return Ok(Route::Remote { host_id: target_host, name: name.to_owned(), args: next });
    }

    // `setModel(scope, id, ...)`: a bot's, a bot's backup or a chat's model routes by its `id`;
    // defaults for a computer go to the Settings computer.
    if name == "setModel" {
        let id = arg(&args, 1);
        if matches!(arg(&args, 0).as_str(), Some("bot" | "botBackup" | "chat")) && has_text(id) {
            let target_host = id_host(id);
            if target_host == LOCAL_HOST_ID {
                return Ok(Route::Local { args });
            }
            let Value::Array(unscoped) = unscope_value_for_host(&Value::Array(args.clone()), &target_host) else { unreachable!("a list stays a list") };
            return Ok(Route::Remote { host_id: target_host, name: name.to_owned(), args: unscoped });
        }
        return Ok(to_settings(options, name, &args));
    }

    // Only explicit entity fields can override the selection, never arbitrary form text.
    if matches!(name, "consumeProviderResetCredit" | "previewLiveVoice" | "speak") || is_settings_only(name) {
        let mut host_id = settings_host.to_owned();
        if name == "speak" {
            // Chat speech follows the bot, Settings samples pin a computer, and plain text stays local.
            let held = rest_of(arg(&args, 1));
            let sample_host = held.get("hostId").cloned();
            let mut options_map = without(&held, &["hostId"]);
            host_id = if json::truthy(options_map.at("botId")) {
                id_host(options_map.at("botId"))
            } else {
                match &sample_host {
                    Some(host) if !host.is_null() => host.as_str().unwrap_or_default().to_owned(),
                    _ => LOCAL_HOST_ID.to_owned(),
                }
            };
            if json::truthy(options_map.at("botId")) {
                let bot = unscope_value(options_map.at("botId"));
                options_map.insert("botId".into(), bot);
            }
            if json::truthy(arg(&args, 1)) {
                args = vec![arg(&args, 0).clone(), Value::Object(options_map)];
            }
        } else if name == "previewLiveVoice" && json::truthy(arg(&args, 0).at("botId")) {
            host_id = id_host(arg(&args, 0).at("botId"));
            let mut first = arg(&args, 0).as_object().cloned().unwrap_or_default();
            let bot = unscope_value(first.at("botId"));
            first.insert("botId".into(), bot);
            args = vec![Value::Object(first)];
        } else if name == "market.recipeDraftInstall" && arg(&args, 1).at("botIds").is_array() {
            let ids = arg(&args, 1).list("botIds").to_vec();
            if ids.iter().any(|id| id_host(id) != host_id) {
                return Ok(unavailable(&host_id, "Choose bots on this computer."));
            }
            let mut second = arg(&args, 1).as_object().cloned().unwrap_or_default();
            second.insert("botIds".into(), Value::Array(ids.iter().map(unscope_value).collect()));
            args = vec![arg(&args, 0).clone(), Value::Object(second)];
        } else if name == "nodeShareProject"
            && let Some(project) = arg(&args, 0).as_str().and_then(parse_scoped_id)
        {
            if project.host_id != host_id {
                return Ok(unavailable(&host_id, "The project is on another computer."));
            }
            args = vec![Value::String(project.raw_id), arg(&args, 1).clone()];
        }
        if has_text(&Value::String(host_id.clone())) && host_id != LOCAL_HOST_ID {
            if !connected(options, &host_id) {
                return Ok(unavailable(&host_id, "That computer is not connected."));
            }
            return Ok(Route::Remote { host_id, name: name.to_owned(), args });
        }
        return Ok(Route::Local { args });
    }
    if matches!(name, "routerStatus" | "setRouter" | "decisionModels" | "providerConfigure") {
        return Ok(to_settings(options, name, &args));
    }

    // Look through the arguments for any scoped entity id.
    for value in &args {
        if let Some(found) = find_host_in_value(value) {
            let Value::Array(unscoped) = unscope_value_for_host(&Value::Array(args.clone()), &found) else { unreachable!("a list stays a list") };
            return Ok(Route::Remote { host_id: found, name: name.to_owned(), args: unscoped });
        }
    }

    // Host-level calls without an entity id follow the Settings computer (this one, by default).
    if HOST_SCOPED_CALLS.contains(&name) && is_remote_settings(settings_host) {
        return Ok(Route::Remote { host_id: settings_host.to_owned(), name: name.to_owned(), args });
    }
    Ok(Route::Local { args })
}

/// The last one with this id, as a `Map` made of the list has it.
fn find<'a>(list: &'a [Value], id: &Value) -> Option<&'a Value> {
    let id = id.as_str()?;
    list.iter().rev().find(|item| item.text("id") == Some(id))
}

/// What a batch of another computer's news replaced. Nothing for what the batch leaves as it was.
#[derive(Clone, Copy, Default)]
pub struct Replaced<'a> {
    pub live: Option<&'a Value>,
    pub runs: Option<&'a Value>,
}

/// What the person is told when another computer has news: an approval, a question, a secure
/// input, or a turn that finished or failed.
pub fn diff_remote_notifications(prev: &Value, next: &Value, host_id: &str, host_name: &str) -> Vec<Value> {
    // Only after an initial snapshot from this computer: connecting must not flood the person with old history.
    let Some(next) = next.as_object().filter(|_| json::truthy(prev)) else { return Vec::new() };
    remote_notifications(Replaced { live: Some(prev.at("live")), runs: Some(prev.at("runs")) }, next, host_id, host_name)
}

/// [`diff_remote_notifications`] for one batch, by what it replaced. Nothing is copied unless there is something to tell.
pub fn remote_notifications(prev: Replaced<'_>, next: &Map, host_id: &str, host_name: &str) -> Vec<Value> {
    let mut events = Vec::new();
    let s_fn = |id: &str| scope_id(host_id, id);
    let s = |value: &Value| crate::js::scoped(value, &s_fn);
    let (bots, chats) = (next.list("bots"), next.list("chats"));

    let remote_notifications = next.at("settings").at("notifications");
    let name = if host_name.is_empty() { "Botkins" } else { host_name };
    let requests = if prev.live.is_some() { next.at("live").list("requests") } else { &[] };
    let prev_requests: Vec<&Value> = prev.live.map(|live| live.list("requests").iter().map(|request| request.at("id")).collect()).unwrap_or_default();
    let with_scoped = |item: &Value, keys: &[&str]| -> Value {
        let mut out = item.as_object().cloned().unwrap_or_default();
        for key in keys {
            if let Some(held) = out.get(*key).cloned() {
                out.insert((*key).into(), s(&held));
            }
        }
        Value::Object(out)
    };
    let fallback_bot = |bot_id: &Value| -> Value {
        let mut out = Map::new();
        if !bot_id.is_null() {
            out.insert("id".into(), s(bot_id));
        }
        out.insert("name".into(), name.into());
        Value::Object(out)
    };
    let header = |kind: &str| -> Map {
        let mut event = Map::new();
        event.insert("type".into(), kind.into());
        event.insert("hostId".into(), host_id.into());
        event.insert("hostName".into(), host_name.into());
        if !remote_notifications.is_null() {
            event.insert("remoteNotifications".into(), remote_notifications.clone());
        }
        event
    };

    for request in requests {
        let id = request.at("id");
        if !json::truthy(id) || prev_requests.contains(&id) {
            continue;
        }
        let bot = find(bots, request.at("botId"));
        let chat = find(chats, request.at("chatId"));
        let mut event = header("request");
        event.insert("bot".into(), bot.map_or_else(|| fallback_bot(request.at("botId")), |bot| with_scoped(bot, &["id"])));
        if let Some(chat) = chat {
            event.insert("chat".into(), with_scoped(chat, &["id", "botId"]));
        }
        let mut card = request.as_object().cloned().unwrap_or_default();
        scope_request(&mut card, &s_fn);
        event.insert("request".into(), Value::Object(card));
        events.push(Value::Object(event));
    }

    let Some(prev_runs) = prev.runs else { return events };
    let prev_runs = prev_runs.as_array().map(Vec::as_slice).unwrap_or_default();
    let prev_runs: HashMap<&str, &Value> = prev_runs.iter().filter_map(|run| run.text("id").map(|id| (id, run))).collect();
    for run in next.list("runs") {
        let Some(id) = run.text("id").filter(|id| !id.is_empty()) else { continue };
        if matches!(run.text("status"), Some("Working" | "Stopped")) {
            continue;
        }
        // Emit when a run that was Working finishes, or a brand-new finished run arrives.
        if prev_runs.get(id).is_some_and(|before| before.text("status") != Some("Working")) {
            continue;
        }
        let chat = find(chats, run.at("chatId"));
        let bot_key = if run.at("botId").is_null() { chat.map_or(&Value::Null, |chat| chat.at("botId")) } else { run.at("botId") };
        let bot = find(bots, bot_key);
        let synthetic = match chat {
            Some(chat) => {
                let mut out = with_scoped(chat, &["id", "botId"]);
                let messages = if json::truthy(chat.at("last")) {
                    let mut message = Map::new();
                    for key in ["role", "text"] {
                        if chat.at("last").has(key) {
                            message.insert(key.into(), chat.at("last").at(key).clone());
                        }
                    }
                    message.insert("runId".into(), run.at("id").clone());
                    Value::Array(vec![Value::Object(message)])
                } else {
                    Value::Array(Vec::new())
                };
                if let Value::Object(object) = &mut out {
                    object.insert("messages".into(), messages);
                }
                out
            }
            None => {
                let mut out = Map::new();
                if !run.at("chatId").is_null() {
                    out.insert("id".into(), s(run.at("chatId")));
                }
                if !run.at("botId").is_null() {
                    out.insert("botId".into(), s(run.at("botId")));
                }
                if run.has("title") {
                    out.insert("title".into(), run.at("title").clone());
                }
                out.insert("messages".into(), Value::Array(Vec::new()));
                Value::Object(out)
            }
        };
        let mut event = header("turn");
        // Host preference lists use the original id, not the window's scoped route.
        if !bot_key.is_null() {
            event.insert("remoteBotId".into(), bot_key.clone());
        }
        event.insert("bot".into(), bot.map_or_else(|| fallback_bot(run.at("botId")), |bot| with_scoped(bot, &["id"])));
        event.insert("chat".into(), synthetic);
        let mut shown = with_scoped(run, &["id", "chatId", "botId"]);
        if json::truthy(run.at("delivery").at("chatId"))
            && let Value::Object(object) = &mut shown
        {
            let mut delivery = run.at("delivery").as_object().cloned().unwrap_or_default();
            let chat_id = s(run.at("delivery").at("chatId"));
            delivery.insert("chatId".into(), chat_id);
            object.insert("delivery".into(), Value::Object(delivery));
        }
        event.insert("run".into(), shown);
        events.push(Value::Object(event));
    }
    events
}
