//! The owner's private matters: the rows, and every transition between them. Follows `improvement/matters.mjs`.
//!
//! The rows never enter the shown part of the state. Every transition is one serialized transaction: it runs while the caller holds the
//! workspace, compares the matter's revision, and either takes every change or none. The store knows nothing of chats or bots except what
//! it is handed, so each entry point re-authorizes the store's host and each bot a row involves (its assignee, the sender of its current
//! alert and the sender of any reused delivery) before it reads, writes or returns a row.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

use bk_base::{
    Error, Json, JsonMut, Result, Value, js,
    json::{json, truthy},
    now_ms, uuid,
};
use bk_state::{Chat, State};

use crate::{
    contract::{
        self, COMMAND, COMPACT, Commit, Context, ID, JOURNAL_ENTRY, Plan, QUERY, RESOLUTION_RECORD, REVISION, TIME, access, applied, authorized_work, preflight,
    },
    follow_up::{
        self, DELIVERED, OPERATIONAL_MATTER, PRIVATE_MATTER, after_check, delivery_key, edit_matter, following_rows, journal, matter_key, newest_first,
        recommendation_context, resolve_delivery, sender,
    },
    schema::{Field, Schema, field, optional, strict, string},
};

/// The key of the saved state the rows are kept under.
pub const FIELD: &str = "improvementMatters";
const OWNER: &str = "owner";
const WATCH_COMMANDS: [&str; 6] = ["track", "snooze", "handle", "stop", "reassign", "linkGoal"];
const UNAVAILABLE: &str = "Private matter unavailable";
const REMIND_MIN: i64 = 60_000;
const REMIND_MAX: i64 = 366 * 86_400_000;
/// Marks of a message no person typed in this chat, or one that points somewhere else.
const NOT_A_REPLY: [&str; 13] = [
    "author",
    "from",
    "automatic",
    "taskResult",
    "taskUpdate",
    "taskTitle",
    "taskCardId",
    "agent",
    "also",
    "quote",
    "recipeEvent",
    "workflowRunId",
    "reaction",
];

/// How much of each detail cache is kept. Rows a matter still points at are kept past it. The delivery ledger (`sent`) is the durable
/// dedupe identity and is never pruned.
#[derive(Clone, Copy, Debug)]
pub struct Keep {
    pub deliveries: usize,
    pub sources: usize,
    pub identities: usize,
    pub receipts: usize,
    pub lifecycle: usize,
    pub reminders: usize,
}

impl Default for Keep {
    fn default() -> Self {
        Self { deliveries: 1000, sources: 2000, identities: 5000, receipts: 500, lifecycle: 2000, reminders: 500 }
    }
}

fn id() -> Schema {
    ID.clone()
}

/// One watch's lifecycle for the owner's detail read: what changed, when, by which command.
static LIFECYCLE_ROW: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("at", TIME.clone()),
        field("kind", crate::schema::choice(contract::EVENT_KINDS)),
        optional("botId", id()),
        optional("nextCheckAt", TIME.clone()),
        optional("goalId", id()),
        field("matterId", id()),
    ])
});
static IDENTITY: LazyLock<Schema> =
    LazyLock::new(|| strict(vec![field("matterId", id()), field("evidenceKey", id()), field("eventKey", id()), field("at", TIME.clone())]));
/// What one bot was host-verified to observe. Another bot never reuses or updates this row.
static SOURCE: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("sourceId", id()), field("botId", id()), field("matterId", id()), field("sourceRevision", id()), field("at", TIME.clone())])
});
static LEDGER: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("deliveryId", id()), field("matterId", id()), field("botId", id()), field("key", string().min(1).max(2000)), field("at", TIME.clone())])
});
static OBSERVATION: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("botId", id()), field("sourceId", id()), field("evidenceKey", id()), field("eventKey", id()), field("sourceRevision", id())])
});
/// What the agent commits to: `watchFields` of `matters.mjs`.
pub static WATCH_FIELDS: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        field("botId", id()),
        field("sourceId", id()),
        field("title", COMPACT.clone()),
        field("next", COMPACT.clone()),
        field("nextCheckAt", TIME.clone()),
    ])
});
fn answer_fields() -> Vec<Field> {
    vec![
        field("outcome", crate::schema::choice(&["intentional", "handled", "corrected", "dismissed", "remind"])),
        field("summary", COMPACT.clone()),
        optional("expectedRevision", REVISION.clone()),
        // Only with outcome "remind": the exact time the person asked for.
        optional("remindAt", TIME.clone()),
    ]
}
/// The agent's reading of the person's reply (`answer`).
pub static ANSWER: LazyLock<Schema> = LazyLock::new(|| strict(answer_fields()));
static RESPONSE: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = answer_fields();
    fields.extend([optional("resolutionId", id()), optional("at", TIME.clone())]);
    strict(fields)
});
/// An occurrence the person explicitly agreed to: the existing runner sends one reminder at `at`.
static REMINDER_ROW: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![field("matterId", id()), field("jobId", id()), field("reminderId", id()), field("resolutionId", id()), field("at", TIME.clone())])
});

fn zod(issues: crate::schema::Issues) -> Error {
    Error::new(issues.message())
}

fn refused(status: &str) -> Value {
    json!({"version": 1, "status": status})
}

fn conflict(reason: &str, current: i64) -> Value {
    json!({"version": 1, "status": "conflict", "reason": reason, "currentRevision": current})
}

fn terminal(m: &Value) -> bool {
    matches!(m.text("state"), Some("handled" | "stopped"))
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.text(key).unwrap_or_default()
}

fn has_job(m: &Value) -> bool {
    m.has("job")
}

/// A client-typed message's durable identity (`clientMessageTag` of the workspace).
fn client_message_id(text: &str) -> bool {
    (1..=80).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn keep_rows(rows: &mut Vec<Value>, limit: usize, pinned: impl Fn(&Value) -> bool) {
    if rows.len() > limit {
        let mut at = 0;
        rows.retain(|row| {
            at += 1;
            at <= limit || pinned(row)
        });
    }
}

fn parsed_rows(rows: &Value, schema: &Schema) -> Vec<Value> {
    rows.as_array().map_or_else(Vec::new, |rows| rows.iter().filter_map(|row| schema.safe(row)).collect())
}

/// Keeps the first (newest) row for each identity.
fn unique_by(rows: Vec<Value>, keys: impl Fn(&Value) -> Vec<String>) -> Vec<Value> {
    let mut seen = HashSet::new();
    rows.into_iter()
        .filter(|row| {
            let ids: Vec<String> = keys(row).into_iter().enumerate().map(|(at, key)| format!("{at}:{key}")).collect();
            if ids.iter().any(|key| seen.contains(key)) {
                return false;
            }
            seen.extend(ids);
            true
        })
        .collect()
}

fn agreed(reminders: &[Value], host_id: &str, matter_id: &str, job_id: &str) -> Option<Value> {
    let r = reminders.iter().find(|row| text(row, "matterId") == matter_id && text(row, "jobId") == job_id)?;
    Some(json!({"hostId": host_id, "person": OWNER, "matterId": r.at("matterId"), "jobId": r.at("jobId"), "reminderId": r.at("reminderId"), "at": r.at("at")}))
}

fn entry_of(d: &Value) -> Value {
    json!({"deliveryId": d.at("deliveryId"), "matterId": d.at("matterId"), "botId": d.at("botId"), "key": delivery_key(d), "at": d.at("at")})
}

fn brief(r: &Value) -> Value {
    json!({"deliveryId": r.at("deliveryId"), "sourceRevision": r.at("sourceRevision"), "at": r.at("at"), "outcome": r.at("outcome"), "summary": r.at("summary")})
}

fn key_of(host_id: &str, row: &Value) -> String {
    matter_key(&json!({"hostId": host_id, "person": OWNER, "evidenceKey": row.at("evidenceKey"), "eventKey": row.at("eventKey")}))
}

fn reason_of(error: &Error) -> &'static str {
    match error.message() {
        "Revision conflict" => "revision",
        "Superseded delivery" => "superseded",
        "Unmatched sender" => "sender",
        "Stale response" => "stale",
        "Resolution ID conflict" => "key-reuse",
        "Unmatched response" => "unmatched",
        _ => "forbidden",
    }
}

/// The rows of a store, to put back when a transaction fails.
#[derive(Clone)]
struct Rows {
    matters: Vec<Value>,
    outcomes: Vec<Value>,
    identities: Vec<Value>,
    sources: Vec<Value>,
    deliveries: Vec<Value>,
    sent: Vec<Value>,
    receipts: Vec<Value>,
    lifecycle: Vec<Value>,
    reminders: Vec<Value>,
}

/// Stages a delivery in a draft: gives its id, or nothing when that send was already made.
pub type Stage<'a> = &'a mut dyn FnMut(&Value) -> Option<String>;
/// The agreed reminder of a watch (its matter and job id), as the store has it now.
pub type Agreed<'a> = &'a dyn Fn(&str, &str) -> Option<Value>;
/// What the scheduler changes in a draft of the state: it says whether the draft is to be kept.
pub type Change<'a> = &'a mut dyn FnMut(&mut Value, Stage, Agreed) -> bool;

/// What the scheduler asks of the host while it commits (the `post` and `guard` hooks of `jobStore`).
pub trait Hooks {
    /// Whether a decided row still stands on the exact evidence it was decided on, read by the same bot from the same private chat.
    fn guard(&self, matters: &Matters, row: &Value) -> bool;
    /// Whether there is a private chat for this alert. `matter` is the matter it is about.
    fn can_post(&self, matter: Option<&Value>, delivery: &Value) -> bool;
    /// Posts the alert in that chat. Called inside the transaction, after everything that can fail.
    fn post(&mut self, matter: Option<&Value>, delivery: &Value);
}

/// The owner's matters.
pub struct Matters {
    host_id: String,
    keep: Keep,
    pub matters: Vec<Value>,
    pub outcomes: Vec<Value>,
    pub identities: Vec<Value>,
    pub sources: Vec<Value>,
    pub deliveries: Vec<Value>,
    pub sent: Vec<Value>,
    pub receipts: Vec<Value>,
    pub lifecycle: Vec<Value>,
    pub reminders: Vec<Value>,
    /// Saved with no rows once a device may address this host (see [`Matters::pin_host`]).
    pinned: bool,
    /// The saved key is out of date.
    dirty: bool,
    /// The scheduler's snapshot, replaced by every commit.
    snapshot: Option<Arc<Value>>,
}

impl Matters {
    /// Reads what was saved. Unsupported or foreign rows are dropped, never migrated as owner data.
    pub fn load(saved: &Value, keep: Keep) -> Self {
        let data = if saved.is_object() && saved.at("version").as_f64() == Some(1.0) { saved } else { &Value::Null };
        // Host-local namespace for IDs. It never changes once rows exist, even if the Link server ID does.
        let host_id = data.get("hostId").filter(|given| ID.is(given)).and_then(Value::as_str).map_or_else(|| format!("host-{}", uuid()), str::to_owned);
        let mine = |row: &Value| text(row, "hostId") == host_id && text(row, "person") == OWNER;
        let matters = unique_by(parsed_rows(data.at("matters"), &PRIVATE_MATTER).into_iter().filter(&mine).collect(), |m| {
            vec![text(m, "matterId").to_owned(), matter_key(m), text(m.at("job"), "jobId").to_owned()]
        });
        let outcomes = unique_by(
            parsed_rows(data.at("outcomes"), &OPERATIONAL_MATTER)
                .into_iter()
                .filter(&mine)
                .filter(|o| !matters.iter().any(|m| m.at("matterId") == o.at("matterId")))
                .collect(),
            |o| vec![text(o, "matterId").to_owned()],
        );
        let identities = unique_by(parsed_rows(data.at("identities"), &IDENTITY), |i| vec![text(i, "matterId").to_owned(), key_of(&host_id, i)]);
        let sources = unique_by(parsed_rows(data.at("sources"), &SOURCE), |s| vec![js::stringify(&json!([s.at("sourceId"), s.at("botId")]))]);
        let mut deliveries =
            unique_by(parsed_rows(data.at("deliveries"), &DELIVERED).into_iter().filter(&mine).collect(), |d| vec![text(d, "deliveryId").to_owned()]);
        deliveries.sort_by(newest_first);
        let known = if data.at("sent").is_array() { parsed_rows(data.at("sent"), &LEDGER) } else { deliveries.iter().map(entry_of).collect() };
        let mut sent = unique_by(known, |s| vec![text(s, "deliveryId").to_owned()]);
        sent.sort_by(newest_first);
        let receipts = unique_by(parsed_rows(data.at("receipts"), &JOURNAL_ENTRY).into_iter().filter(|e| text(e, "hostId") == host_id).collect(), |e| {
            vec![text(e.at("receipt"), "idempotencyKey").to_owned()]
        });
        let lifecycle = parsed_rows(data.at("lifecycle"), &LIFECYCLE_ROW);
        let reminders = parsed_rows(data.at("reminders"), &REMINDER_ROW)
            .into_iter()
            .filter(|r| matters.iter().any(|m| m.at("matterId") == r.at("matterId") && m.at("job").at("jobId") == r.at("jobId")))
            .collect();
        Self {
            host_id,
            keep,
            matters,
            outcomes,
            identities,
            sources,
            deliveries,
            sent,
            receipts,
            lifecycle,
            reminders,
            pinned: data.yes("pinned"),
            dirty: false,
            snapshot: None,
        }
    }

    /// The namespace of this host's ids.
    pub fn host_id(&self) -> &str {
        &self.host_id
    }

    /// Keeps this host ID across restarts before the first row exists, so a change a device queued offline against it still reaches this
    /// host. Called while Following up is on.
    pub fn pin_host(&mut self) {
        if !self.pinned {
            self.pinned = true;
            self.dirty = true;
        }
    }

    /// What the saved state holds: nothing while there are no rows and no pin, else the rows.
    pub fn persisted(&self) -> Option<Value> {
        let any =
            [&self.matters, &self.outcomes, &self.identities, &self.sources, &self.deliveries, &self.sent, &self.receipts].iter().any(|rows| !rows.is_empty());
        if !any && !self.pinned {
            return None;
        }
        let mut out = json!({
            "version": 1, "hostId": self.host_id, "matters": self.matters, "outcomes": self.outcomes, "identities": self.identities, "sources": self.sources,
            "deliveries": self.deliveries, "sent": self.sent, "receipts": self.receipts, "lifecycle": self.lifecycle,
        });
        if !self.reminders.is_empty() {
            out.put("reminders", Value::Array(self.reminders.clone()));
        }
        if self.pinned {
            out.put("pinned", true);
        }
        Some(out)
    }

    /// Puts the rows in the state, when they changed. Quiet: nothing is announced to the windows (`ws.save(false)`).
    pub fn flush(&mut self, state: &mut State) {
        if !std::mem::take(&mut self.dirty) {
            return;
        }
        match self.persisted() {
            Some(rows) => *state.key_mut(FIELD) = rows,
            None => {
                state.remove_key(FIELD);
            }
        }
    }

    /// One matter's lifecycle, oldest first.
    pub fn events(&self, matter_id: &str) -> Vec<Value> {
        self.lifecycle
            .iter()
            .filter(|e| text(e, "matterId") == matter_id)
            .map(|e| {
                let mut e = e.clone();
                e.drop_field("matterId");
                e
            })
            .rev()
            .collect()
    }

    fn event(&mut self, matter_id: &str, kind: &str, extra: Vec<(&str, Value)>) -> Result<()> {
        let mut row = json!({"matterId": matter_id, "at": now_ms(), "kind": kind});
        for (key, value) in extra {
            row.put(key, value);
        }
        let row = LIFECYCLE_ROW.parse(&row).map_err(zod)?;
        self.lifecycle.insert(0, row);
        Ok(())
    }

    fn rows(&self) -> Rows {
        Rows {
            matters: self.matters.clone(),
            outcomes: self.outcomes.clone(),
            identities: self.identities.clone(),
            sources: self.sources.clone(),
            deliveries: self.deliveries.clone(),
            sent: self.sent.clone(),
            receipts: self.receipts.clone(),
            lifecycle: self.lifecycle.clone(),
            reminders: self.reminders.clone(),
        }
    }

    fn restore(&mut self, rows: Rows) {
        let Rows { matters, outcomes, identities, sources, deliveries, sent, receipts, lifecycle, reminders } = rows;
        (self.matters, self.outcomes, self.identities, self.sources, self.deliveries) = (matters, outcomes, identities, sources, deliveries);
        (self.sent, self.receipts, self.lifecycle, self.reminders) = (sent, receipts, lifecycle, reminders);
    }

    /// One transaction: apply in memory, or put every collection back.
    fn commit<T>(&mut self, change: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let before = self.rows();
        self.snapshot = None;
        match change(self) {
            Ok(value) => {
                self.prune();
                self.dirty = true;
                Ok(value)
            }
            Err(error) => {
                self.restore(before);
                Err(error)
            }
        }
    }

    fn prune(&mut self) {
        let live: HashSet<String> = self.matters.iter().chain(&self.outcomes).map(|m| text(m, "matterId").to_owned()).collect();
        let told: HashSet<String> =
            self.matters.iter().chain(&self.outcomes).filter_map(|m| m.text("lastDeliveryId")).filter(|id| !id.is_empty()).map(str::to_owned).collect();
        let watched: HashSet<String> = self.matters.iter().map(|m| text(m, "sourceId").to_owned()).collect();
        keep_rows(&mut self.deliveries, self.keep.deliveries, |d| told.contains(text(d, "deliveryId")));
        keep_rows(&mut self.sources, self.keep.sources, |s| watched.contains(text(s, "sourceId")));
        keep_rows(&mut self.identities, self.keep.identities, |i| live.contains(text(i, "matterId")));
        self.receipts.truncate(self.keep.receipts);
        keep_rows(&mut self.lifecycle, self.keep.lifecycle, |e| live.contains(text(e, "matterId")));
        let matters = &self.matters;
        self.reminders.retain(|r| {
            matters.iter().any(|m| m.at("matterId") == r.at("matterId") && m.at("job").at("jobId") == r.at("jobId") && !m.at("job").at("nextCheckAt").is_null())
        });
        self.reminders.truncate(self.keep.reminders);
    }

    // ── what the scheduler runs on ────────────────────────────────────────────────────────────────────────────────────────────────────

    /// The scheduler's snapshot: the same object until the next commit.
    pub fn snapshot(&mut self) -> Arc<Value> {
        if let Some(held) = &self.snapshot {
            return held.clone();
        }
        // One source row per watch: the assignee's own, else the observation it was handed over from.
        let sources: Vec<Value> = self
            .matters
            .iter()
            .filter_map(|m| {
                let rows: Vec<&Value> = self.sources.iter().filter(|s| s.at("sourceId") == m.at("sourceId") && s.at("matterId") == m.at("matterId")).collect();
                rows.iter().find(|row| row.at("botId") == m.at("botId")).or_else(|| rows.first()).map(|row| (*row).clone())
            })
            .collect();
        let held = Arc::new(json!({"version": 1, "hostId": self.host_id, "matters": self.matters, "sources": sources, "deliveries": self.deliveries}));
        self.snapshot = Some(held.clone());
        held
    }

    /// Applies the scheduler's draft in one commit: the next check, the source revision the assignee observed, the delivery receipt and its
    /// owner-only post. `change` edits the draft and says whether it is to be kept; it may stage a delivery, which gives its id, or nothing
    /// when that send was already made. Gives whether anything was committed.
    pub fn transact(&mut self, hooks: &mut dyn Hooks, change: Change) -> Result<bool> {
        let base = self.snapshot();
        let mut draft = (*base).clone();
        let mut staged: Vec<String> = Vec::new();
        let sent = self.sent.clone();
        let (reminders, host_id) = (self.reminders.clone(), self.host_id.clone());
        let changed = change(
            &mut draft,
            &mut |delivery| {
                let key = delivery_key(delivery);
                if sent.iter().any(|s| s.at("deliveryId") == delivery.at("deliveryId") || text(s, "key") == key) {
                    return None;
                }
                let id = text(delivery, "deliveryId").to_owned();
                staged.push(id.clone());
                Some(id)
            },
            &|matter_id, job_id| agreed(&reminders, &host_id, matter_id, job_id),
        );
        if !changed {
            return Ok(false);
        }
        let rows: Vec<Value> = draft
            .list("matters")
            .iter()
            .filter(|row| self.matters.iter().find(|m| m.at("matterId") == row.at("matterId")).is_some_and(|current| current != *row))
            .cloned()
            .collect();
        // Recheck just before the commit, after every await: a decided result needs its exact source.
        if rows.iter().any(|row| !hooks.guard(self, row)) {
            return Ok(false);
        }
        let mut deliveries = Vec::new();
        for id in &staged {
            let Some(row) = draft.list("deliveries").iter().find(|row| text(row, "deliveryId") == id) else { continue };
            deliveries.push(DELIVERED.parse(row).map_err(zod)?);
        }
        let matters_of: Vec<Option<Value>> = deliveries.iter().map(|d| self.matter(text(d, "matterId")).cloned()).collect();
        if deliveries.iter().zip(&matters_of).any(|(d, m)| !hooks.can_post(m.as_ref(), d)) {
            return Ok(false);
        }
        let sources = draft.list("sources").to_vec();
        self.commit(|this| {
            for row in &rows {
                let was_handled = this.matters.iter().find(|m| m.at("matterId") == row.at("matterId")).is_some_and(|m| m.text("state") == Some("handled"));
                this.put(row)?;
                if row.text("state") == Some("handled") && !was_handled {
                    this.event(text(row, "matterId"), "handled", vec![])?;
                }
            }
            for s in &sources {
                let Some(m) = this.matters.iter().find(|row| row.at("matterId") == s.at("matterId")) else { continue };
                if m.at("botId") != s.at("botId") {
                    continue;
                }
                for row in &mut this.sources {
                    if row.at("sourceId") == s.at("sourceId") && row.at("botId") == s.at("botId") && row.at("matterId") == s.at("matterId") {
                        row.put("sourceRevision", s.at("sourceRevision").clone());
                        row.put("at", s.at("at").clone());
                    }
                }
            }
            for d in &deliveries {
                this.sent.insert(0, entry_of(d));
                this.sent.sort_by(newest_first);
                this.deliveries.insert(0, d.clone());
                this.deliveries.sort_by(newest_first);
            }
            // The posts join the same save. Nothing after them can fail, so no post has to be taken back.
            for (d, m) in deliveries.iter().zip(&matters_of) {
                hooks.post(m.as_ref(), d);
            }
            Ok(())
        })?;
        Ok(true)
    }

    // ── who may see what ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

    /// The agreed time also constrains earlier checks. The scheduler decides when the occurrence is due and uses its stable ID to avoid
    /// repeating a delivered reminder.
    pub fn agreed_reminder(&self, matter_id: &str, job_id: &str) -> Option<Value> {
        agreed(&self.reminders, &self.host_id, matter_id, job_id)
    }

    /// Background work for the owner's own bots on this host. Never a member's bot or chat.
    pub fn owner_work(&self, state: &State) -> Context {
        Context::work(&self.host_id, state.bots().iter().filter(|bot| bot.created_by.is_none()).map(|bot| bot.id.clone()).collect())
    }

    /// The context may act for this bot on this store's host.
    pub fn may(&self, ctx: &Context, bot_id: &str) -> bool {
        authorized_work(ctx, &self.host_id, bot_id)
    }

    /// The context may see this row: its assignee and the sender of its current alert.
    pub fn visible(&self, ctx: &Context, m: &Value) -> bool {
        self.may(ctx, text(m, "botId")) && self.may(ctx, &sender(m))
    }

    /// A watch, or a matter that only has its outcome, by id.
    pub fn matter(&self, matter_id: &str) -> Option<&Value> {
        self.matters.iter().find(|m| text(m, "matterId") == matter_id).or_else(|| self.outcomes.iter().find(|o| text(o, "matterId") == matter_id))
    }

    /// Writes a matter row in place, wherever it lives.
    pub fn put(&mut self, next: &Value) -> Result<()> {
        let matter_id = text(next, "matterId");
        if let Some(at) = self.matters.iter().position(|m| text(m, "matterId") == matter_id) {
            self.matters[at] = PRIVATE_MATTER.parse(next).map_err(zod)?;
            return Ok(());
        }
        let row = OPERATIONAL_MATTER.parse(next).map_err(zod)?;
        match self.outcomes.iter().position(|o| text(o, "matterId") == matter_id) {
            Some(at) => self.outcomes[at] = row,
            None => self.outcomes.insert(0, row),
        }
        Ok(())
    }

    // ── evidence identity ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Host evidence about an underlying event. A new copy, receipt or wording with the same evidenceKey and eventKey joins the same
    /// matter. Nothing here creates a watch or alert. Gives the matter ID and how the fresh evidence compares, for the agent to judge.
    pub fn observe(&mut self, work: &Context, input: &Value) -> Result<Value> {
        let o = OBSERVATION.parse(input).map_err(zod)?;
        if !self.may(work, text(&o, "botId")) {
            return Err(Error::new(UNAVAILABLE));
        }
        let key = key_of(&self.host_id, &o);
        let known = self.identities.iter().find(|i| key_of(&self.host_id, i) == key).cloned();
        let claimed = self.sources.iter().position(|s| s.at("sourceId") == o.at("sourceId") && s.at("botId") == o.at("botId"));
        // A source is one event's evidence. It never moves to another event or evidence namespace.
        if let Some(at) = claimed
            && known.as_ref().map(|k| k.at("matterId")) != Some(self.sources[at].at("matterId"))
        {
            return Err(Error::new("Source belongs to another matter"));
        }
        let matter_id = known.as_ref().map_or_else(|| format!("matter-{}", uuid()), |k| text(k, "matterId").to_owned());
        let at = now_ms();
        // Only this bot's own source row changes; an existing identity is never rewritten.
        if claimed.is_none_or(|held| self.sources[held].at("sourceRevision") != o.at("sourceRevision")) {
            self.commit(|this| {
                if known.is_none() {
                    this.identities.insert(0, json!({"matterId": matter_id, "evidenceKey": o.at("evidenceKey"), "eventKey": o.at("eventKey"), "at": at}));
                }
                let mut sources = vec![
                    json!({"sourceId": o.at("sourceId"), "botId": o.at("botId"), "matterId": matter_id, "sourceRevision": o.at("sourceRevision"), "at": at}),
                ];
                sources.extend(this.sources.iter().enumerate().filter(|(index, _)| Some(*index) != claimed).map(|(_, row)| row.clone()));
                this.sources = sources;
                Ok(())
            })?;
        }
        let assessment = self.assess(work, text(&o, "botId"), &matter_id, o.at("sourceRevision"));
        Ok(json!({"matterId": matter_id, "assessment": assessment}))
    }

    /// What changed since this bot last told the person, and since their answer. Context, not a veto: no field blocks a send, and one
    /// resolution never bans the matter. Only this bot's own alerts and answers; watch state only when the context may see the watch.
    pub fn assess(&self, work: &Context, bot_id: &str, matter_id: &str, source_revision: &Value) -> Value {
        if !self.may(work, bot_id) || !ID.is(source_revision) {
            return Value::Null;
        }
        let m = self.matter(matter_id);
        let watch = m.filter(|m| has_job(m) && self.visible(work, m));
        let told = self.deliveries.iter().find(|d| text(d, "matterId") == matter_id && text(d, "botId") == bot_id);
        let answers: Vec<Value> =
            m.map_or_else(Vec::new, |m| journal(m).into_iter().filter(|e| text(e, "botId") == bot_id).map(|e| e.at("response").clone()).collect());
        let answered = told.and_then(|told| answers.iter().rev().find(|r| r.at("deliveryId") == told.at("deliveryId")));
        let latest = answers.last();
        json!({
            "matterId": matter_id,
            "tracked": watch.is_some(),
            "state": watch.map_or(Value::Null, |w| w.at("state").clone()),
            "nextCheckAt": watch.map_or(Value::Null, |w| w.at("job").at("nextCheckAt").clone()),
            "lastCommunicated": told.map_or(Value::Null, |told| json!({
                "deliveryId": told.at("deliveryId"), "at": told.at("at"), "sourceRevision": told.at("sourceRevision"),
                "fact": told.at("fact"), "action": told.at("action"), "reAlertWhen": told.at("reAlertWhen"),
            })),
            "resolution": answered.map_or(Value::Null, brief),
            "priorResolution": if answered.is_none() { latest.map_or(Value::Null, brief) } else { Value::Null },
            "changedSinceCommunicated": told.is_none_or(|told| told.at("sourceRevision") != source_revision),
            "changedSinceResolution": latest.map_or(Value::Null, |latest| Value::Bool(latest.at("sourceRevision") != source_revision)),
        })
    }

    // ── watches (owner devices through Link, and the agent's own commitments) ─────────────────────────────────────────────────────────

    /// One command of the owner's devices. `ctx` carries the goals the command may name.
    pub fn mutate(&mut self, ctx: &Context, input: &Value) -> Result<Value> {
        let status = access(ctx, input);
        if status != "ok" {
            return Ok(refused(status));
        }
        if ctx.host_id.as_deref() != Some(self.host_id.as_str()) {
            return Ok(refused("wrong-host"));
        }
        let cmd = COMMAND.parse(input).map_err(zod)?;
        let kind = text(&cmd, "type");
        if !WATCH_COMMANDS.contains(&kind) {
            return Ok(refused("unsupported"));
        }
        let prior = self.receipts.iter().find(|e| e.at("receipt").at("idempotencyKey") == cmd.at("idempotencyKey")).cloned();
        if let Some(prior) = prior {
            // A replay returns its acknowledgement only to a context that may still see the row.
            let Some(row) = self.matter(text(prior.at("receipt"), "targetId")).filter(|row| self.visible(ctx, row)) else { return Ok(refused("not-found")) };
            return Ok(match preflight(ctx, input, row.at("revision"), Some(&prior)) {
                Plan::Return(result) => result,
                Plan::Commit(_) => refused("invalid"),
            });
        }
        // The owner may give evidence any bot they authorize observed to the watch's assignee.
        let tracking = kind == "track";
        let target = if tracking {
            self.track_target(ctx, text(&cmd, "sourceId"), text(&cmd, "botId"), false)
        } else {
            self.matters.iter().find(|m| m.at("matterId") == cmd.at("matterId")).cloned()
        };
        let Some(target) = target else { return Ok(refused("not-found")) };
        // Another bot's watch or alert is not disclosed: no state, revision or receipt.
        if !target.yes("unseen") && !self.visible(ctx, &target) {
            return Ok(refused("not-found"));
        }
        // A new watch addresses revision 0 even when the event already has an alert outcome.
        let watched = has_job(&target);
        let current = if !tracking || watched { target.whole("revision").unwrap_or_default() } else { 0 };
        if tracking && watched && terminal(&target) {
            return Ok(conflict("terminal", current));
        }
        let plan = match preflight(ctx, input, &Value::from(current), None) {
            Plan::Return(result) => return Ok(result),
            Plan::Commit(plan) => plan,
        };
        if tracking {
            let created = self.watch(Some(&target), &cmd, target.at("source"))?;
            let entry = applied(&Commit { revision: created.whole("revision").unwrap_or_default(), ..plan }, text(&created, "matterId")).map_err(zod)?;
            return self.commit(|this| {
                this.adopt(&created);
                this.receipts.insert(0, entry.clone());
                this.event(
                    text(&created, "matterId"),
                    "tracked",
                    vec![("botId", created.at("botId").clone()), ("nextCheckAt", created.at("job").at("nextCheckAt").clone())],
                )?;
                Ok(entry.at("receipt").clone())
            });
        }
        let next = match edit_matter(&target, &cmd, ctx) {
            Ok(next) => next,
            Err(error) => {
                return Ok(match error.message() {
                    "Terminal watch" => conflict("terminal", current),
                    "Revision conflict" => conflict("revision", current),
                    _ => refused("forbidden"),
                });
            }
        };
        let entry = applied(&plan, text(&next, "matterId")).map_err(zod)?;
        self.commit(|this| {
            this.put(&next)?;
            this.receipts.insert(0, entry.clone());
            // A later snooze, stop or handled from the owner replaces any reminder they asked for.
            if matches!(kind, "snooze" | "stop" | "handle") {
                this.reminders.retain(|r| r.at("matterId") != next.at("matterId"));
            }
            let matter_id = text(&next, "matterId");
            match kind {
                "linkGoal" if truthy(cmd.at("goalId")) => this.event(matter_id, "linked", vec![("goalId", cmd.at("goalId").clone())])?,
                "linkGoal" => this.event(matter_id, "unlinked", vec![])?,
                "reassign" => this.event(matter_id, "reassigned", vec![("botId", cmd.at("botId").clone())])?,
                "snooze" => this.event(matter_id, "snoozed", vec![("nextCheckAt", cmd.at("nextCheckAt").clone())])?,
                "handle" => this.event(matter_id, "handled", vec![])?,
                _ => this.event(matter_id, "stopped", vec![])?,
            }
            Ok(entry.at("receipt").clone())
        })
    }

    /// The agent's own commitment, from verified work context. A duplicate request for the same event returns the existing watch: no
    /// second row, job or reminder. Gives `{ matter, created }`.
    pub fn track(&mut self, work: &Context, input: &Value) -> Result<Value> {
        let fields = WATCH_FIELDS.parse(input).map_err(zod)?;
        if !self.may(work, text(&fields, "botId")) {
            return Err(Error::new(UNAVAILABLE));
        }
        // An agent's commitment uses only evidence the host saw that same bot observe.
        let target = self.track_target(work, text(&fields, "sourceId"), text(&fields, "botId"), true);
        let Some(target) = target.filter(|t| t.yes("unseen") || self.visible(work, t)) else { return Err(Error::new(UNAVAILABLE)) };
        if has_job(&target) {
            return Ok(json!({"matter": self.view(work, &target), "created": false}));
        }
        let created = self.watch(Some(&target), &fields, target.at("source"))?;
        self.commit(|this| {
            this.adopt(&created);
            this.event(
                text(&created, "matterId"),
                "committed",
                vec![("botId", created.at("botId").clone()), ("nextCheckAt", created.at("job").at("nextCheckAt").clone())],
            )?;
            Ok(json!({"matter": this.view(work, &created), "created": true}))
        })
    }

    /// The source row the context may use, then its matter. The assignee's own observation wins. Otherwise the owner may hand over
    /// another bot's, only when every such row is the same event. Nothing: none, or ambiguous. `unseen`: no watch or alert yet.
    pub fn track_target(&self, ctx: &Context, source_id: &str, bot_id: &str, own_only: bool) -> Option<Value> {
        let rows: Vec<&Value> = self.sources.iter().filter(|s| text(s, "sourceId") == source_id && self.may(ctx, text(s, "botId"))).collect();
        let own = rows.iter().find(|row| text(row, "botId") == bot_id);
        let events: HashSet<&str> = rows.iter().map(|row| text(row, "matterId")).collect();
        let s = match own {
            Some(own) => Some(*own),
            None if own_only || events.len() != 1 => None,
            None => rows.first().copied(),
        }?;
        let mut target = match self.matter(text(s, "matterId")) {
            Some(m) => m.clone(),
            None => json!({"matterId": s.at("matterId"), "revision": 0, "unseen": true}),
        };
        target.put("source", s.clone());
        Some(target)
    }

    /// A watch as the caller may see it: no evidence keys, and only answers to alerts it may see.
    pub fn view(&self, ctx: &Context, m: &Value) -> Value {
        json!({
            "matterId": m.at("matterId"), "revision": m.at("revision"), "botId": m.at("botId"), "title": m.at("title"), "next": m.at("next"), "state": m.at("state"),
            "checkPending": m.at("checkPending"), "nextCheckAt": m.at("job").at("nextCheckAt"), "sourceId": m.at("sourceId"), "sourceRevision": m.at("sourceRevision"),
            "history": journal(m).iter().filter(|e| self.may(ctx, text(e, "botId"))).map(|e| e.at("response").clone()).collect::<Vec<_>>(),
        })
    }

    /// A watch adopts the operational outcome of the same event: one identity and history.
    fn watch(&self, target: Option<&Value>, fields: &Value, source: &Value) -> Result<Value> {
        let matter_id = text(source, "matterId");
        let Some(ident) = self.identities.iter().find(|i| text(i, "matterId") == matter_id) else {
            return Err(Error::new("Cannot read properties of undefined (reading 'evidenceKey')"));
        };
        let outcome = target.filter(|t| !t.yes("unseen")).map(|t| {
            let mut rest = t.clone();
            rest.drop_field("source");
            rest
        });
        let outcome = outcome.as_ref();
        let last_delivery = outcome.and_then(|o| o.text("lastDeliveryId")).filter(|id| !id.is_empty());
        let mut row = json!({
            "version": 1, "hostId": self.host_id, "person": OWNER, "botId": fields.at("botId"), "matterId": matter_id,
            "revision": outcome.and_then(|o| o.whole("revision")).unwrap_or_default() + 1,
            "lastDeliveryId": outcome.map_or(&Value::Null, |o| o.at("lastDeliveryId")),
            "resolution": outcome.map_or(&Value::Null, |o| o.at("resolution")),
        });
        if let (Some(outcome), Some(id)) = (outcome, last_delivery) {
            row.put("lastDeliveryOrigin", json!({"deliveryId": id, "botId": sender(outcome)}));
        }
        if let Some(outcome) = outcome.filter(|o| truthy(o.at("resolution"))) {
            row.put("resolutionJournal", Value::Array(journal(outcome)));
        }
        for (key, value) in [
            ("sourceId", source.at("sourceId").clone()),
            ("evidenceKey", ident.at("evidenceKey").clone()),
            ("eventKey", ident.at("eventKey").clone()),
            ("sourceRevision", source.at("sourceRevision").clone()),
            ("title", fields.at("title").clone()),
            ("next", fields.at("next").clone()),
            ("state", "pending".into()),
            ("checkPending", false.into()),
            ("job", json!({"jobId": format!("follow-up-{matter_id}"), "nextCheckAt": fields.at("nextCheckAt")})),
            ("projection", json!({"projectionId": format!("following-{}", uuid()), "visibility": "private"})),
        ] {
            row.put(key, value);
        }
        PRIVATE_MATTER.parse(&row).map_err(zod)
    }

    fn adopt(&mut self, created: &Value) {
        self.outcomes.retain(|o| o.at("matterId") != created.at("matterId"));
        self.matters.insert(0, created.clone());
    }

    /// The owner's private Following up rows. No evidence, journal or source keys.
    pub fn following(&self, ctx: &Context) -> Result<Vec<Value>> {
        if ctx.host_id.as_deref() != Some(self.host_id.as_str()) {
            return Ok(Vec::new());
        }
        let rows: Vec<Value> = self.matters.iter().filter(|m| self.visible(ctx, m)).cloned().collect();
        following_rows(&rows, ctx)
    }

    /// One matter's detail for the owner device: source and the answers to alerts it may see.
    pub fn read(&self, ctx: &Context, input: &Value) -> Result<Value> {
        let status = access(ctx, input);
        if status != "ok" {
            return Ok(refused(status));
        }
        if ctx.host_id.as_deref() != Some(self.host_id.as_str()) {
            return Ok(refused("wrong-host"));
        }
        let q = QUERY.parse(input).map_err(zod)?;
        if text(&q, "type") != "matter" {
            return Ok(refused("unsupported"));
        }
        let Some(m) = self.matters.iter().find(|row| row.at("matterId") == q.at("matterId")).filter(|m| self.visible(ctx, m)) else {
            return Ok(refused("not-found"));
        };
        Ok(json!({
            "version": 1, "hostId": self.host_id, "type": "matter", "matterId": m.at("matterId"), "revision": m.at("revision"),
            "sourceId": m.at("sourceId"), "sourceRevision": m.at("sourceRevision"),
            "history": journal(m).iter().filter(|e| self.may(ctx, text(e, "botId"))).map(|e| e.at("response").clone()).collect::<Vec<_>>(),
            "events": self.events(text(m, "matterId")).into_iter().filter(|e| !truthy(e.at("botId")) || self.may(ctx, text(e, "botId"))).collect::<Vec<_>>(),
        }))
    }

    // ── checks on the existing schedule ───────────────────────────────────────────────────────────────────────────────────────────────

    /// The watches whose next check has come.
    pub fn due(&self, now: i64) -> Result<Vec<Value>> {
        follow_up::due(&self.matters, now)
    }

    /// Result of a check started from `snapshot`. A concurrent stop, snooze, reassignment or reply wins over a late result. A partial or
    /// failed source leaves the check pending.
    pub fn finish_check(&mut self, snapshot: &Value, result: &Value) -> Result<Value> {
        let Some(current) = self.matters.iter().find(|m| m.at("matterId") == snapshot.at("matterId")).cloned() else {
            return Ok(json!({"applied": false, "reason": "not-found"}));
        };
        let next = match after_check(snapshot, result, &current) {
            Ok(next) => next,
            Err(error) => {
                let reason = match error.message() {
                    "Terminal watch" => "terminal",
                    "Revision conflict" => "revision",
                    _ => "invalid",
                };
                return Ok(json!({"applied": false, "reason": reason}));
            }
        };
        self.commit(|this| {
            // Only the assignee's own observation of this exact event; otherwise just the watch changes.
            if next.at("sourceRevision") != current.at("sourceRevision") {
                let at = now_ms();
                for s in &mut this.sources {
                    if s.at("sourceId") == next.at("sourceId") && s.at("botId") == next.at("botId") && s.at("matterId") == next.at("matterId") {
                        s.put("sourceRevision", next.at("sourceRevision").clone());
                        s.put("at", at);
                    }
                }
            }
            this.put(&next)?;
            Ok(json!({"applied": true, "matter": next}))
        })
    }

    // ── deliveries and replies ────────────────────────────────────────────────────────────────────────────────────────────────────────

    /// What the person actually saw. Use the proactive run ID as deliveryId so a reply in that chat binds to it. An exact retry (same
    /// deliveryId, or deliveryKey) records nothing new, even after its detail has left the cache. The newest delivery is current,
    /// whatever order they arrive in.
    pub fn record_delivery(&mut self, work: &Context, input: &Value) -> Result<Value> {
        let d = DELIVERED.parse(input).map_err(zod)?;
        if text(&d, "hostId") != self.host_id || !self.may(work, text(&d, "botId")) {
            return Err(Error::new(UNAVAILABLE));
        }
        if !self.identities.iter().any(|i| i.at("matterId") == d.at("matterId")) {
            return Err(Error::new("Unknown matter"));
        }
        let m = self.matter(text(&d, "matterId")).cloned();
        if m.as_ref().is_some_and(|m| !self.visible(work, m)) {
            return Err(Error::new(UNAVAILABLE));
        }
        let key = delivery_key(&d);
        if let Some(same) = self.sent.iter().find(|s| s.at("deliveryId") == d.at("deliveryId")).cloned() {
            if text(&same, "key") != key || same.at("botId") != d.at("botId") || same.at("matterId") != d.at("matterId") {
                return Err(Error::new("Delivery ID conflict"));
            }
            return Ok(json!({"recorded": false, "delivery": self.detail(work, &same)}));
        }
        if let Some(retry) = self.sent.iter().find(|s| text(s, "key") == key).cloned() {
            return Ok(json!({"recorded": false, "delivery": self.detail(work, &retry)}));
        }
        let newest = self.sent.iter().find(|s| s.at("matterId") == d.at("matterId"));
        let current = newest.is_none_or(|newest| newest_first(&entry_of(&d), newest).is_lt());
        self.commit(|this| {
            this.sent.insert(0, entry_of(&d));
            this.sent.sort_by(newest_first);
            this.deliveries.insert(0, d.clone());
            this.deliveries.sort_by(newest_first);
            if current {
                let mut base = m.clone().unwrap_or_else(|| {
                    json!({"version": 1, "hostId": d.at("hostId"), "person": OWNER, "botId": d.at("botId"), "matterId": d.at("matterId"), "revision": 0, "lastDeliveryId": null, "resolution": null})
                });
                // Pin an earlier answer to its own sender before the new alert changes the sender.
                if truthy(base.at("resolution")) && !base.has("resolutionJournal") {
                    base.put("resolutionJournal", Value::Array(journal(&base)));
                }
                base.put("revision", base.whole("revision").unwrap_or_default() + 1);
                base.put("lastDeliveryId", d.at("deliveryId").clone());
                base.put("lastDeliveryOrigin", json!({"deliveryId": d.at("deliveryId"), "botId": d.at("botId")}));
                this.put(&base)?;
            }
            Ok(json!({"recorded": true, "current": current, "delivery": d}))
        })
    }

    /// A cached delivery's detail, only for a context that may act for its sender.
    pub fn detail(&self, work: &Context, entry: &Value) -> Value {
        if !self.may(work, text(entry, "botId")) {
            return Value::Null;
        }
        self.deliveries.iter().find(|row| row.at("deliveryId") == entry.at("deliveryId")).cloned().unwrap_or(Value::Null)
    }

    /// The alert a chat message answers, or nothing. Fails closed: only a client-typed message from the owner in their own one-to-one
    /// chat with the alert's bot (`owned` says that chat is the owner's own), sent directly after that alert and not before it was
    /// delivered. A quote, another sender, an automatic or task message, a shared chat or anything between the alert and the reply
    /// binds to nothing.
    pub fn reply_target(&self, chat: &Chat, index: usize, owned: bool) -> Option<Value> {
        let message = chat.messages.get(index)?;
        let alert = if index > 0 { chat.messages.get(index - 1) } else { None };
        if !owned
            || message.role != "user"
            || !message.client_message_id.as_deref().is_some_and(client_message_id)
            || message.time.is_none()
            || NOT_A_REPLY.iter().any(|field| message.extra.contains_key(*field))
        {
            return None;
        }
        let alert = alert.filter(|alert| alert.role == "assistant")?;
        let run = alert.extra.get("proactiveRunId").and_then(Value::as_str)?;
        let d = self.deliveries.iter().find(|row| text(row, "deliveryId") == run)?;
        (text(d, "botId") == chat.bot_id && message.time? >= d.whole("at").unwrap_or_default()).then(|| d.clone())
    }

    /// Records the person's answer to one exact alert. A replay of the same resolutionId is a no-op; a reply to a superseded alert, from
    /// the wrong sender, or dated before the alert is refused.
    pub fn resolve(&mut self, work: &Context, delivery_id: &str, input: &Value) -> Result<Value> {
        let given = RESPONSE.parse(input).map_err(zod)?;
        let d = self.deliveries.iter().find(|row| text(row, "deliveryId") == delivery_id).cloned();
        let m = d.as_ref().and_then(|d| self.matter(text(d, "matterId"))).cloned();
        let (Some(d), Some(m)) = (d, m) else { return Ok(json!({"applied": false, "reason": "not-found"})) };
        if !self.may(work, text(&d, "botId")) || !self.visible(work, &m) {
            return Ok(json!({"applied": false, "reason": "not-found"}));
        }
        let at = given.whole("at").unwrap_or_else(now_ms);
        if at < d.whole("at").unwrap_or_default() {
            return Ok(json!({"applied": false, "reason": "chronology"}));
        }
        // A reminder is claimed only when it is scheduled: an explicit time on a live watch.
        let remind = text(&given, "outcome") == "remind";
        let remind_at = given.whole("remindAt");
        if remind != remind_at.is_some() {
            return Ok(json!({"applied": false, "reason": "remind-time"}));
        }
        if let Some(remind_at) = remind_at.filter(|_| remind)
            && (!has_job(&m) || terminal(&m) || remind_at < now_ms() + REMIND_MIN || remind_at > now_ms() + REMIND_MAX)
        {
            return Ok(json!({"applied": false, "reason": "not-scheduled"}));
        }
        let resolution_id = given.text("resolutionId").map_or_else(|| format!("resolution-{}", uuid()), str::to_owned);
        let record = RESOLUTION_RECORD
            .parse(&json!({
                "resolutionId": resolution_id, "matterId": d.at("matterId"), "deliveryId": delivery_id, "sourceRevision": d.at("sourceRevision"), "at": at,
                "outcome": given.at("outcome"), "summary": given.at("summary"),
            }))
            .map_err(zod)?;
        let expected = given.whole("expectedRevision").or_else(|| m.whole("revision")).unwrap_or_default();
        let mut next = match resolve_delivery(&m, &d, &record, Some((work, expected))) {
            Ok(next) => next,
            Err(error) => return Ok(json!({"applied": false, "reason": reason_of(&error)})),
        };
        if next.at("revision") == m.at("revision") {
            return Ok(json!({"applied": true, "replay": true, "resolution": record}));
        }
        if let Some(remind_at) = remind_at.filter(|_| remind) {
            let job = next.at("job").clone();
            let held = job.whole("nextCheckAt").map_or(remind_at, |held| held.min(remind_at));
            let mut job = job;
            job.put("nextCheckAt", held);
            next.put("job", job);
        }
        self.commit(|this| {
            this.put(&next)?;
            // The newest answer to this matter supersedes any reminder asked for earlier; only "remind" adds one.
            this.reminders.retain(|r| r.at("matterId") != next.at("matterId"));
            let mut out = json!({"applied": true, "replay": false, "resolution": record});
            if let Some(remind_at) = remind_at.filter(|_| remind) {
                let row = REMINDER_ROW
                    .parse(&json!({
                        "matterId": next.at("matterId"), "jobId": next.at("job").at("jobId"), "reminderId": format!("remind-{}", text(&record, "resolutionId")),
                        "resolutionId": record.at("resolutionId"), "at": remind_at,
                    }))
                    .map_err(zod)?;
                this.reminders.insert(0, row);
                out.put("remindAt", remind_at);
            }
            Ok(out)
        })
    }

    /// A chat reply, bound to its original alert. The message's clientMessageId and time are the answer's identity and time, so every
    /// retry of the same message is the same answer.
    pub fn resolve_reply(&mut self, work: &Context, chat: &Chat, index: usize, owned: bool, input: &Value) -> Result<Value> {
        let mut given = ANSWER.parse(input).map_err(zod)?;
        let Some(d) = self.reply_target(chat, index, owned) else { return Ok(json!({"applied": false, "reason": "not-found"})) };
        let Some(message) = chat.messages.get(index) else { return Ok(json!({"applied": false, "reason": "not-found"})) };
        given.put("resolutionId", format!("reply-{}-{}", chat.id, message.client_message_id.as_deref().unwrap_or_default()));
        given.put("at", message.time.unwrap_or_default());
        self.resolve(work, text(&d, "deliveryId"), &given)
    }

    /// The bot's `follow_up_answer` tool in the private owner turn started by the reply passes that turn's run. Its starting message is
    /// the reply.
    pub fn answer_turn(&mut self, work: &Context, chat: &Chat, run_id: &str, owned: bool, input: &Value) -> Result<Value> {
        let index = crate::runner::message_at(&chat.messages, |m| m.role == "user" && m.run_id.as_deref() == Some(run_id));
        match index {
            Some(index) => self.resolve_reply(work, chat, index, owned, input),
            None => Ok(json!({"applied": false, "reason": "not-found"})),
        }
    }

    /// Recent delivered recommendations for one bot, newest first, with their latest answers.
    pub fn context(&self, work: &Context, bot_id: &str, limit: &Value, matter_id: Option<&str>) -> Result<Value> {
        let all: Vec<Value> = self.matters.iter().chain(&self.outcomes).cloned().collect();
        recommendation_context(work, bot_id, &self.deliveries, &all, limit, matter_id)
    }
}
