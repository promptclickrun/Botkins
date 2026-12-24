//! What an external principal may do: the pure policy engine (no storage, no clock). Follows
//! `external-agents/policy.mjs`.
//!
//! An external principal is an agent that lives outside Botkins and enrolled with an invitation. It
//! is never the owner, never a team member and never a bot of this workspace. Its access is one
//! policy: four independent grants over bots (`view`, `send`, `receive`, `delegate`), separate grants
//! over resources beyond its own threads, and explicit denies, which always win. A role is a whole
//! policy; a principal may carry overrides, which replace the role's grants one by one and whose
//! denies are added to the role's. An action this file does not name is refused, never allowed.

use std::{fmt, sync::LazyLock};

use bk_base::{Json, Map, Value, js, json};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::util::{cmp_utf16, js_entries, js_keys, sort_utf16};

/// The four grants over bots.
pub const BOT_GRANTS: [&str; 4] = ["view", "send", "receive", "delegate"];
/// Each resource kind and the actions a grant on it can cover.
pub const RESOURCE_KINDS: [(&str, &[&str]); 6] = [
    ("chats", &["read", "write"]),
    ("projects", &["read", "write"]),
    ("wiki", &["read", "write"]),
    ("tasks", &["read", "write"]),
    ("attachments", &["read", "write"]),
    ("workflows", &["read", "run"]),
];
pub const SELECTOR_MODES: [&str; 4] = ["none", "selected", "all", "allExcept"];
/// The most ids a list holds, and the most characters of one.
pub const MAX_IDS: usize = 500;
pub const MAX_ID: usize = 200;

/// The built-in templates.
pub const DEFAULT_TEMPLATE: &str = "xt_messenger";

/// Every action an external principal can be allowed, and what decides it.
const ACTIONS: [(&str, Rule); 18] = [
    ("bot.view", Rule::Bot("view")),
    ("bot.send", Rule::Bot("send")),
    ("bot.receive", Rule::Bot("receive")),
    ("bot.delegate", Rule::Bot("delegate")),
    ("thread.read", Rule::Thread("view")),
    ("thread.write", Rule::Thread("send")),
    ("chat.read", Rule::Resource("chats", "read")),
    ("chat.write", Rule::Resource("chats", "write")),
    ("project.read", Rule::Resource("projects", "read")),
    ("project.write", Rule::Resource("projects", "write")),
    ("wiki.read", Rule::Resource("wiki", "read")),
    ("wiki.write", Rule::Resource("wiki", "write")),
    ("task.read", Rule::Resource("tasks", "read")),
    ("task.write", Rule::Resource("tasks", "write")),
    ("attachment.read", Rule::Resource("attachments", "read")),
    ("attachment.write", Rule::Resource("attachments", "write")),
    ("workflow.read", Rule::Resource("workflows", "read")),
    ("workflow.run", Rule::Resource("workflows", "run")),
];

#[derive(Clone, Copy)]
enum Rule {
    Bot(&'static str),
    Thread(&'static str),
    Resource(&'static str, &'static str),
}

/// Families of actions that belong to the owner alone.
static OWNER_ONLY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(owner|approval|team|principal|invitation|role|credential|device|settings|admin)\.").expect("a fixed pattern"));
/// Control characters, marks that turn text around and characters that take no room.
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").expect("a fixed pattern"));
static WIKI_PART_BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[\x00-\x1f<>:"|?*]"#).expect("a fixed pattern"));
static LEADING_DOTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\.?/)+").expect("a fixed pattern"));
static TRAILING_SLASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/+$").expect("a fixed pattern"));
static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.md$").expect("a fixed pattern"));

/// A policy that is refused, with the sentence that says why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyError(pub String);

impl PolicyError {
    /// The code the JavaScript gives every policy that is refused.
    pub const CODE: &'static str = "BAD_POLICY";
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PolicyError {}

type Checked<T> = Result<T, PolicyError>;

fn bad<T>(message: String) -> Checked<T> {
    Err(PolicyError(message))
}

// ── wiki ids ────────────────────────────────────────────────────────────────────────────────────

/// A wiki id as the wiki spells it, or nothing when it is not one: trimmed, NFC, forward slashes, no
/// leading "./", and ".md" added to a page. One that ends in "/" is a folder and keeps it.
pub fn wiki_id(value: &Value) -> Option<String> {
    let text = js::trim(value.as_str()?);
    let folder = text.ends_with('/') || text.ends_with('\\');
    let normal: String = text.nfc().collect();
    let slashed = normal.replace('\\', "/");
    let path = TRAILING_SLASHES.replace(&LEADING_DOTS.replace(&slashed, ""), "").into_owned();
    let parts: Vec<&str> = path.split('/').collect();
    if path.is_empty()
        || js::len(&path) > 240
        || parts.len() > 6
        || parts.iter().any(|part| part.is_empty() || *part != js::trim(part) || part.starts_with('.') || WIKI_PART_BAD.is_match(part))
    {
        return None;
    }
    Some(if folder {
        path + "/"
    } else if MARKDOWN.is_match(&path) {
        path
    } else {
        path + ".md"
    })
}

fn fold_wiki(id: &str) -> String {
    id.nfc().collect::<String>().to_lowercase()
}

// ── the shapes ──────────────────────────────────────────────────────────────────────────────────

/// A selector over bot ids, or the ids of a resource grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selector {
    pub mode: String,
    pub ids: Vec<String>,
}

/// A grant on one kind of resource: a selector and the actions it covers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resource {
    pub mode: String,
    pub ids: Vec<String>,
    pub actions: Vec<String>,
}

/// Explicit denies, sorted by key: by bot (the grants denied, or "*") and by resource kind (ids, or "*").
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Deny {
    pub bots: Vec<(String, Vec<String>)>,
    pub resources: Vec<(String, Vec<String>)>,
}

/// A policy, whole (a role) or partial (a principal's overrides: only what it names).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Policy {
    pub bots: Option<Vec<(&'static str, Selector)>>,
    pub resources: Option<Vec<(&'static str, Resource)>>,
    pub deny: Option<Deny>,
}

impl Selector {
    fn none() -> Self {
        Self { mode: "none".into(), ids: Vec::new() }
    }

    pub fn to_value(&self) -> Value {
        json!({"mode": self.mode, "ids": self.ids})
    }
}

impl Resource {
    fn none() -> Self {
        Self { mode: "none".into(), ids: Vec::new(), actions: Vec::new() }
    }

    pub fn to_value(&self) -> Value {
        json!({"mode": self.mode, "ids": self.ids, "actions": self.actions})
    }
}

fn map_value(entries: &[(String, Vec<String>)]) -> Value {
    Value::Object(entries.iter().map(|(key, list)| (key.clone(), json!(list))).collect())
}

impl Deny {
    pub fn to_value(&self) -> Value {
        json!({"bots": map_value(&self.bots), "resources": map_value(&self.resources)})
    }

    fn bot(&self, id: &str) -> Option<&Vec<String>> {
        self.bots.iter().find(|(key, _)| key == id).map(|(_, grants)| grants)
    }

    fn resource(&self, kind: &str) -> Option<&Vec<String>> {
        self.resources.iter().find(|(key, _)| key == kind).map(|(_, ids)| ids)
    }
}

impl Policy {
    /// The policy as JSON, in the order the JavaScript builds it.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        if let Some(bots) = &self.bots {
            out.insert("bots".into(), Value::Object(bots.iter().map(|(grant, selector)| ((*grant).to_owned(), selector.to_value())).collect()));
        }
        if let Some(resources) = &self.resources {
            out.insert("resources".into(), Value::Object(resources.iter().map(|(kind, grant)| ((*kind).to_owned(), grant.to_value())).collect()));
        }
        if let Some(deny) = &self.deny {
            out.insert("deny".into(), deny.to_value());
        }
        Value::Object(out)
    }

    fn selector(&self, grant: &str) -> Option<&Selector> {
        self.bots.as_ref()?.iter().find(|(name, _)| *name == grant).map(|(_, selector)| selector)
    }

    fn resource(&self, kind: &str) -> Option<&Resource> {
        self.resources.as_ref()?.iter().find(|(name, _)| *name == kind).map(|(_, grant)| grant)
    }

    /// The policy that allows nothing.
    pub fn empty() -> Self {
        Self {
            bots: Some(BOT_GRANTS.iter().map(|grant| (*grant, Selector::none())).collect()),
            resources: Some(RESOURCE_KINDS.iter().map(|(kind, _)| (*kind, Resource::none())).collect()),
            deny: Some(Deny::default()),
        }
    }
}

// ── checking ────────────────────────────────────────────────────────────────────────────────────

/// "*" (every id) is a deny's word only: in a grant it would read as one id named "*".
fn clean_ids(value: Option<&Value>, label: &str, kind: &str, star: bool) -> Checked<Vec<String>> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let Some(list) = value.as_array() else { return bad(format!("{label} lists ids.")) };
    if list.len() > MAX_IDS {
        return bad(format!("{label} lists more than {MAX_IDS} ids."));
    }
    let mut ids: Vec<String> = Vec::new();
    for raw in list {
        let text = raw.as_str().filter(|text| !text.is_empty() && js::len(text) <= MAX_ID && !UNSHOWN.is_match(text));
        let Some(text) = text else { return bad(format!("{label} holds an id that is not one line of text of up to {MAX_ID} characters.")) };
        if text == "*" && !star {
            return bad(format!("{label} can't list \"*\". Use the all mode instead."));
        }
        let id = if text == "*" || kind != "wiki" { Some(text.to_owned()) } else { wiki_id(raw) };
        let Some(id) = id else {
            return bad(format!(
                "{label} holds \"{}\", which isn't a wiki path. Use one such as projects/website.md, or projects/ for a folder.",
                js::head(text, 80)
            ));
        };
        let known = ids.iter().any(|kept| if kind == "wiki" { fold_wiki(kept) == fold_wiki(&id) } else { *kept == id });
        if !known {
            ids.push(id);
        }
    }
    sort_utf16(&mut ids);
    Ok(ids)
}

fn clean_mode(value: &Value, label: &str) -> Checked<String> {
    match value.as_str().filter(|mode| SELECTOR_MODES.contains(mode)) {
        Some(mode) => Ok(mode.to_owned()),
        None => bad(format!("{label} is one of {}.", SELECTOR_MODES.join(", "))),
    }
}

/// A bot selector, checked and normalised. `none` and `all` keep no ids.
pub fn clean_selector(value: &Value, label: &str) -> Checked<Selector> {
    let Some(map) = value.as_object() else { return bad(format!("{label} is {{ mode, ids }}.")) };
    if map.keys().any(|key| key != "mode" && key != "ids") {
        return bad(format!("{label} holds only mode and ids."));
    }
    let mode = clean_mode(map.at("mode"), label)?;
    let ids = clean_ids(map.get("ids"), label, "", false)?;
    let keeps = mode == "selected" || mode == "allExcept";
    Ok(Selector { ids: if keeps { ids } else { Vec::new() }, mode })
}

fn clean_resource(kind: &str, value: &Value, label: &str) -> Checked<Resource> {
    let Some(map) = value.as_object() else { return bad(format!("{label} is {{ mode, ids, actions }}.")) };
    if map.keys().any(|key| !["mode", "ids", "actions"].contains(&key.as_str())) {
        return bad(format!("{label} holds only mode, ids and actions."));
    }
    let mode = clean_mode(map.at("mode"), label)?;
    let ids = clean_ids(map.get("ids"), label, kind, false)?;
    let allowed = RESOURCE_KINDS.iter().find(|(name, _)| *name == kind).map_or(&[][..], |(_, actions)| actions);
    let none = Vec::new();
    let actions = match map.get("actions") {
        None => &none,
        Some(Value::Array(list)) => list,
        Some(_) => return bad(format!("{label} covers only {}.", allowed.join(" and "))),
    };
    if actions.iter().any(|action| !action.as_str().is_some_and(|action| allowed.contains(&action))) {
        return bad(format!("{label} covers only {}.", allowed.join(" and ")));
    }
    let kept: Vec<String> =
        allowed.iter().filter(|action| actions.iter().any(|given| given.as_str() == Some(action))).map(|action| (*action).to_owned()).collect();
    if mode == "none" || kept.is_empty() {
        return Ok(Resource::none());
    }
    let keeps = mode == "selected" || mode == "allExcept";
    Ok(Resource { ids: if keeps { ids } else { Vec::new() }, mode, actions: kept })
}

fn clean_deny(value: Option<&Value>) -> Checked<Deny> {
    let Some(value) = value else { return Ok(Deny::default()) };
    let Some(map) = value.as_object().filter(|map| map.keys().all(|key| key == "bots" || key == "resources")) else {
        return bad("deny holds bots and resources.".into());
    };
    let mut bots: Vec<(String, Vec<String>)> = Vec::new();
    if let Some(given) = map.get("bots") {
        let Some(given) = given.as_object() else { return bad("deny.bots maps a bot id to the grants it denies.".into()) };
        for (bot_id, grants) in js_entries(given) {
            // A key of "*" denies those grants on every bot, including ones made later.
            clean_ids(Some(&json!([bot_id])), "deny.bots", "", true)?;
            let list = grants
                .as_array()
                .filter(|list| !list.is_empty() && list.iter().all(|grant| grant.as_str().is_some_and(|grant| grant == "*" || BOT_GRANTS.contains(&grant))));
            let Some(list) = list else { return bad(format!("deny.bots.{bot_id} lists grants ({}) or \"*\".", BOT_GRANTS.join(", "))) };
            let has = |name: &str| list.iter().any(|grant| grant.as_str() == Some(name));
            let kept: Vec<String> =
                if has("*") { vec!["*".into()] } else { BOT_GRANTS.iter().filter(|grant| has(grant)).map(|grant| (*grant).to_owned()).collect() };
            set_entry(&mut bots, bot_id, kept);
        }
    }
    let mut resources: Vec<(String, Vec<String>)> = Vec::new();
    if let Some(given) = map.get("resources") {
        let Some(given) = given.as_object() else { return bad("deny.resources maps a resource kind to ids.".into()) };
        for (kind, ids) in js_entries(given) {
            if !RESOURCE_KINDS.iter().any(|(name, _)| name == kind) {
                return bad(format!("deny.resources has no kind {kind}."));
            }
            let kept = clean_ids(Some(ids), &format!("deny.resources.{kind}"), kind, true)?;
            if !kept.is_empty() {
                let all = kept.iter().any(|id| id == "*");
                set_entry(&mut resources, kind, if all { vec!["*".into()] } else { kept });
            }
        }
    }
    Ok(freeze_deny(bots, resources))
}

fn set_entry(entries: &mut Vec<(String, Vec<String>)>, key: &str, list: Vec<String>) {
    match entries.iter_mut().find(|(held, _)| held == key) {
        Some((_, held)) => *held = list,
        None => entries.push((key.to_owned(), list)),
    }
}

fn freeze_deny(mut bots: Vec<(String, Vec<String>)>, mut resources: Vec<(String, Vec<String>)>) -> Deny {
    bots.sort_by(|(a, _), (b, _)| cmp_utf16(a, b));
    resources.sort_by(|(a, _), (b, _)| cmp_utf16(a, b));
    Deny { bots, resources }
}

/// A policy, checked and normalised. A whole policy (a role) fills every grant it leaves out with
/// none. A partial one (a principal's overrides) keeps only the grants it names. Nothing, or null,
/// is an empty policy.
pub fn clean_policy(value: Option<&Value>, partial: bool) -> Checked<Policy> {
    let empty = Value::Object(Map::new());
    let value = match value {
        None | Some(Value::Null) => &empty,
        Some(value) => value,
    };
    let Some(map) = value.as_object() else { return bad("A policy is an object with bots, resources and deny.".into()) };
    if map.keys().any(|key| !["bots", "resources", "deny"].contains(&key.as_str())) {
        return bad("A policy holds bots, resources and deny, and nothing else.".into());
    }
    let given_bots = match map.get("bots") {
        None => None,
        Some(Value::Object(bots)) => Some(bots),
        Some(_) => return bad("bots maps view, send, receive and delegate to selectors.".into()),
    };
    if let Some(bots) = given_bots {
        for key in js_keys(bots) {
            if !BOT_GRANTS.contains(&key.as_str()) {
                return bad(format!("bots has no grant {key}. The grants are {}.", BOT_GRANTS.join(", ")));
            }
        }
    }
    let mut bots = Vec::new();
    for grant in BOT_GRANTS {
        match given_bots.and_then(|given| given.get(grant)) {
            Some(selector) => bots.push((grant, clean_selector(selector, &format!("bots.{grant}"))?)),
            None if !partial => bots.push((grant, Selector::none())),
            None => {}
        }
    }
    let given_resources = match map.get("resources") {
        None => None,
        Some(Value::Object(resources)) => Some(resources),
        Some(_) => return bad("resources maps a resource kind to a grant.".into()),
    };
    if let Some(resources) = given_resources {
        for key in js_keys(resources) {
            if !RESOURCE_KINDS.iter().any(|(kind, _)| kind == key) {
                return bad(format!("resources has no kind {key}."));
            }
        }
    }
    let mut resources = Vec::new();
    for (kind, _) in RESOURCE_KINDS {
        match given_resources.and_then(|given| given.get(kind)) {
            Some(grant) => resources.push((kind, clean_resource(kind, grant, &format!("resources.{kind}"))?)),
            None if !partial => resources.push((kind, Resource::none())),
            None => {}
        }
    }
    let deny = if !partial || map.contains_key("deny") { Some(clean_deny(map.get("deny"))?) } else { None };
    Ok(Policy { bots: (!partial || !bots.is_empty()).then_some(bots), resources: (!partial || !resources.is_empty()).then_some(resources), deny })
}

/// The policy that applies: the role's, grant by grant, replaced by the overrides it names, plus every deny.
pub fn effective_policy(role: Option<&Value>, overrides: Option<&Value>) -> Checked<Policy> {
    let role = clean_policy(role, false)?;
    let own = clean_policy(overrides, true)?;
    Ok(merge(&role, &own))
}

/// [`effective_policy`] for a role that is a policy already checked.
pub fn merge(role: &Policy, own: &Policy) -> Policy {
    let bots = BOT_GRANTS.iter().filter_map(|grant| own.selector(grant).or_else(|| role.selector(grant)).map(|selector| (*grant, selector.clone()))).collect();
    let resources =
        RESOURCE_KINDS.iter().filter_map(|(kind, _)| own.resource(kind).or_else(|| role.resource(kind)).map(|grant| (*kind, grant.clone()))).collect();
    let mut deny_bots: Vec<(String, Vec<String>)> = Vec::new();
    let mut deny_resources: Vec<(String, Vec<String>)> = Vec::new();
    for source in [&role.deny, &own.deny].into_iter().flatten() {
        for (bot, grants) in &source.bots {
            let mut merged: Vec<String> = deny_bots.iter().find(|(key, _)| key == bot).map(|(_, held)| held.clone()).unwrap_or_default();
            merged.extend(grants.iter().cloned());
            let kept = if merged.iter().any(|grant| grant == "*") {
                vec!["*".to_owned()]
            } else {
                BOT_GRANTS.iter().filter(|grant| merged.iter().any(|held| held == *grant)).map(|grant| (*grant).to_owned()).collect()
            };
            set_entry(&mut deny_bots, bot, kept);
        }
    }
    for source in [&role.deny, &own.deny].into_iter().flatten() {
        for (kind, ids) in &source.resources {
            let mut merged: Vec<String> = deny_resources.iter().find(|(key, _)| key == kind).map(|(_, held)| held.clone()).unwrap_or_default();
            for id in ids {
                if !merged.contains(id) {
                    merged.push(id.clone());
                }
            }
            sort_utf16(&mut merged);
            let kept = if merged.iter().any(|id| id == "*") { vec!["*".to_owned()] } else { merged };
            set_entry(&mut deny_resources, kind, kept);
        }
    }
    Policy { bots: Some(bots), resources: Some(resources), deny: Some(freeze_deny(deny_bots, deny_resources)) }
}

// ── templates ───────────────────────────────────────────────────────────────────────────────────

/// A built-in starting point: each selects no bots until the owner picks them.
#[derive(Clone, Debug)]
pub struct Template {
    pub id: &'static str,
    pub name: &'static str,
    pub policy: Policy,
}

impl Template {
    /// `{ id, name, template: true, policy }`.
    pub fn to_value(&self) -> Value {
        json!({"id": self.id, "name": self.name, "template": true, "policy": self.policy.to_value()})
    }
}

/// The built-in templates, in order.
pub fn templates() -> Vec<Template> {
    let made = |value: Value| clean_policy(Some(&value), false).unwrap_or_default();
    let selected = json!({"mode": "selected"});
    vec![
        Template { id: "xt_none", name: "No access", policy: Policy::empty() },
        Template { id: "xt_messenger", name: "Messenger", policy: made(json!({"bots": {"view": selected, "send": selected, "receive": selected}})) },
        Template {
            id: "xt_collaborator",
            name: "Collaborator",
            policy: made(json!({
                "bots": {"view": selected, "send": selected, "receive": selected, "delegate": selected},
                "resources": {
                    "chats": {"mode": "selected", "actions": ["read"]},
                    "projects": {"mode": "selected", "actions": ["read"]},
                    "tasks": {"mode": "selected", "actions": ["read"]},
                    "attachments": {"mode": "selected", "actions": ["read"]},
                },
            })),
        },
    ]
}

/// The template with this id, when it is one.
pub fn template_of(id: &str) -> Option<Template> {
    templates().into_iter().find(|template| template.id == id)
}

// ── deciding ────────────────────────────────────────────────────────────────────────────────────

/// What a decision says: allowed, or refused with a code and a sentence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub ok: bool,
    pub code: &'static str,
    pub reason: String,
}

impl Decision {
    pub fn allowed() -> Self {
        Self { ok: true, code: "", reason: String::new() }
    }

    pub fn refused(code: &'static str, reason: impl Into<String>) -> Self {
        Self { ok: false, code, reason: reason.into() }
    }

    /// `{ ok: true }` or `{ ok: false, code, reason }`.
    pub fn to_value(&self) -> Value {
        if self.ok { json!({"ok": true}) } else { json!({"ok": false, "code": self.code, "reason": self.reason}) }
    }
}

fn matches(kind: &str, listed: &str, id: &str) -> bool {
    if kind != "wiki" {
        return listed == id;
    }
    let (a, b) = (fold_wiki(listed), fold_wiki(id));
    a == b || (a.ends_with('/') && b.starts_with(&a))
}

fn selects(kind: &str, mode: &str, ids: &[String], id: &str) -> bool {
    match mode {
        "all" => true,
        "selected" => ids.iter().any(|listed| matches(kind, listed, id)),
        "allExcept" => !ids.iter().any(|listed| matches(kind, listed, id)),
        _ => false,
    }
}

fn bot_decision(policy: &Policy, grant: &str, bot_id: Option<&str>) -> Decision {
    let Some(bot_id) = bot_id.filter(|id| !id.is_empty()) else { return Decision::refused("bad_request", "Name the bot.") };
    if let Some(deny) = &policy.deny {
        for denied in [deny.bot(bot_id), deny.bot("*")].into_iter().flatten() {
            if denied.iter().any(|held| held == "*" || held == grant) {
                return Decision::refused("denied", "Access to that bot is denied.");
            }
        }
    }
    let selected = policy.selector(grant).is_some_and(|selector| selects("bots", &selector.mode, &selector.ids, bot_id));
    if !selected {
        return Decision::refused("not_granted", format!("This agent has no {grant} access to that bot."));
    }
    Decision::allowed()
}

/// Whether `principal_id`, under `policy`, may do `action` with `context`. Pure: the caller loads
/// the current policy each time, so a change or revocation applies to the very next decision.
///
/// `context.botId` is the bot an action is about: a thread action must name it, or give null for a
/// thread with no bot, so a forgotten field never skips the bot's grants and denies. `context.id`
/// is the resource id (a wiki id must already be in the wiki's own form). `context.threadPrincipalId`
/// is the principal that owns the thread a thread action is about.
pub fn decide_value(policy: &Policy, principal_id: &str, action: &Value, context: &Value) -> Decision {
    let Some(action) = action.as_str() else { return Decision::refused("unknown_action", "That is not an action.") };
    decide(policy, principal_id, action, context)
}

/// [`decide_value`] for an action that is text.
pub fn decide(policy: &Policy, principal_id: &str, action: &str, context: &Value) -> Decision {
    if OWNER_ONLY.is_match(action) {
        return Decision::refused("owner_only", "Only the owner can do that. An external agent never approves, administers or manages access.");
    }
    let Some(rule) = ACTIONS.iter().find(|(name, _)| *name == action).map(|(_, rule)| *rule) else {
        return Decision::refused("unknown_action", format!("An external agent can't do {action}."));
    };
    let empty = Value::Object(Map::new());
    let ctx = if context.is_object() { context } else { &empty };
    let bot = || ctx.get("botId").and_then(Value::as_str);
    match rule {
        Rule::Thread(grant) => {
            if ctx.text("threadPrincipalId") != Some(principal_id) {
                return Decision::refused("not_own_thread", "An external agent reads and writes only its own threads.");
            }
            if ctx.get("botId") == Some(&Value::Null) { Decision::allowed() } else { bot_decision(policy, grant, bot()) }
        }
        Rule::Bot(grant) => bot_decision(policy, grant, bot()),
        Rule::Resource(kind, act) => {
            let Some(id) = ctx.filled("id") else { return Decision::refused("bad_request", format!("Name the {kind} item.")) };
            if kind == "wiki" && wiki_id(ctx.at("id")).as_deref() != Some(id) {
                return Decision::refused("bad_request", "Give the wiki path as the wiki spells it, such as projects/website.md.");
            }
            if let Some(denied) = policy.deny.as_ref().and_then(|deny| deny.resource(kind))
                && (denied.iter().any(|listed| listed == "*") || denied.iter().any(|listed| matches(kind, listed, id)))
            {
                return Decision::refused("denied", "Access to that item is denied.");
            }
            let granted = policy.resource(kind).is_some_and(|grant| grant.actions.iter().any(|held| held == act) && selects(kind, &grant.mode, &grant.ids, id));
            if !granted {
                return Decision::refused("not_granted", format!("This agent has no {act} access to that item."));
            }
            Decision::allowed()
        }
    }
}

/// The bots `policy` gives `grant` to, out of `bot_ids` (the bots that exist now).
pub fn bots_with(policy: &Policy, grant: &str, bot_ids: &[String]) -> Vec<String> {
    bot_ids.iter().filter(|id| bot_decision(policy, grant, Some(id)).ok).cloned().collect()
}
