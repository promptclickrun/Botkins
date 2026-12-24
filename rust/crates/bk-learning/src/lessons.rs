//! The closed vocabulary of the local, post-turn review: the few lessons a bot may learn and the
//! evidence each needs. No stored string (a tool name, an error, a model's prose) is ever shown to a
//! bot as an instruction.
//!
//! Follows `hill-lessons.mjs`.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json::json};
use bk_core::Workspace;
use bk_memory::{live::Live, profile_files::read_profile};
use bk_state::{Docs, Run, State};
use fancy_regex::Regex;
use sha2::{Digest, Sha256};

use crate::{
    jsre::{re, test},
    links::Board,
    profile::hex,
};

struct Lesson {
    code: &'static str,
    slot: &'static str,
    guidance: &'static str,
    pattern: Regex,
}

static LESSONS: LazyLock<Vec<Lesson>> = LazyLock::new(|| {
    let distance = r"\b(distance|how far|how long|height|weight|weigh|measure\w*|marathon|miles?|kilomet\w*|feet|yards?|units?|litres?|liters?|grams?|pounds?|temperatures?|forecast|weather)\b";
    let temperature = r"\b(temperatures?|forecast|weather|degrees|warm|cold|hot)\b";
    let clock = r"\b(time|hours?|schedule|meetings?|calendar|agenda|itinerary)\b";
    let lesson = |code, slot, guidance, pattern: &str| Lesson { code, slot, guidance, pattern: re(pattern, "") };
    vec![
        lesson("metric", "units", "Prefer metric units.", distance),
        lesson("imperial", "units", "Prefer imperial units.", distance),
        lesson("celsius", "temperature", "Use Celsius for temperatures.", temperature),
        lesson("fahrenheit", "temperature", "Use Fahrenheit for temperatures.", temperature),
        lesson("24-hour", "clock", "Use 24-hour times.", clock),
        lesson("12-hour", "clock", "Use 12-hour times.", clock),
        lesson("bullets", "format", "Prefer bullet points.", "."),
        lesson("prose", "format", "Prefer prose instead of bullet points.", "."),
        lesson("short", "length", "Prefer concise replies.", "."),
        lesson("detailed", "length", "Prefer detailed replies.", "."),
        lesson(
            "board",
            "board",
            "For an uncertain board update, check the item ID and status with board_list. Never repeat the write on uncertainty.",
            r"\b(board|ideas?|goals?|feed)\b",
        ),
        lesson(
            "task",
            "task",
            "For an uncertain task update, check the task ID and status with task_list. Never repeat the write on uncertainty.",
            r"\b(tasks?|epics?)\b",
        ),
        lesson(
            "profile",
            "profile",
            "For an uncertain profile change, check the exact file with profile_read. Never repeat the write on uncertainty.",
            r"\b(profile|agents\.md|user\.md|tools\.md)\b",
        ),
    ]
});

fn lesson_of(code: &str) -> Option<&'static Lesson> {
    LESSONS.iter().find(|lesson| lesson.code == code)
}

/// The slot a lesson fills: one lesson at a time holds it.
pub fn slot_for(code: &str) -> Option<&'static str> {
    lesson_of(code).map(|lesson| lesson.slot)
}

/// What a lesson tells the bot.
pub fn guidance(code: &str) -> Option<&'static str> {
    lesson_of(code).map(|lesson| lesson.guidance)
}

/// The slots whose lessons the text is about, once each, in order.
pub fn matching_slots(text: &str) -> Vec<&'static str> {
    let mut slots: Vec<&'static str> = Vec::new();
    for lesson in LESSONS.iter().filter(|lesson| test(&lesson.pattern, text)) {
        if !slots.contains(&lesson.slot) {
            slots.push(lesson.slot);
        }
    }
    slots
}

/// A stable identifier of a value that doesn't show it.
pub fn fingerprint(value: &Value) -> String {
    hex(&Sha256::digest(js::stringify(value).as_bytes()))
}

/// A lesson the owner stated: its code, and whether it was said outright rather than hinted at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Intent {
    pub code: String,
    pub explicit: bool,
}

static EXPLICIT_PROSE: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:no|never use|stop using|don't use|do not use) (?:bullets|bullet points)$", ""));
static NO_FIRST: LazyLock<Regex> = LazyLock::new(|| re(r"^no\b", ""));
static NO_THEN_RULE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^no[,:!] (?:please )?(?:always |i prefer |i want you to |i'd rather |use |give me |write in |reply in |keep )", ""));
static TOLD_YOU: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:no[,!] )?i (?:already )?(?:told|asked) you to ", ""));
static CLAUSE: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"^(?:(no|correction|actually|wrong|from now on|going forward)[,:!]? )?(?:please )?(?:(always|i prefer|i want you to|i'd rather) )?(?:(?:use|give me|write in|reply in|keep) )?((?:metric|imperial)(?: units)?|celsius|fahrenheit|(?:12|24)[- ]hour(?: time| clock)?|bullet points|bullets|prose|paragraphs|(?:short|brief|concise|detailed) (?:replies|answers|responses)|(?:your )?(?:replies|answers|responses|it) (?:short|brief|concise|detailed))( instead| from now on| going forward)?$",
        "",
    )
});
static BULLET: LazyLock<Regex> = LazyLock::new(|| re("bullet", ""));
static PROSE: LazyLock<Regex> = LazyLock::new(|| re("prose|paragraphs", ""));
static SHORT: LazyLock<Regex> = LazyLock::new(|| re("short|brief|concise", ""));
static DETAILED: LazyLock<Regex> = LazyLock::new(|| re("detailed", ""));

/// Exact clauses only. A quote, conditional, negation or one-time exception cannot silently turn
/// into a standing preference by matching a substring.
pub fn preference(text: &str) -> Option<Intent> {
    let stripped = text.trim_end_matches(['.', '!']);
    let line = match TOLD_YOU.find(stripped).ok().flatten() {
        Some(found) => format!("correction: {}", &stripped[found.end()..]),
        None => stripped.to_owned(),
    };
    if test(&EXPLICIT_PROSE, &line) {
        return Some(Intent { code: "prose".into(), explicit: true });
    }
    // "No X" rejects X. Only treat "No" as a discourse marker before a separate instruction, never as
    // an instruction to adopt the object.
    if test(&NO_FIRST, &line) && !test(&NO_THEN_RULE, &line) {
        return None;
    }
    let captures = CLAUSE.captures(&line).ok().flatten()?;
    let value = captures.get(3)?.as_str();
    if line == value {
        return None;
    }
    let code = if test(&BULLET, value) {
        "bullets".to_owned()
    } else if test(&PROSE, value) {
        "prose".to_owned()
    } else if test(&SHORT, value) {
        "short".to_owned()
    } else if test(&DETAILED, value) {
        "detailed".to_owned()
    } else {
        value.replacen(" hour", "-hour", 1).split(' ').next().unwrap_or_default().to_owned()
    };
    let explicit = captures.get(1).is_some() || captures.get(2).is_some() || captures.get(4).is_some();
    Some(Intent { code, explicit })
}

/// Whether a lesson row is what this version writes for this slot: its code, its reason and its evidence.
pub fn valid_lesson(row: &Value, slot: Option<&str>) -> bool {
    let Some(slot) = slot else { return false };
    let Some(map) = row.as_object() else { return false };
    let reason = row.text("reason");
    let verified_slot = ["board", "task", "profile"].contains(&slot);
    row.at("v").as_f64() == Some(1.0)
        && row.text("code").and_then(slot_for) == Some(slot)
        && matches!(reason, Some("owner" | "repeated" | "verified"))
        && (reason == Some("verified")) == verified_slot
        && row.at("evidence").as_array().is_some_and(|evidence| {
            evidence.len() == if reason == Some("repeated") { 2 } else { 1 }
                && evidence.iter().all(|id| id.as_str().is_some_and(|id| id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))))
        })
        && map.keys().all(|key| ["v", "code", "reason", "evidence"].contains(&key.as_str()))
}

/// The tool a step names, when it is Botkins' own and this bot's: `mcp__botkins__` and `botkins_` are dropped.
fn name_of(step: &bk_state::Step, bot: &str) -> Option<String> {
    let set = |key: &str| bk_base::json::truthy(&step.field(key));
    if set("agentId") || set("background") {
        return None;
    }
    if step.field("botId").as_str().is_some_and(|id| !id.is_empty() && id != bot) || (set("source") && step.field("source").as_str() != Some("botkins")) {
        return None;
    }
    let name = step.name.clone().unwrap_or_else(|| "undefined".to_owned());
    let name = name.strip_prefix("mcp__botkins__").map(str::to_owned).unwrap_or_else(|| match name.strip_prefix("botkins") {
        Some(rest) if rest.starts_with(['_', '-']) => rest[1..].to_owned(),
        _ => name.clone(),
    });
    Some(name)
}

fn action_of(name: &str) -> Option<&'static str> {
    match name {
        "board_update" => Some("board"),
        "task_update" => Some("task"),
        "profile_write" => Some("profile"),
        _ => None,
    }
}

fn parse(text: Option<&str>) -> Option<Value> {
    serde_json::from_str(text?).ok()
}

fn finite(step: &bk_state::Step, key: &str) -> Option<f64> {
    step.field(key).as_f64().filter(|number| number.is_finite())
}

/// The write's arguments are read back as the host's own state, not as the tool answered: a later
/// read of the same target, compared to what the host holds now.
fn confirmed(ws: &Workspace, state: &State, board: &dyn Board, bot: &str, code: &str, args: &Value, read: &bk_state::Step) -> bool {
    let Some(result) = parse(read.output.as_deref()).filter(bk_base::json::truthy) else { return false };
    if !bk_base::json::truthy(args) {
        return false;
    }
    if code == "profile" {
        let (Some(file), Some(text)) = (args.text("file"), args.text("text")) else { return false };
        if text.is_empty() || parse(read.input.as_deref()).is_none_or(|input| input.text("file") != Some(file)) {
            return false;
        }
        let only = args.as_object().is_some_and(|map| map.keys().all(|key| key == "file" || key == "text"));
        let live = Live::new(ws, state);
        return only && result.text("text") == Some(text) && read_profile(&live, bot, file).is_ok_and(|now| now == text);
    }
    let (id, status) = (args.at("id"), args.at("status"));
    if !bk_base::json::truthy(id) || !bk_base::json::truthy(status) || args.as_object().is_some_and(|map| map.keys().any(|key| key != "id" && key != "status"))
    {
        return false;
    }
    if !result.as_array().is_some_and(|rows| rows.iter().any(|row| row.at("id") == id && row.at("status") == status)) {
        return false;
    }
    if code == "board" {
        let found = state.key("board").as_array().and_then(|items| items.iter().find(|item| item.at("id") == id));
        return found.is_some_and(|item| item.text("botId") == Some(bot) && item.at("status") == status && board.is_private(state, item));
    }
    let Some(task) = state.docs(Docs::Tasks).iter().find(|task| task.at("id") == id) else { return false };
    let assignee = task.at("assignee");
    task.text("botId") == Some(bot)
        && task.at("status") == status
        && !task.truthy("projectId")
        && !task.truthy("parentId")
        && (if task.at("createdByPerson").is_null() { "owner" } else { task.text("createdByPerson").unwrap_or("?") }) == "owner"
        && task.text("createdBy").is_some_and(|by| by == bot || by == "person" || by == "owner")
        && (!bk_base::json::truthy(assignee) || (assignee.text("kind") == Some("bot") && assignee.text("id") == Some(bot)))
}

/// What a finished turn shows of how the bot did, as signals: tool failures, a failed turn, and a
/// write that was read back and confirmed (a recovery when it had failed before).
pub fn outcomes(ws: &Workspace, state: &State, board: &dyn Board, bot: &str, run: &Run) -> Vec<Value> {
    let steps: Vec<&bk_state::Step> = run.steps.iter().collect();
    let mut signals = Vec::new();
    let mut attempts: Vec<(&'static str, Option<usize>)> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for (at, step) in steps.iter().enumerate() {
        let Some(name) = name_of(step, bot) else { continue };
        let code = action_of(&name);
        if let Some(code) = code {
            match attempts.iter_mut().find(|(seen, _)| *seen == code) {
                Some((_, held)) => *held = None,
                None => attempts.push((code, Some(at))),
            }
        }
        if step.status.as_deref() == Some("Failed") {
            let key = format!("tool:{}", code.map(str::to_owned).unwrap_or_else(|| fingerprint(&Value::from(name.as_str()))[..16].to_owned()));
            if !failed.contains(&key) {
                signals.push(json!({"kind": "tool_failure", "key": key}));
            }
            failed.push(key);
        }
    }
    if run.status == "Needs you" {
        signals.push(json!({"kind": "error", "key": "turn:failed"}));
    }
    if run.status != "Completed" || bk_base::json::truthy(&run.field("stoppedOpen")) {
        return signals;
    }
    for (code, write) in attempts {
        let Some(write_at) = write else { continue };
        let write = steps[write_at];
        if write.id.is_empty() || !matches!(write.status.as_deref(), Some("Done" | "Failed")) || finite(write, "finished").is_none() {
            continue;
        }
        let reader = if code == "profile" { "profile_read".to_owned() } else { format!("{code}_list") };
        let Some(read_at) = steps.iter().rposition(|step| name_of(step, bot).as_deref() == Some(reader.as_str())) else { continue };
        let read = steps[read_at];
        let (Some(started), Some(finished)) = (finite(read, "started"), finite(read, "finished")) else { continue };
        let write_finished = finite(write, "finished").unwrap_or(f64::NAN);
        if read.id.is_empty()
            || read.id == write.id
            || read.status.as_deref() != Some("Done")
            || read_at <= write_at
            || !(started > write_finished && finished >= started)
        {
            continue;
        }
        let args = parse(write.input.as_deref()).unwrap_or(Value::Null);
        if !confirmed(ws, state, board, bot, code, &args, read) {
            continue;
        }
        let kind = if write.status.as_deref() == Some("Failed") { "recovery" } else { "tool_success" };
        let mut signal = json!({"kind": kind, "key": format!("{kind}:{code}")});
        if kind == "recovery" {
            signal["lesson"] = Value::from(code);
        }
        signals.push(signal);
    }
    signals
}
