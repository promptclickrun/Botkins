//! Who may use what on a paired phone ("device-policy-v1"): the phone's own choices, per source, with
//! narrower limits for single bots. Follows mobile/link-host/device-policy.mjs.
//!
//! The phone keeps the whole policy and sends each computer its own slice (`link.device.sources`); a
//! computer from before gets only the old switches (`legacy_sources`). Both ends resolve the same policy
//! at execution, deny-first: a missing or unreadable choice is Off, a limit for a bot can only narrow the
//! phone's choice, and a caller whose identity is incomplete gets the narrowest limit it could match.

use bk_base::{Map, Value, js};
use sha2::{Digest, Sha256};

use crate::dynamic::{D, property};

/// A computer that resolves this policy and asks before each use ("Ask each time").
pub const DEVICE_POLICY_CAPABILITY: &str = "device-policy-v1";
/// The version a saved policy must say.
pub const POLICY_VERSION: i64 = 2;
/// Every choice a source can have, narrowest first. A source offers only those it supports (`choices_of`).
pub const CHOICES: [&str; 4] = ["off", "ask", "read", "interact"];
/// A standing grant for this long after "Allow for this session", at most.
pub const SESSION_GRANT_MS: u64 = 10 * 60_000;
/// A one-use approval must be used this soon after it was given.
pub const ONCE_GRANT_MS: u64 = 60_000;
const MAX_OVERRIDES: usize = 400;
const MAX_ID: usize = 200;

/// What a source supports. `levels`: the standing levels some tool needs. `session`: a source whose use is
/// sensitive while it lasts, so an approval may be kept for a short session. `ask_only`: no standing grant at
/// all, only Ask each time. `final_consent`: the person still confirms the last step on the phone.
/// `capability`: both the computer and the phone must name it before the source is offered.
#[derive(Clone, Copy, Debug)]
pub struct SourceRule {
    /// Name of the setting.
    pub name: &'static str,
    /// Levels from least to most permissive.
    pub levels: &'static [&'static str],
    /// Whether the setting lasts for one session.
    pub session: bool,
    /// Whether the setting only allows ask-first.
    pub ask_only: bool,
    /// Level that needs a final consent, if any.
    pub final_consent: Option<&'static str>,
    /// Capability the setting needs, if any.
    pub capability: Option<&'static str>,
}

const fn rule(name: &'static str, levels: &'static [&'static str]) -> SourceRule {
    SourceRule { name, levels, session: false, ask_only: false, final_consent: None, capability: None }
}

/// The sources, in the order the policy lists them.
pub const SOURCE_RULES: [SourceRule; 12] = [
    rule("alarms", &["read", "interact"]),
    rule("calendar", &["read", "interact"]),
    SourceRule { capability: Some("device-reminders-v1"), ..rule("reminders", &["read", "interact"]) },
    SourceRule { capability: Some("device-homekit-v1"), ..rule("homekit", &["read", "interact"]) },
    rule("contacts", &["read", "interact"]),
    rule("health", &["read", "interact"]),
    // Interact is the phone's "Always": the phone also reads location in the background. Phones send
    // computers read at most, so older computers keep offering phone_location.
    SourceRule { session: true, ..rule("location", &["read", "interact"]) },
    rule("photos", &["read", "interact"]),
    rule("music", &["read", "interact"]),
    SourceRule { final_consent: Some("send"), ..rule("mail", &["interact"]) },
    // Compose only: a bot fills in a message, the person sends it from the system sheet.
    SourceRule { final_consent: Some("send"), capability: Some("device-messages-v1"), ..rule("messages", &["interact"]) },
    // One individual screen session at a time, each started by the person.
    SourceRule { session: true, ask_only: true, final_consent: Some("screen-session"), capability: Some("device-screen-v1"), ..rule("screen", &["read"]) },
];

/// The names of the sources, in order.
pub const POLICY_SOURCES: [&str; 12] =
    ["alarms", "calendar", "reminders", "homekit", "contacts", "health", "location", "photos", "music", "mail", "messages", "screen"];

fn rule_of(source: &str) -> Option<&'static SourceRule> {
    SOURCE_RULES.iter().find(|rule| rule.name == source)
}

/// What a choice allows: the highest level, and whether each use is asked first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Decision {
    /// "off", "read" or "interact".
    pub level: &'static str,
    /// Whether the person must be asked first.
    pub ask: bool,
}

/// Nothing is allowed.
pub const OFF: Decision = Decision { level: "off", ask: false };

impl Decision {
    /// As the app keeps it: `{ level, ask }`.
    pub fn to_value(self) -> Value {
        bk_base::json!({ "level": self.level, "ask": self.ask })
    }
}

fn rank(level: &str) -> Option<u8> {
    match level {
        "off" => Some(0),
        "read" => Some(1),
        "interact" => Some(2),
        _ => None,
    }
}

/// Whether a source can be offered: known, and every capability it needs is named by both ends.
pub fn source_available(source: &str, capability_lists: &[Option<&Value>]) -> bool {
    let Some(rule) = rule_of(source) else {
        return false;
    };
    rule.capability.is_none_or(|capability| capability_lists.iter().all(|list| D(*list).includes_str(capability)))
}

/// The choices a source offers, narrowest first.
pub fn choices_of(source: &str) -> Vec<&'static str> {
    let Some(rule) = rule_of(source) else {
        return Vec::new();
    };
    let mut out = vec!["off", "ask"];
    if !rule.ask_only {
        out.extend(rule.levels);
    }
    out
}

/// A choice as what it allows: the highest level, and whether each use is asked first.
pub fn decision_of(source: &str, choice: Option<&str>) -> Decision {
    let Some(rule) = rule_of(source) else {
        return OFF;
    };
    match choice {
        Some("off") | None => OFF,
        Some(choice) if !choices_of(source).contains(&choice) => OFF,
        Some("ask") => Decision { level: rule.levels[rule.levels.len() - 1], ask: true },
        Some(level) => Decision { level: rule.levels.iter().copied().find(|known| *known == level).unwrap_or("off"), ask: false },
    }
}

/// The narrower of two decisions: the lower level, and asking when either asks.
pub fn meet(a: Decision, b: Decision) -> Decision {
    let level = if rank(a.level) <= rank(b.level) { a.level } else { b.level };
    if level == "off" {
        return OFF;
    }
    Decision { level, ask: a.ask || b.ask }
}

/// Whether a decision lets a tool that needs `level` run (after the approval it may need).
pub fn allows_level(decision: &Decision, level: &str) -> bool {
    rank(decision.level).is_some_and(|have| have >= rank(level).unwrap_or(3)) && level != "off"
}

/// Whether `next` reaches past `before`: a higher level, or no longer asking.
pub fn widens(before: &Decision, next: &Decision) -> bool {
    rank(next.level) > rank(before.level) || (next.level != "off" && before.ask && !next.ask)
}

fn is_number(value: D, expected: i64) -> bool {
    value.0.and_then(Value::as_f64) == Some(expected as f64)
}

fn is_id(value: D) -> bool {
    value.str().is_some_and(|text| !text.is_empty() && js::len(text) <= MAX_ID && !text.chars().any(|c| c <= '\u{1f}'))
}

fn empty_policy(ceiling: Map) -> Value {
    bk_base::json!({ "v": POLICY_VERSION, "ceiling": ceiling, "overrides": [] })
}

/// A policy as it may be kept: `{ v: 2, ceiling, overrides }`, with known sources and supported choices only
/// and Off left out. Anything unreadable is all Off. `hosted` keeps each limit's paired computer (`host`), as
/// the phone does; the computer keeps only its own slice, with no `host`.
pub fn clean_policy(raw: Option<&Value>, hosted: bool) -> Value {
    let raw = D(raw);
    if !raw.truthy() || !raw.object_like() || !is_number(raw.g("v"), POLICY_VERSION) {
        return empty_policy(Map::new());
    }
    let mut ceiling = Map::new();
    let given = if raw.g("ceiling").truthy() && raw.g("ceiling").object_like() { raw.g("ceiling") } else { D::undefined() };
    for rule in &SOURCE_RULES {
        let choice = given.g(rule.name);
        if let Some(choice) = choice.str()
            && choice != "off"
            && choices_of(rule.name).contains(&choice)
        {
            ceiling.insert(rule.name.into(), choice.into());
        }
    }
    let Some(entries) = raw.g("overrides").arr().filter(|entries| entries.len() <= MAX_OVERRIDES) else {
        return migrate_sources(None);
    };
    let mut kept_entries: Vec<(String, Value)> = Vec::new();
    for entry in entries {
        let entry = D::of(entry);
        let source = entry.g("source");
        let valid_choice = entry.g("choice").str().is_some_and(|choice| choices_of(&property(source)).contains(&choice));
        if !entry.truthy() || !entry.object_like() || !is_id(entry.g("agent")) || !is_id(entry.g("person")) || !valid_choice {
            return migrate_sources(None);
        }
        if hosted && !is_id(entry.g("host")) {
            return migrate_sources(None);
        }
        let mut kept = Map::new();
        if hosted {
            kept.insert("host".into(), entry.g("host").0.cloned().unwrap_or(Value::Null));
        }
        for key in ["person", "agent", "source", "choice"] {
            kept.insert(key.into(), entry.g(key).0.cloned().unwrap_or(Value::Null));
        }
        let key = js::stringify(&Value::Array(vec![
            if hosted { kept["host"].clone() } else { "".into() },
            kept["person"].clone(),
            kept["agent"].clone(),
            kept["source"].clone(),
        ]));
        match kept_entries.iter_mut().find(|(held, _)| *held == key) {
            Some(slot) => slot.1 = Value::Object(kept),
            None => kept_entries.push((key, Value::Object(kept))),
        }
    }
    let mut out = Map::new();
    out.insert("v".into(), POLICY_VERSION.into());
    out.insert("ceiling".into(), Value::Object(ceiling.clone()));
    out.insert("overrides".into(), Value::Array(kept_entries.into_iter().map(|(_, entry)| entry).collect()));
    // A v1 control grant promised not to share inventory. Never infer v2 from its level.
    if ceiling.contains_key("calendar") && raw.g("calendarAgenda").is_true() {
        out.insert("calendarAgenda".into(), true.into());
    }
    if ceiling.contains_key("homekit") && raw.g("homekitV2").is_true() {
        out.insert("homekitV2".into(), true.into());
        if ceiling.get("homekit").and_then(Value::as_str) == Some("interact") && raw.g("homeReadback").is_true() {
            out.insert("homeReadback".into(), true.into());
        }
    }
    Value::Object(out)
}

/// The old switches (`{ calendar: "read", … }`, read or interact per source) as a policy. Only levels a source
/// supported become choices, so nothing is granted that wasn't before; the rest is Off.
pub fn migrate_sources(sources: Option<&Value>) -> Value {
    let given = D(sources);
    let mut ceiling = Map::new();
    for rule in &SOURCE_RULES {
        let level = given.g(rule.name);
        if let Some(level) = level.str()
            && (level == "read" || level == "interact")
            && rule.levels.contains(&level)
            && !rule.ask_only
        {
            ceiling.insert(rule.name.into(), level.into());
        }
    }
    empty_policy(ceiling)
}

/// Who is asking, for `resolve`.
#[derive(Clone, Copy, Debug, Default)]
pub struct Who<'a> {
    /// The paired computer's id (the phone's side).
    pub host: Option<&'a Value>,
    /// The bot's id as that computer knows it (never a name).
    pub agent: Option<&'a Value>,
    /// Whose turn it is ("owner" or member ids): a list, or a single `person`.
    pub people: Option<&'a Value>,
    /// The person's record, if there is one.
    pub person: Option<&'a Value>,
}

impl<'a> Who<'a> {
    /// Reads `{ host, agent, people, person }`.
    pub fn of(value: Option<&'a Value>) -> Self {
        let value = D(value);
        Self { host: value.g("host").0, agent: value.g("agent").0, people: value.g("people").0, person: value.g("person").0 }
    }
}

/// What a policy allows one caller for one source. A limit applies when its computer, bot and person match;
/// a field the caller can't name matches every limit, so the narrowest one applies.
pub fn resolve(policy: Option<&Value>, source: &str, who: &Who) -> Decision {
    let policy = D(policy);
    let mut decision = decision_of(source, policy.g("ceiling").g(source).str());
    if decision.level == "off" {
        return OFF;
    }
    let people: Vec<&str> = match D(who.people).arr() {
        Some(list) => list.iter().filter(|person| is_id(D::of(person))).filter_map(Value::as_str).collect(),
        None if !D(who.person).nullish() && is_id(D(who.person)) => D(who.person).str().into_iter().collect(),
        None => Vec::new(),
    };
    let agent = Some(D(who.agent)).filter(|agent| is_id(*agent)).and_then(D::str);
    let host = Some(D(who.host)).filter(|host| is_id(*host)).and_then(D::str);
    for entry in policy.g("overrides").list() {
        let entry = D::of(entry);
        if entry.g("source").str() != Some(source) {
            continue;
        }
        if entry.g("host").defined() && host.is_some() && entry.g("host").str() != host {
            continue;
        }
        if !entry.g("agent").is_str("*") && agent.is_some() && entry.g("agent").str() != agent {
            continue;
        }
        if !entry.g("person").is_str("*") && !people.is_empty() && !entry.g("person").str().is_some_and(|person| people.contains(&person)) {
            continue;
        }
        decision = meet(decision, decision_of(source, entry.g("choice").str()));
    }
    decision
}

/// How far a source reaches at all (ask included): what the OS must allow, and what old views show.
pub fn reach_of(policy: Option<&Value>) -> Map {
    let policy = D(policy);
    let mut out = Map::new();
    for rule in &SOURCE_RULES {
        let decision = decision_of(rule.name, policy.g("ceiling").g(rule.name).str());
        if decision.level != "off" {
            out.insert(rule.name.into(), decision.level.into());
        }
    }
    out
}

/// The sources a computer from before this policy knows.
pub const LEGACY_SOURCES: [&str; 8] = ["alarms", "calendar", "contacts", "health", "location", "photos", "music", "mail"];

/// The switches for a computer from before this policy. It can't ask first, so Ask each time is Off there;
/// the phone still applies each bot's limit when it answers. Only the original sources.
pub fn legacy_sources(policy: Option<&Value>, sources: &[&str]) -> Map {
    let policy = D(policy);
    let mut out = Map::new();
    for source in sources {
        let decision = decision_of(source, policy.g("ceiling").g(source).str());
        if decision.level != "off" && !decision.ask {
            out.insert((*source).into(), decision.level.into());
        }
    }
    out
}

/// One computer's slice of the phone's policy: the device-wide choices and that computer's limits.
pub fn host_policy(policy: Option<&Value>, host: Option<&Value>) -> Value {
    let clean = clean_policy(policy, true);
    let clean = D::of(&clean);
    let mut out = Map::new();
    out.insert("v".into(), POLICY_VERSION.into());
    out.insert("ceiling".into(), clean.g("ceiling").0.cloned().unwrap_or(Value::Null));
    if clean.g("homekitV2").truthy() {
        out.insert("homekitV2".into(), true.into());
    }
    if clean.g("homeReadback").truthy() {
        out.insert("homeReadback".into(), true.into());
    }
    if clean.g("calendarAgenda").truthy() {
        out.insert("calendarAgenda".into(), true.into());
    }
    let overrides = clean
        .g("overrides")
        .list()
        .iter()
        .filter(|entry| D::of(entry).g("host").0 == host)
        .map(|entry| Value::Object(crate::dynamic::spread_without(D::of(entry), &["host"])))
        .collect();
    out.insert("overrides".into(), Value::Array(overrides));
    Value::Object(out)
}

/// A value as JSON with its keys sorted, so the same request reads the same on both ends.
pub fn canonical(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => format!("[{}]", items.iter().map(|item| canonical(Some(item))).collect::<Vec<_>>().join(",")),
        Some(Value::Object(fields)) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.into_iter().map(|key| format!("{}:{}", js::quoted(key), canonical(fields.get(key)))).collect::<Vec<_>>().join(","))
        }
        Some(other) => js::stringify(other),
        None => "null".to_owned(),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sorted_ids(people: Option<&Value>) -> Value {
    let mut ids: Vec<String> = match people {
        Some(Value::Array(list)) => list.iter().filter(|person| is_id(D::of(person))).filter_map(|person| person.as_str().map(str::to_owned)).collect(),
        Some(Value::String(text)) => text.chars().map(String::from).filter(|person| is_id(D::of(&Value::from(person.as_str())))).collect(),
        _ => Vec::new(),
    };
    ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Value::Array(ids.into_iter().map(Value::from).collect())
}

fn or_null(value: D) -> Value {
    if value.nullish() { Value::Null } else { value.0.cloned().unwrap_or(Value::Null) }
}

/// The fingerprint of one proposed use: the phone, the tool, its exact arguments, the bot and the people. A
/// one-use approval names it, and the phone checks it again, so changed arguments, another bot or another
/// phone can't use it. `request` is `{ deviceId, tool, args, agent, people }`.
pub fn action_digest(request: &Value) -> String {
    let request = D::of(request);
    let mut body = Map::new();
    body.insert("v".into(), 1.into());
    body.insert("d".into(), or_null(request.g("deviceId")));
    body.insert("t".into(), or_null(request.g("tool")));
    body.insert("a".into(), if request.g("args").nullish() { Value::Object(Map::new()) } else { request.g("args").0.cloned().unwrap_or(Value::Null) });
    body.insert("b".into(), or_null(request.g("agent")));
    body.insert("p".into(), sorted_ids(request.g("people").0));
    hex(&Sha256::digest(canonical(Some(&Value::Object(body))).as_bytes()))
}

/// What a session approval covers: one phone, one source and level, one bot, one chat, the same people.
pub fn session_scope(request: &Value) -> String {
    let request = D::of(request);
    let mut body = Map::new();
    body.insert("d".into(), or_null(request.g("deviceId")));
    body.insert("s".into(), or_null(request.g("source")));
    body.insert("l".into(), or_null(request.g("level")));
    body.insert("b".into(), or_null(request.g("agent")));
    body.insert("c".into(), or_null(request.g("chatId")));
    body.insert("p".into(), sorted_ids(request.g("people").0));
    canonical(Some(&Value::Object(body)))
}

/// Whether an approval sent with an ask has the right shape and covers it. The caller also keeps a one-use
/// approval from being used twice, and drops session approvals when the link reconnects.
pub fn grant_covers(grant: Option<&Value>, digest: Option<&str>, scope: Option<&str>) -> bool {
    let grant = D(grant);
    if !grant.truthy() || !grant.object_like() || !is_number(grant.g("v"), 1) || !is_id(grant.g("id")) {
        return false;
    }
    match grant.g("kind").str() {
        Some("once") => grant.g("digest").str().is_some_and(|held| Some(held) == digest),
        Some("session") => grant.g("scope").str().is_some_and(|held| Some(held) == scope),
        _ => false,
    }
}
