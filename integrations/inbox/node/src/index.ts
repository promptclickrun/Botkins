import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, credential, discover, exchange, InboxError, load, privatePath, record, save, storage, type Credential } from "./transport.js";

export { InboxError };
export type Attachment = { name: string; mediaType: string; sha256: string; sizeBytes: number };
export type Message = { messageId: string; text: string; attachments: (Attachment & { attachmentId: string })[]; choices?: string[]; replyTo?: string; replyId?: string };
type Reference = { conversationId: string; threadId: string; requestId: string; requestMessageId: string;
  state: "pending" | "claimed" | "acknowledged" | "in_progress" | "completed" | "declined" | "failed" | "cancelled" };
export type Status = Reference & { requestedBy: "bot" | "external"; leaseExpiresAt: number | null };
export type Receipt = Reference & { version: 1; eventId: string; messageId?: string; replyId?: string; attachmentIds?: string[] };
type Lease = Receipt & { leaseId: string; leaseExpiresAt: number };
export type Operation = "request" | "claim" | "renew" | "acknowledge" | "progress" | "reply" | "complete" | "decline" | "fail" | "cancel";
export type InboxEvent = Reference & { version: 1; eventId: string; type: Operation; at: number; message?: Message;
  sender: { kind: "bot" | "external"; id: string }; leaseExpiresAt?: number };
type Options = { limit?: number; cursor?: string | null };
export type Page = { version: 1; events: InboxEvent[]; cursor: string | null; hasMore: boolean };
export type Batch = { events: InboxEvent[]; requests: (Status & { message: Message })[] };
type Key = { idempotencyKey: string };
type Target = Key & { requestId: string };
type Worker = Target & { leaseId: string };
type Content = { text: string; attachments?: Attachment[] };

function reference(value: unknown): value is Reference {
  return record(value) && [value.requestId, value.threadId, value.conversationId, value.requestMessageId, value.state].every(v => typeof v === "string" && v);
}
function status(value: unknown): value is Status {
  return record(value) && (value.requestedBy === "bot" || value.requestedBy === "external")
    && (value.leaseExpiresAt === null || typeof value.leaseExpiresAt === "number") && reference(value);
}
function message(value: unknown): value is Message {
  return record(value) && typeof value.messageId === "string" && typeof value.text === "string" && Array.isArray(value.attachments);
}
function event(value: unknown): value is InboxEvent {
  return record(value) && value.version === 1 && typeof value.eventId === "string" && typeof value.type === "string"
    && typeof value.at === "number" && record(value.sender) && typeof value.sender.id === "string"
    && (value.sender.kind === "bot" || value.sender.kind === "external")
    && (value.message === undefined || message(value.message)) && reference(value);
}

export class Inbox {
  #config: Credential;
  #dir: string;
  private constructor(dir: string, config: Credential) { this.#dir = dir; this.#config = config; }
  get principalId() { return this.#config.principalId; }

  static async connect(host: string, code: string, profile: { name: string; role?: string; about?: string; source?: string; emoji?: string }) {
    const dir = storage(true);
    const { origin, enroll } = await discover(host);
    const value = await exchange(enroll, { code, profile }, undefined, true);
    check(value.ok === true, "ENROLLMENT_UNCERTAIN");
    const config = credential(origin, value);
    save(dir, config);
    return new Inbox(dir, config);
  }

  static async importCredential(host: string, input: unknown) {
    const dir = storage(true);
    const { origin } = await discover(host);
    const config = credential(origin, input);
    const client = new Inbox(dir, config);
    await client.bots();
    save(dir, config);
    return client;
  }

  static open() {
    const dir = storage(false);
    return new Inbox(dir, load(dir));
  }

  #call(operation: string, body: object) {
    return exchange(`${this.#config.origin}/v1/inbox/${operation}`, body, this.#config.token);
  }

  async bots() {
    const { bots } = await this.#call("bots", {});
    check(Array.isArray(bots) && bots.every((b): b is { id: string; name: string } => record(b) && typeof b.id === "string" && typeof b.name === "string"));
    return { bots };
  }

  async list(botId: string, options: Options & { threadId?: string } = {}): Promise<Page> {
    const { version, cursor, events, hasMore } = await this.#call("read", { ...options, botId });
    check(version === 1, "UNSUPPORTED_VERSION");
    check(Array.isArray(events) && events.every(event) && typeof hasMore === "boolean");
    check(cursor === null || typeof cursor === "string");
    check(events.length ? cursor && cursor !== options.cursor : !hasMore && cursor === (options.cursor ?? null));
    return { version, cursor, events, hasMore };
  }

  thread(botId: string, threadId: string, options: Options = {}) { return this.list(botId, { ...options, threadId }); }

  async read(botId: string, requestId: string) {
    const value = await this.#call("get", { botId, requestId });
    check(status(value) && value.requestId === requestId);
    return value;
  }

  async available(botId: string, limit?: number): Promise<Pick<Batch, "requests">> {
    const { requests } = await this.#call("available", { botId, limit });
    check(Array.isArray(requests) && requests.every(r => status(r) && "message" in r && message(r.message)));
    return { requests };
  }

  async upload(botId: string, base64: string) {
    const { sha256, sizeBytes } = await this.#call("upload", { botId, base64 });
    check(typeof sha256 === "string" && typeof sizeBytes === "number");
    return { sha256, sizeBytes };
  }

  async download(botId: string, eventId: string, attachmentId: string) {
    const { name, mediaType, base64 } = await this.#call("attachment", { botId, eventId, attachmentId });
    check(typeof name === "string" && typeof mediaType === "string" && typeof base64 === "string");
    return { name, mediaType, base64 };
  }

  async mutate(botId: string, type: Operation, fields: unknown): Promise<Receipt> {
    check(record(fields) && typeof fields.idempotencyKey === "string" && fields.idempotencyKey
      && !("version" in fields || "type" in fields || "botId" in fields), "INVALID_INPUT");
    const value = await this.#call("mutate", { ...fields, version: 1, type, botId });
    check(value.version === 1, "UNSUPPORTED_VERSION");
    const { eventId } = value;
    check(typeof eventId === "string" && reference(value));
    return { ...value, version: 1, eventId };
  }

  async #lease(botId: string, type: "claim" | "renew", fields: Target): Promise<Lease> {
    const value = await this.mutate(botId, type, fields);
    check("leaseId" in value && typeof value.leaseId === "string" && "leaseExpiresAt" in value && typeof value.leaseExpiresAt === "number");
    return { ...value, leaseId: value.leaseId, leaseExpiresAt: value.leaseExpiresAt };
  }

  send(bot: string, input: Key & Content & { threadId?: string; conversationId?: string; choices?: string[] }) { return this.mutate(bot, "request", input); }
  claim(bot: string, input: Target & { leaseMs?: number }) { return this.#lease(bot, "claim", input); }
  renew(bot: string, input: Worker & { leaseMs?: number }) { return this.#lease(bot, "renew", input); }
  acknowledge(bot: string, input: Worker) { return this.mutate(bot, "acknowledge", input); }
  progress(bot: string, input: Worker & { text: string }) { return this.mutate(bot, "progress", input); }
  reply(bot: string, input: Worker & Content) { return this.mutate(bot, "reply", input); }
  complete(bot: string, input: Worker & Partial<Content>) { return this.mutate(bot, "complete", input); }
  decline(bot: string, input: Worker & { text?: string }) { return this.mutate(bot, "decline", input); }
  fail(bot: string, input: Worker & { text?: string }) { return this.mutate(bot, "fail", input); }
  cancel(bot: string, input: Target) { return this.mutate(bot, "cancel", input); }

  async poll(botId: string, deliver: (batch: Batch) => void | Promise<void>, options: { limit?: number; threadId?: string } = {}) {
    const scope = [this.#config.origin, this.principalId, botId, options.threadId ?? ""].join("\n");
    const file = join(this.#dir, createHash("sha256").update(scope).digest("hex") + ".db");
    if (!privatePath(file)) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(file);
    let rewound = false;
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY, cursor TEXT);
        CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, stale INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS expired ON seen(stale) WHERE stale=1`);
      const remember = db.prepare("INSERT OR IGNORE INTO seen(id) VALUES (?)");
      const retain = db.prepare("UPDATE seen SET stale=0 WHERE id=?");
      for (;;) {
        // One writer per stream. Failed delivery rolls back both the IDs and the cursor.
        db.exec("BEGIN IMMEDIATE");
        const cursor = db.prepare("SELECT cursor FROM checkpoint WHERE id=1").get()?.cursor ?? null;
        check(cursor === null || typeof cursor === "string", "INVALID_CHECKPOINT");
        let page: Page;
        try { page = await this.list(botId, { ...options, cursor }); }
        catch (error) {
          if (!cursor || rewound || !(error instanceof InboxError) || error.code !== "CURSOR_EXPIRED") throw error;
          rewound = true;
          db.exec("UPDATE seen SET stale=1");
          page = await this.list(botId, options);
        }
        const events = page.events.filter(e => {
          if (e.sender.kind !== "bot") return false;
          if (remember.run(e.eventId).changes) return true;
          retain.run(e.eventId);
          return false;
        });
        const requests = !page.hasMore && !options.threadId ? (await this.available(botId, 100)).requests : [];
        if (events.length || requests.length) await deliver({ events, requests });
        if (cursor !== page.cursor) db.prepare("INSERT OR REPLACE INTO checkpoint VALUES (1, ?)").run(page.cursor);
        if (!page.hasMore) db.exec("DELETE FROM seen WHERE stale=1");
        db.exec("COMMIT");
        if (!page.hasMore) return;
      }
    } finally { db.close(); }
  }
}
