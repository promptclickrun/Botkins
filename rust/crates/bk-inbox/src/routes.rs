//! Rows only the host reads, kept in the Inbox database beside the events they belong to: which chat
//! a conversation goes to, who sent each event, and the work that waits. Follows
//! `external-inbox/routes.mjs`. They share the store's transactions and the lifetime of the event.

use bk_base::{Value, json};
use rusqlite::{Connection, OptionalExtension, params};

use crate::fault::{Done, Fault};

/// Makes the tables, when they are not there.
pub fn init(db: &Connection) -> Done<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS inbox_routes (
           conversationId TEXT PRIMARY KEY REFERENCES conversations, chatId TEXT NOT NULL
         ) STRICT;
         CREATE INDEX IF NOT EXISTS inbox_chat ON inbox_routes(chatId);
         CREATE TABLE IF NOT EXISTS inbox_senders (
           eventId TEXT PRIMARY KEY REFERENCES events(eventId) ON DELETE CASCADE, provenance TEXT NOT NULL
         ) STRICT;
         CREATE TABLE IF NOT EXISTS inbox_local_only (
           requestId TEXT PRIMARY KEY REFERENCES requests(requestId) ON DELETE CASCADE
         ) STRICT;",
    )?;
    Ok(())
}

fn parse(text: &str) -> Done<Value> {
    Ok(serde_json::from_str(text)?)
}

/// The bot a scope (`[principalId, botId]` as JSON text) names.
pub fn bot_of(scope: &str) -> String {
    crate::contract::parse_scope(scope).1
}

/// Sends a conversation to a chat. A conversation belongs to one chat only.
pub fn bind(db: &Connection, conversation_id: &str, chat_id: &str) -> Done<()> {
    db.execute("INSERT OR IGNORE INTO inbox_routes VALUES (?, ?)", params![conversation_id, chat_id])?;
    if chat_of(db, conversation_id)?.as_deref() != Some(chat_id) {
        return Err(Fault::Internal("Inbox conversation already belongs to another chat.".into()));
    }
    Ok(())
}

pub fn chat_of(db: &Connection, conversation_id: &str) -> Done<Option<String>> {
    Ok(db.query_row("SELECT chatId FROM inbox_routes WHERE conversationId = ?", [conversation_id], |row| row.get(0)).optional()?)
}

/// A reply may resume a bot's request. Starting new work in that private chat needs its own grant.
pub fn origin_chat(db: &Connection, conversation_id: &str) -> Done<Option<String>> {
    Ok(db
        .query_row(
            "SELECT chatId FROM inbox_routes JOIN conversations USING(conversationId) WHERE conversationId = ? AND chatHash IS NOT NULL",
            [conversation_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// Keeps who sent an event.
pub fn record(db: &Connection, event_id: &str, provenance: &str) -> Done<()> {
    db.execute("INSERT INTO inbox_senders VALUES (?, ?)", params![event_id, provenance])?;
    Ok(())
}

/// Marks a request as one that may not be answered.
pub fn keep_local(db: &Connection, request_id: &str) -> Done<()> {
    db.execute("INSERT INTO inbox_local_only VALUES (?)", [request_id])?;
    Ok(())
}

/// One event with what the host keeps about it.
#[derive(Clone, Debug)]
pub struct RouteEvent {
    pub event: Value,
    pub provenance: Option<String>,
    pub lease_id: Option<String>,
    pub local_only: bool,
}

/// A route's row: the event's data, its provenance, the lease and the local-only mark.
type EventRow = (String, Option<String>, Option<String>, Option<String>);

pub fn event(db: &Connection, scope: &str, event_id: &str) -> Done<Option<RouteEvent>> {
    let row: Option<EventRow> = db
        .query_row(
            "SELECT e.data, provenance, r.leaseId, local.requestId AS localOnly
             FROM events e LEFT JOIN inbox_senders USING(eventId) JOIN requests r USING(requestId)
             LEFT JOIN inbox_local_only local USING(requestId) WHERE e.scope = ? AND eventId = ?",
            params![scope, event_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    row.map(|(data, provenance, lease_id, local)| Ok(RouteEvent { event: parse(&data)?, provenance, lease_id, local_only: local.is_some() })).transpose()
}

/// Work that waits for the host.
#[derive(Clone, Debug)]
pub struct Pending {
    pub bot_id: String,
    pub event: Value,
    pub origin: Value,
    pub provenance: String,
    pub lease_id: Option<String>,
    pub lease_expires_at: Option<i64>,
    pub state: String,
}

/// The host is the only bot-side consumer. Recover its existing lease even before expiry.
pub fn pending(db: &Connection) -> Done<Vec<Pending>> {
    let mut statement = db.prepare(
        "WITH pending(seq) AS (
           SELECT seq FROM events WHERE resume = 1 UNION ALL
           SELECT (SELECT MIN(seq) FROM events WHERE requestId = r.requestId) FROM requests r
             WHERE r.requestedBy = 'external' AND r.finishedAt IS NULL
         ) SELECT e.data, e.scope, s.provenance, r.origin, r.state, r.leaseId, r.leaseExpiresAt
           FROM pending JOIN events e USING(seq) JOIN inbox_senders s USING(eventId) JOIN requests r USING(requestId)
           ORDER BY e.seq",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    rows.into_iter()
        .map(|(data, scope, provenance, origin, state, lease_id, lease_expires_at)| {
            Ok(Pending {
                bot_id: bot_of(&scope),
                event: parse(&data)?,
                origin: origin.map_or(Ok(Value::Null), |text| parse(&text))?,
                provenance,
                lease_id,
                lease_expires_at,
                state,
            })
        })
        .collect()
}

/// The conversations of a chat that are still there, as `(conversationId, scope)`.
pub fn conversations(db: &Connection, chat_id: &str) -> Done<Vec<(String, String)>> {
    let mut statement =
        db.prepare("SELECT conversationId, scope FROM inbox_routes JOIN conversations USING(conversationId) WHERE chatId = ? AND removed = 0")?;
    Ok(statement.query_map([chat_id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<Vec<_>, _>>()?)
}

/// A request a bot made that nobody has settled.
#[derive(Clone, Debug)]
pub struct OpenWait {
    pub scope: String,
    pub request_id: String,
    pub state: String,
    pub chat_id: Option<String>,
}

pub fn open_waits(db: &Connection) -> Done<Vec<OpenWait>> {
    let mut statement = db.prepare(
        "SELECT scope, requestId, state, json_extract(origin, '$.chatId') AS chatId FROM requests
         WHERE finishedAt IS NULL AND requestedBy = 'bot' AND origin IS NOT NULL",
    )?;
    Ok(statement
        .query_map([], |row| {
            Ok(OpenWait { scope: row.get(0)?, request_id: row.get(1)?, state: row.get(2)?, chat_id: row.get::<_, Option<String>>(3).unwrap_or(None) })
        })?
        .collect::<Result<Vec<_>, _>>()?)
}

/// The newest event that says something about a request, other than its start or a lease renewal.
pub fn latest_update(db: &Connection, scope: &str, request_id: &str) -> Done<Option<Value>> {
    let data: Option<String> = db
        .query_row(
            "SELECT data FROM events WHERE scope = ? AND requestId = ?
             AND json_extract(data, '$.type') NOT IN ('request', 'renew') ORDER BY seq DESC LIMIT 1",
            params![scope, request_id],
            |row| row.get(0),
        )
        .optional()?;
    data.map(|text| parse(&text)).transpose()
}

/// The newest events across these scopes, for the activity list.
pub fn activity(db: &Connection, scopes: &[String]) -> Done<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT e.data, e.scope, r.finishedAt FROM events e
         JOIN requests r USING(requestId) JOIN conversations c USING(conversationId)
         WHERE e.scope IN (SELECT value FROM json_each(?)) AND c.removed = 0
         AND json_extract(e.data, '$.type') NOT IN ('claim', 'acknowledge', 'renew')
         ORDER BY e.seq DESC LIMIT 30",
    )?;
    let rows = statement
        .query_map([json!(scopes).to_string()], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<i64>>(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    rows.into_iter().map(|(data, scope, finished)| Ok(json!({"event": parse(&data)?, "botId": bot_of(&scope), "open": finished.is_none()}))).collect()
}

/// The turns that wait for an answer.
pub fn waiting_turns(db: &Connection) -> Done<Vec<String>> {
    let mut statement = db.prepare(
        "SELECT json_extract(origin, '$.turnId') AS id FROM requests r
         WHERE origin IS NOT NULL AND (finishedAt IS NULL OR EXISTS (
           SELECT 1 FROM events e WHERE e.requestId = r.requestId AND e.resume = 1))",
    )?;
    Ok(statement.query_map([], |row| row.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect())
}
