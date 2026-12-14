import { randomUUID } from "node:crypto";
import { caller, InboxError, page, parse } from "./contract.mjs";
import { streamPosition, transaction } from "./schema.mjs";

// A webhook owns a checkpoint, never a second copy of an Inbox message.
export function inboxWebhooks(db, authorize) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_webhooks (
    subscriptionId TEXT PRIMARY KEY, principalId TEXT NOT NULL, botId TEXT NOT NULL, threadId TEXT NOT NULL,
    provenance TEXT NOT NULL, target TEXT NOT NULL, position INTEGER NOT NULL, pendingId TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, retryAt INTEGER NOT NULL DEFAULT 0, UNIQUE(principalId, botId, threadId)
  ) STRICT`);

  const all = () => db.prepare("SELECT * FROM inbox_webhooks").all();
  const get = id => db.prepare("SELECT * FROM inbox_webhooks WHERE subscriptionId = ?").get(id);
  const remove = id => db.prepare("DELETE FROM inbox_webhooks WHERE subscriptionId = ?").run(id);
  function attempt(id, eventId, attempts, retryAt) {
    db.prepare("UPDATE inbox_webhooks SET pendingId = ?, attempts = ?, retryAt = ? WHERE subscriptionId = ?")
      .run(eventId, attempts, retryAt, id);
  }
  function checkpoint(id, position) {
    db.prepare("UPDATE inbox_webhooks SET position = ?, pendingId = NULL, attempts = 0, retryAt = 0 WHERE subscriptionId = ?")
      .run(position, id);
  }
  function scopeFor(ctx, threadId) {
    const { scope } = caller(ctx);
    if (threadId && !db.prepare("SELECT 1 FROM events WHERE scope = ? AND threadId = ? LIMIT 1").get(scope, threadId)) {
      throw new InboxError("NOT_FOUND", "Inbox thread not found.");
    }
    return scope;
  }
  function add(ctx, options, provenance, target) {
    const { threadId, cursor } = parse(page, options);
    return transaction(db, "BEGIN IMMEDIATE", () => {
      const scope = scopeFor(ctx, threadId);
      // The host keeps the monotonic sequence, so removal cannot rewind unrelated threads.
      const { after } = streamPosition(db, scope, threadId, cursor);
      const keys = [ctx.principalId, ctx.botId, threadId ?? ""];
      const prior = db.prepare("SELECT subscriptionId FROM inbox_webhooks WHERE principalId = ? AND botId = ? AND threadId = ?").get(...keys);
      if (prior) return prior.subscriptionId;
      if (db.prepare("SELECT count(*) AS n FROM inbox_webhooks WHERE principalId = ?").get(ctx.principalId).n >= 32) {
        throw new InboxError("INVALID_STATE", "Too many webhook subscriptions.");
      }
      const id = randomUUID();
      db.prepare(`INSERT INTO inbox_webhooks (subscriptionId, principalId, botId, threadId, provenance, target, position)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, ...keys, provenance, target, after);
      return id;
    });
  }

  function next(row) {
    const scope = scopeFor(authorize(row), row.threadId);
    const args = [scope, row.position];
    if (row.threadId) args.push(row.threadId);
    return db.prepare(`SELECT e.eventId, e.seq, r.requestId, r.conversationId FROM events e JOIN requests r USING(requestId)
      WHERE e.scope = ? AND e.seq > ? ${row.threadId ? "AND e.threadId = ?" : ""}
      AND (r.state != 'cancelled' OR json_extract(e.data, '$.type') = 'cancel') ORDER BY e.seq LIMIT 1`).get(...args);
  }

  function recheck() {
    for (const row of all()) {
      try { scopeFor(authorize(row), row.threadId); }
      catch (error) {
        if (!(error instanceof InboxError) || !["FORBIDDEN", "NOT_FOUND"].includes(error.code)) throw error;
        remove(row.subscriptionId);
      }
    }
  }
  return { all, get, add, remove, attempt, checkpoint, next, recheck };
}
