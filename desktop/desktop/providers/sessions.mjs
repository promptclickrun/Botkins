// Which backend conversation belongs to which Botkins session.
//
// Botkins names a session itself (a chat's id, or one derived from it for a group member or a
// teammate). Codex and OpenCode make up their own ids, so each adapter keeps this small file
// in its own folder: { [sessionId]: { ref, ...whatever the adapter needs to resume or fork } }.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { earlierConversation, forkTranscript } from "../canvas.mjs";

export class SessionStore {
  /** @param file  Where the records are kept. Omit to keep them in memory only (tests, no data folder). */
  constructor(file) {
    this.file = file;
    this.records = {};
    if (file && existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (data && typeof data === "object" && !Array.isArray(data)) this.records = data;
      } catch {
        // A damaged file only costs the link to older conversations; they start afresh.
      }
    }
  }
  get(sessionId) {
    return this.records[sessionId];
  }
  set(sessionId, record) {
    this.records[sessionId] = record;
    this.save();
  }
  /** Changes one record in place and saves. */
  update(sessionId, change) {
    const record = this.records[sessionId];
    if (!record) return;
    change(record);
    this.save();
  }
  delete(sessionId) {
    if (!(sessionId in this.records)) return;
    delete this.records[sessionId];
    this.save();
  }
  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.records), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
}

/** A UUID made from any text, the same every time, for a backend that only takes UUIDs as session ids. */
export function uuidFor(text) {
  const hex = createHash("sha256").update(String(text)).digest("hex");
  // Version 4 and variant bits in their places, so it reads as an ordinary UUID.
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "89ab"[parseInt(hex[16], 16) % 4] + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

/** The text of an MCP tool result's content, for a step's output. */
export function mcpText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : part?.type ? "[" + part.type + "]" : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The MCP servers of a session spec, with the sign-in token of a remote server that uses OAuth
 * added as its Authorization header. Botkins keeps those tokens in its vault; a backend that
 * can't ask for one mid-session gets the current one when the session opens. A server marked
 * with `oauthId` instead gets host-side authorization at request time.
 */
export async function serversWithTokens(spec) {
  const out = {};
  for (const [name, server] of Object.entries(spec.mcpServers ?? {})) {
    if (server.type === "stdio" || server.oauthId || !spec.mcpAuth || Object.keys(server.headers ?? {}).some((h) => h.toLowerCase() === "authorization")) {
      out[name] = server;
      continue;
    }
    const token = await spec.mcpAuth({ server: name, url: server.url, reason: "initial" }).catch(() => null);
    out[name] = token?.accessToken
      ? { ...server, headers: { ...server.headers, Authorization: (token.tokenType || "Bearer") + " " + token.accessToken } }
      : server;
  }
  return out;
}

/**
 * The conversation so far, for a backend that has lost its own copy of a conversation (or never
 * had it), to go before the first message it is sent (canvas.mjs earlierConversation). The
 * message being answered now is left out.
 */
export function transcriptContext(spec, botName = "Assistant") {
  // A model-switch divider is never part of the conversation: drop it first, so a divider put after the current
  // message can't hide that message (which would send it twice: as history and as the prompt).
  const messages = (spec.history?.() ?? []).filter((m) => !m?.modelSwitch);
  if (messages.at(-1)?.role === "user") messages.pop();
  return earlierConversation(forkTranscript(messages, botName));
}

/**
 * Shared stale-reference recovery for every provider.
 *
 * When `resume` throws an error indicating the provider no longer has the conversation
 * (`missingConversation`, or a custom `isMissing` predicate), clears any stale record, calls
 * `create` to start a fresh native session, and returns `{ value, recovered: true, lost }` where
 * `lost` carries the Botkins transcript to hand off on the first prompt (when `spec.hasReplies`
 * is true and `spec` does not already carry its own forkContext).
 *
 * Non-missing errors (network errors, auth failures, model errors, timeouts) are rethrown so real
 * sessions are never silently orphaned.
 */
export async function resumeOrRecover({ spec, hasRef, resume, create, onMissing, isMissing = missingConversation, botName }) {
  if (hasRef) {
    try {
      const value = await resume();
      if (value != null) return { value, recovered: false, lost: "" };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await onMissing?.();
  }
  const value = await create();
  const lost = spec?.hasReplies ? transcriptContext(spec, botName) : "";
  return { value, recovered: true, lost };
}

/**
 * True when a backend's error says the conversation it was asked to resume doesn't exist. The
 * words have to be about a conversation: "model not found" or "server not found" is another
 * failure, and starting a new conversation over it would orphan the real one.
 */
export const missingConversation = (error) =>
  /no rollout found|no conversation found|no such (thread|session|conversation)|unknown (thread|session|conversation)|(thread|session|conversation|rollout)\b[^.\n]{0,80}?(not found|does(n't| not) exist|is missing|no longer exists)|(not found|does(n't| not) exist)[^.\n]{0,40}?\b(thread|session|conversation|rollout)/i.test(
    String(error?.message ?? error),
  );

// ── Per-harness session records on chats, group members, and teammates ───────────────────────────
//
// Each chat (or group member, or teammate helper record) tracks native session state per provider
// id in `holder.sessions[providerId] = { ref?, folder?, through }`:
//   ref      Optional provider-scoped session id (e.g. from a native fork). Distinct from `chat.id`.
//   folder   Working folder this harness's native session was created in (or undefined for default).
//   through  Number of messages in `holder.messages` (or helper exchanges) that this harness has
//            already seen in its native session. Used on switch-back to hand off only the missed turns.

/** Migrates legacy single-provider fields (`established`, `sessionProvider`, `sessionFolder`) into
 * `holder.sessions[providerId]` without losing existing history, and clears retired OMP session
 * references so conversations continue from Botkins' saved transcript history. Safe to call repeatedly. */
export function migrateSessionHolder(holder, defaultProviderId = "copilot", { keepSessionId = false } = {}) {
  if (!holder || typeof holder !== "object") return false;
  let changed = false;
  if (holder.sessions !== undefined && (typeof holder.sessions !== "object" || holder.sessions === null || Array.isArray(holder.sessions))) {
    delete holder.sessions;
    changed = true;
  }
  const hadOmpProvider = holder.sessionProvider === "omp";
  if (holder.established && !hadOmpProvider) {
    const providerId = typeof holder.sessionProvider === "string" && holder.sessionProvider ? holder.sessionProvider : defaultProviderId;
    holder.sessions ??= {};
    if (!holder.sessions[providerId]) {
      const through = Array.isArray(holder.messages) ? holder.messages.length : 0;
      holder.sessions[providerId] = {
        ...(holder.sessionId && { ref: holder.sessionId }),
        ...(holder.sessionFolder !== undefined && { folder: holder.sessionFolder }),
        through,
      };
      changed = true;
    }
  }
  const hadOmpSession = Boolean(holder.sessions && Object.hasOwn(holder.sessions, "omp"));
  if (hadOmpSession) {
    delete holder.sessions.omp;
    changed = true;
  }
  if (holder.sessions && Object.keys(holder.sessions).length === 0) {
    delete holder.sessions;
    changed = true;
  }
  if (hadOmpProvider || hadOmpSession) {
    // The next turn hands the retired OMP session's turns over as history, once (workspace.mjs).
    holder.ompCatchUp = true;
    const remaining = holder.sessions ? Object.keys(holder.sessions) : [];
    if (remaining.length === 0) {
      if (hadOmpProvider) {
        delete holder.sessionProvider;
        if (!keepSessionId) delete holder.sessionId;
        delete holder.sessionFolder;
        changed = true;
      }
      if (holder.established) {
        holder.established = false;
        changed = true;
      }
    } else if (hadOmpProvider) {
      const nextProvider = remaining[0];
      holder.sessionProvider = nextProvider;
      const nextFolder = holder.sessions[nextProvider]?.folder;
      if (nextFolder !== undefined) holder.sessionFolder = nextFolder;
      else delete holder.sessionFolder;
      changed = true;
    }
  }
  for (const route of Object.values(holder.routes ?? {})) {
    if (migrateSessionHolder(route, defaultProviderId, { keepSessionId: true })) changed = true;
  }
  return changed;
}

/** Migrates every chat (including Main chat savedForks, group members, teammate helpers, and scoped helpers). */
export function migrateChatSessions(chats, defaultProviderId = "copilot", scopedHelpers = null) {
  let changed = false;
  const visit = (holder, opts) => {
    if (!holder || typeof holder !== "object") return;
    if (migrateSessionHolder(holder, defaultProviderId, opts)) changed = true;
    for (const member of Object.values(holder.members ?? {})) {
      if (migrateSessionHolder(member, defaultProviderId)) changed = true;
    }
    for (const helper of Object.values(holder.helpers ?? {})) {
      if (migrateSessionHolder(helper, defaultProviderId)) changed = true;
    }
    for (const fork of Object.values(holder.savedForks ?? {})) visit(fork, { keepSessionId: true });
  };
  for (const chat of chats ?? []) visit(chat);
  for (const helper of Object.values(scopedHelpers ?? {})) {
    if (migrateSessionHolder(helper, defaultProviderId)) changed = true;
  }
  return changed;
}

/** Lists every `[sessionId, providerId]` tracked on a holder across all harnesses. */
export function holderSessions(holder, defaultSessionId, defaultProviderId = "copilot") {
  const out = [];
  const seen = new Set();
  for (const [providerId, entry] of Object.entries(holder?.sessions ?? {})) {
    const id = entry?.ref || defaultSessionId;
    const key = providerId + "\0" + id;
    if (!seen.has(key)) {
      seen.add(key);
      out.push([id, providerId]);
    }
  }
  if (holder?.established) {
    const providerId = holder.sessionProvider ?? defaultProviderId;
    const id = holder.sessionId ?? defaultSessionId;
    const key = providerId + "\0" + id;
    if (!seen.has(key)) {
      seen.add(key);
      out.push([id, providerId]);
    }
  }
  // A teammate's warm sessions on models the Botkins Router picked for it (desktop/teamwork.mjs routedHolder):
  // each keeps its own session id, so deleting the holder deletes them too.
  for (const route of Object.values(holder?.routes ?? {})) {
    if (!route?.sessionId) continue;
    for (const pair of holderSessions(route, route.sessionId, defaultProviderId)) {
      const key = pair[1] + "\0" + pair[0];
      if (!seen.has(key)) {
        seen.add(key);
        out.push(pair);
      }
    }
  }
  return out;
}
