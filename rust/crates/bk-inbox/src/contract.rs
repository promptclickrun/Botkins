//! What the Inbox accepts, and how it is checked. Follows `external-inbox/contract.mjs`.
//!
//! The JavaScript host checks every input with a schema and answers one sentence for any failure
//! ("Invalid Inbox input."), so the checks here only have to agree on what passes, and on what the
//! checked command looks like: its fields in the order of the schema, unknown fields of an
//! ordinary object left out, defaults filled in. That form is hashed for idempotency, so the other
//! host must make the same one.

use std::{fmt, sync::LazyLock};

use bk_base::{Json, Map, Value, js, json};
use regex::Regex;

use crate::fault::{Done, Fault};

pub const INBOX_VERSION: i64 = 1;
/// The most bytes of one attachment.
pub const MAX_ATTACHMENT_BYTES: i64 = 25 * 1024 * 1024;

pub fn invalid() -> Fault {
    Fault::inbox("INVALID_INPUT", "Invalid Inbox input.")
}

// JavaScript's `\s`, written out: Rust's differs at U+0085 and U+FEFF.
const SPACE: &str = r"\t\n\x0B\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

static REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^[^{SPACE}\x00-\x1f\x7f]+$")).expect("a fixed pattern"));
static UUID4: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$").expect("a fixed pattern"));
static FILE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^/\\\x00-\x1f\x7f]+$").expect("a fixed pattern"));
static MEDIA_TYPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_.+-]+/[0-9A-Za-z_.+-]+$").expect("a fixed pattern"));
static SHA256: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("a fixed pattern"));
static CHOICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\p{Cc}\p{Cf}]+$").expect("a fixed pattern"));

/// A reference: one to 256 characters, no space and no control character.
pub fn is_ref(text: &str, max: usize) -> bool {
    let length = js::len(text);
    (1..=max).contains(&length) && REF.is_match(text)
}

/// A version 4 UUID, in either case.
pub fn is_uuid(text: &str) -> bool {
    UUID4.is_match(text)
}

/// `z.int()`: a whole number JavaScript holds exactly.
fn int(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

fn int_in(value: &Value, min: i64, max: i64) -> Option<i64> {
    int(value).filter(|number| (min..=max).contains(number))
}

fn text_of(value: &Value) -> Option<&str> {
    value.as_str()
}

/// The text of a message: up to 65,536 characters and as many bytes, with something in it.
pub fn is_text(value: &str) -> bool {
    js::len(value) <= 65536 && !js::trim(value).is_empty() && value.len() <= 65536
}

/// The shape of one field, for [`Shape`].
type Check = Box<dyn Fn(&Value) -> Option<Value>>;

fn ref_value(max: usize) -> impl Fn(&Value) -> Option<Value> {
    move |value| text_of(value).filter(|text| is_ref(text, max)).map(|_| value.clone())
}

fn uuid_value(value: &Value) -> Option<Value> {
    text_of(value).filter(|text| is_uuid(text)).map(|_| value.clone())
}

fn version_value(value: &Value) -> Option<Value> {
    (int(value) == Some(INBOX_VERSION)).then(|| json!(INBOX_VERSION))
}

fn lease_ms_value(value: &Value) -> Option<Value> {
    int_in(value, 1000, 3_600_000).map(Value::from)
}

fn message_text_value(value: &Value) -> Option<Value> {
    text_of(value).filter(|text| is_text(text)).map(|_| value.clone())
}

/// One attachment's metadata: `{ name, mediaType, sizeBytes, sha256 }`.
pub fn attachment_meta(value: &Value) -> Option<Value> {
    let map = value.as_object()?;
    if map.keys().any(|key| !["name", "mediaType", "sizeBytes", "sha256"].contains(&key.as_str())) {
        return None;
    }
    let name = map.get("name").and_then(Value::as_str).filter(|name| js::len(name) <= 255 && FILE_NAME.is_match(name))?;
    if ["", ".", ".."].contains(&js::trim(name)) {
        return None;
    }
    let media = map.get("mediaType").and_then(Value::as_str).filter(|media| js::len(media) <= 127 && MEDIA_TYPE.is_match(media))?;
    let size = int_in(map.get("sizeBytes")?, 0, MAX_ATTACHMENT_BYTES)?;
    let sha = map.get("sha256").and_then(Value::as_str).filter(|sha| SHA256.is_match(sha))?;
    Some(json!({"name": name, "mediaType": media, "sizeBytes": size, "sha256": sha}))
}

fn attachments_value(value: &Value) -> Option<Value> {
    let list = value.as_array().filter(|list| list.len() <= 8)?;
    list.iter().map(attachment_meta).collect::<Option<Vec<_>>>().map(Value::Array)
}

fn choices_value(value: &Value) -> Option<Value> {
    let list = value.as_array().filter(|list| (2..=6).contains(&list.len()))?;
    let mut choices: Vec<String> = Vec::new();
    for item in list {
        let text = js::trim(item.as_str()?);
        if text.is_empty() || js::len(text) > 80 || !CHOICE.is_match(text) {
            return None;
        }
        choices.push(text.to_owned());
    }
    let mut seen = choices.clone();
    seen.sort();
    seen.dedup();
    (seen.len() == choices.len()).then(|| json!(choices))
}

/// One field of a shape.
struct Field {
    name: &'static str,
    check: Check,
    /// What is used when the field is missing: nothing means it is required (or omitted).
    default: Option<fn() -> Value>,
    optional: bool,
}

struct Shape {
    fields: Vec<Field>,
}

fn required(name: &'static str, check: impl Fn(&Value) -> Option<Value> + 'static) -> Field {
    Field { name, check: Box::new(check), default: None, optional: false }
}

fn optional(name: &'static str, check: impl Fn(&Value) -> Option<Value> + 'static) -> Field {
    Field { name, check: Box::new(check), default: None, optional: true }
}

fn defaulted(name: &'static str, check: impl Fn(&Value) -> Option<Value> + 'static, default: fn() -> Value) -> Field {
    Field { name, check: Box::new(check), default: Some(default), optional: false }
}

impl Shape {
    /// The checked object, its fields in the shape's order, or nothing when it doesn't fit.
    fn parse(&self, value: &Value) -> Option<Value> {
        let map = value.as_object()?;
        if map.keys().any(|key| !self.fields.iter().any(|field| field.name == key)) {
            return None;
        }
        let mut out = Map::new();
        for field in &self.fields {
            match map.get(field.name) {
                None => {
                    if let Some(default) = field.default {
                        out.insert(field.name.into(), default());
                    } else if !field.optional {
                        return None;
                    }
                }
                Some(given) => {
                    out.insert(field.name.into(), (field.check)(given)?);
                }
            }
        }
        Some(Value::Object(out))
    }
}

fn no_attachments() -> Value {
    json!([])
}

fn lease_default() -> Value {
    json!(900_000)
}

fn nullish_cursor(value: &Value) -> Option<Value> {
    match value {
        Value::Null => Some(Value::Null),
        Value::String(text) if js::len(text) <= 128 => Some(value.clone()),
        _ => None,
    }
}

fn limit_value(value: &Value) -> Option<Value> {
    int_in(value, 1, 100).map(Value::from)
}

fn limit_default() -> Value {
    json!(50)
}

/// `z.literal` / `z.enum` of text: one of the given words, kept as given.
fn word(allowed: &'static [&'static str]) -> impl Fn(&Value) -> Option<Value> {
    move |value| value.as_str().filter(|text| allowed.contains(text)).map(|_| value.clone())
}

/// The ten commands of the Inbox.
pub const COMMAND_TYPES: [&str; 10] = ["request", "claim", "renew", "acknowledge", "progress", "reply", "complete", "decline", "fail", "cancel"];

fn base() -> Vec<Field> {
    vec![required("version", version_value), required("idempotencyKey", ref_value(128))]
}

fn target() -> Vec<Field> {
    let mut fields = base();
    fields.push(required("requestId", uuid_value));
    fields
}

fn leased() -> Vec<Field> {
    let mut fields = target();
    fields.push(required("leaseId", uuid_value));
    fields
}

fn with(mut fields: Vec<Field>, more: Vec<Field>) -> Shape {
    fields.extend(more);
    Shape { fields }
}

/// The schema of one type of command.
fn command_shape(kind: &str) -> Option<Shape> {
    Some(match kind {
        "request" => with(
            base(),
            vec![
                required("type", word(&["request"])),
                optional("conversationId", uuid_value),
                optional("threadId", uuid_value),
                required("text", message_text_value),
                defaulted("attachments", attachments_value, no_attachments),
                optional("choices", choices_value),
            ],
        ),
        "claim" => with(target(), vec![required("type", word(&["claim"])), defaulted("leaseMs", lease_ms_value, lease_default)]),
        "renew" => with(leased(), vec![required("type", word(&["renew"])), defaulted("leaseMs", lease_ms_value, lease_default)]),
        "acknowledge" => with(leased(), vec![required("type", word(&["acknowledge"]))]),
        "progress" => with(leased(), vec![required("type", word(&["progress"])), required("text", message_text_value)]),
        "reply" => with(
            leased(),
            vec![required("type", word(&["reply"])), required("text", message_text_value), defaulted("attachments", attachments_value, no_attachments)],
        ),
        "complete" => with(
            leased(),
            vec![required("type", word(&["complete"])), optional("text", message_text_value), defaulted("attachments", attachments_value, no_attachments)],
        ),
        "decline" | "fail" => with(leased(), vec![required("type", word(&["decline", "fail"])), optional("text", message_text_value)]),
        "cancel" => with(target(), vec![required("type", word(&["cancel"]))]),
        _ => return None,
    })
}

/// A command that passed its checks.
#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    /// The checked command, fields in the order of the schema.
    pub value: Value,
}

impl Command {
    pub fn kind(&self) -> &str {
        self.value.text("type").unwrap_or_default()
    }

    pub fn idempotency_key(&self) -> &str {
        self.value.text("idempotencyKey").unwrap_or_default()
    }

    pub fn request_id(&self) -> &str {
        self.value.text("requestId").unwrap_or_default()
    }

    pub fn lease_id(&self) -> &str {
        self.value.text("leaseId").unwrap_or_default()
    }

    pub fn lease_ms(&self) -> i64 {
        self.value.whole("leaseMs").unwrap_or(900_000)
    }

    pub fn text(&self) -> Option<&str> {
        self.value.text("text")
    }

    pub fn attachments(&self) -> &[Value] {
        self.value.list("attachments")
    }

    pub fn choices(&self) -> Option<&Value> {
        self.value.get("choices")
    }
}

/// Checks a command. A command of another version, or none, is refused as such.
pub fn command(input: &Value) -> Done<Command> {
    let versioned = input.get("version").and_then(Value::as_f64) == Some(1.0);
    if !versioned {
        return Err(Fault::inbox("UNSUPPORTED_VERSION", "Use Inbox version 1."));
    }
    let kind = input.text("type").ok_or_else(invalid)?;
    let shape = command_shape(kind).ok_or_else(invalid)?;
    shape.parse(input).map(|value| Command { value }).ok_or_else(invalid)
}

/// The shape of a page request: `{ threadId?, cursor?, limit }` (nothing else).
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    /// The checked request, as the schema makes it (a cursor given as null stays null).
    pub value: Value,
    pub thread_id: Option<String>,
    /// Null when it was given as null.
    pub cursor: Option<String>,
    pub limit: i64,
}

fn page_shape() -> Shape {
    Shape { fields: vec![optional("threadId", uuid_value), optional("cursor", nullish_cursor), defaulted("limit", limit_value, limit_default)] }
}

/// Checks `{ threadId?, cursor?, limit? }`.
pub fn page(input: &Value) -> Done<Page> {
    let parsed = page_shape().parse(input).ok_or_else(invalid)?;
    Ok(Page {
        thread_id: parsed.text("threadId").map(str::to_owned),
        cursor: parsed.text("cursor").map(str::to_owned),
        limit: parsed.whole("limit").unwrap_or(50),
        value: parsed,
    })
}

/// A notification subscription as the schema makes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Subscribing {
    pub bot_id: String,
    /// The modes the caller offers, in its order.
    pub modes: Vec<String>,
    /// `{ threadId?, cursor? }`: where to read from.
    pub options: Value,
}

fn modes_value(value: &Value) -> Option<Value> {
    let list = value.as_array().filter(|list| (1..=16).contains(&list.len()))?;
    let check = ref_value(256);
    list.iter().map(check).collect::<Option<Vec<_>>>().map(Value::Array)
}

/// Checks `{ botId, modes, threadId?, cursor? }` (nothing else).
pub fn subscription(input: &Value) -> Done<Subscribing> {
    let shape = Shape {
        fields: vec![optional("threadId", uuid_value), optional("cursor", nullish_cursor), required("botId", ref_value(256)), required("modes", modes_value)],
    };
    let parsed = shape.parse(input).ok_or_else(invalid)?;
    let mut options = Map::new();
    for key in ["threadId", "cursor"] {
        if let Some(value) = parsed.get(key) {
            options.insert(key.into(), value.clone());
        }
    }
    let modes = parsed.texts("modes").into_iter().map(str::to_owned).collect();
    Ok(Subscribing { bot_id: parsed.text("botId").unwrap_or_default().to_owned(), modes, options: Value::Object(options) })
}

/// Checks `{ subscriptionId }` (nothing else) and gives the id.
pub fn unsubscription(input: &Value) -> Done<String> {
    let shape = Shape { fields: vec![required("subscriptionId", uuid_value)] };
    let parsed = shape.parse(input).ok_or_else(invalid)?;
    Ok(parsed.text("subscriptionId").unwrap_or_default().to_owned())
}

/// Checks `{ limit? }` (nothing else).
pub fn batch(input: &Value) -> Done<i64> {
    let shape = Shape { fields: vec![defaulted("limit", limit_value, limit_default)] };
    shape.parse(input).map(|parsed| parsed.whole("limit").unwrap_or(50)).ok_or_else(invalid)
}

/// Whether a UUID is a version 4 one: the check of `id`.
pub fn check_uuid(text: &str) -> Done<()> {
    if is_uuid(text) { Ok(()) } else { Err(invalid()) }
}

/// Who a request came from, and in which turn: `{ chatId, turnId, unattended }`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub chat_id: String,
    pub turn_id: String,
    pub unattended: bool,
}

impl Origin {
    pub fn to_value(&self) -> Value {
        json!({"chatId": self.chat_id, "turnId": self.turn_id, "unattended": self.unattended})
    }

    /// Checks `{ chatId, turnId, unattended }` (nothing else).
    pub fn from_value(value: &Value) -> Done<Self> {
        let shape = Shape {
            fields: vec![
                required("chatId", ref_value(256)),
                required("turnId", ref_value(256)),
                required("unattended", |value| value.is_boolean().then(|| value.clone())),
            ],
        };
        let parsed = shape.parse(value).ok_or_else(invalid)?;
        Ok(Self {
            chat_id: parsed.text("chatId").unwrap_or_default().into(),
            turn_id: parsed.text("turnId").unwrap_or_default().into(),
            unattended: parsed.yes("unattended"),
        })
    }
}

/// Which side of a conversation acts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// The outside agent.
    External,
    /// A bot of this computer.
    Bot,
}

impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::External => "external",
            Self::Bot => "bot",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "external" => Some(Self::External),
            "bot" => Some(Self::Bot),
            _ => None,
        }
    }
}

impl fmt::Display for Side {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Who acts on which bot's Inbox of which principal, and from which turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Context {
    pub principal_id: String,
    pub bot_id: String,
    pub actor: Side,
    pub origin: Option<Origin>,
    /// `JSON.stringify([principalId, botId])`: what the rows are kept under.
    pub scope: String,
}

impl Context {
    /// A context whose references are checked.
    pub fn new(principal_id: &str, bot_id: &str, actor: Side, origin: Option<Origin>) -> Done<Self> {
        if !is_ref(principal_id, 256) || !is_ref(bot_id, 256) {
            return Err(invalid());
        }
        Ok(Self { principal_id: principal_id.into(), bot_id: bot_id.into(), actor, origin, scope: scope_of(principal_id, bot_id) })
    }

    /// Refuses unless the host is the one acting (`caller(context, true)`).
    pub fn require_host(&self) -> Done<()> {
        if self.actor == Side::Bot { Ok(()) } else { Err(Fault::inbox("FORBIDDEN", "Only the host can manage this conversation.")) }
    }

    /// `caller(input, hostOnly)`: a context given as a value. Unknown fields are left out; a context that
    /// isn't the host's is refused after its fields passed, when only the host may act.
    pub fn from_value(input: &Value, host_only: bool) -> Done<Self> {
        let map = input.as_object().ok_or_else(invalid)?;
        let reference = |name: &str| map.get(name).and_then(Value::as_str).filter(|text| is_ref(text, 256)).ok_or_else(invalid);
        let principal_id = reference("principalId")?;
        let bot_id = reference("botId")?;
        let actor = map.get("actor").and_then(Value::as_str).and_then(Side::parse).ok_or_else(invalid)?;
        let origin = map.get("origin").map(Origin::from_value).transpose()?;
        if host_only && actor != Side::Bot {
            return Err(Fault::inbox("FORBIDDEN", "Only the host can manage this conversation."));
        }
        Self::new(principal_id, bot_id, actor, origin)
    }

    /// `{ ...context, scope }`, as `caller()` answers.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("principalId".into(), json!(self.principal_id));
        out.insert("botId".into(), json!(self.bot_id));
        out.insert("actor".into(), json!(self.actor.as_str()));
        if let Some(origin) = &self.origin {
            out.insert("origin".into(), origin.to_value());
        }
        out.insert("scope".into(), json!(self.scope));
        Value::Object(out)
    }

    /// The id the sender of an event carries.
    pub fn sender_id(&self) -> &str {
        if self.actor == Side::Bot { &self.bot_id } else { &self.principal_id }
    }
}

/// `JSON.stringify([principalId, botId])`.
pub fn scope_of(principal_id: &str, bot_id: &str) -> String {
    json!([principal_id, bot_id]).to_string()
}

/// A scope read back: the principal and the bot.
pub fn parse_scope(scope: &str) -> (String, String) {
    let value: Value = serde_json::from_str(scope).unwrap_or(Value::Null);
    (value.get(0).and_then(Value::as_str).unwrap_or_default().to_owned(), value.get(1).and_then(Value::as_str).unwrap_or_default().to_owned())
}

/// The most characters of the base64 text of an upload: four for every three bytes of the largest attachment.
const MAX_BASE64: usize = 4 * (MAX_ATTACHMENT_BYTES as usize).div_ceil(3);

/// One call of the API: the bot it is about (every call but `bots` names one) and the other fields, as the schema makes them.
#[derive(Clone, Debug, PartialEq)]
pub struct Operation {
    pub bot_id: Option<String>,
    pub fields: Value,
}

/// The names of the operations, in the order the tools list gives them.
pub const OPERATIONS: [&str; 16] = [
    "bots",
    "read",
    "available",
    "get",
    "upload",
    "attachment",
    "request",
    "claim",
    "renew",
    "acknowledge",
    "progress",
    "reply",
    "complete",
    "decline",
    "fail",
    "cancel",
];

fn base64_value(value: &Value) -> Option<Value> {
    text_of(value).filter(|text| js::len(text) <= MAX_BASE64).map(|_| value.clone())
}

fn operation_shape(name: &str) -> Option<Shape> {
    let bot = || required("botId", ref_value(256));
    Some(match name {
        "bots" => Shape { fields: Vec::new() },
        "read" => {
            Shape { fields: vec![optional("threadId", uuid_value), optional("cursor", nullish_cursor), defaulted("limit", limit_value, limit_default), bot()] }
        }
        "available" => Shape { fields: vec![defaulted("limit", limit_value, limit_default), bot()] },
        "get" => Shape { fields: vec![bot(), required("requestId", uuid_value)] },
        "upload" => Shape { fields: vec![bot(), required("base64", base64_value)] },
        "attachment" => Shape { fields: vec![bot(), required("eventId", uuid_value), required("attachmentId", uuid_value)] },
        other => {
            let mut shape = command_shape(other)?;
            shape.fields.retain(|field| field.name != "type");
            shape.fields.push(bot());
            shape
        }
    })
}

/// Checks the arguments of an API call. A name that is not an operation is refused as such.
pub fn operation(name: &str, args: &Value) -> Done<Operation> {
    let shape = operation_shape(name).ok_or_else(|| Fault::inbox("INVALID_INPUT", "Unknown operation."))?;
    let mut parsed = shape.parse(args).ok_or_else(invalid)?;
    let bot_id = parsed.as_object_mut().and_then(|map| map.shift_remove("botId")).and_then(|value| value.as_str().map(str::to_owned));
    Ok(Operation { bot_id, fields: parsed })
}

/// `z.looseObject({ botId })`, then the rest: the bot and the command fields as the caller wrote them.
pub fn loose_bot(body: &Value) -> Done<(String, Value)> {
    let map = body.as_object().ok_or_else(invalid)?;
    let bot = map.get("botId").and_then(Value::as_str).filter(|text| is_ref(text, 256)).ok_or_else(invalid)?;
    let rest: Map = map.iter().filter(|(key, _)| key.as_str() != "botId").map(|(key, value)| (key.clone(), value.clone())).collect();
    Ok((bot.to_owned(), Value::Object(rest)))
}
