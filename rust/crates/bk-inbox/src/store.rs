//! The Inbox of one data folder: conversations, requests, events and idempotency receipts, with the
//! rules for who may move a request where. Follows `external-inbox/store.mjs`. The JavaScript host
//! reads and writes the same database, so rows, event bodies, receipts and their digests are made
//! exactly as it makes them.

use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

use bk_base::{Json, Value, json, uuid};
use parking_lot::ReentrantMutex;
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{
    contract::{self, Command, Context, Side, invalid, is_uuid},
    fault::{Done, Fault},
    principals::Clock,
    schema::{STATES, open_database, stream_position, transaction},
    util::sha256_hex,
};

/// Finished requests are kept this long, in milliseconds.
pub const RETENTION_MS: i64 = 30 * 86_400_000;

/// `sha256(JSON.stringify(value))`.
fn hash(value: &Value) -> String {
    sha256_hex(value.to_string())
}

fn not_found() -> Fault {
    Fault::inbox("NOT_FOUND", "Inbox item not found.")
}

fn decode(text: Option<&str>) -> Done<Value> {
    let text = text.ok_or_else(|| Fault::Internal("Invalid Inbox record.".into()))?;
    Ok(serde_json::from_str(text)?)
}

fn check_id(text: &str) -> Done<()> {
    if is_uuid(text) { Ok(()) } else { Err(invalid()) }
}

/// What state a request is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Pending,
    Claimed,
    Acknowledged,
    InProgress,
    Completed,
    Declined,
    Failed,
    Cancelled,
}

impl State {
    pub fn as_str(self) -> &'static str {
        STATES[self as usize]
    }

    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "pending" => Self::Pending,
            "claimed" => Self::Claimed,
            "acknowledged" => Self::Acknowledged,
            "in_progress" => Self::InProgress,
            "completed" => Self::Completed,
            "declined" => Self::Declined,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }

    /// Whether a request in this state is still being worked on.
    fn open(self) -> bool {
        matches!(self, Self::Claimed | Self::Acknowledged | Self::InProgress)
    }
}

/// One stored request.
#[derive(Clone, Debug, PartialEq)]
pub struct RequestRow {
    pub conversation_id: String,
    pub thread_id: String,
    pub request_id: String,
    pub request_message_id: String,
    pub requested_by: Side,
    /// The turn that asked, as JSON text.
    pub origin: Option<String>,
    pub state: State,
    pub lease_id: Option<String>,
    pub lease_expires_at: Option<i64>,
    pub finished_at: Option<i64>,
}

impl RequestRow {
    fn read(row: &Row<'_>) -> Done<Self> {
        let bad = || Fault::Internal("Invalid Inbox record.".into());
        let requested_by: String = row.get("requestedBy")?;
        let state: String = row.get("state")?;
        Ok(Self {
            conversation_id: row.get("conversationId")?,
            thread_id: row.get("threadId")?,
            request_id: row.get("requestId")?,
            request_message_id: row.get("requestMessageId")?,
            requested_by: Side::parse(&requested_by).ok_or_else(bad)?,
            origin: row.get("origin")?,
            state: State::parse(&state).ok_or_else(bad)?,
            lease_id: row.get("leaseId")?,
            lease_expires_at: row.get("leaseExpiresAt")?,
            finished_at: row.get("finishedAt")?,
        })
    }

    fn reference(&self) -> Vec<(&'static str, Value)> {
        vec![
            ("conversationId", json!(self.conversation_id)),
            ("threadId", json!(self.thread_id)),
            ("requestId", json!(self.request_id)),
            ("requestMessageId", json!(self.request_message_id)),
        ]
    }

    /// `status(row)`: where the request stands.
    pub fn status(&self) -> Value {
        let mut out = bk_base::Map::new();
        for (key, value) in self.reference() {
            out.insert(key.into(), value);
        }
        out.insert("requestedBy".into(), json!(self.requested_by.as_str()));
        out.insert("state".into(), json!(self.state.as_str()));
        out.insert("leaseExpiresAt".into(), json!(self.lease_expires_at));
        Value::Object(out)
    }
}

/// The message a command carries, when it carries one.
fn message_for(cmd: &Command, row: &RequestRow) -> Option<Value> {
    let attachments = cmd.attachments();
    let text = cmd.text().unwrap_or_default();
    if text.is_empty() && attachments.is_empty() {
        return None;
    }
    let kind = cmd.kind();
    let mut message = bk_base::Map::new();
    message.insert("messageId".into(), json!(if kind == "request" { row.request_message_id.clone() } else { uuid() }));
    message.insert("text".into(), json!(text));
    if kind == "request"
        && let Some(choices) = cmd.choices()
    {
        message.insert("choices".into(), choices.clone());
    }
    let with_ids: Vec<Value> = attachments
        .iter()
        .map(|meta| {
            let mut copy = meta.clone();
            if let Some(map) = copy.as_object_mut() {
                map.insert("attachmentId".into(), json!(uuid()));
            }
            copy
        })
        .collect();
    message.insert("attachments".into(), Value::Array(with_ids));
    if kind != "request" {
        message.insert("replyTo".into(), json!(row.request_message_id));
    }
    if kind == "reply" || kind == "complete" {
        message.insert("replyId".into(), json!(uuid()));
    }
    Some(Value::Object(message))
}

/// Where a command moves a request that is being worked on (`transitions`).
fn moves(state: State, kind: &str) -> Option<State> {
    let working = match kind {
        "progress" | "reply" => Some(State::InProgress),
        "complete" => Some(State::Completed),
        "fail" => Some(State::Failed),
        _ => None,
    };
    match state {
        State::Claimed => match kind {
            "acknowledge" => Some(State::Acknowledged),
            "decline" => Some(State::Declined),
            "fail" => Some(State::Failed),
            _ => None,
        },
        State::Acknowledged | State::InProgress => working,
        _ => None,
    }
}

/// Applies a command to a request, or refuses it.
fn transition(row: &mut RequestRow, actor: Side, cmd: &Command, at: i64) -> Done<()> {
    if row.finished_at.is_some() {
        return Err(Fault::inbox("INVALID_STATE", "The request has already ended."));
    }
    let kind = cmd.kind();
    if (kind == "cancel") != (row.requested_by == actor) {
        return Err(Fault::inbox("FORBIDDEN", "Only the sender can cancel. Only the recipient can work on the request."));
    }
    if kind == "claim" {
        if row.lease_expires_at.is_some_and(|expires| expires > at) {
            return Err(Fault::inbox("CLAIMED", "Another worker has this request."));
        }
        row.lease_id = Some(uuid());
        row.lease_expires_at = Some(at + cmd.lease_ms());
        if row.state == State::Pending {
            row.state = State::Claimed;
        }
        return Ok(());
    }
    if kind != "cancel" {
        let live = row.lease_expires_at.filter(|expires| *expires > at);
        if row.lease_id.as_deref() != Some(cmd.lease_id()) || live.is_none() {
            return Err(Fault::inbox("STALE_LEASE", "Claim the request again before updating it."));
        }
        if kind == "renew" {
            row.lease_expires_at = Some(live.unwrap_or(at).max(at + cmd.lease_ms()));
            return Ok(());
        }
    }
    let next = if kind == "cancel" { Some(State::Cancelled) } else { moves(row.state, kind) };
    let next = next.ok_or_else(|| Fault::inbox("INVALID_STATE", "The request does not allow that change."))?;
    row.state = next;
    if !next.open() {
        row.finished_at = Some(at);
        row.lease_id = None;
        row.lease_expires_at = None;
    }
    Ok(())
}

/// What a conversation row says.
struct Conversation {
    id: String,
    chat_hash: Option<String>,
    removed: bool,
}

/// The Inbox database of one data folder.
pub struct InboxStore {
    // Reentrant: a command's callback runs inside its transaction and reaches the same connection for the
    // routes, bindings and webhooks that share the transaction, as the JavaScript's one connection does.
    db: ReentrantMutex<Connection>,
    closed: AtomicBool,
    now: Clock,
}

/// A receipt of a command the store took: the event it made and what it belongs to.
pub type Receipt = Value;

/// What is told of an event the moment it is appended: the receipt, before the answer goes out.
pub type OnAppend<'a> = &'a mut dyn FnMut(&Receipt) -> Done<()>;

impl InboxStore {
    /// Opens the store kept in this file.
    pub fn open(file: &Path, now: Clock) -> Done<Self> {
        Ok(Self { db: ReentrantMutex::new(open_database(file)?), closed: AtomicBool::new(false), now })
    }

    /// Stops the store: later calls fail as an unavailable store.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Runs `work` on the connection. The same thread may come back in from inside `work`.
    pub fn with_db<T>(&self, work: impl FnOnce(&Connection) -> Done<T>) -> Done<T> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(Fault::Busy);
        }
        let guard = self.db.lock();
        work(&guard)
    }

    fn with<T>(&self, work: impl FnOnce(&Connection) -> Done<T>) -> Done<T> {
        self.with_db(work)
    }

    fn request(db: &Connection, scope: &str, request_id: &str) -> Done<RequestRow> {
        check_id(request_id)?;
        let mut statement = db.prepare("SELECT * FROM requests WHERE scope = ? AND requestId = ?")?;
        let mut rows = statement.query(params![scope, request_id])?;
        match rows.next()? {
            Some(row) => RequestRow::read(row),
            None => Err(not_found()),
        }
    }

    /// Where one request stands.
    pub fn get(&self, ctx: &Context, request_id: &str) -> Done<Value> {
        self.with(|db| Ok(Self::request(db, &ctx.scope, request_id)?.status()))
    }

    /// Requests waiting for this side to pick up, oldest first.
    pub fn available(&self, ctx: &Context, options: &Value) -> Done<Vec<Value>> {
        let limit = contract::batch(options)?;
        self.with(|db| {
            let mut statement = db.prepare(
                "SELECT *, (SELECT data FROM events e WHERE e.requestId = r.requestId ORDER BY seq LIMIT 1) AS root
                 FROM requests r WHERE scope = ? AND requestedBy != ? AND finishedAt IS NULL
                 AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ?) ORDER BY rowid LIMIT ?",
            )?;
            let mut rows = statement.query(params![ctx.scope, ctx.actor.as_str(), (self.now)(), limit])?;
            let mut out = Vec::new();
            while let Some(row) = rows.next()? {
                let mut status = RequestRow::read(row)?.status();
                let root = decode(row.get::<_, Option<String>>("root")?.as_deref())?;
                if let (Some(map), Some(message)) = (status.as_object_mut(), root.get("message")) {
                    map.insert("message".into(), message.clone());
                }
                out.push(status);
            }
            Ok(out)
        })
    }

    /// What the host needs to wait on a request: its status and the turn that asked.
    pub fn wait(&self, ctx: &Context, request_id: &str) -> Done<Value> {
        ctx.require_host()?;
        self.with(|db| {
            let row = Self::request(db, &ctx.scope, request_id)?;
            let mut status = row.status();
            let origin = match &row.origin {
                Some(text) => decode(Some(text))?,
                None => Value::Null,
            };
            if let Some(map) = status.as_object_mut() {
                map.insert("origin".into(), origin);
            }
            Ok(status)
        })
    }

    /// Replies to requests the host made that wait to wake a turn: `{ event, origin }` each.
    pub fn pending_resumes(&self, ctx: &Context, options: &Value) -> Done<Vec<Value>> {
        ctx.require_host()?;
        let limit = contract::batch(options)?;
        self.with(|db| {
            let mut statement = db.prepare(
                "SELECT e.data, r.origin FROM events e JOIN requests r USING(requestId)
                 WHERE e.scope = ? AND e.resume = 1 ORDER BY e.seq LIMIT ?",
            )?;
            let mut rows = statement.query(params![ctx.scope, limit])?;
            let mut out = Vec::new();
            while let Some(row) = rows.next()? {
                let event = decode(row.get::<_, Option<String>>(0)?.as_deref())?;
                let origin = decode(row.get::<_, Option<String>>(1)?.as_deref())?;
                out.push(json!({"event": event, "origin": origin}));
            }
            Ok(out)
        })
    }

    /// Notes that a turn was woken for this event.
    pub fn mark_resumed(&self, ctx: &Context, event_id: &str) -> Done<()> {
        ctx.require_host()?;
        check_id(event_id)?;
        self.with(|db| {
            let changed = db.execute("UPDATE events SET resume = 2 WHERE scope = ? AND eventId = ? AND resume IN (1, 2)", params![ctx.scope, event_id])?;
            if changed == 0 { Err(not_found()) } else { Ok(()) }
        })
    }

    /// Lets go of a wake-up that is no longer wanted.
    pub fn discard_resume(&self, ctx: &Context, event_id: &str) -> Done<()> {
        ctx.require_host()?;
        check_id(event_id)?;
        self.with(|db| {
            db.execute("UPDATE events SET resume = 0 WHERE scope = ? AND eventId = ? AND resume = 1", params![ctx.scope, event_id])?;
            Ok(())
        })
    }

    /// Host policy withdrawal is not a worker command. It can precede pickup or invalidate a live lease.
    /// Tells the id of the event it made, or nothing when the request had ended.
    pub fn retire_inbound(&self, ctx: &Context, request_id: &str) -> Done<Option<String>> {
        ctx.require_host()?;
        self.with(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                let at = (self.now)();
                check_id(request_id)?;
                let updated = db
                    .query_row(
                        "UPDATE requests SET
                           state = CASE WHEN state IN ('pending', 'claimed') THEN 'declined' ELSE 'failed' END,
                           finishedAt = ?, leaseId = NULL, leaseExpiresAt = NULL
                         WHERE scope = ? AND requestId = ? AND requestedBy = 'external' AND finishedAt IS NULL
                         RETURNING *",
                        params![at, ctx.scope, request_id],
                        |row| Ok(RequestRow::read(row)),
                    )
                    .optional()?;
                let Some(row) = updated else { return Ok(None) };
                let row = row?;
                let kind = if row.state == State::Declined { "decline" } else { "fail" };
                let receipt = Self::append(db, ctx, kind, &row, at, None)?;
                Ok(Some(receipt.text("eventId").unwrap_or_default().to_owned()))
            })
        })
    }

    /// A remote task can be rejected or canceled even after acknowledgement. Only its lease holder can report this.
    /// `record` is told the event id inside the transaction, so a failure there undoes the change.
    pub fn end_remote(&self, ctx: &Context, request_id: &str, lease_id: &str, outcome: &str, record: impl FnOnce(&str) -> Done<()>) -> Done<String> {
        if ctx.actor != Side::External || !["rejected", "canceled"].contains(&outcome) {
            return Err(Fault::inbox("INVALID_INPUT", "Invalid outcome."));
        }
        self.with(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                let at = (self.now)();
                let canceled = outcome == "canceled";
                check_id(request_id)?;
                check_id(lease_id)?;
                let updated = db
                    .query_row(
                        "UPDATE requests SET state = ?, finishedAt = ?, leaseId = NULL, leaseExpiresAt = NULL,
                           origin = CASE WHEN ? THEN NULL ELSE origin END
                         WHERE scope = ? AND requestId = ? AND requestedBy = 'bot' AND leaseId = ? AND leaseExpiresAt > ? RETURNING *",
                        params![if canceled { "cancelled" } else { "declined" }, at, i64::from(canceled), ctx.scope, request_id, lease_id, at],
                        |row| Ok(RequestRow::read(row)),
                    )
                    .optional()?;
                let Some(row) = updated else { return Err(Fault::inbox("STALE_LEASE", "The remote task is no longer leased.")) };
                let row = row?;
                if canceled {
                    db.execute("UPDATE events SET resume = 0 WHERE requestId = ? AND resume = 1", params![request_id])?;
                }
                let receipt = Self::append(db, ctx, if canceled { "cancel" } else { "decline" }, &row, at, None)?;
                let event_id = receipt.text("eventId").unwrap_or_default().to_owned();
                record(&event_id)?;
                Ok(event_id)
            })
        })
    }

    // An earlier cursor can still exist when a later request has been purged.
    // Invalidate both affected streams rather than silently jumping over that gap.
    fn purge(db: &Connection, scope: &str, rows: &[(String, String)]) -> Done<usize> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut threads = vec![String::new()];
        for (_, thread_id) in rows {
            if !threads.contains(thread_id) {
                threads.push(thread_id.clone());
            }
        }
        for thread_id in threads {
            db.execute("INSERT OR REPLACE INTO epochs(scope, threadId, epoch) VALUES (?, ?, ?)", params![scope, thread_id, uuid()])?;
        }
        for (request_id, _) in rows {
            db.execute("DELETE FROM requests WHERE scope = ? AND requestId = ?", params![scope, request_id])?;
        }
        Ok(rows.len())
    }

    /// Removes requests that ended long ago, unless a wake-up still waits on them. Tells how many.
    pub fn cleanup(&self, ctx: &Context, options: &Value) -> Done<usize> {
        ctx.require_host()?;
        let limit = contract::batch(options)?;
        self.with(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                let mut statement = db.prepare(
                    "SELECT requestId, threadId FROM requests r WHERE scope = ? AND finishedAt <= ?
                     AND NOT EXISTS (SELECT 1 FROM events e WHERE e.requestId = r.requestId AND resume = 1)
                     ORDER BY finishedAt LIMIT ?",
                )?;
                let rows = statement
                    .query_map(params![ctx.scope, (self.now)() - RETENTION_MS, limit], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(statement);
                Self::purge(db, &ctx.scope, &rows)
            })
        })
    }

    /// Forgets a conversation and everything in it.
    pub fn remove_conversation(&self, ctx: &Context, conversation_id: &str) -> Done<()> {
        ctx.require_host()?;
        self.with(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                check_id(conversation_id)?;
                let changed = db.execute("UPDATE conversations SET removed = 1 WHERE scope = ? AND conversationId = ?", params![ctx.scope, conversation_id])?;
                if changed == 0 {
                    return Err(not_found());
                }
                let mut statement = db.prepare("SELECT requestId, threadId FROM requests WHERE scope = ? AND conversationId = ?")?;
                let rows = statement
                    .query_map(params![ctx.scope, conversation_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(statement);
                Self::purge(db, &ctx.scope, &rows)?;
                Ok(())
            })
        })
    }

    /// The events after a cursor, oldest first, and where to go on.
    pub fn read(&self, ctx: &Context, options: &Value) -> Done<Value> {
        let page = contract::page(options)?;
        self.with(|db| {
            transaction(db, "BEGIN", |db| {
                let (prefix, after) = stream_position(db, &ctx.scope, page.thread_id.as_deref(), page.cursor.as_deref())?;
                let mut statement = match page.thread_id {
                    Some(_) => db.prepare("SELECT eventId, data FROM events WHERE scope = ?1 AND threadId = ?2 AND seq > ?3 ORDER BY seq LIMIT ?4")?,
                    None => db.prepare("SELECT eventId, data FROM events WHERE scope = ?1 AND ?2 IS NULL AND seq > ?3 ORDER BY seq LIMIT ?4")?,
                };
                let mut rows = statement
                    .query_map(params![ctx.scope, page.thread_id, after, page.limit + 1], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                let has_more = rows.len() as i64 > page.limit;
                if has_more {
                    rows.pop();
                }
                let cursor = match rows.last() {
                    Some((event_id, _)) => json!(format!("{prefix}{event_id}")),
                    None => page.cursor.as_ref().map_or(Value::Null, |cursor| json!(cursor)),
                };
                let events = rows.iter().map(|(_, data)| decode(Some(data))).collect::<Done<Vec<_>>>()?;
                Ok(json!({"version": contract::INBOX_VERSION, "events": events, "cursor": cursor, "hasMore": has_more}))
            })
        })
    }

    /// Takes a command from `ctx`, once: a command sent again under the same key gets the first answer.
    /// `on_append` runs inside the transaction with the receipt; a failure there undoes the command.
    pub fn mutate(&self, ctx: &Context, input: &Value, on_append: Option<OnAppend<'_>>) -> Done<Receipt> {
        let cmd = contract::command(input)?;
        let key = hash(&json!([ctx.scope, ctx.actor.as_str(), cmd.idempotency_key()]));
        let origin = if cmd.kind() == "request" { ctx.origin.as_ref().map_or(Value::Null, contract::Origin::to_value) } else { Value::Null };
        let digest = hash(&json!([cmd.value, origin]));
        self.with(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                let previous: Option<(String, String)> =
                    db.query_row("SELECT digest, result FROM receipts WHERE keyHash = ?", [&key], |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
                if let Some((stored, result)) = previous {
                    if stored != digest {
                        return Err(Fault::inbox("IDEMPOTENCY_CONFLICT", "That key belongs to another Inbox command."));
                    }
                    return decode(Some(&result));
                }
                let at = (self.now)();
                let row = if cmd.kind() == "request" { Self::create(db, ctx, &cmd)? } else { Self::change(db, ctx, &cmd, at)? };
                let message = message_for(&cmd, &row);
                let result = Self::append(db, ctx, cmd.kind(), &row, at, message)?;
                if let Some(on_append) = on_append {
                    on_append(&result)?;
                }
                db.execute(
                    "INSERT INTO receipts(keyHash, digest, result, expiresWith) VALUES (?, ?, ?, ?)",
                    params![key, digest, result.to_string(), if cmd.kind() == "request" { None } else { Some(row.request_id.as_str()) }],
                )?;
                Ok(result)
            })
        })
    }

    fn create(db: &Connection, ctx: &Context, cmd: &Command) -> Done<RequestRow> {
        let value = &cmd.value;
        let thread = value.text("threadId");
        let wanted = value.text("conversationId");
        let chat_hash = ctx.origin.as_ref().map(|origin| hash(&json!(origin.chat_id)));
        let read = |row: &Row<'_>| -> rusqlite::Result<Conversation> {
            Ok(Conversation { id: row.get("conversationId")?, chat_hash: row.get("chatHash")?, removed: row.get::<_, i64>("removed")? != 0 })
        };
        let mut conversation = if let Some(thread) = thread {
            Some(
                db.query_row(
                    "SELECT c.* FROM conversations c JOIN threads USING(conversationId) WHERE c.scope = ? AND threadId = ?",
                    params![ctx.scope, thread],
                    read,
                )
                .optional()?
                .ok_or_else(not_found)?,
            )
        } else if let Some(wanted) = wanted {
            Some(
                db.query_row("SELECT * FROM conversations WHERE scope = ? AND conversationId = ?", params![ctx.scope, wanted], read)
                    .optional()?
                    .ok_or_else(not_found)?,
            )
        } else if ctx.origin.is_some() {
            db.query_row("SELECT * FROM conversations WHERE scope = ? AND chatHash = ?", params![ctx.scope, chat_hash], read).optional()?
        } else {
            None
        };
        if conversation.is_none() {
            let fresh = Conversation { id: uuid(), chat_hash: chat_hash.clone(), removed: false };
            db.execute("INSERT INTO conversations(conversationId, scope, chatHash) VALUES (?, ?, ?)", params![fresh.id, ctx.scope, fresh.chat_hash])?;
            conversation = Some(fresh);
        }
        let conversation = conversation.ok_or_else(not_found)?;
        if conversation.removed || (ctx.origin.is_some() && chat_hash != conversation.chat_hash) || wanted.is_some_and(|wanted| wanted != conversation.id) {
            return Err(Fault::inbox("NOT_FOUND", "Inbox conversation not found."));
        }
        let thread_id = match thread {
            Some(thread) => thread.to_owned(),
            None => {
                let fresh = uuid();
                db.execute("INSERT INTO threads(threadId, conversationId) VALUES (?, ?)", params![fresh, conversation.id])?;
                fresh
            }
        };
        let origin = ctx.origin.as_ref().map(|origin| origin.to_value().to_string());
        let mut statement = db.prepare(
            "INSERT INTO requests(requestId, scope, conversationId, threadId, requestMessageId, requestedBy, origin, state)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending') RETURNING *",
        )?;
        let mut rows = statement.query(params![uuid(), ctx.scope, conversation.id, thread_id, uuid(), ctx.actor.as_str(), origin])?;
        let row = rows.next()?.ok_or_else(|| Fault::Internal("Invalid Inbox record.".into()))?;
        RequestRow::read(row)
    }

    fn change(db: &Connection, ctx: &Context, cmd: &Command, at: i64) -> Done<RequestRow> {
        let mut row = Self::request(db, &ctx.scope, cmd.request_id())?;
        transition(&mut row, ctx.actor, cmd, at)?;
        if cmd.kind() == "cancel" {
            row.origin = None;
            db.execute("UPDATE events SET resume = 0 WHERE requestId = ? AND resume = 1", params![row.request_id])?;
        }
        db.execute(
            "UPDATE requests SET state = ?, leaseId = ?, leaseExpiresAt = ?, finishedAt = ?, origin = ? WHERE requestId = ?",
            params![row.state.as_str(), row.lease_id, row.lease_expires_at, row.finished_at, row.origin, row.request_id],
        )?;
        Ok(row)
    }

    /// Writes the event of a command and tells its receipt.
    fn append(db: &Connection, ctx: &Context, kind: &str, row: &RequestRow, at: i64, message: Option<Value>) -> Done<Receipt> {
        let event_id = uuid();
        let mut common = bk_base::Map::new();
        common.insert("version".into(), json!(contract::INBOX_VERSION));
        common.insert("eventId".into(), json!(event_id));
        for (key, value) in row.reference() {
            common.insert(key.into(), value);
        }
        common.insert("state".into(), json!(row.state.as_str()));
        let lease = kind == "claim" || kind == "renew";
        let mut event = common.clone();
        event.insert("at".into(), json!(at));
        event.insert("sender".into(), json!({"kind": ctx.actor.as_str(), "id": ctx.sender_id()}));
        event.insert("type".into(), json!(kind));
        if let Some(message) = &message {
            event.insert("message".into(), message.clone());
        }
        if lease {
            event.insert("leaseExpiresAt".into(), json!(row.lease_expires_at));
        }
        let resume = row.origin.is_some() && row.requested_by == Side::Bot && (kind == "reply" || row.finished_at.is_some());
        db.execute(
            "INSERT INTO events(eventId, scope, threadId, requestId, data, resume) VALUES (?, ?, ?, ?, ?, ?)",
            params![event_id, ctx.scope, row.thread_id, row.request_id, Value::Object(event).to_string(), i64::from(resume)],
        )?;
        let mut result = common;
        if let Some(message) = &message {
            result.insert("messageId".into(), message.get("messageId").cloned().unwrap_or(Value::Null));
            let ids: Vec<Value> = message.list("attachments").iter().filter_map(|meta| meta.get("attachmentId").cloned()).collect();
            result.insert("attachmentIds".into(), Value::Array(ids));
            if let Some(reply_id) = message.get("replyId") {
                result.insert("replyId".into(), reply_id.clone());
            }
        }
        if lease {
            result.insert("leaseId".into(), json!(row.lease_id));
            result.insert("leaseExpiresAt".into(), json!(row.lease_expires_at));
        }
        Ok(Value::Object(result))
    }
}
