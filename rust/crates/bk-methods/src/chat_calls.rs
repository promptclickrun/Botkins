//! The calls of a chat and its tasks and bots: a message and what it carries, a task's update and its
//! attachments, a bot's voice and bubble colour, and the cards, widgets and A2UI actions of a chat. They
//! follow the matching branches of `remoteArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_a2ui::envelope::{validate_a2ui_action_payload, validate_a2ui_function_rpc_payload, validate_a2ui_patch_data_payload};
use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, boolean, finite, g, is_safe_integer, len, number, obj, plain, refusal, s, text};
use crate::agent::device_send_options;
use crate::bundle::template_bundle;
use crate::checks::{clean, re};
use crate::context::Context;
use crate::names::safe_name;
use crate::shapes::{clean_mentions, widget_options};
use crate::voice::bot_voice_field;

/// How many files one message or task carries.
const MAX_ATTACHMENTS: usize = 10;

static RECIPE_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{32}$"));
static BUBBLE_COLOR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^#[0-9a-f]{6}$"));
/// What a time zone name may not hold: control, invisible and direction characters.
fn zone_char_refused(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// The last step of a path, as `path.basename` gives it.
fn basename(path: &str) -> String {
    std::path::Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The name of a file the phone attached: its own, made safe, or the file's real name.
fn attachment_name(item: A, path: &str, named: impl Fn(&str) -> bool) -> String {
    match text(g(item, "name")).filter(|name| named(name)) {
        Some(name) => safe_name(name),
        None => basename(path),
    }
}

/// A zone given as an offset from UTC, which V8's `Intl` takes as it takes a name: a sign (or the Unicode minus), two hours, and minutes with or without a colon.
fn offset_zone(name: &str) -> bool {
    static OFFSET: LazyLock<Regex> = LazyLock::new(|| re(r"^[+\-\u{2212}](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?$"));
    OFFSET.is_match(name)
}

/// Names the zone database of a computer may have that V8's `Intl` does not take (files of the database's own tooling, not places). The folders "posix/" and "right/" are the same.
const NOT_ZONES: [&str; 4] = ["Factory", "posixrules", "localtime", "Etc/Unknown"];

/// Names `Intl` still takes that a current zone database has dropped: the old System V names.
const OLD_NAMES: [&str; 13] = [
    "SystemV/AST4",
    "SystemV/AST4ADT",
    "SystemV/CST6",
    "SystemV/CST6CDT",
    "SystemV/EST5",
    "SystemV/EST5EDT",
    "SystemV/HST10",
    "SystemV/MST7",
    "SystemV/MST7MDT",
    "SystemV/PST8",
    "SystemV/PST8PDT",
    "SystemV/YST9",
    "SystemV/YST9YDT",
];

/// Whether `Intl.DateTimeFormat` takes the name as a time zone. The database here is the computer's own, so the few places it and
/// V8's differ are written out above; anything else is the zone database's word.
fn is_zone(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let tooling = NOT_ZONES.iter().any(|not| not.eq_ignore_ascii_case(name)) || lower.starts_with("posix/") || lower.starts_with("right/");
    let database = !tooling && bk_base::time::zone(name).is_some();
    let known = OLD_NAMES.iter().any(|old| old.eq_ignore_ascii_case(name));
    database || known || offset_zone(name)
}

/// The time zone a message names: a trimmed name or offset that `Intl` takes, or nothing. A bad one is dropped quietly.
fn message_zone(value: A) -> Option<Value> {
    let name = js::trim(text(value)?);
    let fine = !name.is_empty() && len(name) <= 64 && !name.chars().any(zone_char_refused) && is_zone(name);
    fine.then(|| s(name))
}

/// The place a message was sent from: a label, or a few named parts and a point on the Earth.
fn message_location(value: A) -> Option<Value> {
    if let Some(label) = text(value) {
        let label = js::head(js::trim(label), 240);
        return (!label.is_empty()).then(|| obj([("label", s(label))]));
    }
    if !plain(value) {
        return None;
    }
    let mut place = Map::new();
    for key in ["label", "name", "city", "region", "country", "address", "street", "postalCode"] {
        if let Some(part) = text(g(value, key)).map(js::trim).filter(|part| !part.is_empty()) {
            place.insert(key.into(), s(js::head(part, 240)));
        }
    }
    let first_finite = |keys: &[&str]| keys.iter().find_map(|key| finite(g(value, key)));
    let (lat, lon) = (first_finite(&["latitude", "lat"]), first_finite(&["longitude", "lon", "lng"]));
    if let (Some(lat), Some(lon)) = (lat, lon)
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lon)
    {
        place.insert("latitude".into(), crate::access::num(lat));
        place.insert("longitude".into(), crate::access::num(lon));
    }
    (!place.is_empty()).then(|| Value::Object(place))
}

/// A message: its options are what a device may send (see [`device_send_options`]), its attachments only files
/// this device uploaded itself, its mentions cleaned to the shapes the composer sends.
fn send_args(args: &[Value], context: &Context) -> Result<Vec<Value>> {
    let options = &args[2];
    let from_agent = g(g(Some(options), "from"), "kind").and_then(Value::as_str) == Some("agent");
    let state = if from_agent { context.state() } else { None };
    let rest = device_send_options(options, state.as_ref(), context)?;
    let attachments = rest.get("attachments");
    let mut own: Vec<(String, Value)> = Vec::new();
    for item in attachments.and_then(Value::as_array).into_iter().flatten() {
        let path = context.uploads.and_then(|uploads| uploads.own_file(context.device_id, g(Some(item), "path")));
        let Some(path) = path.filter(|path| !path.is_empty()) else { continue };
        if own.len() < MAX_ATTACHMENTS && !own.iter().any(|(kept, _)| *kept == path) {
            let name = attachment_name(Some(item), &path, |_| true);
            own.push((path.clone(), obj([("name", s(&name)), ("path", s(&path)), ("kind", s("file"))])));
        }
    }
    let said = clean_mentions(rest.get("mentions"));
    let zone = rest.get("tz").and_then(|tz| message_zone(Some(tz)));
    let location = rest.get("location").and_then(|location| message_location(Some(location)));
    let mut out: Map = rest
        .iter()
        .filter(|(key, _)| !matches!(key.as_str(), "attachments" | "mentions" | "tz" | "location"))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if let Some(zone) = zone {
        out.insert("tz".into(), zone);
    }
    if let Some(location) = location {
        out.insert("location".into(), location);
    }
    if !own.is_empty() {
        out.insert("attachments".into(), Value::Array(own.into_iter().map(|(_, file)| file).collect()));
    }
    if !said.is_empty() {
        out.insert("mentions".into(), Value::Array(said));
    }
    Ok(vec![args[0].clone(), args[1].clone(), Value::Object(out)])
}

/// A task's update: its id, the words, and whether they correct or add to the task.
fn interject_task(args: &[Value]) -> Result<Vec<Value>> {
    let id = text(arg(args, 0)).map_or("", js::trim);
    if id.is_empty() || len(id) > 120 {
        return Err(refusal("Name a task."));
    }
    let Some(update) = text(arg(args, 1)) else { return Err(refusal("Write an update first.")) };
    let update = js::trim(update);
    if update.is_empty() {
        return Err(refusal("Write an update first."));
    }
    if len(update) > 4000 {
        return Err(refusal("Use up to 4,000 characters for a task update."));
    }
    let opts = arg(args, 2).filter(|opts| plain(Some(opts)));
    let kind = g(opts, "kind");
    if kind.is_some_and(|kind| !matches!(kind.as_str(), Some("update" | "correction"))) {
        return Err(refusal("Use \"update\" or \"correction\" for kind."));
    }
    Ok(vec![s(id), s(update), kind.map_or_else(|| Value::Object(Map::new()), |kind| obj([("kind", kind.clone())]))])
}

/// A task as the phone saves it: a shipping choice and the files it carries, which are those it already had and those this device uploaded.
fn save_task(args: &[Value], context: &Context) -> Result<Vec<Value>> {
    let data = &args[0];
    let given = Some(data);
    if let Some(bypass) = g(given, "shipBypassRules")
        && !bypass.is_null()
        && !bypass.is_boolean()
    {
        return Err(refusal("Use true, false, or null for shipBypassRules."));
    }
    let Some(files) = g(given, "attachments") else { return Ok(vec![data.clone()]) };
    let Some(files) = files.as_array() else { return Err(refusal("Attachments must be a list.")) };
    let state = context.state();
    let existing = g(given, "id").filter(|id| crate::access::is_true(Some(id))).and_then(|id| {
        let tasks = g(state.as_ref(), "tasks").and_then(Value::as_array)?;
        tasks.iter().find(|task| g(Some(task), "id") == Some(id))
    });
    let mut known: Vec<(&Value, &Value)> = Vec::new();
    for attachment in g(existing, "attachments").and_then(Value::as_array).into_iter().flatten() {
        let Some(path) = g(Some(attachment), "path") else { continue };
        known.retain(|(key, _)| *key != path);
        known.push((path, attachment));
    }
    let mut kept: Vec<Value> = Vec::new();
    let has_path = |kept: &[Value], path: &Value| kept.iter().any(|file| g(Some(file), "path") == Some(path));
    for item in files {
        if kept.len() >= MAX_ATTACHMENTS {
            break;
        }
        let raw = if item.is_string() { Some(item) } else { g(Some(item), "path") };
        let Some(raw) = raw.filter(|raw| raw.as_str().is_some_and(|raw| !raw.is_empty())) else { continue };
        // Files already on this task or epic stay; new ones are accepted only when this device uploaded them.
        if let Some((_, previous)) = known.iter().find(|(path, _)| *path == raw) {
            if let Some(path) = g(Some(previous), "path")
                && !has_path(&kept, path)
            {
                kept.push((*previous).clone());
            }
            continue;
        }
        let own = context.uploads.and_then(|uploads| uploads.own_file(context.device_id, Some(raw)));
        if let Some(own) = own.filter(|own| !own.is_empty())
            && !has_path(&kept, &s(&own))
        {
            let name = attachment_name(Some(item), &own, |name| !js::trim(name).is_empty());
            kept.push(obj([("name", s(&name)), ("path", s(&own)), ("kind", s("file"))]));
        }
    }
    let mut out = data.as_object().cloned().unwrap_or_default();
    out.insert("attachments".into(), Value::Array(kept));
    Ok(vec![Value::Object(out)])
}

/// A bubble colour: nothing clears it, `#rrggbb` in any case is kept in lower case.
fn bubble_color(color: &Value) -> Result<Value> {
    let sentence = "Choose a bubble color as #rrggbb, or leave it empty for default.";
    match color {
        Value::Null => Ok(Value::Null),
        Value::String(color) if color.is_empty() => Ok(Value::Null),
        Value::String(color) => {
            let color = js::trim(color);
            if color.is_empty() {
                Ok(Value::Null)
            } else if BUBBLE_COLOR.is_match(color) {
                Ok(s(&color.to_lowercase()))
            } else {
                Err(refusal(sentence))
            }
        }
        _ => Err(refusal(sentence)),
    }
}

/// A bot made or changed on a device: a template bundle only on creation, its own voice and bubble colour only in their
/// shapes. Nothing means the arguments go on as they came.
fn bot_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let mut args = args.to_vec();
    let mut changed = false;
    if method == "addBot"
        && let Some(bundle) = g(args.first(), "bundle")
    {
        let mut data = args[0].as_object().cloned().unwrap_or_default();
        match template_bundle(Some(bundle), false)? {
            Some(bundle) => {
                data.insert("bundle".into(), bundle);
            }
            None => {
                data.shift_remove("bundle");
            }
        }
        args = vec![Value::Object(data)];
        changed = true;
    }
    if method == "updateBot" && g(args.get(1), "bundle").is_some() {
        return Err(refusal("A template bundle is installed when a bot is created."));
    }
    // A bot's own voice ("bot-voice-v1") and bubble colour: only the shapes the computer keeps; null or "" clears them.
    let at = if method == "addBot" { 0 } else { 1 };
    let data = args.get(at).filter(|data| plain(Some(data)));
    if let Some(data) = data.filter(|data| g(Some(data), "voice").is_some() || g(Some(data), "bubbleColor").is_some()) {
        let mut patched = data.as_object().cloned().unwrap_or_default();
        if let Some(voice) = g(Some(data), "voice") {
            patched.insert("voice".into(), bot_voice_field(Some(voice))?);
        }
        if let Some(color) = g(Some(data), "bubbleColor") {
            patched.insert("bubbleColor".into(), bubble_color(color)?);
        }
        args[at] = Value::Object(patched);
        changed = true;
    }
    Ok(changed.then_some(args))
}

/// The cards, widgets and A2UI actions of a chat.
fn card_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    Ok(Some(match method {
        "chat.cardAction" => {
            let (target, action, payload) = (arg(args, 1), arg(args, 2), arg(args, 3));
            if text(action) == Some("a2ui") {
                if args.len() != 4 || !clean(first) || !plain(payload) {
                    return Err(refusal("Choose a chat and valid A2UI action payload."));
                }
                let mut payload = payload.and_then(Value::as_object).cloned().unwrap_or_default();
                let named = text(target).map(js::trim).filter(|name| !name.is_empty());
                if let Some(name) = named.filter(|_| !crate::access::is_true(payload.get("surfaceId"))) {
                    payload.insert("surfaceId".into(), s(name));
                }
                let checked = validate_a2ui_action_payload(&Value::Object(payload))?;
                return Ok(Some(vec![args[0].clone(), g(Some(&checked), "surfaceId").cloned().unwrap_or(Value::Null), s("a2ui"), checked]));
            }
            let target_fine = (is_safe_integer(target) && number(target).is_some_and(|target| target >= 0.0))
                || (clean(target) && text(target).is_some_and(|target| len(target) <= 128));
            if args.len() != 3 || !clean(first) || !target_fine || !matches!(text(action), Some("dispatch" | "dismiss")) {
                return Err(refusal("Choose a chat, action card, and valid action (dispatch or dismiss)."));
            }
            let target = match text(target) {
                Some(target) => s(js::trim(target)),
                None => args[1].clone(),
            };
            vec![args[0].clone(), target, args[2].clone()]
        }
        "chat.saveWidget" => {
            if args.len() != 3 || !clean(first) || !clean(arg(args, 1)) || text(arg(args, 1)).is_none_or(|widget| len(widget) > 128) {
                return Err(refusal("Choose a widget in this chat."));
            }
            vec![args[0].clone(), args[1].clone(), widget_options(arg(args, 2))?]
        }
        "chat.confirmRecipeWorkflow" => {
            let fine =
                args.len() == 3 && clean(first) && text(arg(args, 1)).is_some_and(|token| RECIPE_TOKEN.is_match(token)) && boolean(arg(args, 2)).is_some();
            if !fine {
                return Err(refusal("Confirm the workflow request in the app."));
            }
            args.to_vec()
        }
        "chat.a2uiAction" | "chat.a2uiFunction" | "chat.a2uiPatchData" => {
            let payload = arg(args, 1);
            if args.len() != 2 || !clean(first) || !plain(payload) {
                return Err(refusal(match method {
                    "chat.a2uiAction" => "Choose a chat and valid A2UI action payload.",
                    "chat.a2uiFunction" => "Choose a chat and valid A2UI function payload.",
                    _ => "Choose a chat and valid A2UI data patch payload.",
                }));
            }
            let payload = payload.unwrap_or(&Value::Null);
            let checked = match method {
                "chat.a2uiAction" => validate_a2ui_action_payload(payload)?,
                "chat.a2uiFunction" => validate_a2ui_function_rpc_payload(payload)?,
                _ => validate_a2ui_patch_data_payload(payload)?,
            };
            vec![args[0].clone(), checked]
        }
        _ => return Ok(None),
    }))
}

/// The chat, task and bot calls, cut to their shapes. Nothing means the call is not one of these, or is one that goes on as it is.
pub fn chat_args(method: &str, args: &[Value], context: &Context) -> Result<Option<Vec<Value>>> {
    match method {
        "send" if arg(args, 2).is_some_and(|options| options.is_object() || options.is_array()) => send_args(args, context).map(Some),
        "interjectTask" => interject_task(args).map(Some),
        "saveTask" if plain(arg(args, 0)) => save_task(args, context).map(Some),
        "addBot" | "updateBot" => bot_args(method, args),
        _ => card_args(method, args),
    }
}
