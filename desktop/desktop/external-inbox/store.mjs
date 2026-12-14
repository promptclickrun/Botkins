import { createHash, randomUUID } from "node:crypto";
import { batch, caller, command, id, InboxError, INBOX_VERSION, page, parse } from "./contract.mjs";
import { openDatabase, storedRequest, transaction } from "./schema.mjs";

export { InboxError, INBOX_VERSION };

/** @typedef {ReturnType<typeof caller>} Context */
/** @typedef {ReturnType<typeof command>} Command */
/** @typedef {ReturnType<typeof storedRequest.parse>} RequestRow */
/** @typedef {Record<string, import("node:sqlite").SQLOutputValue>} Row */

const RETENTION_MS = 30 * 86_400_000;
/** @param {unknown} value */
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** @template T @param {T} row */
function found(row) {
  if (!row) throw new InboxError("NOT_FOUND", "Inbox item not found.");
  return row;
}

/** @param {unknown} value */
function decode(value) {
  if (typeof value !== "string") throw new Error("Invalid Inbox record.");
  return JSON.parse(value);
}

/** @param {RequestRow} row */
function reference({ conversationId, threadId, requestId, requestMessageId }) {
  return { conversationId, threadId, requestId, requestMessageId };
}

/** @param {RequestRow} row */
function status(row) {
  return { ...reference(row), requestedBy: row.requestedBy, state: row.state, leaseExpiresAt: row.leaseExpiresAt };
}

/** @param {Command} cmd @param {RequestRow} row */
function messageFor(cmd, row) {
  const attachments = "attachments" in cmd ? cmd.attachments : [];
  const text = "text" in cmd ? cmd.text : undefined;
  if (!text && !attachments.length) return null;
  return {
    messageId: cmd.type === "request" ? row.requestMessageId : randomUUID(),
    text: text ?? "",
    attachments: attachments.map(meta => ({ ...meta, attachmentId: randomUUID() })),
    ...(cmd.type !== "request" && { replyTo: row.requestMessageId }),
    ...((cmd.type === "reply" || cmd.type === "complete") && { replyId: randomUUID() }),
  };
}

/** @typedef {Partial<Record<Command["type"], RequestRow["state"]>>} Moves */
/** @type {Moves} */
const working = { progress: "in_progress", reply: "in_progress", complete: "completed", fail: "failed" };
/** @type {Partial<Record<RequestRow["state"], Moves>>} */
const transitions = {
  claimed: { acknowledge: "acknowledged", decline: "declined", fail: "failed" },
  acknowledged: working,
  in_progress: working,
};

/** @param {RequestRow} row @param {Context["actor"]} actor @param {Exclude<Command, {type: "request"}>} cmd @param {number} at */
function transition(row, actor, cmd, at) {
  if (row.finishedAt !== null) throw new InboxError("INVALID_STATE", "The request has already ended.");
  if ((cmd.type === "cancel") !== (row.requestedBy === actor)) {
    throw new InboxError("FORBIDDEN", "Only the sender can cancel. Only the recipient can work on the request.");
  }
  if (cmd.type === "claim") {
    if (row.leaseExpiresAt !== null && row.leaseExpiresAt > at) throw new InboxError("CLAIMED", "Another worker has this request.");
    row.leaseId = randomUUID();
    row.leaseExpiresAt = at + cmd.leaseMs;
    if (row.state === "pending") row.state = "claimed";
    return;
  }
  if (cmd.type !== "cancel") {
    if (row.leaseId !== cmd.leaseId || row.leaseExpiresAt === null || row.leaseExpiresAt <= at) {
      throw new InboxError("STALE_LEASE", "Claim the request again before updating it.");
    }
    if (cmd.type === "renew") {
      row.leaseExpiresAt = Math.max(row.leaseExpiresAt, at + cmd.leaseMs);
      return;
    }
  }
  const next = cmd.type === "cancel" ? "cancelled" : transitions[row.state]?.[cmd.type];
  if (!next) throw new InboxError("INVALID_STATE", "The request does not allow that change.");
  row.state = next;
  if (!transitions[next]) {
    row.finishedAt = at;
    row.leaseId = null;
    row.leaseExpiresAt = null;
  }
}

export class InboxStore {
  #db;
  #now;

  /** @param {string | import("node:sqlite").DatabaseSync} file */
  constructor(file, { now = Date.now } = {}) {
    this.#db = typeof file === "string" ? openDatabase(file) : file;
    this.#now = now;
  }

  close() {
    if (this.#db.isOpen) this.#db.close();
  }

  /** @param {string} scope @param {string} requestId */
  #request(scope, requestId) {
    const row = this.#db.prepare("SELECT * FROM requests WHERE scope = ? AND requestId = ?").get(scope, parse(id, requestId));
    return storedRequest.parse(found(row));
  }

  /** @param {unknown} context @param {string} requestId */
  get(context, requestId) {
    return status(this.#request(caller(context).scope, requestId));
  }

  /** @param {unknown} context */
  available(context, options = {}) {
    const { scope, actor } = caller(context);
    const { limit } = parse(batch, options);
    const rows = this.#db.prepare(`SELECT *, (SELECT data FROM events e WHERE e.requestId = r.requestId ORDER BY seq LIMIT 1) AS root
      FROM requests r WHERE scope = ? AND requestedBy != ? AND finishedAt IS NULL
      AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ?) ORDER BY rowid LIMIT ?`).all(scope, actor, this.#now(), limit);
    return rows.map(row => ({ ...status(storedRequest.parse(row)), message: decode(row.root).message }));
  }

  /** @param {unknown} context @param {string} requestId */
  wait(context, requestId) {
    const row = this.#request(caller(context, true).scope, requestId);
    return { ...status(row), origin: row.origin === null ? null : decode(row.origin) };
  }

  /** @param {unknown} context */
  pendingResumes(context, options = {}) {
    const { scope } = caller(context, true);
    const { limit } = parse(batch, options);
    return this.#db.prepare(`SELECT e.data, r.origin FROM events e JOIN requests r USING(requestId)
      WHERE e.scope = ? AND e.resume = 1 ORDER BY e.seq LIMIT ?`).all(scope, limit)
      .map(row => ({ event: decode(row.data), origin: decode(row.origin) }));
  }

  /** @param {unknown} context @param {string} eventId */
  markResumed(context, eventId) {
    const { scope } = caller(context, true);
    const result = this.#db.prepare("UPDATE events SET resume = 2 WHERE scope = ? AND eventId = ? AND resume IN (1, 2)")
      .run(scope, parse(id, eventId));
    found(result.changes);
  }

  /** @param {unknown} context @param {string} eventId */
  discardResume(context, eventId) {
    const { scope } = caller(context, true);
    this.#db.prepare("UPDATE events SET resume = 0 WHERE scope = ? AND eventId = ? AND resume = 1")
      .run(scope, parse(id, eventId));
  }

  /** Host policy withdrawal is not a worker command. It can precede pickup or invalidate a live lease.
   * @param {unknown} context @param {string} requestId */
  retireInbound(context, requestId) {
    const ctx = caller(context, true);
    return transaction(this.#db, "BEGIN IMMEDIATE", () => {
      const at = this.#now();
      const updated = this.#db.prepare(`UPDATE requests SET
        state = CASE WHEN state IN ('pending', 'claimed') THEN 'declined' ELSE 'failed' END,
        finishedAt = ?, leaseId = NULL, leaseExpiresAt = NULL
        WHERE scope = ? AND requestId = ? AND requestedBy = 'external' AND finishedAt IS NULL
        RETURNING *`).get(at, ctx.scope, parse(id, requestId));
      if (!updated) return null;
      const row = storedRequest.parse(updated);
      return this.#append(ctx, row.state === "declined" ? "decline" : "fail", row, at).eventId;
    });
  }

  /** A remote task can be rejected or canceled even after acknowledgement. Only its lease holder can report this.
   * @param {unknown} context @param {string} requestId @param {string} leaseId @param {"rejected" | "canceled"} outcome
   * @param {(eventId: string) => void} record */
  endRemote(context, requestId, leaseId, outcome, record) {
    const ctx = caller(context);
    if (ctx.actor !== "external" || !["rejected", "canceled"].includes(outcome)) throw new InboxError("INVALID_INPUT", "Invalid outcome.");
    return transaction(this.#db, "BEGIN IMMEDIATE", () => {
      const at = this.#now(), canceled = outcome === "canceled";
      const updated = this.#db.prepare(`UPDATE requests SET state = ?, finishedAt = ?, leaseId = NULL, leaseExpiresAt = NULL,
        origin = CASE WHEN ? THEN NULL ELSE origin END
        WHERE scope = ? AND requestId = ? AND requestedBy = 'bot' AND leaseId = ? AND leaseExpiresAt > ? RETURNING *`)
        .get(canceled ? "cancelled" : "declined", at, Number(canceled), ctx.scope, parse(id, requestId), parse(id, leaseId), at);
      if (!updated) throw new InboxError("STALE_LEASE", "The remote task is no longer leased.");
      if (canceled) this.#db.prepare("UPDATE events SET resume = 0 WHERE requestId = ? AND resume = 1").run(requestId);
      const { eventId } = this.#append(ctx, canceled ? "cancel" : "decline", storedRequest.parse(updated), at);
      record(eventId);
      return eventId;
    });
  }

  // An earlier cursor can still exist when a later request has been purged.
  // Invalidate both affected streams rather than silently jumping over that gap.
  /** @param {string} scope @param {Row[]} rows */
  #purge(scope, rows) {
    if (!rows.length) return 0;
    const expire = this.#db.prepare("INSERT OR REPLACE INTO epochs(scope, threadId, epoch) VALUES (?, ?, ?)");
    const remove = this.#db.prepare("DELETE FROM requests WHERE scope = ? AND requestId = ?");
    for (const threadId of new Set(["", ...rows.map(row => row.threadId)])) expire.run(scope, threadId, randomUUID());
    for (const row of rows) remove.run(scope, row.requestId);
    return rows.length;
  }

  /** @param {unknown} context */
  cleanup(context, options = {}) {
    const { scope } = caller(context, true);
    const { limit } = parse(batch, options);
    return transaction(this.#db, "BEGIN IMMEDIATE", () => {
      const rows = this.#db.prepare(`SELECT requestId, threadId FROM requests r WHERE scope = ? AND finishedAt <= ?
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.requestId = r.requestId AND resume = 1)
        ORDER BY finishedAt LIMIT ?`).all(scope, this.#now() - RETENTION_MS, limit);
      return this.#purge(scope, rows);
    });
  }

  /** @param {unknown} context @param {string} conversationId */
  removeConversation(context, conversationId) {
    const { scope } = caller(context, true);
    const db = this.#db;
    transaction(db, "BEGIN IMMEDIATE", () => {
      found(db.prepare("UPDATE conversations SET removed = 1 WHERE scope = ? AND conversationId = ?")
        .run(scope, parse(id, conversationId)).changes);
      this.#purge(scope, db.prepare("SELECT requestId, threadId FROM requests WHERE scope = ? AND conversationId = ?")
        .all(scope, conversationId));
    });
  }

  /** @param {unknown} context */
  read(context, options = {}) {
    const { scope } = caller(context);
    const { threadId, cursor, limit } = parse(page, options);
    const db = this.#db;
    return transaction(db, "BEGIN", () => {
      const epoch = db.prepare("SELECT epoch FROM epochs WHERE scope = ? AND threadId = ?").get(scope, threadId ?? "")?.epoch ?? "0";
      const prefix = `1.${threadId ? "t" : "i"}.${epoch}.`;
      let after = 0;
      if (cursor != null) {
        const row = cursor.startsWith(prefix) && db.prepare("SELECT seq, threadId FROM events WHERE scope = ? AND eventId = ?")
          .get(scope, cursor.slice(prefix.length));
        if (!row || typeof row.seq !== "number" || (threadId && threadId !== row.threadId)) {
          throw new InboxError("CURSOR_EXPIRED", "Read the retained Inbox again without a cursor.");
        }
        after = row.seq;
      }
      const rows = threadId
        ? db.prepare("SELECT eventId, data FROM events WHERE scope = ? AND threadId = ? AND seq > ? ORDER BY seq LIMIT ?").all(scope, threadId, after, limit + 1)
        : db.prepare("SELECT eventId, data FROM events WHERE scope = ? AND seq > ? ORDER BY seq LIMIT ?").all(scope, after, limit + 1);
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      const last = rows.at(-1);
      return { version: INBOX_VERSION, events: rows.map(row => decode(row.data)), cursor: last ? prefix + last.eventId : cursor ?? null, hasMore };
    });
  }

  /** @param {unknown} context @param {unknown} input @param {(receipt: {eventId: string, requestId: string, conversationId: string}) => void} [onAppend] */
  mutate(context, input, onAppend) {
    const ctx = caller(context);
    const cmd = command(input);
    const key = hash([ctx.scope, ctx.actor, cmd.idempotencyKey]);
    const digest = hash([cmd, cmd.type === "request" ? ctx.origin : null]);
    const db = this.#db;
    return transaction(db, "BEGIN IMMEDIATE", () => {
      const previous = db.prepare("SELECT digest, result FROM receipts WHERE keyHash = ?").get(key);
      if (previous) {
        if (previous.digest !== digest) throw new InboxError("IDEMPOTENCY_CONFLICT", "That key belongs to another Inbox command.");
        return decode(previous.result);
      }
      const at = this.#now();
      const row = cmd.type === "request" ? this.#create(ctx, cmd) : this.#change(ctx, cmd, at);
      const result = this.#append(ctx, cmd.type, row, at, messageFor(cmd, row));
      onAppend?.(result);
      db.prepare("INSERT INTO receipts(keyHash, digest, result, expiresWith) VALUES (?, ?, ?, ?)")
        .run(key, digest, JSON.stringify(result), cmd.type === "request" ? null : row.requestId);
      return result;
    });
  }

  /** @param {Context} ctx @param {Extract<Command, {type: "request"}>} cmd */
  #create({ scope, actor, origin }, cmd) {
    const db = this.#db;
    const chatHash = origin ? hash(origin.chatId) : null;
    let conversation;
    if (cmd.threadId) {
      conversation = found(db.prepare(`SELECT c.* FROM conversations c JOIN threads USING(conversationId)
        WHERE c.scope = ? AND threadId = ?`).get(scope, cmd.threadId));
    } else if (cmd.conversationId) {
      conversation = found(db.prepare("SELECT * FROM conversations WHERE scope = ? AND conversationId = ?").get(scope, cmd.conversationId));
    } else if (origin) {
      conversation = db.prepare("SELECT * FROM conversations WHERE scope = ? AND chatHash = ?").get(scope, chatHash);
    }
    if (!conversation) {
      conversation = { conversationId: randomUUID(), chatHash, removed: 0 };
      db.prepare("INSERT INTO conversations(conversationId, scope, chatHash) VALUES (?, ?, ?)").run(conversation.conversationId, scope, chatHash);
    }
    const { conversationId } = conversation;
    if (conversation.removed || (origin && chatHash !== conversation.chatHash) || (cmd.conversationId && cmd.conversationId !== conversationId)) {
      throw new InboxError("NOT_FOUND", "Inbox conversation not found.");
    }
    const threadId = cmd.threadId ?? randomUUID();
    if (!cmd.threadId) db.prepare("INSERT INTO threads(threadId, conversationId) VALUES (?, ?)").run(threadId, conversationId);
    const row = db.prepare(`INSERT INTO requests(requestId, scope, conversationId, threadId, requestMessageId, requestedBy, origin, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending') RETURNING *`)
      .get(randomUUID(), scope, conversationId, threadId, randomUUID(), actor, origin ? JSON.stringify(origin) : null);
    return storedRequest.parse(row);
  }

  /** @param {Context} ctx @param {Exclude<Command, {type: "request"}>} cmd @param {number} at */
  #change(ctx, cmd, at) {
    const row = this.#request(ctx.scope, cmd.requestId);
    transition(row, ctx.actor, cmd, at);
    if (cmd.type === "cancel") {
      row.origin = null;
      this.#db.prepare("UPDATE events SET resume = 0 WHERE requestId = ? AND resume = 1").run(row.requestId);
    }
    this.#db.prepare("UPDATE requests SET state = ?, leaseId = ?, leaseExpiresAt = ?, finishedAt = ?, origin = ? WHERE requestId = ?")
      .run(row.state, row.leaseId, row.leaseExpiresAt, row.finishedAt, row.origin, row.requestId);
    return row;
  }

  /** @param {Context} ctx @param {Command["type"]} type @param {RequestRow} row @param {number} at @param {ReturnType<typeof messageFor>} message */
  #append(ctx, type, row, at, message = null) {
    const common = { version: INBOX_VERSION, eventId: randomUUID(), ...reference(row), state: row.state };
    const sender = { kind: ctx.actor, id: ctx.actor === "bot" ? ctx.botId : ctx.principalId };
    const lease = type === "claim" || type === "renew";
    const event = { ...common, at, sender, type, ...(message && { message }), ...(lease && { leaseExpiresAt: row.leaseExpiresAt }) };
    const resume = row.origin && row.requestedBy === "bot" && (type === "reply" || row.finishedAt !== null);
    this.#db.prepare("INSERT INTO events(eventId, scope, threadId, requestId, data, resume) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.eventId, ctx.scope, row.threadId, row.requestId, JSON.stringify(event), resume ? 1 : 0);
    return {
      ...common,
      ...(message && { messageId: message.messageId, attachmentIds: message.attachments.map(a => a.attachmentId) }),
      ...(message?.replyId && { replyId: message.replyId }),
      ...(lease && { leaseId: row.leaseId, leaseExpiresAt: row.leaseExpiresAt }),
    };
  }
}
