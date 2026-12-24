//! The checks of settings that other JavaScript modules keep and `preferences.mjs` uses:
//! hold-to-dictate (hold-dictate.mjs), the Proactive agent (proactive-settings.mjs), workspace
//! pruning (workspace-prune.mjs), delegation rules (orchestration.mjs), the Chromium flags
//! (browser/chromium.mjs), how often chats are named (summaries.mjs), the number of changes per
//! review (hill-climber.mjs), the harness list (harness/index.mjs) and the Mac tools (mactools.mjs).

use bk_base::{Json, Map, Result, Value, js, json, refuse};

use crate::util::{integer, plain};

// ── hold to dictate ─────────────────────────────────────────────────────────────────────────────

/// The key held to dictate until the person picks another.
pub const DEFAULT_HOLD_KEY: &str = "right-option";
/// The keys that can be held to dictate.
pub const HOLD_KEYS: [&str; 7] = ["right-option", "left-option", "fn", "right-command", "right-control", "f5", "option-space"];

/// The keys a person can hold by the code macOS has for them, in the order they are shown (hold-keys.mjs).
const KEY_CODES: [u16; 88] = [
    // Control, Option, Shift and Command, left and right.
    59, 62, 58, 61, 56, 60, 55, 54, // F1 to F20.
    122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90, // A to Z.
    0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6, // 0 to 9.
    29, 18, 19, 20, 21, 23, 22, 26, 28, 25, // Space, Tab, Return, the two deletes, and where the cursor goes.
    49, 48, 36, 51, 117, 115, 119, 116, 121, 123, 124, 125, 126, // The signs.
    50, 27, 24, 33, 30, 42, 41, 39, 43, 47, 44,
];
const MODIFIERS: usize = 8;
const FUNCTION_KEYS: usize = 20;
const MAX_HOLD_KEYS: usize = 4;
const HOLD_KEY_RULE: &str = "Use Control, Option, Shift or Command, alone or with another key, or a function key.";

/// A person's own keys ("keys:58+2" is Left Option and D) as they are saved, when they can be held to dictate.
fn own_hold_key(key: &str) -> Option<String> {
    let mut places = Vec::new();
    for code in key.strip_prefix("keys:")?.split('+') {
        if !(1..=3).contains(&code.len()) || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let code: u16 = code.parse().ok()?;
        places.push(KEY_CODES.iter().position(|known| *known == code)?);
    }
    places.sort_unstable();
    places.dedup();
    let plain = places.iter().filter(|place| **place >= MODIFIERS).count();
    // A plain letter would type itself all day, and one other key is what a listener can tell apart in a hold. Shift alone
    // makes a capital of it.
    let holds =
        places.iter().any(|place| (*place < MODIFIERS && !matches!(KEY_CODES[*place], 56 | 60)) || (MODIFIERS..MODIFIERS + FUNCTION_KEYS).contains(place));
    if places.len() > MAX_HOLD_KEYS || plain > 1 || (plain == 1 && !holds) {
        return None;
    }
    let codes: Vec<String> = places.iter().map(|place| KEY_CODES[*place].to_string()).collect();
    Some(format!("keys:{}", codes.join("+")))
}

/// The key as it is saved, or nothing when it can't be one.
fn hold_key(key: &Value) -> Option<String> {
    let key = key.as_str()?;
    if HOLD_KEYS.contains(&key) { Some(key.to_owned()) } else { own_hold_key(key) }
}

/// Hold-to-dictate as it starts: off.
pub fn default_hold_dictate() -> Value {
    json!({"enabled": false, "key": DEFAULT_HOLD_KEY})
}

/// Checks hold-to-dictate against what it is (`current`). `None` is nothing to change.
pub fn hold_dictate_field(value: Option<&Value>, current: &Value) -> Result<Value> {
    let current_key = if current.at("key").is_null() { current.at("holdKey") } else { current.at("key") };
    let base_enabled = current.flag("enabled").unwrap_or(false);
    let base_key = hold_key(current_key).unwrap_or_else(|| DEFAULT_HOLD_KEY.to_owned());
    let Some(value) = value else { return Ok(json!({"enabled": base_enabled, "key": base_key})) };
    let Some(fields) = value.as_object().filter(|_| plain(value)) else { refuse!("Hold-to-dictate settings must be an object.") };
    if let Some(unknown) = fields.keys().find(|field| !matches!(field.as_str(), "enabled" | "key" | "holdKey")) {
        refuse!("Unknown hold-to-dictate setting \"{unknown}\".");
    }
    let enabled = if fields.has("enabled") { fields.at("enabled").clone() } else { Value::Bool(base_enabled) };
    let Some(enabled) = enabled.as_bool() else { refuse!("Hold-to-dictate enabled must be true or false.") };
    let raw_key = if fields.has("key") { Some(fields.at("key")) } else { fields.get("holdKey") };
    let Some(key) = raw_key.map_or(Some(base_key), hold_key) else { refuse!("Choose one of the supported hold keys. {HOLD_KEY_RULE}") };
    Ok(json!({"enabled": enabled, "key": key}))
}

// ── the Proactive agent ─────────────────────────────────────────────────────────────────────────

/// The Proactive agent's computer-wide switch before anyone changes it.
pub fn default_proactive() -> Value {
    json!({"enabled": true, "bots": {}})
}

/// The computer's Proactive switch, checked whole. A bot's own settings are not changed here.
pub fn proactive_field(value: &Value, current: &Value) -> Result<Value> {
    if !plain(value) {
        refuse!("Invalid Proactive agent setting");
    }
    if let Some(unknown) = value.as_object().into_iter().flat_map(|map| map.keys()).find(|key| key.as_str() != "enabled") {
        refuse!("Unknown Proactive agent setting: {unknown}. A bot's own settings are changed on its profile.");
    }
    let enabled = if value.has("enabled") && !value.at("enabled").is_null() {
        value.at("enabled").clone()
    } else if !current.at("enabled").is_null() {
        current.at("enabled").clone()
    } else {
        Value::Bool(true)
    };
    let Some(enabled) = enabled.as_bool() else { refuse!("Choose on or off") };
    let bots = if plain(current.at("bots")) { current.at("bots").clone() } else { json!({}) };
    Ok(json!({"enabled": enabled, "bots": bots}))
}

// ── workspace pruning ───────────────────────────────────────────────────────────────────────────

const PRUNE_MODES: [&str; 2] = ["trim", "delete"];
const DEFAULT_KEEP_DAYS: i64 = 30;
const MIN_KEEP_DAYS: i64 = 1;
const MAX_KEEP_DAYS: i64 = 3650;

/// Automatic pruning as it starts: off.
pub fn default_workspace_prune() -> Value {
    json!({"auto": false, "keepDays": DEFAULT_KEEP_DAYS, "mode": "trim"})
}

/// Checks automatic workspace pruning. Nothing or null keeps what it is.
pub fn workspace_prune_field(value: Option<&Value>, current: &Value) -> Result<Value> {
    let keep = integer(current.at("keepDays")).filter(|days| (MIN_KEEP_DAYS..=MAX_KEEP_DAYS).contains(days)).unwrap_or(DEFAULT_KEEP_DAYS);
    let mode = current.text("mode").filter(|mode| PRUNE_MODES.contains(mode)).unwrap_or("trim");
    let mut base = json!({"auto": current.flag("auto").unwrap_or(false), "keepDays": keep, "mode": mode});
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(base) };
    let Some(fields) = value.as_object().filter(|_| plain(value)) else { refuse!("Invalid workspace prune setting") };
    for key in fields.keys() {
        if !matches!(key.as_str(), "auto" | "keepDays" | "mode") {
            refuse!("Unknown workspace prune setting: {key}");
        }
    }
    if fields.has("auto") {
        let Some(auto) = fields.at("auto").as_bool() else { refuse!("Choose on or off for automatic workspace pruning.") };
        base["auto"] = auto.into();
    }
    if fields.has("keepDays") {
        let days = fields.at("keepDays");
        if !integer(days).is_some_and(|days| (MIN_KEEP_DAYS..=MAX_KEEP_DAYS).contains(&days)) {
            refuse!("Keep days must be a whole number from {MIN_KEEP_DAYS} to {MAX_KEEP_DAYS}.");
        }
        base["keepDays"] = days.clone();
    }
    if fields.has("mode") {
        let mode = fields.at("mode");
        if !mode.as_str().is_some_and(|mode| PRUNE_MODES.contains(&mode)) {
            refuse!("Choose trim or delete for workspace prune mode.");
        }
        base["mode"] = mode.clone();
    }
    Ok(base)
}

// ── how chats are named, changes per review ─────────────────────────────────────────────────────

/// Turns between a chat's summaries unless the person chose.
pub const AUTO_SUMMARIZE_DEFAULT: i64 = 10;
const AUTO_SUMMARIZE_MIN: i64 = 5;
const AUTO_SUMMARIZE_MAX: i64 = 30;

/// A choice of how often chats are named: 0 (off), or 5 to 30 turns.
pub fn auto_summarize_field(value: &Value) -> Result<Value> {
    if integer(value) == Some(0) || integer(value).is_some_and(|turns| (AUTO_SUMMARIZE_MIN..=AUTO_SUMMARIZE_MAX).contains(&turns)) {
        return Ok(value.clone());
    }
    refuse!("Choose off, or every {AUTO_SUMMARIZE_MIN} to {AUTO_SUMMARIZE_MAX} turns.")
}

/// A number of changes per review: a whole number from 1 to 10.
pub fn max_changes_field(value: &Value) -> Result<Value> {
    if !integer(value).is_some_and(|count| (1..=10).contains(&count)) {
        refuse!("Changes per review is a whole number from 1 to 10.");
    }
    Ok(value.clone())
}

// ── the harness ─────────────────────────────────────────────────────────────────────────────────

/// The harnesses, in the order they give way to each other.
pub const HARNESSES: [&str; 4] = ["botkins", "pi", "provider", "copilot"];
/// What runs a turn unless the person chose.
pub const DEFAULT_HARNESS: &str = "botkins";
/// The default before Botkins.
pub const EARLIER_DEFAULT_HARNESS: &str = "pi";

/// A saved harness made whole: anything unknown (retired "omp" too) is the usual one.
pub fn harness_field(value: &Value) -> &'static str {
    HARNESSES.iter().copied().find(|id| value.as_str() == Some(id)).unwrap_or(DEFAULT_HARNESS)
}

// ── Chromium flags ──────────────────────────────────────────────────────────────────────────────

const EXTRA_CHROMIUM_ARGS_MAX: usize = 2000;
const BLOCKED_EXTRA_FLAGS: [&str; 27] = [
    "--remote-debugging-port",
    "--remote-debugging-address",
    "--remote-debugging-pipe",
    "--remote-allow-origins",
    "--user-data-dir",
    "--profile-directory",
    "--load-extension",
    "--disable-extensions-except",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-web-security",
    "--allow-running-insecure-content",
    "--ignore-certificate-errors",
    "--ignore-certificate-errors-spki-list",
    "--user-agent",
    "--headless",
    "--password-store",
    "--proxy-server",
    "--proxy-pac-url",
    "--host-resolver-rules",
    "--host-rules",
    "--enable-automation",
    "--renderer-cmd-prefix",
    "--gpu-launcher",
    "--utility-cmd-prefix",
    "--browser-subprocess-path",
    "--js-flags",
];

/// Whether a flag reads `--name` or `--name=value`.
fn looks_like_flag(flag: &str) -> bool {
    let Some(rest) = flag.strip_prefix("--") else { return false };
    let (name, value) = match rest.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (rest, None),
    };
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
        && value.is_none_or(|value| !value.chars().any(js::is_space))
}

/// The first flag of a list of Chromium flags that may not be used, with the reason.
fn rejected_flag(text: &str) -> Option<(String, &'static str)> {
    for raw in text.split(js::is_space) {
        let flag = js::trim(raw);
        if flag.is_empty() {
            continue;
        }
        if !looks_like_flag(flag) {
            return Some((flag.to_owned(), "not a --flag"));
        }
        let name = flag.split('=').next().unwrap_or(flag).to_lowercase();
        if BLOCKED_EXTRA_FLAGS.contains(&name.as_str()) {
            return Some((flag.to_owned(), "not allowed: it weakens the built-in browser's isolation"));
        }
    }
    None
}

/// Checks the extra Chromium flags of the built-in browser. Gives them trimmed.
pub fn validate_extra_chromium_args(value: &Value) -> Result<String> {
    let Some(text) = value.as_str().filter(|text| js::len(text) <= EXTRA_CHROMIUM_ARGS_MAX) else {
        refuse!("Use up to {EXTRA_CHROMIUM_ARGS_MAX} characters of Chromium flags.")
    };
    if let Some((flag, reason)) = rejected_flag(text) {
        refuse!("Chromium flag {flag} is {reason}.");
    }
    Ok(js::trim(text).to_owned())
}

// ── the Mac tools ───────────────────────────────────────────────────────────────────────────────

/// The tools of a Mac.
pub const MAC_TOOLS: [&str; 2] = ["imessage", "mail"];
/// What a Mac tool may do.
pub const MAC_LEVELS: [&str; 3] = ["off", "read", "interact"];

/// The iMessage and Mail choice made whole: both tools, off unless saved as a known level.
pub fn mac_tools_field(value: &Value) -> Value {
    let mut out = Map::new();
    for tool in MAC_TOOLS {
        let level = value.text(tool).filter(|level| MAC_LEVELS.contains(level)).unwrap_or("off");
        out.insert(tool.into(), level.into());
    }
    Value::Object(out)
}

// ── delegation rules ────────────────────────────────────────────────────────────────────────────

const ROLES: [&str; 8] = ["subagent", "teammate", "task", "pipeline", "draft", "review", "revise", "escalate"];
const RULE_SCOPE: [&str; 6] = ["provider", "model", "family", "role", "botId", "workType"];
const RULE_CHOICES: [&str; 3] = ["preferredModel", "defaultEffort", "allowedEfforts"];

fn is_token(value: &Value) -> bool {
    value.as_str().is_some_and(|text| js::len(text) >= 1 && js::len(text) <= 160 && text.chars().all(|c| c.is_ascii_alphanumeric() || "_./:@+~-".contains(c)))
}

fn is_effort(value: &Value) -> bool {
    is_token(value) && value.as_str().is_some_and(|text| js::len(text) <= 20)
}

/// Who changed a delegation rule: a bot, by its id and name.
pub struct RuleAuthor<'a> {
    pub id: &'a str,
    pub name: &'a str,
}

/// Checks the owner's delegation rules, as saved and as sent by Settings.
///
/// `previous` is what is saved. A rule that has not changed keeps the stamp the host gave it, and
/// stamps that arrive from outside are dropped unless `restore` says the list is the host's own
/// saved one. `now` stamps a rule that `author` wrote.
pub fn orchestration_rules(value: &Value, previous: &[Value], restore: bool, author: Option<&RuleAuthor>, now: i64) -> Result<Value> {
    fn fail(why: &str) -> bk_base::Error {
        bk_base::Error::new(format!("Orchestration rule: {why}"))
    }
    let Some(list) = value.as_array().filter(|list| list.len() <= 64) else { return Err(fail("use an array of up to 64 rules.")) };
    let mut ids: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for raw in list {
        let id = raw.at("id");
        let unique = plain(raw) && is_token(id) && id.as_str().is_some_and(|id| !ids.contains(&id));
        if !unique {
            return Err(fail("each rule needs a unique ID."));
        }
        ids.extend(id.as_str());
        let mut rule = crate::util::without(raw.as_object().unwrap_or(&Map::new()), &["by", "updatedAt"]);
        for (key, held) in &rule {
            if !(key == "id" || key == "enabled" || RULE_SCOPE.contains(&key.as_str()) || RULE_CHOICES.contains(&key.as_str())) {
                return Err(fail("unknown field."));
            }
            if key == "enabled" {
                if !held.is_boolean() {
                    return Err(fail("enabled must be a boolean."));
                }
            } else if key == "allowedEfforts" {
                let efforts = held.as_array();
                let distinct = efforts.is_some_and(|efforts| efforts.iter().enumerate().all(|(at, effort)| !efforts[..at].contains(effort)));
                if !efforts.is_some_and(|efforts| !efforts.is_empty() && efforts.len() <= 32 && efforts.iter().all(is_effort)) || !distinct {
                    return Err(fail("choose 1 to 32 distinct efforts."));
                }
            } else if !is_token(held) {
                return Err(fail(&format!("use a short identifier for {key}.")));
            }
        }
        let truthy = |key: &str| rule.get(key).is_some_and(bk_base::json::truthy);
        if truthy("role") && !rule.get("role").and_then(Value::as_str).is_some_and(|role| ROLES.contains(&role)) {
            return Err(fail("unknown delegated role."));
        }
        if truthy("model") && truthy("family") {
            return Err(fail("choose an exact model or a family, not both."));
        }
        if truthy("preferredModel") {
            let preferred = rule.get("preferredModel").and_then(Value::as_str).unwrap_or_default();
            let slash = preferred.find('/');
            if !slash.is_some_and(|at| at > 0 && at + 1 < preferred.len()) {
                return Err(fail("use provider/model for the preferred model."));
            }
        }
        if truthy("defaultEffort") {
            let default = rule.get("defaultEffort").cloned().unwrap_or(Value::Null);
            let allowed = rule.get("allowedEfforts").and_then(Value::as_array);
            if !is_effort(&default) || allowed.is_some_and(|allowed| !allowed.contains(&default)) {
                return Err(fail("the default effort must be allowed."));
            }
        }
        if !RULE_CHOICES.iter().any(|key| truthy(key)) {
            return Err(fail("choose a preferred model, default effort or allowed efforts."));
        }
        let prior = previous.iter().find(|prior| prior.at("id") == id);
        if let Some(prior) = prior {
            let content = crate::util::without(prior.as_object().unwrap_or(&Map::new()), &["by", "updatedAt"]);
            if content == rule {
                out.push(prior.clone());
                continue;
            }
        }
        let by = raw.at("by");
        let stamped = restore && by.text("kind") == Some("bot") && is_token(by.at("id")) && raw.at("updatedAt").as_i64().is_some();
        if stamped {
            let mut from = Map::new();
            from.insert("kind".into(), "bot".into());
            from.insert("id".into(), by.at("id").clone());
            if let Some(name) = by.text("name") {
                from.insert("name".into(), js::head(name, 80).into());
            }
            rule.insert("by".into(), Value::Object(from));
            rule.insert("updatedAt".into(), raw.at("updatedAt").clone());
        } else if let Some(author) = author {
            rule.insert("by".into(), json!({"kind": "bot", "id": author.id, "name": author.name}));
            rule.insert("updatedAt".into(), now.into());
        }
        out.push(Value::Object(rule));
    }
    Ok(Value::Array(out))
}
