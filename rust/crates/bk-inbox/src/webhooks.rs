//! Webhook subscriptions of the Inbox: where each one stands in the stream of events. Follows
//! `external-inbox/webhooks.mjs`. A webhook owns a checkpoint, never a second copy of an Inbox message.

use std::sync::Arc;

use bk_base::{Value, uuid};
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{
    contract::{self, Context},
    fault::{Done, Fault},
    schema::{stream_position, transaction},
    store::InboxStore,
};

/// A principal may keep this many subscriptions.
pub const MAX_SUBSCRIPTIONS: i64 = 32;

/// One subscription.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Subscription {
    pub subscription_id: String,
    pub principal_id: String,
    pub bot_id: String,
    /// The thread it follows; empty for the whole Inbox.
    pub thread_id: String,
    pub provenance: String,
    pub target: String,
    pub position: i64,
    pub pending_id: Option<String>,
    pub attempts: i64,
    pub retry_at: i64,
}

impl Subscription {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            subscription_id: row.get("subscriptionId")?,
            principal_id: row.get("principalId")?,
            bot_id: row.get("botId")?,
            thread_id: row.get("threadId")?,
            provenance: row.get("provenance")?,
            target: row.get("target")?,
            position: row.get("position")?,
            pending_id: row.get("pendingId")?,
            attempts: row.get("attempts")?,
            retry_at: row.get("retryAt")?,
        })
    }
}

/// The next event a subscription has not seen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Next {
    pub event_id: String,
    pub seq: i64,
    pub request_id: String,
    pub conversation_id: String,
}

/// Tells the context a subscription acts as, or refuses (the principal lost access, the bot is gone).
pub type Authorize = Box<dyn Fn(&Subscription) -> Done<Context> + Send + Sync>;

pub struct Webhooks {
    store: Arc<InboxStore>,
    authorize: Authorize,
}

fn scope_for(db: &Connection, ctx: &Context, thread_id: Option<&str>) -> Done<String> {
    if let Some(thread) = thread_id.filter(|id| !id.is_empty()) {
        let known: Option<i64> =
            db.query_row("SELECT 1 FROM events WHERE scope = ? AND threadId = ? LIMIT 1", params![ctx.scope, thread], |row| row.get(0)).optional()?;
        if known.is_none() {
            return Err(Fault::inbox("NOT_FOUND", "Inbox thread not found."));
        }
    }
    Ok(ctx.scope.clone())
}

impl Webhooks {
    /// Makes the table, when it is not there.
    pub fn open(store: Arc<InboxStore>, authorize: Authorize) -> Done<Self> {
        store.with_db(|db| {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS inbox_webhooks (
                   subscriptionId TEXT PRIMARY KEY, principalId TEXT NOT NULL, botId TEXT NOT NULL, threadId TEXT NOT NULL,
                   provenance TEXT NOT NULL, target TEXT NOT NULL, position INTEGER NOT NULL, pendingId TEXT,
                   attempts INTEGER NOT NULL DEFAULT 0, retryAt INTEGER NOT NULL DEFAULT 0, UNIQUE(principalId, botId, threadId)
                 ) STRICT",
            )?;
            Ok(())
        })?;
        Ok(Self { store, authorize })
    }

    pub fn all(&self) -> Done<Vec<Subscription>> {
        self.store.with_db(|db| {
            let mut statement = db.prepare("SELECT * FROM inbox_webhooks")?;
            Ok(statement.query_map([], Subscription::read)?.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn get(&self, id: &str) -> Done<Option<Subscription>> {
        self.store.with_db(|db| Ok(db.query_row("SELECT * FROM inbox_webhooks WHERE subscriptionId = ?", [id], Subscription::read).optional()?))
    }

    pub fn remove(&self, id: &str) -> Done<()> {
        self.store.with_db(|db| {
            db.execute("DELETE FROM inbox_webhooks WHERE subscriptionId = ?", [id])?;
            Ok(())
        })
    }

    /// Notes a delivery attempt of an event.
    pub fn attempt(&self, id: &str, event_id: &str, attempts: i64, retry_at: i64) -> Done<()> {
        self.store.with_db(|db| {
            db.execute(
                "UPDATE inbox_webhooks SET pendingId = ?, attempts = ?, retryAt = ? WHERE subscriptionId = ?",
                params![event_id, attempts, retry_at, id],
            )?;
            Ok(())
        })
    }

    /// Moves a subscription past an event that was delivered.
    pub fn checkpoint(&self, id: &str, position: i64) -> Done<()> {
        self.store.with_db(|db| {
            db.execute("UPDATE inbox_webhooks SET position = ?, pendingId = NULL, attempts = 0, retryAt = 0 WHERE subscriptionId = ?", params![position, id])?;
            Ok(())
        })
    }

    /// Subscribes `target` to a thread or to the whole Inbox, from a cursor or from now. One per thread.
    pub fn add(&self, ctx: &Context, options: &Value, provenance: &str, target: &str) -> Done<String> {
        let page = contract::page(options)?;
        self.store.with_db(|db| {
            transaction(db, "BEGIN IMMEDIATE", |db| {
                let scope = scope_for(db, ctx, page.thread_id.as_deref())?;
                // The host keeps the monotonic sequence, so removal cannot rewind unrelated threads.
                let (_, after) = stream_position(db, &scope, page.thread_id.as_deref(), page.cursor.as_deref())?;
                let thread = page.thread_id.clone().unwrap_or_default();
                let prior: Option<String> = db
                    .query_row(
                        "SELECT subscriptionId FROM inbox_webhooks WHERE principalId = ? AND botId = ? AND threadId = ?",
                        params![ctx.principal_id, ctx.bot_id, thread],
                        |row| row.get(0),
                    )
                    .optional()?;
                if let Some(prior) = prior {
                    return Ok(prior);
                }
                let count: i64 = db.query_row("SELECT count(*) AS n FROM inbox_webhooks WHERE principalId = ?", [&ctx.principal_id], |row| row.get(0))?;
                if count >= MAX_SUBSCRIPTIONS {
                    return Err(Fault::inbox("INVALID_STATE", "Too many webhook subscriptions."));
                }
                let id = uuid();
                db.execute(
                    "INSERT INTO inbox_webhooks (subscriptionId, principalId, botId, threadId, provenance, target, position) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    params![id, ctx.principal_id, ctx.bot_id, thread, provenance, target, after],
                )?;
                Ok(id)
            })
        })
    }

    /// The next event after the subscription's position that it should be told about.
    pub fn next(&self, row: &Subscription) -> Done<Option<Next>> {
        let ctx = (self.authorize)(row)?;
        self.store.with_db(|db| {
            let scope = scope_for(db, &ctx, Some(&row.thread_id))?;
            let thread = (!row.thread_id.is_empty()).then_some(row.thread_id.as_str());
            let sql = format!(
                "SELECT e.eventId, e.seq, r.requestId, r.conversationId FROM events e JOIN requests r USING(requestId)
                 WHERE e.scope = ?1 AND e.seq > ?2 {}
                 AND (r.state != 'cancelled' OR json_extract(e.data, '$.type') = 'cancel') ORDER BY e.seq LIMIT 1",
                if thread.is_some() { "AND e.threadId = ?3" } else { "AND ?3 IS NULL" }
            );
            Ok(db
                .query_row(&sql, params![scope, row.position, thread], |row| {
                    Ok(Next { event_id: row.get(0)?, seq: row.get(1)?, request_id: row.get(2)?, conversation_id: row.get(3)? })
                })
                .optional()?)
        })
    }

    /// Drops the subscriptions whose principal can no longer read what they follow.
    pub fn recheck(&self) -> Done<()> {
        for row in self.all()? {
            let checked = (self.authorize)(&row).and_then(|ctx| self.store.with_db(|db| scope_for(db, &ctx, Some(&row.thread_id)).map(|_| ())));
            match checked {
                Ok(()) => {}
                Err(error) if error.is_inbox(&["FORBIDDEN", "NOT_FOUND"]) => self.remove(&row.subscription_id)?,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

impl Subscription {
    /// The row as the JavaScript reads it.
    pub fn to_value(&self) -> Value {
        bk_base::json!({
            "subscriptionId": self.subscription_id, "principalId": self.principal_id, "botId": self.bot_id, "threadId": self.thread_id,
            "provenance": self.provenance, "target": self.target, "position": self.position, "pendingId": self.pending_id,
            "attempts": self.attempts, "retryAt": self.retry_at,
        })
    }
}
