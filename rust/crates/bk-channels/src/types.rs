//! Shared constants, defaults and clean-up of what comes from outside, for every channel.
//!
//! Follows desktop/desktop/channels/types.mjs. Secrets never live in a connection record: only
//! vault references ("vault:<id>") are kept there.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::number, now_ms, refuse};

/// The kinds of channel there are.
pub const CHANNEL_KINDS: [&str; 4] = ["slack", "telegram", "discord", "imessage"];

/// The ways a kind of channel can be reached.
pub fn transports(kind: &str) -> &'static [&'static str] {
    match kind {
        "slack" => &["socket_mode", "webhook"],
        "telegram" => &["long_polling", "webhook"],
        "discord" => &["gateway", "webhook"],
        "imessage" => &["imsg_local", "imsg_node"],
        _ => &[],
    }
}

/// The way a kind of channel is reached unless the person says otherwise.
pub fn default_transport(kind: &str) -> &'static str {
    match kind {
        "slack" => "socket_mode",
        "telegram" => "long_polling",
        "discord" => "gateway",
        _ => "imsg_local",
    }
}

/// A credential a kind of channel needs in the vault.
#[derive(Clone, Copy, Debug)]
pub struct SecretSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub required: bool,
}

/// The credentials each kind of channel expects.
pub fn secret_specs(kind: &str) -> &'static [SecretSpec] {
    match kind {
        "slack" => &[
            SecretSpec { key: "appToken", label: "App-level token (xapp-...)", required: true },
            SecretSpec { key: "botToken", label: "Bot user OAuth token (xoxb-...)", required: true },
            SecretSpec { key: "signingSecret", label: "Signing secret", required: false },
        ],
        "telegram" => &[
            SecretSpec { key: "botToken", label: "Bot token from @BotFather", required: true },
            SecretSpec { key: "webhookSecret", label: "Webhook secret token", required: false },
        ],
        "discord" => &[SecretSpec { key: "botToken", label: "Bot token", required: true }],
        _ => &[],
    }
}

/// Most accounts of their own the person may enter for one connection.
pub const MAX_OWNER_ACCOUNTS: usize = 20;

pub const DM_POLICIES: [&str; 4] = ["pairing", "allowlist", "open", "off"];
pub const GROUP_MODES: [&str; 2] = ["mention", "all"];
pub const TOOL_PROFILES: [&str; 2] = ["restricted", "standard"];

pub const PAIRING_TTL_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_PENDING_PAIRINGS: usize = 100;
/// Most channel destinations one routine or one workflow step may send a notification to.
pub const MAX_NOTIFY_CHANNELS: usize = 10;
/// Longest notification text sent to a channel (before the adapter splits it).
pub const MAX_NOTIFY_TEXT: usize = 3500;

/// The policy of a new connection.
pub fn default_policy() -> Value {
    json!({
        "dm": "pairing",
        "allowlist": [],
        "groups": {"enabled": false, "mode": "mention", "channels": []},
        "toolProfile": "restricted",
        "ignoreBots": true,
        "notifyPhone": false,
        "limits": {
            "senderPerMinute": 10,
            "connectionPerMinute": 60,
            "maxInboundLength": 4000,
            "maxAttachmentBytes": 5 * 1024 * 1024,
            "allowedAttachmentTypes": ["image/*", "text/plain", "application/pdf"],
            "dailyTurnCap": 200,
        },
    })
}

/// Text without control characters, trimmed and cut to `max` units.
pub fn clean_text(value: &str, max: usize) -> String {
    let stripped: String = value.chars().filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}')).collect();
    js::head(js::trim(&stripped), max).to_owned()
}

/// [`clean_text`] of a value that must itself be text: anything else is empty.
pub fn clean_value(value: &Value, max: usize) -> String {
    value.as_str().map(|text| clean_text(text, max)).unwrap_or_default()
}

/// [`clean_text`] of `String(value)`.
pub fn clean_string(value: &Value, max: usize) -> String {
    clean_text(&js::string(value), max)
}

/// `String(value ?? "")`.
pub fn text_or_empty(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// A whole number within bounds, or the fallback when there is no value or it isn't a number.
/// A field that is not there (`undefined`) is not a number, but `null` is 0.
pub fn positive_int(value: Option<&Value>, fallback: f64, min: f64, max: f64) -> f64 {
    let n = value.map_or(f64::NAN, js::to_number);
    if !n.is_finite() {
        return fallback;
    }
    min.max(max.min(n.floor()))
}

fn has_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// A policy made whole from what a person or an older version gave. `base` fills what is missing.
pub fn normalize_policy(raw: &Value, base: &Value) -> Value {
    let empty = Value::Object(Map::new());
    let raw = if raw.is_object() { raw } else { &empty };
    let pick = |key: &str, allowed: &[&str]| -> Value {
        match raw.text(key) {
            Some(text) if allowed.contains(&text) => Value::String(text.to_owned()),
            _ => base.at(key).clone(),
        }
    };
    let dm = pick("dm", &DM_POLICIES);
    let tool_profile = pick("toolProfile", &TOOL_PROFILES);
    let ignore_bots = raw.flag("ignoreBots").map_or_else(|| base.at("ignoreBots").clone(), Value::Bool);
    let notify_phone = raw.flag("notifyPhone").unwrap_or_else(|| base.truthy("notifyPhone"));
    let raw_groups = if has_object(raw.at("groups")) && !raw.at("groups").is_null() { raw.at("groups") } else { &empty };
    let base_groups = base.at("groups");
    let groups = {
        let channels = match raw_groups.at("channels") {
            Value::Array(items) => {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for item in items {
                    let cleaned = clean_string(item, 160);
                    if !cleaned.is_empty() && seen.insert(cleaned.clone()) {
                        out.push(Value::String(cleaned));
                    }
                }
                out.truncate(200);
                Value::Array(out)
            }
            _ => Value::Array(base_groups.list("channels").to_vec()),
        };
        let mut groups = Map::new();
        groups.put("enabled", raw_groups.flag("enabled").map_or_else(|| base_groups.at("enabled").clone(), Value::Bool));
        groups.put(
            "mode",
            match raw_groups.text("mode") {
                Some(mode) if GROUP_MODES.contains(&mode) => Value::String(mode.to_owned()),
                _ => base_groups.at("mode").clone(),
            },
        );
        groups.put("channels", channels);
        Value::Object(groups)
    };
    let raw_allow = if raw.at("allowlist").is_array() { raw.at("allowlist") } else { base.at("allowlist") };
    let mut seen = HashSet::new();
    let mut allowlist = Vec::new();
    for entry in raw_allow.as_array().map_or(&[][..], Vec::as_slice) {
        let sender_id = match entry {
            Value::String(text) => clean_text(text, 160),
            other => clean_value(other.at("senderId"), 160),
        };
        if sender_id.is_empty() || !seen.insert(sender_id.clone()) {
            continue;
        }
        let objectish = entry.is_object() || entry.is_array() || entry.is_null();
        let field = |key: &str| if entry.is_object() { entry.at(key) } else { &Value::Null };
        let added_at = js::to_number(field("addedAt"));
        let mut item = Map::new();
        item.put("senderId", sender_id);
        item.put("display", if objectish { clean_value(field("display"), 120) } else { String::new() });
        item.put("addedAt", number(if added_at.is_nan() || added_at == 0.0 { now_ms() as f64 } else { added_at }));
        let source = if objectish { clean_value(field("source"), 40) } else { String::new() };
        item.put("source", if source.is_empty() { "manual".to_owned() } else { source });
        if entry.is_object() {
            let conversation = if field("conversationId").is_null() { String::new() } else { clean_string(field("conversationId"), 200) };
            if !conversation.is_empty() {
                item.put("conversationId", conversation);
            }
        }
        allowlist.push(Value::Object(item));
    }
    let raw_limits = if has_object(raw.at("limits")) && !raw.at("limits").is_null() { raw.at("limits") } else { &empty };
    let base_limits = base.at("limits");
    let int = |key: &str, min: f64, max: f64| number(positive_int(raw_limits.get(key), base_limits.number(key).unwrap_or(f64::NAN), min, max));
    let types = match raw_limits.at("allowedAttachmentTypes") {
        Value::Array(items) => {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for item in items {
                let cleaned = clean_text(&js::string(item).to_lowercase(), 80);
                if !cleaned.is_empty() && seen.insert(cleaned.clone()) {
                    out.push(Value::String(cleaned));
                }
            }
            out.truncate(32);
            Value::Array(out)
        }
        _ => Value::Array(base_limits.list("allowedAttachmentTypes").to_vec()),
    };
    let mut limits = Map::new();
    limits.put("senderPerMinute", int("senderPerMinute", 1.0, 1000.0));
    limits.put("connectionPerMinute", int("connectionPerMinute", 1.0, 10000.0));
    limits.put("maxInboundLength", int("maxInboundLength", 64.0, 32000.0));
    limits.put("maxAttachmentBytes", int("maxAttachmentBytes", 1024.0, 50.0 * 1024.0 * 1024.0));
    limits.put("allowedAttachmentTypes", types);
    limits.put("dailyTurnCap", int("dailyTurnCap", 1.0, 100_000.0));
    let owners = owner_accounts(raw.at("ownerAccounts"), base.at("ownerAccounts"));
    // Unset means the channel's default (interim_sends_live): only a choice the person made is kept.
    let interim = raw.flag("interimMessages").or_else(|| base.flag("interimMessages"));
    let mut policy = Map::new();
    policy.put("dm", dm);
    policy.put("allowlist", Value::Array(allowlist));
    policy.put("groups", groups);
    policy.put("toolProfile", tool_profile);
    policy.put("ignoreBots", ignore_bots);
    policy.put("notifyPhone", notify_phone);
    if let Some(interim) = interim {
        policy.put("interimMessages", interim);
    }
    policy.put("limits", Value::Object(limits));
    // Only there once the person entered one: a policy without it reads as before.
    if !owners.is_empty() {
        policy.put("ownerAccounts", Value::Array(owners));
    }
    Value::Object(policy)
}

/// The person's own accounts on a connection ("Your account"): `{ account, id? }`, where `id` is the
/// service's fixed ID kept from the first message a username matched (`owner::owner_account`). A
/// list replaces the one of `base`, also when it is empty. An entry that stays keeps its ID.
fn owner_accounts(raw: &Value, base: &Value) -> Vec<Value> {
    let kept = base.as_array().map_or(&[][..], Vec::as_slice);
    let given = raw.as_array().map_or(kept, Vec::as_slice);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in given {
        let account = match entry {
            Value::String(text) => clean_text(text, 200),
            other => clean_value(other.at("account"), 200),
        };
        let key = crate::owner::account_key(&account);
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        let mut id = clean_value(entry.at("id"), 240);
        if id.is_empty() {
            id = kept
                .iter()
                .find(|old| old.text("account").is_some_and(|old| crate::owner::account_key(old) == key))
                .map(|old| clean_value(old.at("id"), 240))
                .unwrap_or_default();
        }
        let mut item = Map::new();
        item.put("account", account);
        if !id.is_empty() {
            item.put("id", id);
        }
        out.push(Value::Object(item));
        if out.len() == MAX_OWNER_ACCOUNTS {
            break;
        }
    }
    out
}

/// A policy from what a person gave, with the defaults under it.
pub fn policy_of(raw: &Value) -> Value {
    normalize_policy(raw, &default_policy())
}

/// Whether a bot's interim messages (the lines it writes before and between tool calls) go out as
/// their own messages while it works. Off by default on every channel, iMessage included: only the
/// final reply is sent unless the person turns it on.
pub fn interim_sends_live(conn: &Value) -> bool {
    conn.at("policy").yes("interimMessages")
}

/// Where the bytes of an attachment come from.
#[derive(Clone, Default)]
pub enum Source {
    /// Nothing to read: the attachment is skipped when it is saved.
    #[default]
    None,
    /// Bytes the adapter already has.
    Data(Arc<Vec<u8>>),
    /// Fetches the bytes, at most the number given.
    Fetch(Arc<dyn Fn(u64) -> bk_core::BoxFuture<Result<Vec<u8>>> + Send + Sync>),
}

impl std::fmt::Debug for Source {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::None => "none",
            Self::Data(_) => "data",
            Self::Fetch(_) => "fetch",
        })
    }
}

/// A file that came with a message.
#[derive(Clone, Debug)]
pub struct Attachment {
    pub name: String,
    pub content_type: String,
    pub size: f64,
    pub url: Option<String>,
    pub local_path: Option<String>,
    pub source: Source,
}

impl Attachment {
    /// What the app and a vector show of it.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.put("name", self.name.clone());
        out.put("contentType", self.content_type.clone());
        out.put("size", number(self.size));
        if let Some(url) = &self.url {
            out.put("url", url.clone());
        }
        if let Some(path) = &self.local_path {
            out.put("localPath", path.clone());
        }
        Value::Object(out)
    }
}

/// Who wrote a message.
#[derive(Clone, Debug, Default)]
pub struct Writer {
    pub id: String,
    /// The handle the service gives the account, where it isn't the ID (Telegram, Discord). Empty
    /// when there is none.
    pub username: String,
    pub display: String,
    pub is_bot: bool,
}

/// A message from outside, cleaned.
#[derive(Clone, Debug)]
pub struct Inbound {
    pub channel: String,
    pub conversation_id: String,
    pub thread_id: Option<String>,
    pub sender: Writer,
    pub is_direct: bool,
    pub mentions_bot: bool,
    pub is_self: bool,
    /// What an iMessage came over: "iMessage", "SMS" or "RCS". Empty when the adapter doesn't know.
    pub service: String,
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub received_at: f64,
}

impl Inbound {
    /// The event as the app's own code has it.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.put("channel", self.channel.clone());
        out.put("conversationId", self.conversation_id.clone());
        if let Some(thread) = &self.thread_id {
            out.put("threadId", thread.clone());
        }
        let mut sender = Map::new();
        sender.put("id", self.sender.id.clone());
        sender.put("display", self.sender.display.clone());
        if !self.sender.username.is_empty() {
            sender.put("username", self.sender.username.clone());
        }
        if self.sender.is_bot {
            sender.put("isBot", true);
        }
        out.put("sender", Value::Object(sender));
        out.put("isDirect", self.is_direct);
        out.put("mentionsBot", self.mentions_bot);
        if self.is_self {
            out.put("isSelf", true);
        }
        if !self.service.is_empty() {
            out.put("service", self.service.clone());
        }
        out.put("text", self.text.clone());
        out.put("attachments", Value::Array(self.attachments.iter().map(Attachment::to_json).collect()));
        out.put("receivedAt", number(self.received_at));
        Value::Object(out)
    }
}

/// An event from an adapter, cleaned. `sources` say where each raw attachment's bytes come from,
/// in the order of the raw list.
pub fn normalize_inbound_event(raw: &Value, sources: &[Source]) -> Inbound {
    let sender_raw = if raw.at("sender").is_object() || raw.at("sender").is_array() { raw.at("sender") } else { &Value::Null };
    let sender_raw = if sender_raw.is_array() { &Value::Null } else { sender_raw };
    let thread = {
        let thread = raw.at("threadId");
        if !thread.is_null() && !js::trim(&js::string(thread)).is_empty() { clean_string(thread, 200) } else { String::new() }
    };
    let display_source = {
        let display = sender_raw.at("display");
        if json::truthy(display) {
            display.clone()
        } else if json::truthy(sender_raw.at("id")) {
            sender_raw.at("id").clone()
        } else {
            Value::String("Unknown".into())
        }
    };
    let sender = Writer {
        id: clean_text(&text_or_empty(sender_raw.at("id")), 200),
        username: clean_value(sender_raw.at("username"), 120),
        display: clean_string(&display_source, 120),
        is_bot: sender_raw.truthy("isBot"),
    };
    let attachments = match raw.at("attachments") {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .filter(|(_, item)| item.is_object() || item.is_array())
            .take(10)
            .map(|(at, item)| attachment(item, sources.get(at).cloned().unwrap_or_default()))
            .collect(),
        _ => Vec::new(),
    };
    let received = js::to_number(raw.at("receivedAt"));
    Inbound {
        channel: clean_value(raw.at("channel"), 32).to_lowercase(),
        conversation_id: clean_text(&text_or_empty(raw.at("conversationId")), 200),
        thread_id: Some(thread).filter(|thread| !thread.is_empty()),
        sender,
        is_direct: raw.truthy("isDirect"),
        mentions_bot: raw.truthy("mentionsBot"),
        is_self: raw.truthy("isSelf") || raw.truthy("isFromSelf"),
        service: clean_value(raw.at("service"), 32),
        text: raw.text("text").unwrap_or_default().to_owned(),
        attachments,
        received_at: if received.is_nan() || received == 0.0 { now_ms() as f64 } else { received },
    }
}

fn attachment(raw: &Value, source: Source) -> Attachment {
    let or = |first: &str, second: &str, fallback: &str| -> Value {
        for key in [first, second] {
            if !key.is_empty() && raw.truthy(key) {
                return raw.at(key).clone();
            }
        }
        Value::String(fallback.to_owned())
    };
    let name = clean_string(&or("name", "", "attachment"), 160);
    let size = js::to_number(raw.at("size"));
    Attachment {
        name: if name.is_empty() { "attachment".into() } else { name },
        content_type: clean_text(&js::string(&or("contentType", "mimeType", "application/octet-stream")).to_lowercase(), 120),
        size: if size.is_finite() { size.max(0.0) } else { 0.0 },
        url: raw.filled("url").map(str::to_owned),
        local_path: raw.filled("localPath").map(str::to_owned),
        source,
    }
}

/// The view of a connection that the window, the command line and the phone may see. Vault
/// references and raw secret values are NEVER in it: only which credential keys are present.
pub fn public_connection(conn: &Value, runtime_status: Option<&Value>) -> Value {
    let refs = conn.object("vaultRefs");
    let now = now_ms() as f64;
    let pending: Vec<Value> = conn
        .list("pendingPairings")
        .iter()
        .filter(|pairing| !pairing.truthy("expiresAt") || js::to_number(pairing.at("expiresAt")) > now)
        .map(|pairing| {
            let mut out = Map::new();
            copy(&mut out, pairing, "code");
            copy(&mut out, pairing, "senderId");
            out.put("display", if pairing.truthy("display") { pairing.at("display").clone() } else { pairing.at("senderId").clone() });
            copy(&mut out, pairing, "conversationId");
            copy(&mut out, pairing, "createdAt");
            copy(&mut out, pairing, "expiresAt");
            Value::Object(out)
        })
        .collect();
    let fallback = json!({"state": if !conn.truthy("enabled") { "disabled" } else if conn.truthy("paused") { "paused" } else { "disconnected" }, "detail": ""});
    let status = runtime_status.unwrap_or(&fallback);
    let mut out = Map::new();
    copy(&mut out, conn, "id");
    copy(&mut out, conn, "kind");
    copy(&mut out, conn, "label");
    copy(&mut out, conn, "transport");
    out.put("enabled", conn.truthy("enabled"));
    out.put("paused", conn.truthy("paused"));
    out.put("botId", if conn.truthy("botId") { conn.at("botId").clone() } else { Value::String(String::new()) });
    for key in ["botHostId", "botName", "botHostName", "nodeHostId", "webhookRouteId"] {
        if conn.truthy(key) {
            out.put(key, conn.at(key).clone());
        }
    }
    out.put(
        "configuredSecrets",
        Value::Array(refs.into_iter().flatten().filter(|(_, value)| json::truthy(value)).map(|(key, _)| Value::String(key.clone())).collect()),
    );
    out.put("policy", policy_of(conn.at("policy")));
    out.put("pendingPairings", Value::Array(pending));
    let usage = if conn.truthy("dailyUsage") {
        let mut usage = Map::new();
        copy(&mut usage, conn.at("dailyUsage"), "date");
        copy(&mut usage, conn.at("dailyUsage"), "turns");
        usage
    } else {
        let mut usage = Map::new();
        usage.put("date", "");
        usage.put("turns", 0);
        usage
    };
    out.put("dailyUsage", Value::Object(usage));
    let mut state = Map::new();
    copy(&mut state, status, "state");
    state.put("detail", if status.truthy("detail") { status.at("detail").clone() } else { Value::String(String::new()) });
    for key in ["backoffMs", "nextRetryAt", "connectedAt", "lastEventAt"] {
        if status.truthy(key) {
            state.put(key, status.at(key).clone());
        }
    }
    out.put("status", Value::Object(state));
    copy(&mut out, conn, "createdAt");
    copy(&mut out, conn, "updatedAt");
    Value::Object(out)
}

/// Copies a field when the source has it (a field that is `undefined` in the app isn't there).
fn copy(out: &mut Map, from: &Value, key: &str) {
    if let Some(value) = from.get(key) {
        out.put(key, value.clone());
    }
}

fn target_key(target: &Value) -> String {
    format!("{}\0{}\0{}", js::string(target.at("connectionId")), js::string(target.at("conversationId")), text_or_empty(target.at("threadId")))
}

/// Cleans a list of channel notification destinations ({connectionId, conversationId, threadId?})
/// to their shape only: no check that they are approved. Drops malformed and repeated entries.
pub fn clean_notify_channels(raw: &Value) -> Result<Vec<Value>> {
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = raw.as_array() else { refuse!("Channel destinations must be a list.") };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if !(item.is_object() || item.is_array()) {
            continue;
        }
        let connection = clean_text(&text_or_empty(item.at("connectionId")), 80);
        let conversation = clean_text(&text_or_empty(item.at("conversationId")), 200);
        let thread = clean_text(&text_or_empty(item.at("threadId")), 200);
        if connection.is_empty() || conversation.is_empty() {
            continue;
        }
        if !seen.insert(format!("{connection}\0{conversation}\0{thread}")) {
            continue;
        }
        let mut target = Map::new();
        target.put("connectionId", connection);
        target.put("conversationId", conversation);
        if !thread.is_empty() {
            target.put("threadId", thread);
        }
        out.push(Value::Object(target));
    }
    if out.len() > MAX_NOTIFY_CHANNELS {
        return Err(Error::new(format!("Choose at most {MAX_NOTIFY_CHANNELS} channel destinations.")));
    }
    Ok(out)
}

/// Whether two cleaned destination lists name the same destinations, in any order.
pub fn same_notify_channels(a: &[Value], b: &[Value]) -> bool {
    let left: HashSet<String> = a.iter().map(target_key).collect();
    let right: HashSet<String> = b.iter().map(target_key).collect();
    left == right
}

/// Whether every destination in `next` is already in `prev` (a change that only removes or keeps).
pub fn only_keeps_notify_channels(prev: &[Value], next: &[Value]) -> bool {
    let had: HashSet<String> = prev.iter().map(target_key).collect();
    next.iter().all(|target| had.contains(&target_key(target)))
}

/// The key a destination is compared by.
pub fn destination_key(target: &Value) -> String {
    target_key(target)
}
