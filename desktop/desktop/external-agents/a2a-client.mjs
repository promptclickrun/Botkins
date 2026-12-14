import { createHash, randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { InboxError, ref } from "../external-inbox/contract.mjs";
import { invoke } from "./inbox-api.mjs";
import { callable } from "./a2a.mjs";
import { peerTransport, ProtocolError } from "./a2a-peer.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ended = state => ["completed", "declined", "failed", "cancelled"].includes(state);
const invalid = () => { throw new ProtocolError("Invalid remote task or content."); };

// This journal stores protocol IDs only. Inbox events, grants, files and wakes stay in the service.
function journal(dir) {
  const file = join(dir, "a2a-outbound.db");
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS jobs (
      requestId TEXT PRIMARY KEY, peer TEXT NOT NULL, threadId TEXT NOT NULL, claim TEXT NOT NULL,
      task TEXT, context TEXT, status TEXT NOT NULL DEFAULT 'new'
    ) STRICT;
    CREATE INDEX IF NOT EXISTS peer_jobs ON jobs(peer, status);
    CREATE INDEX IF NOT EXISTS peer_task ON jobs(peer, task);
    CREATE INDEX IF NOT EXISTS peer_context ON jobs(peer, context);
    CREATE TABLE IF NOT EXISTS delivered (key TEXT PRIMARY KEY, lease TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0) STRICT;`);
  return db;
}

function connect(db, api, config, signal) {
  const { botId, skill, endpoint } = config;
  const peer = digest([api.principalId, botId, endpoint, skill]);
  const remote = peerTransport(config);
  const active = new Map();
  const delayed = new Map();
  const get = requestId => api.get(botId, requestId);
  const bot = () => {
    const found = callable(api).find(b => b.id === botId);
    if (!found) throw new InboxError("FORBIDDEN", "A2A access withdrawn.");
    return found;
  };
  bot();
  let queued, retry;
  const later = () => { retry ??= setTimeout(() => { retry = null; wake(); }, 2000).unref(); };
  function defer(id) {
    if (signal.aborted || delayed.has(id)) return;
    delayed.set(id, setTimeout(() => { delayed.delete(id); wake(); }, 2000).unref());
  }
  const save = (job, status) => {
    job.status = status;
    db.prepare("UPDATE jobs SET task = ?, context = ?, status = ? WHERE requestId = ?")
      .run(job.task, job.context, status, job.requestId);
  };
  function request(job) {
    let page;
    do {
      page = api.read(botId, { threadId: job.threadId, cursor: page?.cursor });
      const event = page.events.find(e => e.type === "request" && e.requestId === job.requestId);
      if (!event) continue;
      const { messageId, text, attachments } = event.message;
      const parts = [{ kind: "text", text }];
      for (const { attachmentId } of attachments) {
        const { name, mediaType, base64 } = invoke(api, "attachment", { botId, eventId: event.eventId, attachmentId });
        parts.push({ kind: "file", file: { name, mimeType: mediaType, bytes: base64 } });
      }
      return { kind: "message", role: "user", messageId, parts, ...(job.context && { contextId: job.context }), ...(job.task && { taskId: job.task }) };
    } while (page.hasMore);
    throw new InboxError("NOT_FOUND", "Request removed.");
  }

  async function work(job, controller) {
    const { requestId } = job;
    const stop = controller.signal;
    let renewal, leaseId;
    function mutate(type, fields = {}, key = randomUUID()) {
      stop.throwIfAborted();
      bot();
      return api.mutate(botId, { type, version: 1, requestId, idempotencyKey: key, ...(type !== "claim" && { leaseId }), ...fields });
    }
    function deliver(type, identity, parts = [], scope = requestId) {
      if (!Array.isArray(parts)) invalid();
      const key = digest([scope, type, identity]);
      const previous = db.prepare("SELECT * FROM delivered WHERE key = ?").get(key);
      if (previous?.done) return;
      const text = [], attachments = [];
      for (const part of parts) {
        if (part?.kind === "text" && typeof part.text === "string") text.push(part.text);
        else if (part?.kind === "file" && typeof part.file?.bytes === "string" && !part.file.uri && attachments.length < 8) {
          const { name, mimeType, bytes } = part.file;
          attachments.push({ name, mediaType: mimeType, ...invoke(api, "upload", { botId, base64: bytes }) });
        } else invalid();
      }
      const fields = {};
      if (text.length || attachments.length || type === "reply") fields.text = `@${bot().name} ${text.join("\n")}`;
      if (attachments.length) fields.attachments = attachments;
      if (!previous) db.prepare("INSERT INTO delivered(key, lease) VALUES (?, ?)").run(key, leaseId);
      // Recover a lost receipt with the original lease before trying a reclaimed one.
      try { mutate(type, { ...fields, leaseId: previous?.lease ?? leaseId }, key); }
      catch (error) {
        if (error.code !== "STALE_LEASE" || !previous || previous.lease === leaseId) throw error;
        db.prepare("UPDATE delivered SET lease = ? WHERE key = ?").run(leaseId, key);
        mutate(type, fields, key);
      }
      db.prepare("UPDATE delivered SET done = 1 WHERE key = ?").run(key);
    }
    const chunks = new Map();
    function checkMessage(message) {
      if (message?.role !== "agent" || !ref.safeParse(message.messageId).success || !Array.isArray(message.parts) ||
          (message.taskId && message.taskId !== job.task) || (message.contextId && message.contextId !== job.context)) invalid();
    }
    function update(message) {
      checkMessage(message);
      const reply = message.metadata?.["botkins.type"] === "reply" || message.parts.some(p => p?.kind === "file");
      deliver(reply ? "reply" : "progress", message.messageId, message.parts);
    }
    function artifact(item, append, last) {
      if (!ref.safeParse(item?.artifactId).success || !Array.isArray(item.parts)) invalid();
      const id = item.artifactId;
      const parts = append ? chunks.get(id) : [];
      if (!parts) invalid();
      for (const part of item.parts) parts.push(part);
      if (last === false) {
        chunks.set(id, parts);
        if (JSON.stringify([...chunks]).length > 36 * 1024 * 1024) invalid();
      } else {
        chunks.delete(id);
        // A follow-up has a new Inbox request, but snapshots repeat the task's earlier artifacts.
        deliver("reply", ["artifact", id], parts, [peer, job.task]);
      }
    }
    try {
      bot();
      const local = get(requestId);
      if (ended(local.state)) {
        if (local.state === "cancelled" && job.task) {
          for await (const task of remote.rpc("tasks/cancel", { id: job.task }, stop)) {
            if (task.id !== job.task || task.contextId !== job.context || task.status?.state !== "canceled") invalid();
          }
        }
        save(job, "done");
        return;
      }
      if (local.leaseExpiresAt && local.leaseExpiresAt <= Date.now()) {
        job.claim = randomUUID();
        db.prepare("UPDATE jobs SET claim = ? WHERE requestId = ?").run(job.claim, requestId);
      }
      leaseId = mutate("claim", {}, job.claim).leaseId;
      if (job.status === "sending" && !config.idempotentSend) {
        mutate("fail", { text: `@${bot().name} Delivery was interrupted before the peer returned a task ID. Check with the peer before retrying.` });
        save(job, "done");
        return;
      }
      if (local.leaseExpiresAt && local.leaseExpiresAt - Date.now() < 600000) mutate("renew");
      renewal = setInterval(() => {
        try { mutate("renew"); } catch (error) { controller.abort(error); }
      }, 300000).unref();
      const streaming = await remote.discover(stop);
      stop.throwIfAborted();
      bot();
      if (ended(get(requestId).state)) { wake(); return; }
      const resume = job.status === "working" || job.status === "finishing";
      const method = resume ? "tasks/get" : streaming ? "message/stream" : "message/send";
      const params = resume ? { id: job.task } : { message: request(job), configuration: { blocking: false, acceptedOutputModes: ["text/plain"] },
        ...(skill && { metadata: { botId: skill } }) };
      if (!resume) save(job, "sending");
      for await (const item of remote.rpc(method, params, stop)) {
        stop.throwIfAborted();
        bot();
        const state = get(requestId).state;
        if (ended(state)) { wake(); return; }
        const direct = item.kind === "message";
        const task = item.kind === "task" ? item.id : item.taskId;
        if (direct && !task && item.contextId) {
          if (!ref.safeParse(item.contextId).success || (job.context && item.contextId !== job.context) ||
              db.prepare("SELECT 1 FROM jobs WHERE peer = ? AND context = ? AND threadId != ?").get(peer, item.contextId, job.threadId)) invalid();
          job.context = item.contextId;
        }
        if (!direct || task) {
          if (!ref.safeParse(task).success || !ref.safeParse(item.contextId).success ||
              (job.task && job.task !== task) || (job.context && job.context !== item.contextId)) invalid();
          if (!job.task && db.prepare(`SELECT 1 FROM jobs WHERE peer = ? AND (task = ? OR (context = ? AND threadId != ?))`)
            .get(peer, task, item.contextId, job.threadId)) invalid();
          job.task = task;
          job.context = item.contextId;
          save(job, "working");
        }
        const status = direct ? { state: "completed", message: item } : item.status;
        const message = status?.message;
        if (message) checkMessage(message);
        if (status?.state === "rejected" && state === "claimed") {
          deliver("decline", "end", message?.parts);
          save(job, "done");
          return;
        }
        if (status?.state === "canceled" || status?.state === "rejected") {
          api.endRemote(botId, requestId, leaseId, status.state);
          save(job, "done");
          return;
        }
        if (state === "claimed") mutate("acknowledge");
        if (item.kind === "artifact-update") {
          artifact(item.artifact, item.append, item.lastChunk);
          continue;
        }
        if (!["task", "status-update", "message"].includes(item.kind)) invalid();
        if ((item.history && !Array.isArray(item.history)) || (item.artifacts && !Array.isArray(item.artifacts))) invalid();
        const history = item.history ?? [];
        const start = history.findLastIndex(m => m?.role === "user" && m.messageId === local.requestMessageId);
        for (const entry of history.slice(start + 1)) {
          if (entry?.role === "agent" && entry.messageId !== message?.messageId) update(entry);
        }
        for (const value of item.artifacts ?? []) artifact(value);
        if (["submitted", "working"].includes(status?.state)) {
          if (message) update(message);
          continue;
        }
        if (!["completed", "input-required", "failed", "auth-required"].includes(status?.state) || chunks.size) invalid();
        const input = status.state === "input-required";
        const parts = message?.parts ?? [];
        if (input) parts.unshift({ kind: "text", text: `Input required. Reply on Inbox thread ${job.threadId}.` });
        if (input) save(job, "finishing");
        deliver(input || status.state === "completed" ? "complete" : "fail", "end", parts);
        save(job, input ? "input" : "done");
        return;
      }
      defer(requestId);
    } catch (error) {
      if (stop.aborted) return;
      if (error instanceof InboxError && error.code === "NOT_FOUND") { save(job, "done"); return; }
      if (error instanceof ProtocolError || error instanceof SyntaxError || ["INVALID_INPUT", "FORBIDDEN"].includes(error.code)) {
        console.error("A2A: unsupported peer response or content.");
        if (leaseId && !ended(get(requestId).state)) mutate("fail", { text: `@${bot().name} Incompatible A2A response.` });
        save(job, "done");
        return;
      }
      console.error("A2A delivery deferred:", error.code ?? "UNAVAILABLE");
      defer(requestId);
    } finally { clearInterval(renewal); }
  }

  function pump() {
    queued = undefined;
    if (signal.aborted) return;
    try {
      bot();
      for (const [id, controller] of active) {
        try {
          if (get(id).state === "cancelled" && !controller.canceling) controller.abort();
        } catch (error) {
          if (error.code !== "NOT_FOUND") throw error;
          controller.abort();
        }
      }
      for (const job of db.prepare("SELECT * FROM jobs WHERE peer = ? AND status = 'finishing'").all(peer)) {
        if (active.has(job.requestId)) continue;
        try { if (get(job.requestId).state === "completed") save(job, "input"); }
        catch (error) {
          if (error.code !== "NOT_FOUND") throw error;
          save(job, "done");
        }
      }
      for (const { requestId, threadId } of api.available(botId, { limit: 100 })) {
        const prior = db.prepare("SELECT * FROM jobs WHERE peer = ? AND threadId = ? ORDER BY rowid DESC LIMIT 1").get(peer, threadId);
        const result = db.prepare(`INSERT OR IGNORE INTO jobs(requestId, peer, threadId, claim, task, context) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(requestId, peer, threadId, randomUUID(), prior?.status === "input" ? prior.task : null, prior?.context ?? null);
        if (result.changes && prior?.status === "input") save(prior, "done");
      }
      for (const job of db.prepare("SELECT * FROM jobs WHERE peer = ? AND status IN ('new', 'sending', 'working', 'finishing')").all(peer)) {
        if (active.has(job.requestId)) continue;
        const controller = new AbortController();
        try { controller.canceling = get(job.requestId).state === "cancelled"; }
        catch (error) {
          if (error.code !== "NOT_FOUND") throw error;
          save(job, "done");
          continue;
        }
        if (delayed.has(job.requestId) && !controller.canceling) continue;
        active.set(job.requestId, controller);
        work(job, controller).catch(error => {
          console.error("A2A work:", error.code ?? "INTERNAL");
          defer(job.requestId);
        }).finally(() => {
          active.delete(job.requestId);
          if (controller.signal.aborted && !signal.aborted) wake();
        });
      }
    } catch (error) {
      for (const controller of active.values()) controller.abort();
      if (error.code !== "FORBIDDEN") { console.error("A2A queue:", error.code ?? "INTERNAL"); later(); }
    }
  }
  function wake() { if (!signal.aborted) queued ??= setImmediate(pump); }
  const off = api.subscribe(botId, wake);
  const offAccess = api.onAccessChange(wake);
  signal.addEventListener("abort", () => {
    off(); offAccess(); clearImmediate(queued); clearTimeout(retry);
    for (const timer of delayed.values()) clearTimeout(timer);
    for (const controller of active.values()) controller.abort();
  }, { once: true });
  wake();
}

export function startPeers(dir, peers, authenticate, signal) {
  if (!peers.length) return;
  const db = journal(dir);
  const seen = new Set();
  for (const config of peers) {
    try {
      const api = authenticate(config.token);
      const key = JSON.stringify([api.principalId, config.botId]);
      if (seen.has(key)) throw new Error("Duplicate peer.");
      seen.add(key);
      connect(db, api, config, signal);
    } catch (error) { console.error("A2A peer unavailable:", error.code ?? "INVALID_CONFIGURATION"); }
  }
  signal.addEventListener("abort", () => db.close(), { once: true });
}
