//! The usage calls, and the goal of a chat.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use bk_credentials::domain::{ParseOptions, parse_web_url};
use regex::Regex;

use crate::access::{A, arg, finite, g, has, is_integer, len, nullish, plain, refusal, s, text, whole};
use crate::checks::{clean, has_line_or_nul, only, re, within, within_map};

static HARNESS_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
static USAGE_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9A-Za-z_.:-]{1,200}$"));
const USAGE_GROUPS: [&str; 3] = ["day", "week", "month"];
const USAGE_BILLING: [&str; 5] = ["plan", "api", "credits", "local", "unknown"];

/// A usage report's id of a bot or a chat.
pub fn usage_id(value: A) -> bool {
    text(value).is_some_and(|value| USAGE_ID.is_match(value))
}

/// The harness of a usage call's options, or nothing for every harness. Anything but options is dropped, as before.
fn usage_harness(options: A) -> Result<Option<String>> {
    let Some(options) = options.filter(|options| options.is_object()) else { return Ok(None) };
    let Some(harness) = options.get("harness") else { return Ok(None) };
    match harness.as_str() {
        Some(harness) if HARNESS_ID.is_match(harness) => Ok(Some(harness.to_owned())),
        _ => Err(refusal("Choose a harness.")),
    }
}

/// A custom range of a usage call ("usage-range-v1"): `{ from, to }` in ms; the computer checks the span.
pub fn usage_range(options: A) -> Result<Option<Value>> {
    let Some(range) = g(options, "range").filter(|range| !range.is_null()) else { return Ok(None) };
    let fine = range.is_object() && only(range, &["from", "to"]) && finite(g(Some(range), "from")).is_some() && finite(g(Some(range), "to")).is_some();
    if !fine {
        return Err(refusal("Choose a start and an end."));
    }
    Ok(Some(crate::access::obj([("from", range["from"].clone()), ("to", range["to"].clone())])))
}

/// A usage call's options: only a harness and a range.
pub fn usage_options(options: A) -> Result<Option<Value>> {
    let Some(map) = options.and_then(Value::as_object) else { return Ok(None) };
    if map.keys().any(|key| key != "harness" && key != "range") || map.is_empty() {
        return Err(refusal("Choose a harness."));
    }
    let harness = usage_harness(options)?;
    let range = usage_range(options)?;
    if harness.is_none() && range.is_none() {
        return Ok(None);
    }
    let mut out = Map::new();
    if let Some(harness) = harness {
        out.insert("harness".into(), harness.into());
    }
    if let Some(range) = range {
        out.insert("range".into(), range);
    }
    Ok(Some(Value::Object(out)))
}

/// The harness filter of an export of the Usage screen, which also takes "" and null for every harness.
pub fn export_harness(value: A) -> Result<Option<String>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    usage_harness(Some(&crate::access::obj([("harness", value.cloned().unwrap_or(Value::Null))])))
}

/// A usage report's options from a phone: `{ harness?, botId?, chatId?, billing?, group?, range? }`, each checked.
fn usage_report_options(options: A) -> Result<Option<Value>> {
    if nullish(options) {
        return Ok(None);
    }
    let Some(map) = options
        .filter(|options| options.is_object())
        .and_then(Value::as_object)
        .filter(|map| within_map(map, &["harness", "botId", "chatId", "billing", "group", "range"]))
    else {
        return Err(refusal("Choose what to report."));
    };
    let mut out = Map::new();
    if let Some(range) = usage_range(options)? {
        out.insert("range".into(), range);
    }
    if let Some(harness) = map.get("harness") {
        match harness.as_str() {
            Some(harness) if HARNESS_ID.is_match(harness) => out.insert("harness".into(), harness.into()),
            _ => return Err(refusal("Choose a harness.")),
        };
    }
    for key in ["botId", "chatId"] {
        let Some(value) = map.get(key) else { continue };
        if !usage_id(Some(value)) {
            return Err(refusal(if key == "botId" { "Choose a bot." } else { "Choose a chat." }));
        }
        out.insert(key.into(), value.clone());
    }
    if let Some(billing) = map.get("billing") {
        if !billing.as_str().is_some_and(|billing| USAGE_BILLING.contains(&billing)) {
            return Err(refusal("Choose plan, api, credits, local or unknown billing."));
        }
        out.insert("billing".into(), billing.clone());
    }
    if let Some(group) = map.get("group") {
        if !group.as_str().is_some_and(|group| USAGE_GROUPS.contains(&group)) {
            return Err(refusal("Group by day, week or month."));
        }
        out.insert("group".into(), group.clone());
    }
    Ok(if out.is_empty() { None } else { Some(Value::Object(out)) })
}

/// The engine caps the combined objective, including its reference links, at 4,000 characters.
pub fn goal_objective(title: &str, description: &str, links: &[String]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for part in [title.to_owned(), description.to_owned()] {
        if !part.is_empty() {
            parts.push(part);
        }
    }
    if !links.is_empty() {
        parts.push(format!("Links:\n{}", links.join("\n")));
    }
    parts.join("\n\n")
}

/// A chat's goal change as a phone sends it, cut to its shape or refused with a sentence.
pub fn chat_goal_change(input: A) -> Result<Value> {
    let Some(input) = input.filter(|input| input.is_object()) else { return Err(refusal("Choose a goal action.")) };
    let action = g(Some(input), "action");
    let expected = g(Some(input), "expected");
    let agent = g(Some(input), "agent");
    let draft = matches!(text(action), Some("start" | "edit"));
    let wanted: &[&str] = if draft { &["action", "expected", "title", "description", "links", "agent"] } else { &["action", "expected"] };
    if (!draft && !matches!(text(action), Some("pause" | "resume" | "stop"))) || !within(input, wanted) {
        return Err(refusal("Choose a goal action."));
    }
    let is_start = text(action) == Some("start");
    if agent.is_some() && (!is_start || !clean(g(agent, "botId")) || !within(agent.unwrap_or(&Value::Null), &["botId", "model"])) {
        return Err(refusal("Choose the project agent for this goal."));
    }
    if (!is_start || expected.is_some()) && !clean(expected) {
        return Err(refusal("Reopen the goal to see its latest version."));
    }
    let action_text = text(action).unwrap_or_default();
    if !draft {
        let mut out = Map::new();
        out.insert("action".into(), s(action_text));
        if let Some(expected) = expected {
            out.insert("expected".into(), expected.clone());
        }
        return Ok(Value::Object(out));
    }
    let title = g(Some(input), "title");
    let description = g(Some(input), "description").unwrap_or(&Value::String(String::new())).clone();
    let links = g(Some(input), "links").cloned().unwrap_or(Value::Array(Vec::new()));
    let Some(title) = text(title).filter(|title| !js::trim(title).is_empty() && !has_line_or_nul(js::trim(title))) else {
        return Err(refusal("Enter a goal title on one line."));
    };
    let Some(description) = description.as_str().filter(|description| !description.contains('\0')) else {
        return Err(refusal("Use a description and up to 100 links."));
    };
    let Some(links) = links.as_array().filter(|links| links.len() <= 100) else {
        return Err(refusal("Use a description and up to 100 links."));
    };
    let mut urls: Vec<String> = Vec::new();
    for link in links {
        let url =
            link.as_str().filter(|link| len(link) <= 4000).and_then(|link| parse_web_url(link, ParseOptions { allow_http: true, allow_bare_host: false }));
        let Some(url) = url else { return Err(refusal("Enter an http:// or https:// link without sign-in details.")) };
        if !urls.iter().any(|seen| seen == url.href()) {
            urls.push(url.href().to_owned());
        }
    }
    let mut change = Map::new();
    change.insert("action".into(), s(action_text));
    if let Some(expected) = expected.filter(|expected| bk_base::json::truthy(expected)) {
        change.insert("expected".into(), expected.clone());
    }
    if let Some(agent) = agent.filter(|agent| bk_base::json::truthy(agent)) {
        change.insert("agent".into(), agent.clone());
    }
    let (title, description) = (js::trim(title), js::trim(description));
    change.insert("title".into(), s(title));
    change.insert("description".into(), s(description));
    change.insert("links".into(), Value::Array(urls.iter().map(|url| s(url)).collect()));
    let objective = goal_objective(title, description, &urls);
    if ["pause", "resume", "clear"].iter().any(|word| objective.eq_ignore_ascii_case(word)) {
        return Err(refusal("Describe the goal. Pause, resume and clear are goal commands."));
    }
    if len(&objective) > 4000 {
        return Err(refusal("Shorten the goal to 4,000 characters, including links."));
    }
    Ok(Value::Object(change))
}

/// The arguments of the usage calls, cut to their shape, or nothing when `method` is not one of them.
pub fn usage_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    Ok(Some(match method {
        "usage" => {
            if args.is_empty() || args.len() > 2 || !is_integer(arg(args, 0)) {
                return Err(refusal("Choose a number of days."));
            }
            // Only a harness (or nothing, or anything that isn't options) is the old shape; an object with the
            // cost reports' keys is theirs ("usage-cost-v2"). An empty object is refused, as before.
            let options = arg(args, 1);
            let map = options.and_then(Value::as_object);
            if map.is_some_and(Map::is_empty) {
                return Err(refusal("Choose a harness."));
            }
            let cost_shape = map.is_some_and(|map| map.keys().any(|key| key != "harness"));
            let days = args[0].clone();
            if !cost_shape {
                return Ok(Some(match usage_harness(options)? {
                    Some(harness) => vec![days, crate::access::obj([("harness", harness.into())])],
                    None => vec![days],
                }));
            }
            match usage_report_options(options)? {
                Some(checked) => vec![days, checked],
                None => vec![days],
            }
        }
        "usageTurns" => {
            if args.len() > 1 {
                return Err(refusal("Choose which turns to list."));
            }
            let options = arg(args, 0);
            if nullish(options) {
                return Ok(Some(Vec::new()));
            }
            if !plain(options) || !within(options.unwrap_or(&Value::Null), &["chatId", "botId", "limit"]) {
                return Err(refusal("Choose which turns to list."));
            }
            if has(options, "chatId") && !usage_id(g(options, "chatId")) {
                return Err(refusal("Choose a chat."));
            }
            if has(options, "botId") && !usage_id(g(options, "botId")) {
                return Err(refusal("Choose a bot."));
            }
            if has(options, "limit") && !whole(g(options, "limit"), 1.0, 500.0) {
                return Err(refusal("Choose 1 to 500 turns."));
            }
            vec![options.cloned().unwrap_or(Value::Null)]
        }
        "chatUsage" | "chatCache" => {
            if args.is_empty() || args.len() > 2 || !usage_id(arg(args, 0)) {
                return Err(refusal("Choose a chat."));
            }
            let options = arg(args, 1);
            let limit = g(options, "limit");
            if let Some(options) = options {
                // An empty array passes the test of an object's keys, as it does there.
                let fine = match options {
                    Value::Object(_) => within(options, &["limit"]) && (limit.is_none() || whole(limit, 1.0, 500.0)),
                    Value::Array(items) => items.is_empty(),
                    _ => false,
                };
                if !fine {
                    return Err(refusal("Choose 1 to 500 turns."));
                }
            }
            match limit {
                None => vec![args[0].clone()],
                Some(limit) => vec![args[0].clone(), crate::access::obj([("limit", limit.clone())])],
            }
        }
        "usagePrices" => {
            let first = arg(args, 0);
            if args.len() > 1 || (!nullish(first) && text(first).is_none_or(|model| len(model) > 200)) {
                return Err(refusal("Choose a model."));
            }
            if crate::access::is_true(first) { vec![args[0].clone()] } else { Vec::new() }
        }
        "consumeProviderResetCredit" => {
            let sentence = "Choose a provider that supports banked resets.";
            let options = arg(args, 0);
            if args.len() != 1 || !plain(options) || !options.is_some_and(|options| within(options, &["provider", "creditId", "idempotencyKey"])) {
                return Err(refusal(sentence));
            }
            if text(g(options, "provider")).map(js::trim) != Some("codex") {
                return Err(refusal(sentence));
            }
            let mut out = Map::new();
            out.insert("provider".into(), s("codex"));
            // A line with no control character, trimmed, of 1 to `max` characters.
            let line = |key: &str, max: usize, sentence: &str| -> Result<Option<Value>> {
                let Some(value) = g(options, key).filter(|value| !value.is_null()) else { return Ok(None) };
                let line =
                    value.as_str().map(js::trim).filter(|line| !line.is_empty() && len(line) <= max && !line.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'));
                line.map(|line| Some(s(line))).ok_or_else(|| refusal(sentence))
            };
            if let Some(credit) = line("creditId", 200, "Invalid reset credit ID.")? {
                out.insert("creditId".into(), credit);
            }
            if let Some(key) = line("idempotencyKey", 128, "Invalid idempotency key.")? {
                out.insert("idempotencyKey".into(), key);
            }
            vec![Value::Object(out)]
        }
        _ => return Ok(None),
    }))
}
