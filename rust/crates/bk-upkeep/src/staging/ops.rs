//! Workspace operations: the few changes upkeep may make to the board and to learned skills,
//! outside files. Each is checked for what it may touch, bound to the version it was made against,
//! and has an inverse that is derived from what is live (`upkeep-staging.mjs`, "Workspace ops").

use bk_base::{Json, JsonMut, Map, Value, js, json, json::truthy, time};
use bk_memory::{
    ground::Ground,
    guard::{GuardOptions, continuity_guard, is_bot_id},
};
use bk_state::{Docs, State};

use super::{
    jsonl::{FORBIDDEN_KEYS, has_forbidden_keys, is_plain_object, same},
    paths::Scopes,
};
use crate::links::{Links, MeasureCheck};

const KINDS: [&str; 4] = ["board-retire", "board-goal-progress", "skill-measure", "skill-retire-propose"];
const RETIRE_REASONS: [&str; 4] = ["expired", "task_done", "task_cancelled", "event_passed"];
const GOAL_STATUSES: [&str; 4] = ["open", "active", "done", "cleared"];
const RETIRE_INVERSE_STATUSES: [&str; 4] = ["open", "retired", "done", "cleared"];
const NULLABLE: [&str; 17] = [
    "retiredAt",
    "retiredReason",
    "progress",
    "progressNote",
    "progressAt",
    "progressCount",
    "lastProgressAt",
    "lastStudiedAt",
    "measuredAt",
    "uses",
    "helpful",
    "unhelpful",
    "score",
    "measure",
    "retireProposed",
    "retireProposedAt",
    "retireProposedReason",
];

/// What a check of operations stands on.
pub struct View<'a> {
    pub state: &'a State,
    pub ground: &'a dyn Ground,
    pub links: &'a Links,
}

/// How an operation is checked.
#[derive(Clone, Copy)]
pub struct OpOpts<'a> {
    pub bot_id: Option<&'a str>,
    pub scopes: Scopes<'a>,
    /// "patch" or "inverse".
    pub mode: &'a str,
    pub require_target: bool,
}

/// The item or skill an operation is about, as it is now.
pub struct Current<'a> {
    /// The version token: what an operation must have been made against.
    pub token: Value,
    pub item: Option<&'a Value>,
    pub skill: Option<&'a Value>,
    pub bot_id: Option<String>,
}

/// The answer of a check: the target as it is now, or nothing when it is gone.
pub type Checked<'a> = Result<Option<Current<'a>>, String>;

fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|_| value.is_number())
}

fn finite_positive(value: &Value) -> bool {
    number(value).is_some_and(|number| number.is_finite() && number > 0.0)
}

fn is_integer(value: &Value) -> bool {
    number(value).is_some_and(|number| number.is_finite() && number.fract() == 0.0)
}

fn unset(value: &Value) -> bool {
    value.is_null()
}

fn is_iso_or_timestamp(value: &Value) -> bool {
    match value {
        Value::Number(_) => number(value).is_some_and(|number| number.is_finite() && number > 0.0 && number < 8.64e15),
        Value::String(text) => !text.is_empty() && js::len(text) <= 40 && time::parse(text).is_some(),
        _ => false,
    }
}

fn guarded(view: &View, text: &str) -> Result<(), String> {
    let options = GuardOptions { ground: Some(view.ground), forbid_sensitive: true, ..GuardOptions::default() };
    let guard = continuity_guard(&Value::from(text), &options);
    if guard.is_ok() {
        return Ok(());
    }
    match guard {
        bk_memory::guard::Guarded::Refused { reason, .. } => Err(reason),
        bk_memory::guard::Guarded::Ok { .. } => Ok(()),
    }
}

/// Whether the board space is the owner's (what upkeep may write to).
pub fn is_owner_board_space(view: &View, space_id: &Value) -> bool {
    let id = space_id.as_str().filter(|id| !id.is_empty());
    if view.links.policy.enabled() {
        return id.is_some_and(|id| view.links.spaces.is_private(view.state, id));
    }
    let Some(id) = id else { return true };
    let spaces = view.state.docs(Docs::Spaces);
    if spaces.is_empty() {
        return true;
    }
    match spaces.iter().find(|space| space.text("id") == Some(id)) {
        None => true,
        Some(space) => {
            let created_by = space.at("createdBy");
            created_by.is_null() || created_by.as_str() == Some("owner")
        }
    }
}

const OP_INVALID_VALUE: &str = "workspace-op-invalid-value";

/// Checks the fields of an operation, or of its inverse. The reason of the first fault.
pub fn validate_fields(view: &View, kind: &str, fields: &Value, mode: &str, bot_id: Option<&str>, existing_measure: Option<&Value>) -> Result<(), String> {
    if !is_plain_object(fields) || has_forbidden_keys(fields) {
        return Err("workspace-op-invalid-fields".into());
    }
    let entries: Vec<(&String, &Value)> = fields.as_object().map(|map| map.iter().collect()).unwrap_or_default();
    if entries.is_empty() {
        return Err("workspace-op-empty-fields".into());
    }
    let invalid = || Err(OP_INVALID_VALUE.to_owned());
    match kind {
        "board-retire" => {
            for (key, value) in &entries {
                match key.as_str() {
                    "status" => {
                        if mode == "patch" {
                            if value.as_str() != Some("retired") {
                                return Err("workspace-op-invalid-status".into());
                            }
                        } else if !value.as_str().is_some_and(|status| RETIRE_INVERSE_STATUSES.contains(&status)) {
                            return Err("workspace-op-invalid-status".into());
                        }
                    }
                    "retiredAt" => {
                        if !unset(value) && !finite_positive(value) {
                            return invalid();
                        }
                    }
                    "retiredReason" => {
                        if !unset(value) && !value.as_str().is_some_and(|reason| RETIRE_REASONS.contains(&reason)) {
                            return invalid();
                        }
                    }
                    _ => return Err("workspace-op-disallowed-field".into()),
                }
            }
            if mode == "patch" && fields.at("status").as_str() != Some("retired") {
                return Err("workspace-op-missing-retire-status".into());
            }
            Ok(())
        }
        "board-goal-progress" => {
            for (key, value) in &entries {
                match key.as_str() {
                    "progress" => {
                        if !unset(value) && !number(value).is_some_and(|number| number.is_finite() && (0.0..=100.0).contains(&number)) {
                            return invalid();
                        }
                    }
                    "progressCount" => {
                        if !(unset(value) || is_integer(value) && number(value).is_some_and(|number| (0.0..=100_000.0).contains(&number))) {
                            return invalid();
                        }
                    }
                    "progressNote" => {
                        if !unset(value) {
                            let Some(text) = value.as_str().filter(|text| js::len(text) <= 280) else { return invalid() };
                            if !js::trim(text).is_empty() {
                                guarded(view, text)?;
                            }
                        }
                    }
                    "progressAt" | "lastProgressAt" | "lastStudiedAt" => {
                        if !unset(value) && !finite_positive(value) {
                            return invalid();
                        }
                    }
                    "status" => {
                        if !value.as_str().is_some_and(|status| GOAL_STATUSES.contains(&status)) {
                            return Err("workspace-op-invalid-status".into());
                        }
                    }
                    _ => return Err("workspace-op-disallowed-field".into()),
                }
            }
            Ok(())
        }
        "skill-measure" => {
            for (key, value) in &entries {
                match key.as_str() {
                    "measuredAt" => {
                        if !unset(value) && !is_iso_or_timestamp(value) {
                            return invalid();
                        }
                    }
                    "uses" | "helpful" | "unhelpful" => {
                        if !(unset(value) || is_integer(value) && number(value).is_some_and(|number| number >= 0.0)) {
                            return invalid();
                        }
                    }
                    "score" => {
                        if !unset(value) && !number(value).is_some_and(|number| number.is_finite() && (-1000.0..=1000.0).contains(&number)) {
                            return invalid();
                        }
                    }
                    "measure" => {
                        if unset(value) {
                            if mode != "inverse" {
                                return invalid();
                            }
                        } else {
                            let check = MeasureCheck { bot_id, existing: existing_measure, mode };
                            view.links.hill.validate_skill_measure(view.state, value, &check)?;
                        }
                    }
                    _ => return Err("workspace-op-disallowed-field".into()),
                }
            }
            Ok(())
        }
        "skill-retire-propose" => {
            for (key, value) in &entries {
                match key.as_str() {
                    "retireProposed" => {
                        if !unset(value) && !value.is_boolean() {
                            return invalid();
                        }
                    }
                    "retireProposedAt" => {
                        if !unset(value) && !is_iso_or_timestamp(value) {
                            return invalid();
                        }
                    }
                    "retireProposedReason" => {
                        if !unset(value) {
                            let Some(text) = value.as_str().filter(|text| js::len(text) <= 200) else { return invalid() };
                            if !js::trim(text).is_empty() {
                                guarded(view, text)?;
                            }
                        }
                    }
                    _ => return Err("workspace-op-disallowed-field".into()),
                }
            }
            Ok(())
        }
        _ => Err("invalid-workspace-op".into()),
    }
}

/// The item or skill an operation is about, with its version token.
pub fn read_token<'a>(state: &'a State, op: &Value, bot_id: Option<&str>) -> Option<Current<'a>> {
    let id = op.at("id");
    match op.text("kind") {
        Some("board-retire" | "board-goal-progress") => {
            let item = state.key("board").as_array()?.iter().find(|item| item.at("id") == id)?;
            let token = if item.at("updatedAt").is_null() { item.at("createdAt").clone() } else { item.at("updatedAt").clone() };
            Some(Current { token, item: Some(item), skill: None, bot_id: None })
        }
        Some("skill-measure" | "skill-retire-propose") => {
            let target = bot_id?;
            if op.has("botId") && op.at("botId").as_str() != Some(target) {
                return None;
            }
            let bot = state.bot(target)?;
            let skill = bot.extra.get("learnedSkills")?.as_array()?.iter().find(|skill| skill.at("name") == id)?;
            let token = ["updatedAt", "at"].iter().find_map(|key| skill.filled(key)).unwrap_or("");
            Some(Current { token: Value::from(token), item: None, skill: Some(skill), bot_id: Some(target.to_owned()) })
        }
        _ => None,
    }
}

/// Checks an operation's shape, owner, target and fields.
pub fn validate_op<'a>(view: &'a View, op: &Value, opts: &OpOpts) -> Checked<'a> {
    let kind = op.text("kind").filter(|kind| KINDS.contains(kind));
    if !is_plain_object(op) || has_forbidden_keys(op) || kind.is_none() || op.text("id").is_none_or(|id| js::trim(id).is_empty()) {
        return Err("invalid-workspace-op".into());
    }
    let kind = kind.unwrap_or_default();
    if !op.at("expectedUpdatedAt").is_number() && !op.at("expectedUpdatedAt").is_string() {
        return Err("missing-expectedUpdatedAt".into());
    }
    if op.has("botId") {
        match op.at("botId").as_str() {
            Some(id) if is_bot_id(id) => {
                if opts.bot_id.is_some_and(|own| !own.is_empty() && id != own) {
                    return Err("workspace-op-wrong-bot".into());
                }
            }
            _ => return Err("workspace-op-invalid-bot".into()),
        }
    }
    let fields = if opts.mode == "inverse" { op.at("inverse") } else { op.at("patch") };

    if kind == "skill-measure" || kind == "skill-retire-propose" {
        if !opts.scopes.bot || !opts.bot_id.is_some_and(is_bot_id) {
            return Err("workspace-op-requires-bot-scope".into());
        }
        let current = read_token(view.state, op, opts.bot_id);
        let existing = current.as_ref().and_then(|current| current.skill).map(|skill| skill.at("measure")).filter(|measure| !measure.is_null());
        validate_fields(view, kind, fields, opts.mode, opts.bot_id, existing)?;
        if current.is_none() && opts.require_target {
            return Err("workspace-op-target-missing".into());
        }
        return Ok(current);
    }

    validate_fields(view, kind, fields, opts.mode, opts.bot_id, None)?;
    if !opts.scopes.bot && !opts.scopes.owner {
        return Err("workspace-op-invalid-scope".into());
    }
    let Some(current) = read_token(view.state, op, opts.bot_id) else {
        return if opts.require_target { Err("workspace-op-target-missing".into()) } else { Ok(None) };
    };
    let item = current.item.unwrap_or(&Value::Null);
    if !is_owner_board_space(view, item.at("spaceId")) {
        return Err("workspace-op-non-owner-space".into());
    }
    let expected = if kind == "board-retire" { "idea" } else { "goal" };
    if item.text("kind") != Some(expected) {
        return Err("workspace-op-wrong-kind".into());
    }
    let item_bot = item.at("botId");
    if !opts.scopes.owner {
        if opts.bot_id.is_none() || item_bot.as_str() != opts.bot_id {
            return Err("workspace-op-wrong-bot".into());
        }
    } else if opts.bot_id.is_some_and(|own| !own.is_empty()) && truthy(item_bot) && item_bot.as_str() != opts.bot_id {
        return Err("workspace-op-wrong-bot".into());
    }
    if opts.mode == "patch" && kind == "board-retire" && opts.require_target && item.text("status") != Some("open") {
        return Err("workspace-op-not-open".into());
    }
    Ok(Some(current))
}

/// What undoes a patch: the fields as they are now, or null for a field that wasn't there.
pub fn derive_inverse(target: &Value, patch: &Value) -> Value {
    let mut inverse = Map::new();
    for key in patch.as_object().into_iter().flat_map(|map| map.keys()) {
        if FORBIDDEN_KEYS.contains(&key.as_str()) {
            continue;
        }
        inverse.insert(key.clone(), target.get(key).cloned().unwrap_or(Value::Null));
    }
    Value::Object(inverse)
}

/// The version after a change: a time later than the one the operation was made against, or an ISO text that differs from it.
pub fn next_token(expected: &Value, now: i64) -> Value {
    if let Some(expected) = expected.as_str() {
        let iso = time::iso(now);
        return Value::from(if iso == expected { time::iso(now + 1) } else { iso });
    }
    let previous = js::to_number(expected);
    let previous = if previous.is_nan() { 0.0 } else { previous };
    if now as f64 > previous { json::number(now as f64) } else { json::number(previous + 1.0) }
}

fn apply_fields(target: &mut Value, patch: &Value, protected: &[&str]) {
    let Some(fields) = target.as_object_mut() else { return };
    for (key, value) in patch.as_object().into_iter().flatten() {
        if protected.contains(&key.as_str()) || FORBIDDEN_KEYS.contains(&key.as_str()) {
            continue;
        }
        if value.is_null() && NULLABLE.contains(&key.as_str()) {
            fields.shift_remove(key);
        } else {
            fields.insert(key.clone(), value.clone());
        }
    }
}

/// Applies a patch, or an inverse, to the item or skill. False when the target is gone.
pub fn apply_mutation(state: &mut State, links: &Links, op: &Value, bot_id: Option<&str>, patch: &Value, token: &Value) -> bool {
    match op.text("kind") {
        Some("board-retire" | "board-goal-progress") => {
            let id = op.at("id").clone();
            let space;
            {
                let Some(item) = state.key_mut("board").as_array_mut().and_then(|items| items.iter_mut().find(|item| item.at("id") == &id)) else {
                    return false;
                };
                apply_fields(item, patch, &["id", "createdAt"]);
                item.put("updatedAt", token.clone());
                space = item.at("spaceId").clone();
            }
            if let Some(space) = space.as_str() {
                links.spaces.touch(state, space, token.as_f64().map_or_else(bk_base::now_ms, |at| at as i64));
            }
            true
        }
        Some("skill-measure" | "skill-retire-propose") => {
            let Some(target) = bot_id else { return false };
            if op.has("botId") && op.at("botId").as_str() != Some(target) {
                return false;
            }
            let id = op.at("id").clone();
            let Some(skill) = state
                .bot_mut(target)
                .and_then(|bot| bot.extra.get_mut("learnedSkills"))
                .and_then(Value::as_array_mut)
                .and_then(|skills| skills.iter_mut().find(|skill| skill.at("name") == &id))
            else {
                return false;
            };
            apply_fields(skill, patch, &["name"]);
            if token.as_str() == Some("") {
                if let Some(fields) = skill.as_object_mut() {
                    fields.shift_remove("updatedAt");
                }
            } else {
                skill.put("updatedAt", token.clone());
            }
            true
        }
        _ => false,
    }
}

/// Whether the skill is retired (`isRetiredLearnedSkill`).
pub fn is_retired_skill(skill: &Value) -> bool {
    skill.at("measure").text("status") == Some("retired")
}

/// How many learned skills of a bot are active, and the most it may have.
pub const MAX_ACTIVE_SKILLS: usize = 20;

pub fn active_skills(bot: &bk_state::Bot) -> usize {
    bot.extra
        .get("learnedSkills")
        .and_then(Value::as_array)
        .map_or(0, |skills| skills.iter().filter(|skill| skill.is_object() || truthy(skill)).filter(|skill| !is_retired_skill(skill)).count())
}

/// Bots whose learned skills an operation touched.
pub fn skill_bots(ops: &[Value], fallback: Option<&str>) -> Vec<String> {
    let mut bots: Vec<String> = Vec::new();
    for op in ops {
        if !matches!(op.text("kind"), Some("skill-measure" | "skill-retire-propose")) {
            continue;
        }
        if let Some(id) = op.filled("botId").or(fallback).filter(|id| !id.is_empty()) {
            let id = id.to_owned();
            if !bots.contains(&id) {
                bots.push(id);
            }
        }
    }
    bots
}

/// Whether two tokens are the same.
pub fn same_token(a: &Value, b: &Value) -> bool {
    same(a, b)
}
