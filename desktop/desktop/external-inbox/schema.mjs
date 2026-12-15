import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { InboxError } from "./contract.mjs";

export const storedRequest = z.object({
  conversationId: z.string(), threadId: z.string(), requestId: z.string(), requestMessageId: z.string(),
  requestedBy: z.enum(["external", "bot"]), origin: z.string().nullable(),
  state: z.enum(["pending", "claimed", "acknowledged", "in_progress", "completed", "declined", "failed", "cancelled"]),
  leaseId: z.string().nullable(), leaseExpiresAt: z.int().nullable(), finishedAt: z.int().nullable(),
});

const schema = `
  CREATE TABLE conversations (
    conversationId TEXT PRIMARY KEY, scope TEXT NOT NULL, chatHash TEXT, removed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(scope, chatHash)
  ) STRICT;
  CREATE TABLE threads (
    threadId TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations
  ) STRICT;
  CREATE TABLE requests (
    requestId TEXT PRIMARY KEY, scope TEXT NOT NULL, conversationId TEXT NOT NULL REFERENCES conversations,
    threadId TEXT NOT NULL REFERENCES threads, requestMessageId TEXT NOT NULL UNIQUE, requestedBy TEXT NOT NULL,
    origin TEXT, state TEXT NOT NULL, leaseId TEXT, leaseExpiresAt INTEGER, finishedAt INTEGER
  ) STRICT;
  CREATE INDEX by_conversation ON requests(conversationId);
  CREATE INDEX open_requests ON requests(scope, requestedBy, leaseExpiresAt) WHERE finishedAt IS NULL;
  CREATE INDEX terminal_requests ON requests(scope, finishedAt) WHERE finishedAt IS NOT NULL;
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, eventId TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
    threadId TEXT NOT NULL, requestId TEXT NOT NULL REFERENCES requests ON DELETE CASCADE,
    data TEXT NOT NULL, resume INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX replay ON events(scope, seq);
  CREATE INDEX thread_replay ON events(scope, threadId, seq);
  CREATE INDEX request_events ON events(requestId, seq);
  CREATE INDEX pending_resumes ON events(scope, seq) WHERE resume = 1;
  CREATE TABLE receipts (
    keyHash TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL,
    expiresWith TEXT REFERENCES requests ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX expiring_receipts ON receipts(expiresWith);
  CREATE TABLE epochs (scope TEXT NOT NULL, threadId TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY(scope, threadId)) STRICT;
  PRAGMA user_version = 1;
`;

/** @param {DatabaseSync} db @param {string} scope @param {string | undefined} threadId @param {string | null | undefined} cursor */
export function streamPosition(db, scope, threadId, cursor) {
  const epoch = db.prepare("SELECT epoch FROM epochs WHERE scope = ? AND threadId = ?").get(scope, threadId ?? "")?.epoch ?? "0";
  const prefix = `1.${threadId ? "t" : "i"}.${epoch}.`;
  if (cursor == null) return { prefix, after: 0 };
  const row = cursor.startsWith(prefix) && db.prepare("SELECT seq, threadId FROM events WHERE scope = ? AND eventId = ?")
    .get(scope, cursor.slice(prefix.length));
  if (!row || typeof row.seq !== "number" || (threadId && threadId !== row.threadId)) {
    throw new InboxError("CURSOR_EXPIRED", "Read the retained Inbox again without a cursor.");
  }
  return { prefix, after: row.seq };
}

/** @template T @param {DatabaseSync} db @param {"BEGIN" | "BEGIN IMMEDIATE"} begin @param {() => T} fn */
export function transaction(db, begin, fn) {
  db.exec(begin);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** @param {string} file */
export function openDatabase(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
    transaction(db, "BEGIN IMMEDIATE", () => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) db.exec(schema);
      else if (version !== 1) throw new Error("Unsupported Inbox database version.");
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
