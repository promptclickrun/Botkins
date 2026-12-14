// These host-only rows share the store's transaction and the lifetime of the event.
export class InboxRoutes {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbox_routes (
        conversationId TEXT PRIMARY KEY REFERENCES conversations, chatId TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_chat ON inbox_routes(chatId);
      CREATE TABLE IF NOT EXISTS inbox_senders (
        eventId TEXT PRIMARY KEY REFERENCES events(eventId) ON DELETE CASCADE, provenance TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS inbox_local_only (
        requestId TEXT PRIMARY KEY REFERENCES requests(requestId) ON DELETE CASCADE
      ) STRICT;
    `);
  }

  bind(conversationId, chatId) {
    this.db.prepare("INSERT OR IGNORE INTO inbox_routes VALUES (?, ?)").run(conversationId, chatId);
    if (this.chatOf(conversationId) !== chatId) throw new Error("Inbox conversation already belongs to another chat.");
  }

  chatOf(conversationId) {
    return this.db.prepare("SELECT chatId FROM inbox_routes WHERE conversationId = ?").get(conversationId)?.chatId;
  }

  // A reply may resume a bot's request. Starting new work in that private chat needs its own grant.
  originChat(conversationId) {
    return this.db.prepare(`SELECT chatId FROM inbox_routes JOIN conversations USING(conversationId)
      WHERE conversationId = ? AND chatHash IS NOT NULL`).get(conversationId)?.chatId;
  }

  record(eventId, provenance) {
    this.db.prepare("INSERT INTO inbox_senders VALUES (?, ?)").run(eventId, provenance);
  }

  keepLocal(requestId) {
    this.db.prepare("INSERT INTO inbox_local_only VALUES (?)").run(requestId);
  }

  event(scope, eventId) {
    const row = this.db.prepare(`SELECT e.data, provenance, r.leaseId, local.requestId AS localOnly
      FROM events e LEFT JOIN inbox_senders USING(eventId) JOIN requests r USING(requestId)
      LEFT JOIN inbox_local_only local USING(requestId) WHERE e.scope = ? AND eventId = ?`).get(scope, eventId);
    if (row) return { event: JSON.parse(row.data), provenance: row.provenance, leaseId: row.leaseId, localOnly: !!row.localOnly };
  }

  // The host is the only bot-side consumer. Recover its existing lease even before expiry.
  pending() {
    return this.db.prepare(`WITH pending(seq) AS (
      SELECT seq FROM events WHERE resume = 1 UNION ALL
      SELECT (SELECT MIN(seq) FROM events WHERE requestId = r.requestId) FROM requests r
        WHERE r.requestedBy = 'external' AND r.finishedAt IS NULL
    ) SELECT e.data, e.scope, s.provenance, r.origin, r.state, r.leaseId, r.leaseExpiresAt
      FROM pending JOIN events e USING(seq) JOIN inbox_senders s USING(eventId) JOIN requests r USING(requestId)
      ORDER BY e.seq`).all().map(row => ({
        botId: JSON.parse(row.scope)[1],
        event: JSON.parse(row.data), origin: JSON.parse(row.origin), provenance: row.provenance,
        leaseId: row.leaseId, leaseExpiresAt: row.leaseExpiresAt, state: row.state,
      }));
  }

  conversations(chatId) {
    return this.db.prepare(`SELECT conversationId, scope FROM inbox_routes JOIN conversations USING(conversationId)
      WHERE chatId = ? AND removed = 0`).all(chatId);
  }

  openWaits() {
    return this.db.prepare(`SELECT scope, requestId, state, json_extract(origin, '$.chatId') AS chatId FROM requests
      WHERE finishedAt IS NULL AND requestedBy = 'bot' AND origin IS NOT NULL`).all();
  }

  latestUpdate(scope, requestId) {
    const row = this.db.prepare(`SELECT data FROM events WHERE scope = ? AND requestId = ?
      AND json_extract(data, '$.type') NOT IN ('request', 'renew') ORDER BY seq DESC LIMIT 1`).get(scope, requestId);
    return row && JSON.parse(row.data);
  }

  activity(scopes) {
    const rows = this.db.prepare(`SELECT e.data, e.scope, r.finishedAt FROM events e
      JOIN requests r USING(requestId) JOIN conversations c USING(conversationId)
      WHERE e.scope IN (SELECT value FROM json_each(?)) AND c.removed = 0
      AND json_extract(e.data, '$.type') NOT IN ('claim', 'acknowledge', 'renew')
      ORDER BY e.seq DESC LIMIT 30`).all(JSON.stringify(scopes));
    return rows.map(row => ({ event: JSON.parse(row.data), botId: JSON.parse(row.scope)[1], open: row.finishedAt === null }));
  }

  waitingTurns() {
    return this.db.prepare(`SELECT json_extract(origin, '$.turnId') AS id FROM requests r
      WHERE origin IS NOT NULL AND (finishedAt IS NULL OR EXISTS (
        SELECT 1 FROM events e WHERE e.requestId = r.requestId AND e.resume = 1))`).all().map(row => row.id);
  }
}
