//! The router's policy: one ordered decision table per level (Lite, Balanced, Ultra).
//!
//! The tables are data (`router-policy/<level>.json`, shipped with the app and checked when the
//! host starts). A file that is missing, doesn't parse or fails a check leaves its level on the
//! built-in table, with one logged line that names the file and the field at fault.
//!
//! Follows router.mjs (`BUILTIN_POLICY`, `validatePolicy`, `loadPolicies`, `keepOf`, `legBudget`).

use std::{path::Path, sync::OnceLock};

use bk_base::{Json, JsonMut, Map, Value, js, json, json::whole};
use regex::Regex;

/// The levels the person can choose.
pub const LEVELS: [&str; 3] = ["lite", "balanced", "ultra"];
/// The roles a pool model can have.
pub const TIERS: [&str; 4] = ["fast", "balanced", "frontier", "reviewer"];
/// The patterns a turn can run in.
pub const PATTERNS: [&str; 3] = ["single", "cascade", "critique"];
/// The roles a model plays in a routed job. Each gets its own reasoning effort.
pub const ROLES: [&str; 6] = ["parent", "draft", "escalate", "review", "revise", "child"];
/// Reasoning efforts from least to most.
pub const EFFORT_ORDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/// The capability dims a rule may read: the decision scores, plus `hardness`.
pub const POLICY_DIMS: [&str; 8] = ["reasoning", "code", "debugging", "tools", "complexity", "scopeShift", "verifiable", "hardness"];
/// The legs a policy can budget.
pub const LEG_ROLES: [&str; 3] = ["critic", "judge", "repair"];
/// Most critics a rule may ask for.
pub const MAX_CRITICS: i64 = 3;
/// Safety bound on recursive delegation depth so a runaway loop can't nest forever.
pub const MAX_DEPTH: i64 = 8;
/// Delegated work at this depth or deeper runs Single, when a level's table doesn't say.
pub const DEFAULT_WORKFLOW_DEPTH: i64 = 2;

/// The rank of a ranked tier (fast < balanced < frontier).
pub fn rank(tier: &str) -> Option<usize> {
    match tier {
        "fast" => Some(0),
        "balanced" => Some(1),
        "frontier" => Some(2),
        _ => None,
    }
}

/// The rank of a tier, or 1 (balanced) for what isn't one: `RANK[tier] ?? 1`.
pub fn rank_or_balanced(tier: &str) -> usize {
    rank(tier).unwrap_or(1)
}

/// The tier of a rank.
pub fn tier_of_rank(rank: usize) -> &'static str {
    ["fast", "balanced", "frontier"][rank.min(2)]
}

/// Keep-by-default settings, when a level's table leaves them out.
pub fn default_keep() -> Value {
    json!({"skipDecision": true, "shortFollowUp": 30, "timeoutKeepsPlan": true, "switchGainUsd": 0.05, "unpricedContext": 16000})
}

/// The budget of a leg when the policy doesn't say.
pub fn default_leg(leg: &str) -> Value {
    match leg {
        "critic" => json!({"timeoutMs": 90000, "maxTokens": 1200}),
        "judge" => json!({"timeoutMs": 90000, "maxTokens": 600}),
        "repair" => json!({"timeoutMs": 480000}),
        _ => json!({}),
    }
}

fn effort_rows(rows: [[&[&str]; 2]; 6]) -> Value {
    let mut out = Map::new();
    for (role, row) in ROLES.iter().zip(rows) {
        out.insert((*role).into(), json!({"low": row[0], "high": row[1]}));
    }
    Value::Object(out)
}

fn legs() -> Value {
    json!({"critic": default_leg("critic"), "judge": default_leg("judge"), "repair": default_leg("repair")})
}

fn keep_with(switch_gain: Option<f64>) -> Value {
    let mut keep = default_keep();
    if let Some(gain) = switch_gain {
        keep.put("switchGainUsd", gain);
    }
    keep
}

/// The built-in table of a level, for a file that can't be used.
pub fn builtin(level: &str) -> Value {
    let gate = json!({"verifiable": true, "long": true, "trivial": false});
    let with = |extra: Value| {
        let mut when = gate.as_object().cloned().unwrap_or_default();
        for (key, value) in extra.as_object().cloned().unwrap_or_default() {
            when.insert(key, value);
        }
        Value::Object(when)
    };
    match level {
        "lite" => json!({
            "version": "builtin-2.3", "level": "lite",
            "parent": "fast", "frontierAt": 0.65, "balancedAt": 0.45, "hardFrontierAt": 0.9, "hardBalancedAt": 0.55, "accept": 0.6,
            "keep": keep_with(Some(0.02)), "legs": legs(), "maxWorkflowDepth": DEFAULT_WORKFLOW_DEPTH,
            "efforts": effort_rows([
                [&["low", "minimal", "medium"], &["medium", "low"]],
                [&["minimal", "low"], &["low", "medium"]],
                [&["low", "medium"], &["medium", "high"]],
                [&["low", "minimal"], &["low", "medium"]],
                [&["low", "medium"], &["medium", "low"]],
                [&["low", "minimal", "medium"], &["medium", "low"]],
            ]),
            "rules": [
                {"id": "lite.cascade-verifiable", "when": with(json!({"needsAboveRoot": true})), "pattern": "cascade"},
                {"id": "lite.single", "when": {}, "pattern": "single"},
            ],
        }),
        "ultra" => json!({
            "version": "builtin-2.3", "level": "ultra",
            "parent": "balanced", "frontierAt": 0.22, "balancedAt": 0.12, "hardFrontierAt": 0.45, "hardBalancedAt": 0.28, "accept": 0.85,
            "keep": keep_with(Some(0.15)), "legs": legs(), "maxWorkflowDepth": DEFAULT_WORKFLOW_DEPTH,
            "efforts": effort_rows([
                [&["medium", "high"], &["high", "xhigh", "medium"]],
                [&["medium", "high"], &["high", "xhigh", "medium"]],
                [&["high", "medium"], &["xhigh", "high", "medium"]],
                [&["high", "medium"], &["xhigh", "high", "medium"]],
                [&["high", "medium"], &["xhigh", "high", "medium"]],
                [&["medium", "high"], &["high", "xhigh", "medium"]],
            ]),
            "rules": [
                {"id": "ultra.critique-verifiable", "when": with(json!({"minRequired": "balanced", "min": {"hardness": 0.7}})), "pattern": "critique", "critics": 2},
                {"id": "ultra.cascade-below-frontier", "when": with(json!({"needsAboveRoot": true, "rootBelow": "frontier"})), "pattern": "cascade"},
                {"id": "ultra.single", "when": {}, "pattern": "single"},
            ],
        }),
        _ => json!({
            "version": "builtin-2.3", "level": "balanced",
            "parent": "balanced", "frontierAt": 0.38, "balancedAt": 0.25, "hardFrontierAt": 0.6, "hardBalancedAt": 0.42, "accept": 0.75,
            "keep": keep_with(None), "legs": legs(), "maxWorkflowDepth": DEFAULT_WORKFLOW_DEPTH,
            "efforts": effort_rows([
                [&["low", "medium"], &["high", "medium"]],
                [&["low", "medium"], &["medium", "high"]],
                [&["medium", "high"], &["high", "medium"]],
                [&["medium", "low"], &["medium", "high"]],
                [&["medium", "low"], &["high", "medium"]],
                [&["low", "medium"], &["high", "medium"]],
            ]),
            "rules": [
                {"id": "balanced.critique-multi-file", "when": with(json!({"minRequired": "balanced", "min": {"complexity": 0.85, "hardness": 0.85}})), "pattern": "critique", "critics": 1},
                {"id": "balanced.cascade-verifiable", "when": with(json!({"needsAboveRoot": true})), "pattern": "cascade"},
                {"id": "balanced.single", "when": {}, "pattern": "single"},
            ],
        }),
    }
}

const LEVEL_KEYS: [&str; 14] = [
    "version",
    "level",
    "parent",
    "frontierAt",
    "balancedAt",
    "hardFrontierAt",
    "hardBalancedAt",
    "accept",
    "efforts",
    "rules",
    "keep",
    "legs",
    "maxWorkflowDepth",
    "notes",
];
const WHEN_KEYS: [&str; 7] = ["verifiable", "long", "trivial", "needsAboveRoot", "rootBelow", "minRequired", "min"];
const RULE_KEYS: [&str; 8] = ["id", "when", "pattern", "critics", "root", "efforts", "switchGainUsd", "notes"];

/// The keep fields and the numbers they take (`None`: true or false).
const KEEP_KEYS: [(&str, Option<(f64, f64)>); 5] = [
    ("skipDecision", None),
    ("timeoutKeepsPlan", None),
    ("shortFollowUp", Some((0.0, 4000.0))),
    ("switchGainUsd", Some((0.0, 100.0))),
    ("unpricedContext", Some((0.0, 10_000_000.0))),
];

fn leg_keys(leg: &str) -> &'static [&'static str] {
    if leg == "repair" { &["timeoutMs"] } else { &["timeoutMs", "maxTokens"] }
}

fn leg_limits(key: &str) -> (f64, f64) {
    if key == "timeoutMs" { (1000.0, 3_600_000.0) } else { (64.0, 64_000.0) }
}

fn in_range(value: &Value, (low, high): (f64, f64)) -> bool {
    value.as_f64().is_some_and(|number| number.is_finite() && number >= low && number <= high)
}

fn valid_tier(value: &Value) -> bool {
    value.as_str().is_some_and(|tier| rank(tier).is_some())
}

fn id_pattern() -> &'static Regex {
    static ID: OnceLock<Regex> = OnceLock::new();
    ID.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9.-]{0,63}$").expect("a fixed pattern"))
}

/// `JSON.stringify(value)` for what may be missing: "undefined" when it is.
fn shown(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::stringify)
}

fn effort_list_problems(list: &Value, field: &str, bad: &mut dyn FnMut(String, String)) {
    match list.as_array() {
        Some(items) if !items.is_empty() && items.len() <= EFFORT_ORDER.len() => {
            for (index, effort) in items.iter().enumerate() {
                if !effort.as_str().is_some_and(|effort| EFFORT_ORDER.contains(&effort)) {
                    bad(format!("{field}[{index}]"), format!("{} is not one of {}", js::stringify(effort), EFFORT_ORDER.join(", ")));
                }
            }
        }
        _ => bad(field.to_owned(), "is a non-empty list of efforts".to_owned()),
    }
}

/// How many keys `Object.keys(value)` has for what a `when` may be.
fn key_count(value: &Value) -> usize {
    match value {
        Value::Object(fields) => fields.len(),
        Value::Array(items) => items.len(),
        Value::String(text) => js::len(text),
        _ => 0,
    }
}

/// Checks one level's policy. Gives the problems as `field: what is wrong` (none when it is valid).
/// Every field is checked: a misspelled key is an error too, so a typo can never silently turn a
/// rule off.
pub fn validate_policy(policy: &Value, level: &str) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    let mut bad = |field: String, what: String| errors.push(format!("{field}: {what}"));
    let Some(table) = policy.as_object() else {
        return vec!["(root): is not an object".to_owned()];
    };
    for key in table.keys() {
        if !LEVEL_KEYS.contains(&key.as_str()) {
            bad(key.clone(), "is not a policy field".into());
        }
    }
    let version = table.get("version");
    if !version.and_then(Value::as_str).is_some_and(|version| !js::trim(version).is_empty() && js::len(version) <= 64) {
        bad("version".into(), "is a short non-empty string".into());
    }
    if table.get("level").and_then(Value::as_str) != Some(level) {
        bad("level".into(), format!("is {}, expected {}", shown(table.get("level")), js::quoted(level)));
    }
    if !valid_tier(policy.at("parent")) {
        bad("parent".into(), "is fast, balanced or frontier".into());
    }
    for key in ["frontierAt", "balancedAt", "hardFrontierAt", "hardBalancedAt", "accept"] {
        if !policy.at(key).as_f64().is_some_and(|number| (0.0..=1.0).contains(&number)) {
            bad(key.into(), "is a number from 0 to 1".into());
        }
    }
    if let Some(keep) = table.get("keep") {
        match keep.as_object() {
            None => bad("keep".into(), "is an object".into()),
            Some(fields) => {
                for (key, value) in fields {
                    match KEEP_KEYS.iter().find(|(name, _)| name == key) {
                        None => bad(format!("keep.{key}"), format!("is not a keep field ({})", KEEP_KEYS.map(|(name, _)| name).join(", "))),
                        Some((_, None)) if !value.is_boolean() => bad(format!("keep.{key}"), "is true or false".into()),
                        Some((_, Some(range))) if !in_range(value, *range) => {
                            bad(format!("keep.{key}"), format!("is a number from {} to {}", js::number(range.0), js::number(range.1)))
                        }
                        Some(_) => {}
                    }
                }
            }
        }
    }
    if let Some(legs) = table.get("legs") {
        match legs.as_object() {
            None => bad("legs".into(), "is an object of legs".into()),
            Some(legs) => {
                for (leg, budget) in legs {
                    if !LEG_ROLES.contains(&leg.as_str()) {
                        bad(format!("legs.{leg}"), format!("is not a leg ({})", LEG_ROLES.join(", ")));
                        continue;
                    }
                    let Some(budget) = budget.as_object() else {
                        bad(format!("legs.{leg}"), "is an object with timeoutMs and/or maxTokens".into());
                        continue;
                    };
                    for (key, value) in budget {
                        if !leg_keys(leg).contains(&key.as_str()) {
                            let note = if leg == "repair" { " (a repair is a full turn: only its time is budgeted)" } else { "" };
                            bad(format!("legs.{leg}.{key}"), format!("is not {}{note}", leg_keys(leg).join(" or ")));
                        } else if whole(value).is_none() || !in_range(value, leg_limits(key)) {
                            let (low, high) = leg_limits(key);
                            bad(format!("legs.{leg}.{key}"), format!("is a whole number from {} to {}", js::number(low), js::number(high)));
                        }
                    }
                }
            }
        }
    }
    if let Some(depth) = table.get("maxWorkflowDepth")
        && !whole(depth).is_some_and(|depth| (1..=MAX_DEPTH).contains(&depth))
    {
        bad("maxWorkflowDepth".into(), format!("is a whole number from 1 to {MAX_DEPTH}"));
    }
    match table.get("efforts").and_then(Value::as_object) {
        None => bad("efforts".into(), "is an object of roles".into()),
        Some(efforts) => {
            for key in efforts.keys() {
                if !ROLES.contains(&key.as_str()) {
                    bad(format!("efforts.{key}"), "is not a role".into());
                }
            }
            for role in ROLES {
                let Some(row) = efforts.get(role).and_then(Value::as_object) else {
                    bad(format!("efforts.{role}"), "is missing".into());
                    continue;
                };
                for key in row.keys() {
                    if key != "low" && key != "high" {
                        bad(format!("efforts.{role}.{key}"), "is not low or high".into());
                    }
                }
                for key in ["low", "high"] {
                    effort_list_problems(row.at(key), &format!("efforts.{role}.{key}"), &mut bad);
                }
            }
        }
    }
    match table.get("rules").and_then(Value::as_array).filter(|rules| !rules.is_empty() && rules.len() <= 32) {
        None => bad("rules".into(), "is a list of 1 to 32 rules".into()),
        Some(rules) => {
            let mut ids: Vec<&str> = Vec::new();
            for (index, rule) in rules.iter().enumerate() {
                let at = format!("rules[{index}]");
                let Some(fields) = rule.as_object() else {
                    bad(at, "is not an object".into());
                    continue;
                };
                for key in fields.keys() {
                    if !RULE_KEYS.contains(&key.as_str()) {
                        bad(format!("{at}.{key}"), "is not a rule field".into());
                    }
                }
                if let Some(gain) = fields.get("switchGainUsd")
                    && !in_range(gain, (0.0, 100.0))
                {
                    bad(format!("{at}.switchGainUsd"), "is a number from 0 to 100".into());
                }
                if let Some(root) = fields.get("root")
                    && !valid_tier(root)
                {
                    bad(format!("{at}.root"), "is fast, balanced or frontier".into());
                }
                if let Some(efforts) = fields.get("efforts") {
                    match efforts.as_object() {
                        None => bad(format!("{at}.efforts"), "is an object of roles".into()),
                        Some(roles) => {
                            for (role, row) in roles {
                                if !ROLES.contains(&role.as_str()) {
                                    bad(format!("{at}.efforts.{role}"), "is not a role".into());
                                    continue;
                                }
                                match row.as_object().filter(|row| !row.is_empty()) {
                                    None => bad(format!("{at}.efforts.{role}"), "is an object with low and/or high".into()),
                                    Some(row) => {
                                        for (key, list) in row {
                                            if key != "low" && key != "high" {
                                                bad(format!("{at}.efforts.{role}.{key}"), "is not low or high".into());
                                            } else {
                                                effort_list_problems(list, &format!("{at}.efforts.{role}.{key}"), &mut bad);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                let id = fields.get("id").and_then(Value::as_str).filter(|id| id_pattern().is_match(id));
                match id {
                    None => bad(format!("{at}.id"), "is a short lowercase id".into()),
                    Some(id) if ids.contains(&id) => bad(format!("{at}.id"), format!("{} is used twice", js::quoted(id))),
                    Some(id) => ids.push(id),
                }
                let pattern = rule.at("pattern").as_str().filter(|pattern| PATTERNS.contains(pattern));
                if pattern.is_none() {
                    bad(format!("{at}.pattern"), format!("is one of {}", PATTERNS.join(", ")));
                }
                let critics = rule.at("critics");
                if rule.text("pattern") == Some("critique") && !whole(critics).is_some_and(|critics| (1..=MAX_CRITICS).contains(&critics)) {
                    bad(format!("{at}.critics"), format!("is 1 to {MAX_CRITICS} for Critique"));
                }
                if rule.text("pattern") != Some("critique") && fields.contains_key("critics") {
                    bad(format!("{at}.critics"), "is only for Critique".into());
                }
                // Workflows only where checks pay: Cascade and Critique need a verifiable, long turn.
                if rule.text("pattern") != Some("single") && (!rule.at("when").yes("verifiable") || !rule.at("when").yes("long")) {
                    bad(
                        format!("{at}.when"),
                        format!("a {} rule needs verifiable: true and long: true", rule.get("pattern").map_or_else(|| "undefined".to_owned(), js::string)),
                    );
                }
                let Some(when) = rule.at("when").as_object() else {
                    bad(format!("{at}.when"), "is an object".into());
                    continue;
                };
                for key in when.keys() {
                    if !WHEN_KEYS.contains(&key.as_str()) {
                        bad(format!("{at}.when.{key}"), "is not a rule input".into());
                    }
                }
                for key in ["verifiable", "long", "trivial", "needsAboveRoot"] {
                    if when.get(key).is_some_and(|value| !value.is_boolean()) {
                        bad(format!("{at}.when.{key}"), "is true or false".into());
                    }
                }
                for key in ["rootBelow", "minRequired"] {
                    if when.get(key).is_some_and(|value| !valid_tier(value)) {
                        bad(format!("{at}.when.{key}"), "is fast, balanced or frontier".into());
                    }
                }
                if let Some(min) = when.get("min") {
                    match min.as_object() {
                        None => bad(format!("{at}.when.min"), "is an object of dims".into()),
                        Some(dims) => {
                            for (dim, bar) in dims {
                                if !POLICY_DIMS.contains(&dim.as_str()) {
                                    bad(format!("{at}.when.min.{dim}"), format!("is not a capability dim ({})", POLICY_DIMS.join(", ")));
                                } else if !bar.as_f64().is_some_and(|bar| (0.0..=1.0).contains(&bar)) {
                                    bad(format!("{at}.when.min.{dim}"), "is a number from 0 to 1".into());
                                }
                            }
                        }
                    }
                }
            }
            if let Some(last) = rules.last()
                && (last.text("pattern") != Some("single") || key_count(last.at("when")) > 0)
            {
                bad(format!("rules[{}]", rules.len() - 1), "the last rule is a catch-all Single (when: {})".into());
            }
            if level == "lite" && rules.iter().any(|rule| rule.text("pattern") == Some("critique")) {
                bad("rules".into(), "Lite never runs Critique".into());
            }
        }
    }
    errors
}

/// Why a policy file couldn't be read.
pub enum Unread {
    Missing,
    Unreadable(String),
}

/// The policy tables from a source of `<level>.json` texts. A level whose file is missing, doesn't
/// parse or fails a check keeps its built-in table, and `log` gets one line naming the file and the
/// first fields at fault. Never fails.
pub fn load_policies(file_of: impl Fn(&str) -> String, read: impl Fn(&str) -> Result<String, Unread>, log: &mut dyn FnMut(String)) -> Value {
    let mut out = Map::new();
    for level in LEVELS {
        let file = file_of(level);
        let text = match read(level) {
            Ok(text) => text,
            Err(Unread::Missing) => {
                log(format!("Botkins Router policy {file}: missing; using the built-in {level} table."));
                out.insert(level.into(), builtin(level));
                continue;
            }
            Err(Unread::Unreadable(why)) => {
                log(format!("Botkins Router policy {file}: doesn't parse ({why}); using the built-in {level} table."));
                out.insert(level.into(), builtin(level));
                continue;
            }
        };
        let policy: Value = match serde_json::from_str(&text) {
            Ok(policy) => policy,
            Err(error) => {
                log(format!("Botkins Router policy {file}: doesn't parse ({error}); using the built-in {level} table."));
                out.insert(level.into(), builtin(level));
                continue;
            }
        };
        let errors = validate_policy(&policy, level);
        if errors.is_empty() {
            out.insert(level.into(), policy);
        } else {
            let more = if errors.len() > 5 { format!("; and {} more", errors.len() - 5) } else { String::new() };
            log(format!("Botkins Router policy {file}: {}{more}; using the built-in {level} table.", errors[..errors.len().min(5)].join("; ")));
            out.insert(level.into(), builtin(level));
        }
    }
    Value::Object(out)
}

const SHIPPED: [(&str, &str); 3] = [
    ("lite", include_str!("../../../../desktop/desktop/router-policy/lite.json")),
    ("balanced", include_str!("../../../../desktop/desktop/router-policy/balanced.json")),
    ("ultra", include_str!("../../../../desktop/desktop/router-policy/ultra.json")),
];

/// The live tables: the shipped `router-policy/*.json`, or the folder named by
/// `BOTKINS_ROUTER_POLICY_DIR` to try a policy without a rebuild. Checked once.
pub fn levels() -> &'static Value {
    static LEVELS_NOW: OnceLock<Value> = OnceLock::new();
    LEVELS_NOW.get_or_init(|| {
        let mut log = |line: String| tracing::error!("{line}");
        match std::env::var("BOTKINS_ROUTER_POLICY_DIR").ok().filter(|dir| !dir.is_empty()) {
            Some(dir) => load_from_dir(Path::new(&dir), &mut log),
            None => load_policies(
                |level| format!("router-policy/{level}.json"),
                |level| SHIPPED.iter().find(|(name, _)| *name == level).map(|(_, text)| (*text).to_owned()).ok_or(Unread::Missing),
                &mut log,
            ),
        }
    })
}

/// The tables of a folder of `<level>.json` files.
pub fn load_from_dir(dir: &Path, log: &mut dyn FnMut(String)) -> Value {
    load_policies(
        |level| dir.join(format!("{level}.json")).display().to_string(),
        |level| {
            std::fs::read_to_string(dir.join(format!("{level}.json"))).map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound => Unread::Missing,
                _ => Unread::Unreadable(error.to_string()),
            })
        },
        log,
    )
}

/// The table of a level, or the balanced one for a level that isn't one.
pub fn table(level: &str) -> &'static Value {
    let all = levels();
    all.get(level).unwrap_or_else(|| all.at("balanced"))
}

/// A level's keep-by-default settings, with the defaults for what its table leaves out.
pub fn keep_of(table: &Value) -> Value {
    let mut keep = default_keep();
    if let Some(own) = table.object("keep") {
        for (key, value) in own {
            keep.put(key, value.clone());
        }
    }
    keep
}

/// One leg's budget at a level: `{ timeoutMs, maxTokens? }`, the table's own over the defaults.
pub fn leg_budget(table: &Value, leg: &str) -> Value {
    let mut budget = default_leg(leg);
    if let Some(own) = table.at("legs").at(leg).as_object() {
        for (key, value) in own {
            budget.put(key, value.clone());
        }
    }
    budget
}

/// The depth from which delegated work runs Single at a level.
pub fn workflow_depth_of(table: &Value) -> i64 {
    let depth = if table.has("maxWorkflowDepth") && !table.at("maxWorkflowDepth").is_null() {
        js::to_number(table.at("maxWorkflowDepth"))
    } else {
        DEFAULT_WORKFLOW_DEPTH as f64
    };
    depth.min(MAX_DEPTH as f64) as i64
}
