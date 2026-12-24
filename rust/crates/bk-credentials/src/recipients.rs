//! Standing approvals for outbound email and iMessage sends, one recipient at a time
//! (`desktop/desktop/recipient-grants.mjs`).
//!
//! Kept in `<dataDir>/recipient-grants.json` beside `credential-grants.json`: written whole, readable
//! only by the person, bounded, and fail-closed on a file that doesn't parse. Below "approve all",
//! a grant is keyed strictly by `(botId, connector, canonicalRecipient, account)`:
//!
//! - **email**: a lowercase bare address, never a wildcard, a domain or a display name
//! - **iMessage**: a lowercase email Apple ID or a strict E.164 number
//!
//! A message to several addresses is approved only when every address in `to`, `cc` and `bcc` is
//! valid and covered by a grant. An iMessage is approved only for one resolved 1:1 recipient. A grant
//! applies only in an interactive, private owner chat, and never bypasses a denied tool, a disabled
//! connector or a routine's `off` or `read` scope. Audit records hold the bot, channel, recipient,
//! time and outcome only: never a message body, subject or attachment.
//!
//! What the JavaScript asks of the workspace and the chat is a small trait here, [`SendWorkspace`].

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, uuid};
use regex::Regex;

use crate::{
    atomic::write_atomic,
    collate::locale_compare,
    keystore::make_private_dir,
    managers::{Clock, system_clock},
    util::{JS_SPACE, js_keys, lock},
};

pub const RECIPIENT_GRANTS_FILE: &str = "recipient-grants.json";
pub const RECIPIENT_CHANNELS: [&str; 2] = ["email", "imessage"];
pub const MAX_RECIPIENT_GRANTS: usize = 500;
pub const MAX_RECIPIENT_AUDIT: usize = 1000;

const KNOWN_EMAIL_RECIPIENT_KEYS: [&str; 21] = [
    "to",
    "to_email",
    "to_emails",
    "to_recipients",
    "toRecipients",
    "recipient",
    "recipients",
    "recipient_email",
    "recipient_emails",
    "cc",
    "cc_email",
    "cc_emails",
    "cc_recipients",
    "ccRecipients",
    "bcc",
    "bcc_email",
    "bcc_emails",
    "bcc_recipients",
    "bccRecipients",
    "extra_recipients",
    "additional_recipients",
];

const SAFE_NON_RECIPIENT_KEYS: [&str; 33] = [
    "reply_to",
    "replyTo",
    "reply_to_email",
    "replyToEmail",
    "reply_to_message_id",
    "in_reply_to",
    "inReplyTo",
    "in_reply_to_message_id",
    "auto_reply",
    "autoReply",
    "subject",
    "body",
    "text",
    "html",
    "is_html",
    "isHtml",
    "content",
    "message",
    "attachments",
    "attachment",
    "from",
    "from_email",
    "fromEmail",
    "sender",
    "account",
    "mailbox",
    "user_id",
    "userId",
    "thread_id",
    "threadId",
    "draft_id",
    "draftId",
    "message_id",
];

const COMPOSIO_EMAIL_SEND_EXACT: [&str; 7] =
    ["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "GMAIL_SEND_DRAFT", "OUTLOOK_SEND_EMAIL", "OUTLOOK_SEND_MAIL", "OUTLOOK_REPLY_EMAIL", "OUTLOOK_SEND_DRAFT"];

fn pattern(cell: &'static OnceLock<Regex>, source: impl FnOnce() -> String) -> &'static Regex {
    // Only patterns written in this file are compiled.
    cell.get_or_init(|| Regex::new(&source()).expect("a fixed pattern"))
}

fn connector_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || r"^[a-z0-9][a-z0-9:_-]{1,79}$".into())
}

fn bare_email_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    // The `i` flag of the JavaScript is ASCII only here.
    pattern(&CELL, || r"(?i-u)^[a-z0-9.!#$%&'+/=^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$".into())
}

fn e164_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || r"^\+[1-9][0-9]{6,14}$".into())
}

fn phone_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || format!(r"^\+[0-9{JS_SPACE}().-]{{6,25}}$"))
}

fn angle_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || format!(r"^([^<>@,;*?]*)<[{JS_SPACE}]*([^<>{JS_SPACE},;*?]+)[{JS_SPACE}]*>$"))
}

fn bad_address_char_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || format!(r#"[<>()\[\]\\"{JS_SPACE}*?,;]"#))
}

fn phone_punctuation_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || format!(r"[{JS_SPACE}().-]"))
}

fn recipient_like_key_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || {
        r"(?:^|_)(?:to|cc|bcc|recipient|recipients|addressee|addressees|email_to|mail_to|send_to)(?:$|_)|(?:To|Cc|Bcc|Recipient|Recipients|Addressee|Addressees)$".into()
    })
}

fn composio_send_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, || {
        r"^(?:GMAIL|OUTLOOK|MICROSOFT_OUTLOOK|FASTMAIL|PROTONMAIL|YAHOO_MAIL|MAILGUN|SENDGRID|POSTMARK|SMTP)_(?:SEND|REPLY)(?:_[A-Z0-9]+)*$".into()
    })
}

/// A text with control characters and runs of white space made one space, cut to `max` units.
/// Anything that isn't a text is nothing.
fn clean_text(value: &Value, max: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if js::is_space(c) || ('\u{0}'..='\u{1f}').contains(&c) || c == '\u{7f}' {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    js::head(js::trim(&out), max).to_owned()
}

/// A connector id (`mac_mail`, `mac_imessage`, `composio:gmail`…) in lowercase, or nothing when it is no valid one.
pub fn normalize_recipient_connector(value: &Value) -> Option<String> {
    let low = js::trim(value.as_str()?).to_lowercase();
    connector_re().is_match(&low).then_some(low)
}

/// An account name: empty when unset or the default `"me"`.
pub fn normalize_recipient_account(value: &Value) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let clean = js::head(&js::trim(text).to_lowercase(), 160).to_owned();
    if clean.is_empty() || clean == "me" || clean == "default" || clean.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}' || c == '*' || c == '?') {
        return String::new();
    }
    clean
}

fn email_of(text: &str, allow_angle_bracket: bool) -> Option<String> {
    let mut text = js::trim(text).to_owned();
    if text.is_empty() || js::len(&text) > 254 || text.chars().any(|c| matches!(c, '*' | '?' | '\r' | '\n' | '\0' | ',' | ';')) {
        return None;
    }
    if allow_angle_bracket && text.contains('<') && text.contains('>') {
        let found = angle_re().captures(&text)?;
        if js::len(&found[1]) > 120 {
            return None;
        }
        text = js::trim(&found[2]).to_owned();
    }
    if text.is_empty() || text.starts_with('-') || text.starts_with('@') || bad_address_char_re().is_match(&text) || !bare_email_re().is_match(&text) {
        return None;
    }
    Some(text.to_lowercase())
}

/// A single email address in lowercase bare form. Wildcards, domain patterns, several addresses and
/// display names are refused; with `allow_angle_bracket`, one `"Name <a@b.com>"` is read.
pub fn canonicalize_email_recipient(raw: &Value, allow_angle_bracket: bool) -> Option<String> {
    email_of(raw.as_str()?, allow_angle_bracket)
}

fn imessage_of(text: &str) -> Option<String> {
    let text = js::trim(text);
    if text.is_empty() || js::len(text) > 254 || text.chars().any(|c| matches!(c, '*' | '?' | '\r' | '\n' | '\0' | ',' | ';')) {
        return None;
    }
    if text.contains('@') {
        return email_of(text, false);
    }
    // A group chat GUID or a bare name isn't a recipient.
    if !text.starts_with('+') || !phone_re().is_match(text) {
        return None;
    }
    let compact = format!("+{}", phone_punctuation_re().replace_all(&text[1..], ""));
    e164_re().is_match(&compact).then_some(compact)
}

/// A single iMessage recipient: a lowercase email address or a strict E.164 number (`+15551234567`).
pub fn canonicalize_imessage_recipient(raw: &Value) -> Option<String> {
    imessage_of(raw.as_str()?)
}

/// A single recipient for `"email"` or `"imessage"`, or nothing when it is invalid.
pub fn canonicalize_recipient(channel: &Value, raw: &Value, allow_angle_bracket: bool) -> Option<String> {
    match channel.as_str()? {
        "email" => canonicalize_email_recipient(raw, allow_angle_bracket),
        "imessage" => canonicalize_imessage_recipient(raw),
        _ => None,
    }
}

/// Whether a Composio tool name is an outbound email send or reply.
pub fn is_composio_email_send_tool(tool_name: &Value) -> bool {
    let Some(name) = tool_name.as_str() else { return false };
    let trimmed = js::trim(name);
    let bare = match trimmed.get(..10) {
        Some(head) if head.eq_ignore_ascii_case("composio__") => &trimmed[10..],
        _ => trimmed,
    };
    let bare = bare.to_uppercase();
    !bare.is_empty() && (COMPOSIO_EMAIL_SEND_EXACT.contains(&bare.as_str()) || composio_send_re().is_match(&bare))
}

fn sort_deep(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sort_deep).collect()),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            // An object lists array-index keys first, so the sorted object is read that way.
            let sorted: Map = keys.into_iter().map(|key| (key.clone(), sort_deep(&fields[key.as_str()]))).collect();
            Value::Object(js_keys(&sorted).into_iter().map(|key| (key.clone(), sorted[key.as_str()].clone())).collect())
        }
        other => other.clone(),
    }
}

/// A deterministic key for the approval of a tool call, so the harness's permission callback and the
/// tool handler ask once.
pub fn canonical_recipient_approval_key(tool_name: &Value, args: &Value) -> String {
    let args = if args.is_object() || args.is_array() { sort_deep(args) } else { Value::Object(Map::new()) };
    let name = if tool_name.is_null() { String::new() } else { js::string(tool_name) };
    js::stringify(&json::json!([name, args]))
}

/// The recipients of a send, as the checks of a standing approval need them.
#[derive(Clone, Debug, PartialEq)]
pub struct Targets {
    pub valid: bool,
    pub recipients: Vec<String>,
    pub account: String,
    /// Why the targets aren't valid (email).
    pub reason: Option<String>,
    /// Whether the target is a group or couldn't be resolved (iMessage).
    pub group_or_unresolved: Option<bool>,
}

impl Targets {
    /// As the JavaScript's object, with only the fields of its channel.
    pub fn to_value(&self, channel: &str) -> Value {
        let mut out = Map::new();
        out.insert("valid".into(), self.valid.into());
        if channel == "imessage" {
            out.insert("isGroupOrUnresolved".into(), self.group_or_unresolved.unwrap_or(false).into());
        }
        out.insert("recipients".into(), self.recipients.clone().into());
        out.insert("account".into(), self.account.clone().into());
        if channel == "email" {
            out.insert("reason".into(), self.reason.clone().map_or(Value::Null, Value::from));
        }
        Value::Object(out)
    }
}

fn email_failure(account: String, reason: &str) -> Targets {
    Targets { valid: false, recipients: Vec::new(), account, reason: Some(reason.to_owned()), group_or_unresolved: None }
}

fn split_addresses(text: &str, out: &mut Vec<String>) {
    out.extend(text.split([',', ';']).map(js::trim).filter(|part| !part.is_empty()).map(str::to_owned));
}

/// All email recipients across `to`, `cc` and `bcc` of a `mail_send` or Composio email payload. Fails
/// closed: one entry that is invalid, wildcarded or missing, or an unknown field that looks like a
/// recipient and has a value, makes the whole send invalid.
pub fn extract_email_send_targets(args: &Value, allow_angle_bracket: bool) -> Targets {
    let fields = match args {
        Value::Object(fields) => fields,
        // An array has no fields of its own to read.
        Value::Array(_) => empty_map(),
        _ => return email_failure(String::new(), "Missing email arguments."),
    };
    let chosen = ["account", "from", "mailbox", "user_id"].iter().find_map(|key| fields.get(*key).filter(|value| !value.is_null())).unwrap_or(&Value::Null);
    let account = normalize_recipient_account(chosen);
    // Fail closed if an unknown field that looks like a recipient has a value.
    for key in js_keys(fields) {
        let value = &fields[key.as_str()];
        if KNOWN_EMAIL_RECIPIENT_KEYS.contains(&key.as_str()) || SAFE_NON_RECIPIENT_KEYS.contains(&key.as_str()) {
            continue;
        }
        if value.is_null() || value.as_str() == Some("") || value.as_array().is_some_and(Vec::is_empty) {
            continue;
        }
        if recipient_like_key_re().is_match(key) {
            return email_failure(account, &format!("Unknown email recipient field \"{key}\" requires interactive approval."));
        }
    }
    let mut raw_items: Vec<String> = Vec::new();
    for key in KNOWN_EMAIL_RECIPIENT_KEYS {
        let Some(field) = fields.get(key).filter(|field| !field.is_null() && field.as_str() != Some("")) else { continue };
        match field {
            Value::Array(entries) => {
                for entry in entries {
                    match entry {
                        Value::String(text) => split_addresses(text, &mut raw_items),
                        Value::Object(_) => {
                            let nested = entry.at("emailAddress").at("address");
                            let email = [entry.at("email"), entry.at("address"), nested].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
                            raw_items.push(match email {
                                Value::String(text) => text.clone(),
                                Value::Null => String::new(),
                                _ => "__invalid__".to_owned(),
                            });
                        }
                        _ => raw_items.push("__invalid__".to_owned()),
                    }
                }
            }
            Value::String(text) => split_addresses(text, &mut raw_items),
            _ => raw_items.push("__invalid__".to_owned()),
        }
    }
    if raw_items.is_empty() {
        return email_failure(account, "No explicit email recipients found.");
    }
    let mut recipients: Vec<String> = Vec::new();
    for item in &raw_items {
        let Some(address) = email_of(item, allow_angle_bracket) else {
            return email_failure(account, "Contains an invalid or non-canonical email recipient.");
        };
        if !recipients.contains(&address) {
            recipients.push(address);
        }
    }
    Targets { valid: true, recipients, account, reason: None, group_or_unresolved: None }
}

fn empty_map() -> &'static Map {
    static EMPTY: OnceLock<Map> = OnceLock::new();
    EMPTY.get_or_init(Map::new)
}

fn imessage_target(valid: bool, group_or_unresolved: bool, recipients: Vec<String>) -> Targets {
    Targets { valid, recipients, account: String::new(), reason: None, group_or_unresolved: Some(group_or_unresolved) }
}

fn present(value: &Value) -> bool {
    !value.is_null() && !js::trim(&js::string(value)).is_empty()
}

/// The one resolved 1:1 iMessage target of `imessage_send` arguments. A group chat, or a `chat_id`
/// that wasn't resolved, is `{ valid: false, group_or_unresolved: true }`.
pub fn extract_imessage_send_targets(args: &Value, resolved_chat: &Value) -> Targets {
    if !(args.is_object() || args.is_array()) {
        return imessage_target(false, true, Vec::new());
    }
    let (has_to, has_chat_id) = (present(args.at("to")), present(args.at("chat_id")));
    if has_to && !has_chat_id {
        return match canonicalize_imessage_recipient(&Value::String(js::string(args.at("to")))) {
            Some(address) => imessage_target(true, false, vec![address]),
            None => imessage_target(false, false, Vec::new()),
        };
    }
    if has_chat_id && (resolved_chat.is_object() || resolved_chat.is_array()) {
        if resolved_chat.at("is_group") == &Value::Bool(true) || resolved_chat.at("isGroup") == &Value::Bool(true) {
            return imessage_target(false, true, Vec::new());
        }
        let participants = resolved_chat.at("participants").as_array();
        if participants.is_some_and(|list| list.len() != 1) {
            return imessage_target(false, true, Vec::new());
        }
        let candidate = match participants {
            Some(list) => {
                let only = &list[0];
                if only.is_string() {
                    only
                } else {
                    [only.at("handle"), only.at("address"), only.at("identifier")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null)
                }
            }
            None => resolved_chat.at("identifier"),
        };
        let candidate = if candidate.is_string() { candidate.clone() } else { Value::String(String::new()) };
        return match canonicalize_imessage_recipient(&candidate) {
            Some(address) => imessage_target(true, false, vec![address]),
            None => imessage_target(false, true, Vec::new()),
        };
    }
    imessage_target(false, true, Vec::new())
}

/// What the grants ask of the workspace, the chat and the turn: the facts of who may be asked and
/// what a turn is, and the question itself. The wire-in answers them from the real workspace.
pub trait SendWorkspace: Send + Sync {
    /// The turn's run was started by another agent (`agentOriginOf(run)`).
    fn run_from_agent(&self) -> bool;
    /// The turn's task was started by another agent (`agentOriginOf(task)`).
    fn task_from_agent(&self) -> bool;
    /// The turn is a background turn, or the chat is a routine's (`isBackgroundTurn(chat, run) || isRoutineChat(chat)`).
    fn background_or_routine(&self) -> bool;
    /// The run is a task, a workflow run, a reaction or a proactive check.
    fn run_is_automated(&self) -> bool;
    /// The chat is a helper, a subagent, a channel's, temporary, or dispatched by the host.
    fn chat_is_special(&self) -> bool;
    /// The caller of the turn is a member, not the owner. `with_task` says whether the task is considered.
    fn caller_is_member(&self, with_task: bool) -> bool;
    /// The chat is the owner's alone (`isOwnerOnlyChat`).
    fn owner_only_chat(&self) -> bool;
    /// What the authoritative membership source says of the chat.
    fn people(&self) -> People;
    /// The task is unattended.
    fn task_unattended(&self) -> bool;
    /// The task was stopped or has ended.
    fn task_over(&self) -> bool;
    /// The workspace is closing.
    fn closing(&self) -> bool;
    /// The chat's approvals are set to Approve all, and they answer for this turn (`modeApproves`).
    fn approves_all(&self) -> bool;
    /// Asks the person; returns the answer's `action` ("approve", "remember", …).
    fn ask(&self, card: Value) -> impl std::future::Future<Output = String> + Send;
}

/// What is known of who is invited to a chat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum People {
    /// The workspace doesn't track invitations.
    NotTracked,
    /// The number of people invited.
    Invited(usize),
    /// A missing or expired snapshot, or an error. Not proof of privacy.
    Unknown,
}

/// Whether standing grants may apply to an interactive card callback: a private owner chat and the owner as caller.
pub fn can_use_recipient_grants_for_card(ws: &impl SendWorkspace, caller: &str) -> bool {
    if caller != "owner"
        || ws.run_from_agent()
        || ws.background_or_routine()
        || ws.run_is_automated()
        || ws.chat_is_special()
        || ws.caller_is_member(false)
        || !ws.owner_only_chat()
    {
        return false;
    }
    matches!(ws.people(), People::NotTracked | People::Invited(0))
}

/// Whether standing grants may apply in this turn: interactive, a private owner chat.
pub fn can_use_recipient_grants(ws: &impl SendWorkspace) -> bool {
    if ws.task_from_agent() || ws.task_unattended() || ws.task_over() || ws.caller_is_member(true) {
        return false;
    }
    can_use_recipient_grants_for_card(ws, "owner")
}

/// Whether the chat's mode approves a recipient send by itself.
pub fn mode_allows_recipient_send(ws: &impl SendWorkspace) -> bool {
    ws.approves_all() && !ws.run_from_agent() && !ws.task_from_agent() && !ws.caller_is_member(true)
}

fn grant_key(bot_id: &str, connector: &str, recipient: &str, account: &str) -> String {
    format!("{bot_id}\0{connector}\0{recipient}\0{account}")
}

/// A standing grant for one exact recipient.
#[derive(Clone, Debug, PartialEq)]
pub struct Grant {
    pub id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub channel: String,
    pub connector: String,
    pub recipient: String,
    pub account: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
    pub use_count: u64,
}

impl Grant {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        for (key, text) in [
            ("id", &self.id),
            ("botId", &self.bot_id),
            ("botName", &self.bot_name),
            ("channel", &self.channel),
            ("connector", &self.connector),
            ("recipient", &self.recipient),
        ] {
            out.insert(key.into(), text.as_str().into());
        }
        if let Some(account) = &self.account {
            out.insert("account".into(), account.as_str().into());
        }
        out.insert("createdAt".into(), self.created_at.into());
        out.insert("updatedAt".into(), self.updated_at.into());
        out.insert("lastUsedAt".into(), self.last_used_at.map_or(Value::Null, Value::from));
        out.insert("useCount".into(), self.use_count.into());
        Value::Object(out)
    }

    fn key(&self) -> String {
        grant_key(&self.bot_id, &self.connector, &self.recipient, self.account.as_deref().unwrap_or_default())
    }
}

/// One line of the audit log.
#[derive(Clone, Debug, PartialEq)]
pub struct Audit {
    pub id: String,
    pub at: i64,
    pub bot_id: String,
    pub bot_name: String,
    pub channel: String,
    pub connector: String,
    pub recipient: String,
    pub account: Option<String>,
    pub outcome: String,
    pub grant_id: Option<String>,
    pub reason: Option<String>,
}

impl Audit {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), self.id.as_str().into());
        out.insert("at".into(), self.at.into());
        for (key, text) in
            [("botId", &self.bot_id), ("botName", &self.bot_name), ("channel", &self.channel), ("connector", &self.connector), ("recipient", &self.recipient)]
        {
            out.insert(key.into(), text.as_str().into());
        }
        if let Some(account) = &self.account {
            out.insert("account".into(), account.as_str().into());
        }
        out.insert("outcome".into(), self.outcome.as_str().into());
        if let Some(grant_id) = &self.grant_id {
            out.insert("grantId".into(), grant_id.as_str().into());
        }
        if let Some(reason) = &self.reason {
            out.insert("reason".into(), reason.as_str().into());
        }
        Value::Object(out)
    }
}

fn system(error: impl std::fmt::Display) -> Error {
    Error::system(error.to_string())
}

/// A positive number as a whole number of milliseconds, else nothing.
fn stamp(value: &Value) -> Option<i64> {
    let number = js::to_number(value);
    (number.is_finite() && number > 0.0).then(|| number.floor() as i64)
}

fn channel_of(value: &Value) -> Option<&str> {
    value.as_str().filter(|channel| RECIPIENT_CHANNELS.contains(channel))
}

/// The standing approvals of recipients, and their audit log.
pub struct RecipientGrants {
    dir: Option<PathBuf>,
    file: Option<PathBuf>,
    now: Clock,
    on_change: Box<dyn Fn() + Send + Sync>,
    grants: Vec<Grant>,
    by_key: HashMap<String, String>,
    audit: Vec<Audit>,
    corrupt: bool,
}

impl RecipientGrants {
    /// Opens the grants of `dir` (none without one: nothing is kept). `now` is the system clock when none.
    pub fn new(dir: Option<&Path>, now: Option<Clock>, on_change: Option<Box<dyn Fn() + Send + Sync>>) -> Self {
        let mut grants = Self {
            dir: dir.map(Path::to_owned),
            file: dir.map(|dir| dir.join(RECIPIENT_GRANTS_FILE)),
            now: now.unwrap_or_else(system_clock),
            on_change: on_change.unwrap_or_else(|| Box::new(|| {})),
            grants: Vec::new(),
            by_key: HashMap::new(),
            audit: Vec::new(),
            corrupt: false,
        };
        grants.load();
        grants
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    /// Whether the file failed to parse when it was read (the fail-closed state).
    pub fn is_corrupt(&self) -> bool {
        self.corrupt
    }

    fn clear(&mut self) {
        self.grants.clear();
        self.by_key.clear();
        self.audit.clear();
        self.corrupt = false;
    }

    fn load(&mut self) {
        self.clear();
        let Some(file) = self.file.as_deref().filter(|file| file.exists()) else { return };
        let parsed = fs::read(file).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let Some(raw) = parsed else {
            // Fail closed: a file that doesn't parse grants nothing.
            self.corrupt = true;
            return;
        };
        let wrong = |key: &str| raw.has(key) && !raw.at(key).is_array();
        if !raw.is_object() || wrong("grants") || wrong("audit") {
            self.corrupt = true;
            return;
        }
        for entry in raw.list("grants").iter().take(MAX_RECIPIENT_GRANTS) {
            let Some(clean) = self.normalize_grant(entry) else { continue };
            let key = clean.key();
            if self.by_key.contains_key(&key) {
                continue;
            }
            self.by_key.insert(key, clean.id.clone());
            match self.grants.iter().position(|have| have.id == clean.id) {
                Some(at) => self.grants[at] = clean,
                None => self.grants.push(clean),
            }
        }
        let audit = raw.list("audit");
        for entry in &audit[audit.len().saturating_sub(MAX_RECIPIENT_AUDIT)..] {
            if let Some(clean) = self.normalize_audit(entry) {
                self.audit.push(clean);
            }
        }
    }

    fn normalize_grant(&self, raw: &Value) -> Option<Grant> {
        if !raw.is_object() {
            return None;
        }
        let (id, bot_id) = (clean_text(raw.at("id"), 80), clean_text(raw.at("botId"), 120));
        let channel = channel_of(raw.at("channel"))?;
        let connector = normalize_recipient_connector(raw.at("connector"))?;
        if id.is_empty() || bot_id.is_empty() {
            return None;
        }
        let recipient = canonicalize_recipient(&Value::from(channel), raw.at("recipient"), false)?;
        let account = normalize_recipient_account(if raw.at("account").is_null() { &Value::Null } else { raw.at("account") });
        let created_at = stamp(raw.at("createdAt")).unwrap_or_else(|| self.now());
        let bot_name = Some(clean_text(raw.at("botName"), 120)).filter(|name| !name.is_empty()).unwrap_or_else(|| bot_id.clone());
        Some(Grant {
            id,
            bot_id,
            bot_name,
            channel: channel.to_owned(),
            connector,
            recipient,
            account: Some(account).filter(|account| !account.is_empty()),
            created_at,
            updated_at: stamp(raw.at("updatedAt")).unwrap_or(created_at),
            last_used_at: stamp(raw.at("lastUsedAt")),
            use_count: {
                let count = js::to_number(raw.at("useCount"));
                if count.is_nan() { 0 } else { count.floor().max(0.0) as u64 }
            },
        })
    }

    fn normalize_audit(&self, raw: &Value) -> Option<Audit> {
        if !raw.is_object() {
            return None;
        }
        let id = Some(clean_text(raw.at("id"), 80)).filter(|id| !id.is_empty()).unwrap_or_else(uuid);
        let bot_id = clean_text(raw.at("botId"), 120);
        let channel = channel_of(raw.at("channel")).unwrap_or_default().to_owned();
        let connector = normalize_recipient_connector(raw.at("connector")).unwrap_or_default();
        let fallback = || clean_text(raw.at("recipient"), 160);
        let recipient = if channel.is_empty() {
            fallback()
        } else {
            canonicalize_recipient(&Value::from(channel.as_str()), raw.at("recipient"), false).unwrap_or_else(fallback)
        };
        let account = normalize_recipient_account(raw.at("account"));
        let (grant_id, reason) = (clean_text(raw.at("grantId"), 80), clean_text(raw.at("reason"), 180));
        Some(Audit {
            id,
            at: stamp(raw.at("at")).unwrap_or_else(|| self.now()),
            bot_name: Some(clean_text(raw.at("botName"), 120)).filter(|name| !name.is_empty()).unwrap_or_else(|| bot_id.clone()),
            bot_id,
            channel,
            connector,
            recipient,
            account: Some(account).filter(|account| !account.is_empty()),
            outcome: Some(clean_text(raw.at("outcome"), 40)).filter(|outcome| !outcome.is_empty()).unwrap_or_else(|| "denied".into()),
            grant_id: Some(grant_id).filter(|id| !id.is_empty()),
            reason: Some(reason).filter(|reason| !reason.is_empty()),
        })
    }

    fn persist(&self) -> Result<()> {
        let (Some(file), Some(dir)) = (&self.file, &self.dir) else { return Ok(()) };
        make_private_dir(dir).map_err(system)?;
        let audit: Vec<Value> = self.audit[self.audit.len().saturating_sub(MAX_RECIPIENT_AUDIT)..].iter().map(Audit::to_value).collect();
        let payload = json::json!({ "version": 1, "grants": self.grants.iter().map(Grant::to_value).collect::<Vec<_>>(), "audit": audit });
        write_atomic(file, format!("{}\n", js::stringify_indented(&payload, 2)).as_bytes()).map_err(system)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Best effort on filesystems without permissions.
            let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn changed(&self) {
        (self.on_change)();
    }

    fn append_audit(&mut self, entry: &Map) {
        let mut raw = Map::new();
        raw.insert("id".into(), uuid().into());
        raw.insert("at".into(), self.now().into());
        raw.extend(entry.iter().map(|(key, value)| (key.clone(), value.clone())));
        let Some(clean) = self.normalize_audit(&Value::Object(raw)) else { return };
        self.audit.push(clean);
        if self.audit.len() > MAX_RECIPIENT_AUDIT {
            self.audit.drain(..self.audit.len() - MAX_RECIPIENT_AUDIT);
        }
    }

    fn matches(filter: &Value, bot_id: &str, channel: &str, connector: &str) -> bool {
        let wanted = |key: &str, have: &str| !truthy(filter.at(key)) || filter.at(key).as_str() == Some(have);
        if !wanted("botId", bot_id) || !wanted("channel", channel) {
            return false;
        }
        !truthy(filter.at("connector")) || js::trim(&js::string(filter.at("connector"))).to_lowercase() == connector
    }

    /// Count for the Permissions screen without copying and sorting grant details.
    pub fn active_count(&self) -> usize {
        self.grants.len()
    }

    /// The active standing grants, filtered by `botId`, `channel` and `connector`; the most recently
    /// updated first.
    pub fn list(&self, filter: &Value) -> Vec<Grant> {
        let mut found: Vec<Grant> =
            self.grants.iter().filter(|grant| Self::matches(filter, &grant.bot_id, &grant.channel, &grant.connector)).cloned().collect();
        found.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| locale_compare(&a.recipient, &b.recipient)));
        found
    }

    /// Recent audit entries, newest first. Never any message content.
    pub fn audit(&self, filter: &Value) -> Vec<Audit> {
        let limit = if filter.has("limit") { js::to_number(filter.at("limit")) } else { 100.0 };
        let limit = limit.floor();
        let cap = (if limit.is_nan() || limit == 0.0 { 100.0 } else { limit }).min(MAX_RECIPIENT_AUDIT as f64).max(1.0) as usize;
        let kept: Vec<&Audit> = self.audit.iter().filter(|entry| Self::matches(filter, &entry.bot_id, &entry.channel, &entry.connector)).collect();
        kept[kept.len().saturating_sub(cap)..].iter().rev().map(|entry| (*entry).clone()).collect()
    }

    /// The exact active grant for `(botId, channel, connector, recipient, account)`.
    pub fn find(&self, query: &Value) -> Option<&Grant> {
        if self.corrupt || !truthy(query.at("botId")) {
            return None;
        }
        let channel = channel_of(query.at("channel"))?;
        let connector = normalize_recipient_connector(query.at("connector"))?;
        let recipient = canonicalize_recipient(&Value::from(channel), query.at("recipient"), false)?;
        let account = normalize_recipient_account(query.at("account"));
        let bot_id = js::trim(&js::string(query.at("botId"))).to_owned();
        let id = self.by_key.get(&grant_key(&bot_id, &connector, &recipient, &account))?;
        let grant = self.grants.iter().find(|grant| grant.id == *id)?;
        (grant.channel == channel && grant.connector == connector && grant.recipient == recipient && grant.account.as_deref().unwrap_or_default() == account)
            .then_some(grant)
    }

    /// Whether EVERY recipient has an exact active grant for `(botId, channel, connector, account)`.
    pub fn check_all(&self, query: &Value) -> Option<Vec<Grant>> {
        let recipients = query.at("recipients").as_array().filter(|list| !list.is_empty());
        let recipients = recipients.filter(|_| !self.corrupt)?;
        recipients
            .iter()
            .map(|recipient| {
                let mut one = query.as_object().cloned().unwrap_or_default();
                one.insert("recipient".into(), recipient.clone());
                self.find(&Value::Object(one)).cloned()
            })
            .collect()
    }

    /// Creates or updates a grant for one exact canonical recipient.
    pub fn set(&mut self, input: &Value) -> Result<Grant> {
        let bot_id = clean_text(input.at("botId"), 120);
        if bot_id.is_empty() {
            return Err(Error::new("Choose a bot."));
        }
        let Some(channel) = channel_of(input.at("channel")) else { return Err(Error::new("Choose email or imessage.")) };
        let Some(connector) = normalize_recipient_connector(input.at("connector")) else { return Err(Error::new("Give a valid connector.")) };
        let Some(recipient) = canonicalize_recipient(&Value::from(channel), input.at("recipient"), false) else {
            return Err(Error::new(if channel == "email" {
                "Give a single valid email address (no wildcards, domains, or display names)."
            } else {
                "Give a single E.164 phone number (+15551234567) or email address (no wildcards or display names)."
            }));
        };
        let account = normalize_recipient_account(input.at("account"));
        let key = grant_key(&bot_id, &connector, &recipient, &account);
        let now = self.now();
        self.corrupt = false;
        let given = clean_text(input.at("botName"), 120);
        let existing = self.by_key.get(&key).and_then(|id| self.grants.iter().position(|grant| grant.id == *id));
        let record = match existing {
            Some(at) => {
                let previous = &self.grants[at];
                let record = Grant { bot_name: if given.is_empty() { previous.bot_name.clone() } else { given }, updated_at: now, ..previous.clone() };
                self.grants[at] = record.clone();
                record
            }
            None => {
                if self.grants.len() >= MAX_RECIPIENT_GRANTS {
                    // The oldest unused grant makes room, so the number stays bounded.
                    let oldest = self.grants.iter().enumerate().min_by_key(|(_, grant)| grant.last_used_at.unwrap_or(grant.updated_at)).map(|(at, _)| at);
                    if let Some(at) = oldest {
                        let gone = self.grants.remove(at);
                        self.by_key.remove(&gone.key());
                    }
                }
                let record = Grant {
                    id: uuid(),
                    bot_name: if given.is_empty() { bot_id.clone() } else { given },
                    bot_id,
                    channel: channel.to_owned(),
                    connector,
                    recipient,
                    account: Some(account).filter(|account| !account.is_empty()),
                    created_at: now,
                    updated_at: now,
                    last_used_at: None,
                    use_count: 0,
                };
                self.grants.push(record.clone());
                self.by_key.insert(key, record.id.clone());
                record
            }
        };
        let mut entry = Map::new();
        for (key, value) in [
            ("botId", &record.bot_id),
            ("botName", &record.bot_name),
            ("channel", &record.channel),
            ("connector", &record.connector),
            ("recipient", &record.recipient),
            ("account", &record.account.clone().unwrap_or_default()),
            ("outcome", &"granted".to_owned()),
            ("grantId", &record.id),
        ] {
            entry.insert(key.into(), value.as_str().into());
        }
        self.append_audit(&entry);
        self.persist()?;
        self.changed();
        Ok(record)
    }

    /// Records the use of a matched grant (its `lastUsedAt` and `useCount`), with an audit line. `info`
    /// holds what to record when the grant is gone.
    pub fn mark_used(&mut self, grant_id: &str, info: &Value) -> Result<()> {
        let now = self.now();
        let found = self.grants.iter_mut().find(|grant| grant.id == grant_id);
        let mut entry = Map::new();
        let mut put = |key: &str, fact: Option<Value>| {
            if let Some(fact) = fact {
                entry.insert(key.into(), fact);
            }
        };
        match found {
            Some(grant) => {
                grant.last_used_at = Some(now);
                grant.use_count += 1;
                put("botId", Some(grant.bot_id.as_str().into()));
                put("botName", Some(grant.bot_name.as_str().into()));
                put("channel", Some(grant.channel.as_str().into()));
                put("connector", Some(grant.connector.as_str().into()));
                put("recipient", Some(grant.recipient.as_str().into()));
                put("account", Some(grant.account.clone().map_or_else(|| info.at("account").clone(), Value::from)));
                put("grantId", Some(grant.id.as_str().into()));
            }
            None => {
                for key in ["botId", "botName", "channel", "connector", "recipient", "account"] {
                    put(key, Some(info.at(key).clone()));
                }
                put("grantId", Some(grant_id.into()));
            }
        }
        entry.insert("outcome".into(), "allowed".into());
        self.append_audit(&entry);
        self.persist()?;
        self.changed();
        Ok(())
    }

    /// Records an event that is no standing grant (`allowed_by_mode`, `allowed_once`, `denied`,
    /// `blocked`). Never message content.
    pub fn record_audit(&mut self, event: &Value) -> Result<()> {
        self.append_audit(event.as_object().unwrap_or(empty_map()));
        if !self.corrupt {
            self.persist()?;
        }
        self.changed();
        Ok(())
    }

    fn drop_grant(&mut self, at: usize) -> Grant {
        let grant = self.grants.remove(at);
        self.by_key.remove(&grant.key());
        grant
    }

    /// Revokes one standing grant by id. Returns whether it was there.
    pub fn revoke(&mut self, id: &Value) -> Result<bool> {
        let key = id.as_str().map(js::trim).unwrap_or_default();
        let Some(at) = self.grants.iter().position(|grant| !key.is_empty() && grant.id == key) else { return Ok(false) };
        let grant = self.drop_grant(at);
        let mut entry = Map::new();
        for (name, value) in [
            ("botId", &grant.bot_id),
            ("botName", &grant.bot_name),
            ("channel", &grant.channel),
            ("connector", &grant.connector),
            ("recipient", &grant.recipient),
            ("account", &grant.account.clone().unwrap_or_default()),
            ("outcome", &"revoked".to_owned()),
            ("grantId", &grant.id),
        ] {
            entry.insert(name.into(), value.as_str().into());
        }
        self.append_audit(&entry);
        self.persist()?;
        self.changed();
        Ok(true)
    }

    /// Removes the grants of a bot that was deleted. Returns how many.
    pub fn revoke_for_bot(&mut self, bot_id: &Value) -> Result<usize> {
        let target = bot_id.as_str().map(js::trim).unwrap_or_default();
        if target.is_empty() {
            return Ok(0);
        }
        let ids: Vec<String> = self.grants.iter().filter(|grant| grant.bot_id == target).map(|grant| grant.id.clone()).collect();
        for id in &ids {
            if let Some(at) = self.grants.iter().position(|grant| grant.id == *id) {
                self.drop_grant(at);
            }
        }
        if !ids.is_empty() {
            self.persist()?;
            self.changed();
        }
        Ok(ids.len())
    }
}

/// How an approval was decided.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Approval {
    pub allow: bool,
    pub by_mode: bool,
    pub standing: bool,
    pub interactive: bool,
    pub granted: bool,
}

/// What the host adds when an email is reviewed before it is sent (never from a model's arguments).
pub struct MailReview {
    pub detail: Value,
    pub check: Box<dyn Fn() + Send + Sync>,
}

/// One outbound send to approve.
pub struct SendRequest<'a> {
    /// The bot, as an id or an object with `id` and `name`.
    pub bot: &'a Value,
    /// "email" or "imessage".
    pub channel: &'a str,
    pub connector: &'a Value,
    pub args: &'a Value,
    pub title: Option<&'a Value>,
    pub label: Option<&'a Value>,
    pub preview: Option<&'a Value>,
    pub resolved_chat: &'a Value,
    pub allow_angle_bracket: bool,
    pub account_override: &'a Value,
    pub mail_review: Option<&'a MailReview>,
}

/// Evaluates the effective mode, then a standing approval, then asks, for one outbound email or
/// iMessage. Only after the checks of the turn kind, the connector and the routine's scope have passed.
pub async fn evaluate_recipient_send_approval(ws: &impl SendWorkspace, grants: Option<&Mutex<RecipientGrants>>, request: &SendRequest<'_>) -> Result<Approval> {
    let denied = Approval::default();
    if ws.task_over() || ws.closing() || ws.task_from_agent() || ws.run_from_agent() {
        return Ok(denied);
    }
    let channel = request.channel;
    let bot_id = match request.bot {
        Value::String(_) => request.bot.clone(),
        other if other.at("id").is_null() => Value::from(""),
        other => other.at("id").clone(),
    };
    let bot_name = if request.bot.is_object() && truthy(request.bot.at("name")) { request.bot.at("name").clone() } else { bot_id.clone() };
    let targets = if channel == "email" {
        extract_email_send_targets(request.args, request.allow_angle_bracket)
    } else {
        extract_imessage_send_targets(request.args, request.resolved_chat)
    };
    let account = match request.account_override.as_str() {
        Some(text) if !js::trim(text).is_empty() => normalize_recipient_account(request.account_override),
        _ => targets.account.clone(),
    };
    let event = |recipient: &str, outcome: &str, with_account: bool| {
        let mut entry = json::json!({ "botId": bot_id, "botName": bot_name, "channel": channel, "connector": request.connector, "recipient": recipient });
        if with_account {
            entry.put("account", account.as_str());
        }
        entry.put("outcome", outcome);
        entry
    };
    let unresolved = || if targets.group_or_unresolved == Some(true) { "(unresolved)" } else { "(unknown)" };

    if mode_allows_recipient_send(ws) {
        let recipients = if targets.recipients.is_empty() { vec![unresolved().to_owned()] } else { targets.recipients.clone() };
        if let Some(grants) = grants {
            for recipient in &recipients {
                lock(grants).record_audit(&event(recipient, "allowed_by_mode", false))?;
            }
        }
        return Ok(Approval { allow: true, by_mode: true, ..denied });
    }

    // A standing grant applies only in an interactive, private owner chat with every target covered.
    let private_owner = can_use_recipient_grants(ws);
    if let Some(grants) = grants.filter(|_| private_owner && targets.valid && !targets.recipients.is_empty()) {
        let query = json::json!({ "botId": bot_id, "channel": channel, "connector": request.connector, "recipients": targets.recipients, "account": account });
        let matched = lock(grants).check_all(&query);
        if let Some(matched) = matched {
            for grant in matched {
                let info = json::json!({ "botId": bot_id, "botName": bot_name, "channel": channel, "connector": request.connector, "recipient": grant.recipient, "account": account });
                lock(grants).mark_used(&grant.id, &info)?;
            }
            return Ok(Approval { allow: true, standing: true, ..denied });
        }
    }

    // Otherwise the person is asked. "Always allow for <recipient>" is offered only for a single
    // resolved canonical recipient in a private owner chat.
    let single = (grants.is_some() && private_owner && targets.valid && targets.recipients.len() == 1).then(|| targets.recipients[0].clone());
    let mut card = Map::new();
    card.insert("kind".into(), "permission".into());
    card.insert("botId".into(), bot_id.as_str().into());
    card.insert("botName".into(), bot_name.as_str().into());
    let default_title = if channel == "email" { "Send email?" } else { "Send iMessage?" };
    card.insert("title".into(), request.title.filter(|title| truthy(title)).cloned().unwrap_or_else(|| default_title.into()));
    for (key, value) in [("label", request.label), ("preview", request.preview)] {
        if let Some(value) = value {
            card.insert(key.into(), value.clone());
        }
    }
    if let Some(review) = request.mail_review {
        card.insert("detail".into(), review.detail.clone());
        card.insert("review".into(), true.into());
        card.insert("ownerOnly".into(), true.into());
        card.insert("himalayaSend".into(), true.into());
    }
    match &single {
        Some(recipient) => {
            card.insert("recipientGrant".into(), true.into());
            card.insert("recipient".into(), recipient.as_str().into());
            card.insert("recipientLabel".into(), recipient.as_str().into());
            card.insert("channel".into(), channel.into());
            card.insert("connector".into(), request.connector.clone());
            if !account.is_empty() {
                card.insert("account".into(), account.as_str().into());
            }
            card.insert("remember".into(), recipient.as_str().into());
        }
        None => {
            card.insert("remember".into(), Value::Null);
        }
    }
    let action = ws.ask(Value::Object(card)).await;

    if ws.task_over() || ws.closing() {
        return Ok(denied);
    }
    if let Some(review) = request.mail_review.filter(|_| action == "approve" || action == "remember") {
        (review.check)();
    }
    if let (Some(recipient), Some(grants)) = (&single, grants)
        && action == "remember"
        && can_use_recipient_grants(ws)
    {
        let saved = lock(grants).set(&json::json!({ "botId": bot_id, "botName": bot_name, "channel": channel, "connector": request.connector, "recipient": recipient, "account": account }))?;
        let info = json::json!({ "botId": bot_id, "botName": bot_name, "channel": channel, "connector": request.connector, "recipient": recipient, "account": account });
        lock(grants).mark_used(&saved.id, &info)?;
        return Ok(Approval { allow: true, interactive: true, granted: true, ..denied });
    }
    if action == "approve" {
        if let Some(grants) = grants {
            for recipient in &targets.recipients {
                lock(grants).record_audit(&event(recipient, "allowed_once", true))?;
            }
        }
        return Ok(Approval { allow: true, interactive: true, ..denied });
    }
    if let Some(grants) = grants {
        let recipients = if targets.recipients.is_empty() { vec![unresolved().to_owned()] } else { targets.recipients.clone() };
        for recipient in &recipients {
            lock(grants).record_audit(&event(recipient, "denied", true))?;
        }
    }
    Ok(denied)
}
