//! The v1 contract of Following up: the shapes of what the owner's devices send and are answered, who may act, and how a command is
//! planned against the revision it addresses. Follows `improvement/contract.mjs`.
//!
//! One selected host. A Link argument never supplies a principal, a grant, a bot list or the setup state: the host decides those.

use std::sync::LazyLock;

use bk_base::{
    Json, Map, Value, js,
    json::{json, whole},
};
use sha2::{Digest, Sha256};

use crate::schema::{Issues, MAX_SAFE, Pattern, Schema, boolean, choice, field, int, list, literal, number, optional, strict, string, tagged, union};

/// What the capability is called to the apps.
pub const CAPABILITY: &str = "continuous-improvement-v1";
/// The part of the workspace it fills.
pub const PART: &str = "improvement";
/// The call that reads.
pub const READ: &str = "improvementRead";
/// The call that changes.
pub const MUTATE: &str = "improvementMutate";
/// The version of the contract.
pub const VERSION: i64 = 1;

fn id_text(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| !js::is_space(c) && c as u32 >= 0x20 && c != '\u{7f}')
}

fn compact_text(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c as u32 >= 0x20 && c != '\u{7f}')
}

fn hex64(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

static ID_PATTERN: Pattern = Pattern { source: r"/^[^\s\x00-\x1f\x7f]+$/u", test: id_text };
static COMPACT_PATTERN: Pattern = Pattern { source: r"/^[^\x00-\x1f\x7f]+$/u", test: compact_text };
static HEX_PATTERN: Pattern = Pattern { source: "/^[a-f0-9]{64}$/", test: hex64 };

fn distinct(items: &[Value]) -> bool {
    items.iter().enumerate().all(|(at, item)| !items[..at].contains(item))
}

fn not_blank(text: &str) -> bool {
    !js::trim(text).is_empty()
}

/// `id`: 1 to 200 characters, no white space or control character.
pub static ID: LazyLock<Schema> = LazyLock::new(|| string().min(1).max(200).matching(&ID_PATTERN));
/// `revision`: a whole number from 0.
pub static REVISION: LazyLock<Schema> = LazyLock::new(|| int().non_negative());
/// `time`: Unix milliseconds.
pub static TIME: LazyLock<Schema> = LazyLock::new(|| int().positive());
/// `compact`: one line of at most 320 characters with something in it.
pub static COMPACT: LazyLock<Schema> = LazyLock::new(|| string().min(1).max(320).matching(&COMPACT_PATTERN).satisfying(not_blank));

fn id() -> Schema {
    ID.clone()
}

fn revision() -> Schema {
    REVISION.clone()
}

fn time() -> Schema {
    TIME.clone()
}

fn compact() -> Schema {
    COMPACT.clone()
}

fn version() -> Schema {
    literal(VERSION)
}

fn distinct_ids() -> Schema {
    list(id()).all(distinct)
}

fn base() -> Vec<crate::schema::Field> {
    vec![field("version", version()), field("hostId", id())]
}

fn owned() -> Vec<crate::schema::Field> {
    let mut fields = base();
    fields.push(field("person", literal("owner")));
    fields
}

fn scoped() -> Vec<crate::schema::Field> {
    let mut fields = owned();
    fields.push(field("botId", id()));
    fields
}

/// The sync part's policy record.
pub static POLICY_RECORD: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = owned();
    fields.extend([
        field("revision", revision()),
        field("consent", choice(&["new", "skipped", "legacy", "yes", "no"])),
        field("hostOn", boolean()),
        field("showUpdates", boolean()),
        field("optedOut", distinct_ids()),
    ]);
    strict(fields).refine(|p| p.text("consent") == Some("legacy") || p.flag("hostOn") == Some(p.text("consent") == Some("yes")))
});

/// One row of Following up as the owner's devices see it.
pub static FOLLOWING_ROW: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("matterId", id()),
        field("revision", revision()),
        field("botId", id()),
        field("title", compact()),
        field("next", compact()),
        field("nextCheckAt", time()),
        field("state", choice(&["pending", "waiting", "snoozed"])),
        field("checkPending", boolean()),
        field("projectionId", id()),
        optional("goalId", id()),
    ])
});

/// The owner-only sync part. No journal, evidence, strategy or history in sync, settings or a shared goal.
pub static LINK_PART: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("version", version()), field("policy", POLICY_RECORD.clone()), field("following", list(FOLLOWING_ROW.clone()))]).refine(|part| {
        let rows = part.list("following");
        let unique = |key: &str| rows.iter().enumerate().all(|(at, row)| rows[..at].iter().all(|other| other.at(key) != row.at(key)));
        unique("matterId") && unique("projectionId")
    })
});

fn change_fields() -> Vec<crate::schema::Field> {
    let mut fields = scoped();
    fields.extend([
        field("changeId", id()),
        field("at", time()),
        field("targetId", id()),
        field("beforeRevision", revision()),
        field("afterRevision", revision()),
        field("status", choice(&["applied", "undone"])),
        field("summary", compact()),
        field("why", compact()),
        field("evidenceIds", distinct_ids().min(1)),
        optional(
            "metrics",
            strict(vec![field("before", number()), field("after", number()), field("inputTokens", revision()), field("outputTokens", revision())]),
        ),
    ]);
    fields
}

/// What a learning change leaves behind, without its content.
pub static LEARNING_RECEIPT: LazyLock<Schema> = LazyLock::new(|| {
    let preference = |kinds: &'static [&'static str]| {
        let mut fields = change_fields();
        fields.extend([field("kind", choice(kinds)), field("target", literal("preference"))]);
        strict(fields)
    };
    let mut recovery = change_fields();
    recovery.extend([
        field("kind", literal("recovery")),
        field("target", literal("strategy")),
        field("strategy", strict(vec![field("operation", literal("read")), field("verified", literal(true)), field("ref", id())])),
    ]);
    tagged(
        "kind",
        vec![("correction", preference(&["correction", "inference"])), ("inference", preference(&["correction", "inference"])), ("recovery", strict(recovery))],
    )
    .refine(|r| {
        let (before, after) = (r.whole("beforeRevision"), r.whole("afterRevision"));
        after == before.map(|before| before + 1) && (r.text("kind") != Some("inference") || r.list("evidenceIds").len() >= 2)
    })
});

/// A read of the history of one bot, or of one matter.
pub static QUERY: LazyLock<Schema> = LazyLock::new(|| {
    let with = |kind: &'static str, key: &'static str| {
        let mut fields = base();
        fields.extend([field("type", literal(kind)), field(key, id())]);
        strict(fields)
    };
    tagged("type", vec![("history", with("history", "botId")), ("matter", with("matter", "matterId"))])
});

/// The person's answer to one alert.
pub static RESOLUTION_RECORD: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("resolutionId", id()),
        field("matterId", id()),
        field("deliveryId", id()),
        field("sourceRevision", id()),
        field("at", time()),
        field("outcome", choice(&["intentional", "handled", "corrected", "dismissed", "remind"])),
        field("summary", compact()),
    ])
});

/// The kinds of lifecycle event.
pub const EVENT_KINDS: &[&str] = &["tracked", "committed", "reopened", "snoozed", "handled", "stopped", "linked", "unlinked", "reassigned"];

/// One step of a watch's lifecycle, for the owner's detail read only.
pub static MATTER_EVENT: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("at", time()), field("kind", choice(EVENT_KINDS)), optional("botId", id()), optional("nextCheckAt", time()), optional("goalId", id())])
});

fn refused() -> Schema {
    strict(vec![field("version", version()), field("status", choice(&["forbidden", "wrong-host", "unsynced", "unsupported", "invalid", "not-found"]))])
}

/// What a read answers.
pub static READ_RESULT: LazyLock<Schema> = LazyLock::new(|| {
    let mut history = base();
    history.extend([field("type", literal("history")), field("entries", list(LEARNING_RECEIPT.clone()))]);
    let mut matter = base();
    matter.extend([
        field("type", literal("matter")),
        field("matterId", id()),
        field("revision", revision()),
        field("sourceId", id()),
        field("sourceRevision", id()),
        field("history", list(RESOLUTION_RECORD.clone())),
        optional("events", list(MATTER_EVENT.clone())),
    ]);
    union(vec![
        refused(),
        strict(history).refine(|r| r.list("entries").iter().all(|e| e.at("hostId") == r.at("hostId"))),
        strict(matter).refine(|r| r.list("history").iter().all(|e| e.at("matterId") == r.at("matterId"))),
    ])
});

fn write() -> Vec<crate::schema::Field> {
    let mut fields = base();
    fields.extend([field("idempotencyKey", id()), field("expectedRevision", revision())]);
    fields
}

fn edit() -> Vec<crate::schema::Field> {
    let mut fields = write();
    fields.push(field("matterId", id()));
    fields
}

fn with(mut fields: Vec<crate::schema::Field>, more: Vec<crate::schema::Field>) -> Schema {
    fields.extend(more);
    strict(fields)
}

/// A command of the owner's devices. `expectedRevision` addresses the policy, one matter (0 for a new identity), or the current
/// revision of the private undo target.
pub static COMMAND: LazyLock<Schema> = LazyLock::new(|| {
    let mut track = write();
    if let Some(slot) = track.iter_mut().find(|f| f.name == "expectedRevision") {
        slot.schema = literal(0);
    }
    let state = || edit();
    let kind = |names: &'static [&'static str]| choice(names);
    tagged(
        "type",
        vec![
            ("setup", with(write(), vec![field("type", literal("setup")), field("botId", id()), field("answer", choice(&["yes", "no", "skipped"]))])),
            ("consent", with(write(), vec![field("type", literal("consent")), field("answer", choice(&["yes", "no"]))])),
            ("updates", with(write(), vec![field("type", literal("updates")), field("showUpdates", boolean())])),
            ("agent", with(write(), vec![field("type", literal("agent")), field("botId", id()), field("optedOut", boolean())])),
            ("undo", with(write(), vec![field("type", literal("undo")), field("changeId", id())])),
            (
                "track",
                with(
                    track,
                    vec![
                        field("type", literal("track")),
                        field("botId", id()),
                        field("sourceId", id()),
                        field("title", compact()),
                        field("next", compact()),
                        field("nextCheckAt", time()),
                    ],
                ),
            ),
            ("snooze", with(state(), vec![field("type", literal("snooze")), field("nextCheckAt", time())])),
            ("handle", with(state(), vec![field("type", kind(&["handle", "stop"]))])),
            ("stop", with(state(), vec![field("type", kind(&["handle", "stop"]))])),
            ("reassign", with(state(), vec![field("type", literal("reassign")), field("botId", id())])),
            ("linkGoal", with(state(), vec![field("type", literal("linkGoal")), field("goalId", id().nullable())])),
        ],
    )
});

/// The acknowledgement of an applied command.
fn receipt() -> Schema {
    let mut fields = base();
    fields.extend([field("idempotencyKey", id()), field("status", literal("applied")), field("targetId", id()), field("revision", revision().positive())]);
    strict(fields)
}

/// What a command answers.
pub static MUTATION_RESULT: LazyLock<Schema> = LazyLock::new(|| {
    union(vec![
        refused(),
        receipt(),
        strict(vec![
            field("version", version()),
            field("status", literal("conflict")),
            field("currentRevision", revision()),
            field("reason", choice(&["revision", "key-reuse", "setup-complete", "terminal", "stale-target"])),
        ]),
    ])
});

/// A read or a command.
pub static REQUEST: LazyLock<Schema> = LazyLock::new(|| union(vec![QUERY.clone(), COMMAND.clone()]));

/// What the host keeps of an applied command: its fingerprint and the acknowledgement.
pub static JOURNAL_ENTRY: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = owned();
    fields.extend([field("fingerprint", string().matching(&HEX_PATTERN)), field("receipt", receipt())]);
    strict(fields).refine(|e| e.at("hostId") == e.at("receipt").at("hostId"))
});

/// What the host knows about who is asking: the work of the owner's own bots (`WorkContext`), or a device's request (`HostContext`).
#[derive(Clone, Debug, Default)]
pub struct Context {
    pub host_id: Option<String>,
    /// The principal is the owner.
    pub owner: bool,
    /// `privateContext === true`.
    pub private_context: bool,
    /// The bots of the owner; nothing when the field isn't a list.
    pub owner_bot_ids: Option<Vec<String>>,
    /// Whether the context names a device at all (background work has none).
    pub has_device: bool,
    pub device: Option<String>,
    /// `synced` as a condition reads it, and `synced === true`.
    pub synced: bool,
    pub synced_true: bool,
    pub capabilities: Option<Vec<String>>,
    pub first_bot_id: Option<String>,
    /// The goals a link may name: only ones the owner can open.
    pub goal_ids: Option<Vec<String>>,
}

fn texts(value: &Value) -> Option<Vec<String>> {
    value.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
}

impl Context {
    /// The context of background work for the owner's own bots on this host.
    pub fn work(host_id: &str, owner_bot_ids: Vec<String>) -> Self {
        Self { host_id: Some(host_id.to_owned()), owner: true, private_context: true, owner_bot_ids: Some(owner_bot_ids), ..Self::default() }
    }

    /// The context of a request from the owner's window or a trusted paired device.
    pub fn device(host_id: &str, owner_bot_ids: Vec<String>) -> Self {
        Self {
            has_device: true,
            device: Some("desktop".into()),
            synced: true,
            synced_true: true,
            capabilities: Some(vec![CAPABILITY.to_owned()]),
            ..Self::work(host_id, owner_bot_ids)
        }
    }

    /// A context written as JSON, as the tests of the JavaScript host write them.
    pub fn from_value(value: &Value) -> Self {
        Self {
            host_id: value.text("hostId").map(str::to_owned),
            owner: value.at("principal").text("kind") == Some("owner"),
            private_context: value.yes("privateContext"),
            owner_bot_ids: texts(value.at("ownerBotIds")),
            has_device: value.has("device"),
            device: value.text("device").map(str::to_owned),
            synced: value.truthy("synced"),
            synced_true: value.yes("synced"),
            capabilities: texts(value.at("capabilities")),
            first_bot_id: value.text("firstBotId").map(str::to_owned),
            goal_ids: texts(value.at("authorizedGoalIds")),
        }
    }

    fn is_host(&self, host_id: &str) -> bool {
        self.host_id.as_deref() == Some(host_id)
    }
}

/// Whether background work may act for this bot on this host (`authorizedWork`).
pub fn authorized_work(ctx: &Context, host_id: &str, bot_id: &str) -> bool {
    ctx.private_context
        && ctx.owner
        && ctx.is_host(host_id)
        && ID.is(&Value::from(bot_id))
        && ctx.owner_bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot_id))
}

fn private_owner(ctx: &Context) -> bool {
    ctx.private_context && ctx.owner && matches!(ctx.device.as_deref(), Some("phone" | "desktop"))
}

fn supported(ctx: &Context) -> bool {
    ctx.capabilities.as_ref().is_some_and(|capabilities| capabilities.iter().any(|capability| capability == CAPABILITY))
}

/// Whether a device may act on this host, for this bot when one is named (`authorized`).
pub fn authorized(ctx: &Context, host_id: &str, bot_id: Option<&str>) -> bool {
    private_owner(ctx) && ctx.synced_true && supported(ctx) && ctx.is_host(host_id) && bot_id.is_none_or(|bot| authorized_work(ctx, host_id, bot))
}

/// What a context may do with a request: "ok", or the word for what is wrong with it (`access`).
pub fn access(ctx: &Context, input: &Value) -> &'static str {
    if !private_owner(ctx) {
        return "forbidden";
    }
    if !ctx.synced {
        return "unsynced";
    }
    let versioned = input.is_object() && input.at("version").as_f64() == Some(1.0);
    if !supported(ctx) || !versioned {
        return "unsupported";
    }
    let Some(request) = REQUEST.safe(input) else { return "invalid" };
    if ctx.host_id.as_deref() != request.text("hostId") {
        return "wrong-host";
    }
    let host_id = request.text("hostId").unwrap_or_default();
    if authorized(ctx, host_id, request.text("botId")) { "ok" } else { "forbidden" }
}

/// Whether an answer still belongs to the request that asked for it, after a wait (`matchesRead`).
pub fn matches_read(ctx: &Context, request: &Value, reply: &Value) -> bool {
    if access(ctx, request) != "ok" {
        return false;
    }
    let (Some(target), Some(read)) = (QUERY.safe(request), READ_RESULT.safe(reply)) else { return false };
    if !read.has("type") || read.text("hostId") != ctx.host_id.as_deref() {
        return false;
    }
    if target.text("type") == Some("history") {
        read.text("type") == Some("history") && read.list("entries").iter().all(|entry| entry.at("botId") == target.at("botId"))
    } else {
        read.text("type") == Some("matter") && read.at("matterId") == target.at("matterId")
    }
}

/// What an old client's settings change is, to Following up (`legacyEdit`): never consent.
pub fn legacy_edit(method: &str, patch: &Value) -> &'static str {
    let fields: &[&str] = match method {
        "setPreferences" => &["selfImprovement"],
        "setBotLearning" => &["on", "report"],
        _ => &[],
    };
    if fields.iter().any(|key| patch.as_object().is_some_and(|patch| patch.contains_key(*key))) { "upgrade-required" } else { "unrelated" }
}

/// How a command goes on, decided under one serialized host transaction.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// Change state, and keep [`applied`] with the change.
    Commit(Commit),
    /// Answer with this and change nothing.
    Return(Value),
}

/// A command that is to be applied: who and which key, the fingerprint of what it said, and the revision it gives.
#[derive(Clone, Debug, PartialEq)]
pub struct Commit {
    pub host_id: String,
    pub idempotency_key: String,
    pub fingerprint: String,
    pub revision: i64,
}

fn refusal(status: &str) -> Plan {
    Plan::Return(json!({"version": 1, "status": status}))
}

/// `JSON.stringify(command, Object.keys(command).sort())`: the fields in one order, whatever order they came in.
fn canonical(command: &Value) -> String {
    let mut keys: Vec<&String> = command.as_object().map(|map| map.keys().collect()).unwrap_or_default();
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut sorted = Map::new();
    for key in keys {
        sorted.insert(key.clone(), command.at(key).clone());
    }
    js::stringify(&Value::Object(sorted))
}

/// The lowercase hex of a SHA-256.
pub fn sha256_hex(text: &str) -> String {
    Digest::finalize(Sha256::new_with_prefix(text.as_bytes())).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Looks the command up against what the host has: the key it was already applied under, the revision it addressed (`preflight`).
pub fn preflight(ctx: &Context, input: &Value, current_revision: &Value, prior: Option<&Value>) -> Plan {
    let status = access(ctx, input);
    if status != "ok" {
        return refusal(status);
    }
    let (Some(command), Some(current)) = (COMMAND.safe(input), REVISION.safe(current_revision)) else { return refusal("invalid") };
    let current = whole(&current).unwrap_or_default();
    let (host_id, key) = (command.text("hostId").unwrap_or_default(), command.text("idempotencyKey").unwrap_or_default());
    let fingerprint = sha256_hex(&canonical(&command));
    if let Some(prior) = prior {
        let saved = JOURNAL_ENTRY.safe(prior);
        let known = saved.as_ref().filter(|saved| saved.text("hostId") == Some(host_id) && saved.at("receipt").text("idempotencyKey") == Some(key));
        let Some(saved) = known else { return refusal("forbidden") };
        if saved.text("fingerprint") == Some(fingerprint.as_str()) {
            return Plan::Return(saved.at("receipt").clone());
        }
        return Plan::Return(json!({"version": 1, "status": "conflict", "reason": "key-reuse", "currentRevision": current}));
    }
    if command.whole("expectedRevision") != Some(current) {
        return Plan::Return(json!({"version": 1, "status": "conflict", "reason": "revision", "currentRevision": current}));
    }
    if current == MAX_SAFE {
        return refusal("invalid");
    }
    Plan::Commit(Commit { host_id: host_id.to_owned(), idempotency_key: key.to_owned(), fingerprint, revision: current + 1 })
}

/// The journal entry that goes with a change (`applied`). `revision` is the one the change gave.
pub fn applied(plan: &Commit, target_id: &str) -> Result<Value, Issues> {
    let Commit { host_id, idempotency_key, fingerprint, revision } = plan;
    JOURNAL_ENTRY.parse(&json!({"version": 1, "hostId": host_id, "person": "owner", "fingerprint": fingerprint,
        "receipt": {"version": 1, "hostId": host_id, "idempotencyKey": idempotency_key, "status": "applied", "targetId": target_id, "revision": revision}}))
}
