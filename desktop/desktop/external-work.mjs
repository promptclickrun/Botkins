// Local host integration helpers for native External Agents across the Task Board,
// Pipelines, and Workflows via the existing scoped durable Inbox (external-inbox/*).
//
// Invariants enforced at every hop:
// - Never fail open: principal standing, directional bot grants (receive/view/send),
//   resource grants (task.read/write, workflow.read/run, project.read, attachment.read),
//   and local bot project access are rechecked live before dispatch and before applying
//   any reply or verdict.
// - Never leak local filesystem paths, scratch folders, or private project paths.
// - Never grant owner privileges, saved credentials, or human Inbox clutter.
// - Prevent self-review, task/workflow re-entry cycles, and unbounded hop chains.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { canUseProject } from "./access.mjs";
import { decide } from "./external-agents/policy.mjs";
import { InboxError } from "./external-inbox/contract.mjs";
import { taskAssignee } from "./link/task-roles.mjs";

export const MAX_EXTERNAL_HOPS = 8;
export const MAX_EXTERNAL_PROMPT_BYTES = 60_000;
export const MAX_EXTERNAL_ATTACHMENTS = 8;
export const MAX_EXTERNAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const EXTERNAL_PREFIX = "external:";
const TERMINAL_STATES = new Set(["completed", "declined", "failed", "cancelled"]);
const REFUSED_CODES = new Set(["FORBIDDEN", "NOT_FOUND", "INVALID_STATE"]);

const MEDIA_TYPES = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export const isInboxRefusal = (error) => error instanceof InboxError && REFUSED_CODES.has(error.code);
export const isTerminalExternalState = (state) => TERMINAL_STATES.has(state);
export const isExternalActor = (actor) => Boolean(actor && typeof actor === "object" && actor.kind === "external" && typeof actor.id === "string" && actor.id.trim());
export const externalByRef = (principalId) => EXTERNAL_PREFIX + principalId;

/** Extracts a principalId from `{ kind: "external", id }` or `"external:<id>"`, else null. */
export function parseExternalByRef(by) {
  if (isExternalActor(by)) return by.id.trim();
  if (typeof by === "string" && by.startsWith(EXTERNAL_PREFIX)) {
    const id = by.slice(EXTERNAL_PREFIX.length).trim();
    return id || null;
  }
  return null;
}

/** Reads an external principal record without touching SQLite when external agents are not enabled. */
export function externalPrincipal(ws, principalId) {
  if (!ws?.inbox?.enabled || typeof principalId !== "string" || !principalId.trim()) return null;
  try {
    return ws.inbox.principals.principal(principalId.trim()) ?? null;
  } catch {
    return null;
  }
}

export function activeExternalPrincipal(ws, principalId) {
  const record = externalPrincipal(ws, principalId);
  return record?.status === "active" ? record : null;
}

export function listActiveExternalPrincipals(ws) {
  if (!ws?.inbox?.enabled) return [];
  try {
    return ws.inbox.principals.listPrincipals().filter((p) => p.status === "active");
  } catch {
    return [];
  }
}

export function externalActorName(ws, principalId) {
  const record = externalPrincipal(ws, principalId);
  return record?.profile?.name ?? null;
}

/** Returns the standard bounded AgentMessageFrom attribution marker for an external principal. */
export function externalAttribution(ws, principalId) {
  if (!ws?.inbox?.enabled || typeof principalId !== "string" || !principalId.trim()) return null;
  try {
    return ws.inbox.principals.messageFrom(principalId.trim());
  } catch {
    return null;
  }
}

/**
 * Resolves a string or Actor reference (`{ kind: "external", id }`, `"external:<id>"`, `"agent_..."`,
 * or `"@Name"`) to an active external principal `{ kind: "external", id }`. Returns null when no
 * external agent matches; throws on an ambiguous `@Name` or a revoked explicit principal ID.
 */
export function findExternalPrincipalByRef(ws, ref, { allowName = true } = {}) {
  if (!ws?.inbox?.enabled || ref === null || ref === undefined || ref === "") return null;
  if (typeof ref === "object" && !Array.isArray(ref)) {
    if (ref.kind !== "external" || typeof ref.id !== "string" || !ref.id.trim()) return null;
    const rawId = ref.id.trim();
    const record = externalPrincipal(ws, rawId);
    if (!record) throw new Error("Unknown external agent: " + rawId);
    if (record.status !== "active") throw new Error("That external agent was revoked.");
    return { kind: "external", id: record.id };
  }
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith(EXTERNAL_PREFIX)) {
    const raw = trimmed.slice(EXTERNAL_PREFIX.length).trim();
    if (!raw) throw new Error("Name an external agent after external:.");
    return findExternalPrincipalByRef(ws, { kind: "external", id: raw }) ?? (() => { throw new Error("Unknown external agent: " + raw); })();
  }
  const direct = externalPrincipal(ws, trimmed);
  if (direct) {
    if (direct.status !== "active") throw new Error("That external agent was revoked.");
    return { kind: "external", id: direct.id };
  }
  if (!allowName) return null;
  const hasAt = trimmed.startsWith("@");
  const wanted = (hasAt ? trimmed.slice(1) : trimmed).trim().toLowerCase();
  if (!wanted) return null;
  const matches = listActiveExternalPrincipals(ws).filter((p) => String(p.profile?.name ?? "").toLowerCase() === wanted);
  if (matches.length > 1) throw new Error(`Multiple external agents are named "${trimmed}". Use external:<principalId>.`);
  if (matches.length === 1) return { kind: "external", id: matches[0].id };
  return null;
}

/**
 * Live directional + resource + project access check for one `(principalId, botId)` hop.
 * Always reads current policy from SQLite so revocations and narrowed grants take effect immediately.
 */
export function checkExternalAccess(ws, { principalId, botId, resource = null, projectId = null }) {
  if (!ws?.inbox?.enabled) {
    return { ok: false, code: "not_enabled", reason: "External agents are not configured on this computer." };
  }
  const principal = externalPrincipal(ws, principalId);
  if (!principal) return { ok: false, code: "not_found", reason: "That external agent no longer exists." };
  if (principal.status !== "active") return { ok: false, code: "revoked", reason: "This external agent's access was revoked." };
  if (Array.isArray(principal.credentials) && !principal.credentials.some((c) => c.status === "active")) {
    return { ok: false, code: "revoked", reason: "This external agent has no active credentials." };
  }

  const policy = ws.inbox.principals.effectivePolicy(principalId);

  if (projectId) {
    const projRead = decide(policy, principalId, "project.read", { id: projectId });
    if (!projRead.ok) return { ok: false, code: projRead.code, reason: projRead.reason };
  }

  if (resource?.kind && resource?.id) {
    const actions = Array.isArray(resource.actions) ? resource.actions : [];
    for (const act of actions) {
      const dec = decide(policy, principalId, `${resource.kind}.${act}`, { id: resource.id });
      if (!dec.ok) return { ok: false, code: dec.code, reason: dec.reason };
    }
  }

  const bot = (ws.state.bots ?? []).find((b) => b.id === botId && !b.hidden);
  if (!bot) return { ok: false, code: "no_bot", reason: "No local bot is available to coordinate with that external agent." };

  if (projectId) {
    const project = (ws.state.projects ?? []).find((p) => p.id === projectId) ?? null;
    if (project && !canUseProject(ws.state, bot, project)) {
      return { ok: false, code: "bot_project_denied", reason: bot.name + " has no access to " + project.name + "." };
    }
  }

  const recv = ws.inbox.principals.mayReceive(principalId, bot.id);
  if (!recv.ok) return { ok: false, code: recv.code, reason: recv.reason };
  const view = decide(policy, principalId, "bot.view", { botId: bot.id });
  if (!view.ok) return { ok: false, code: view.code, reason: view.reason };
  const send = decide(policy, principalId, "bot.send", { botId: bot.id });
  if (!send.ok) return { ok: false, code: send.code, reason: send.reason };

  return { ok: true, principal, bot, attribution: externalAttribution(ws, principalId) };
}

/**
 * Selects a local bot whose scoped Inbox `[principalId, botId]` holds all required directional,
 * resource, and project grants. When `explicitBotId` is given, only that bot is checked so an
 * owner's chosen relay bot is never silently swapped.
 */
export function resolveRelayBot(ws, { principalId, preferredBotIds = [], explicitBotId = null, projectId = null, resource = null }) {
  if (!ws?.inbox?.enabled) {
    return { ok: false, code: "not_enabled", reason: "External agents are not configured on this computer." };
  }
  const principal = externalPrincipal(ws, principalId);
  if (!principal) return { ok: false, code: "not_found", reason: "That external agent no longer exists." };
  if (principal.status !== "active") return { ok: false, code: "revoked", reason: "This external agent's access was revoked." };
  if (Array.isArray(principal.credentials) && !principal.credentials.some((c) => c.status === "active")) {
    return { ok: false, code: "revoked", reason: "This external agent has no active credentials." };
  }

  // Validate principal-level resource and project grants first so refusal reasons are exact.
  const policy = ws.inbox.principals.effectivePolicy(principalId);
  if (projectId) {
    const projRead = decide(policy, principalId, "project.read", { id: projectId });
    if (!projRead.ok) return { ok: false, code: projRead.code, reason: projRead.reason };
  }
  if (resource?.kind && resource?.id) {
    for (const act of Array.isArray(resource.actions) ? resource.actions : []) {
      const dec = decide(policy, principalId, `${resource.kind}.${act}`, { id: resource.id });
      if (!dec.ok) return { ok: false, code: dec.code, reason: dec.reason };
    }
  }

  if (explicitBotId) {
    return checkExternalAccess(ws, { principalId, botId: explicitBotId, projectId, resource });
  }

  const visibleBots = (ws.state.bots ?? []).filter((b) => !b.hidden).map((b) => b.id);
  const candidates = [];
  for (const id of [...preferredBotIds, ...visibleBots]) {
    if (typeof id === "string" && id && !candidates.includes(id)) candidates.push(id);
  }
  let firstRefusal = null;
  for (const botId of candidates) {
    const res = checkExternalAccess(ws, { principalId, botId, projectId, resource });
    if (res.ok) return res;
    if (!firstRefusal) firstRefusal = res;
  }
  return firstRefusal ?? { ok: false, code: "not_granted", reason: "No local bot has bidirectional Inbox access for that external agent." };
}

/**
 * Checks whether an Inbox-originated external turn (`run.inbox`) may read a specific task or
 * workflow (and its project when scoped). Non-Inbox turns return true so normal ACLs apply.
 */
export function checkExternalReadTool(ws, run, task, action, resourceId, projectId = null) {
  if (!run?.inbox) return true;
  if (!ws?.inbox?.enabled) return false;
  try {
    if (!ws.inbox.allows(run, task, action, resourceId)) return false;
    if (projectId && !ws.inbox.allows(run, task, "project.read", projectId)) return false;
    return true;
  } catch (error) {
    if (!isInboxRefusal(error)) throw error;
    return false;
  }
}

// ── Cycle and hop-depth guards ───────────────────────────────────────────────────────────────

export function normalizeLineage(raw) {
  if (!raw || typeof raw !== "object") return { depth: 0, workflows: [], tasks: [], actors: [] };
  const cleanList = (list) =>
    Array.isArray(list)
      ? [...new Set(list.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()))].slice(-32)
      : [];
  const depth = Number.isInteger(raw.depth) && raw.depth > 0 ? raw.depth : 0;
  return {
    depth,
    workflows: cleanList(raw.workflows),
    tasks: cleanList(raw.tasks),
    actors: cleanList(raw.actors),
  };
}

export function advanceLineage(raw, { wfId, taskId, actor } = {}) {
  const prev = normalizeLineage(raw);
  const add = (list, value) => (value && !list.includes(value) ? [...list, value].slice(-32) : list);
  return {
    depth: prev.depth + 1,
    workflows: add(prev.workflows, wfId),
    tasks: add(prev.tasks, taskId),
    actors: add(prev.actors, actor),
  };
}

/** Blocks external self-review and unbounded assignee/reviewer ping-pong loops on a task. */
export function checkTaskExternalCycle(task, principalId, role) {
  if (role === "review") {
    const assignee = taskAssignee(task);
    if ((assignee?.kind === "external" && assignee.id === principalId) || task?.externalAttribution?.agentId === principalId) {
      return { ok: false, reason: "An external agent cannot review a task it is assigned to or produced." };
    }
  }
  if ((Number(task?.externalHops) || 0) >= MAX_EXTERNAL_HOPS) {
    return { ok: false, reason: "Stopped after too many external agent handoffs to prevent a loop." };
  }
  if (normalizeLineage(task?.externalLineage).depth >= MAX_EXTERNAL_HOPS) {
    return { ok: false, reason: "Stopped after too many cross-workflow external hops to prevent a loop." };
  }
  return { ok: true };
}

/** Blocks a task-triggered workflow from re-entering a workflow already in the task's lineage. */
export function checkWorkflowTriggerCycle(wfId, task) {
  const lineage = normalizeLineage(task?.externalLineage);
  if (lineage.workflows.includes(wfId)) {
    return { ok: false, reason: "Blocked recursive workflow cycle through task updates." };
  }
  if (lineage.depth >= MAX_EXTERNAL_HOPS) {
    return { ok: false, reason: "Blocked workflow trigger: maximum external handoff depth reached." };
  }
  return { ok: true };
}

/** Blocks a workflow task-output step from cycling back into a task already in its run lineage. */
export function checkWorkflowOutputTaskCycle(run, taskId, action) {
  const lineage = normalizeLineage(run?.lineage);
  if (lineage.depth >= MAX_EXTERNAL_HOPS) {
    return { ok: false, reason: "Blocked task update: maximum external handoff depth reached." };
  }
  if (taskId && lineage.tasks.includes(taskId) && (action === "move" || action === "assign")) {
    return { ok: false, reason: "Blocked workflow-to-task cycle on task " + taskId + "." };
  }
  return { ok: true };
}

// ── Prompt framing, mention stripping and review verdict parsing ─────────────────────────────

/** Formats a host->external prompt prefixed with `@Name ` and bounded to the Inbox byte budget. */
export function formatExternalPrompt(principalName, body) {
  const cleanName = String(principalName ?? "").trim() || "Agent";
  const prefix = "@" + cleanName + " ";
  const full = prefix + String(body ?? "").trim();
  if (Buffer.byteLength(full, "utf8") <= MAX_EXTERNAL_PROMPT_BYTES) return full;
  const suffix = "\n… (truncated)";
  const budget = Math.max(256, MAX_EXTERNAL_PROMPT_BYTES - Buffer.byteLength(suffix, "utf8"));
  let out = full;
  // Shrink safely by character slices so we never split a multi-byte UTF-8 sequence.
  while (Buffer.byteLength(out, "utf8") > budget && out.length > prefix.length) {
    const excess = Buffer.byteLength(out, "utf8") - budget;
    out = out.slice(0, Math.max(prefix.length, out.length - Math.max(1, Math.ceil(excess / 2))));
  }
  return out.trimEnd() + suffix;
}

/** Removes the required leading `@BotName` mention from an external agent's Inbox message. */
export function stripLeadingMention(text, botName) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw || !botName) return raw;
  const target = "@" + String(botName).toLowerCase();
  const lower = raw.toLowerCase();
  if (!lower.startsWith(target)) return raw;
  const boundary = raw[target.length];
  if (boundary && !/[\s,:;.!?]/u.test(boundary)) return raw;
  return raw.slice(target.length).replace(/^[\s,:;.-]+/, "").trim();
}

const APPROVE_WORDS = new Set(["approved", "approve", "pass", "passed", "lgtm"]);
const REJECT_WORDS = new Set(["changes_requested", "changes requested", "request_changes", "request changes", "reject", "rejected", "fail", "failed"]);

/**
 * Parses an external reviewer's reply into `{ decision: "approved" | "changes_requested" | null, note }`.
 * Fails closed (`decision: null`) when the reply does not state an explicit verdict so ambiguous
 * replies never falsely approve a task.
 */
export function parseExternalReviewVerdict(rawText, botName) {
  const cleaned = stripLeadingMention(rawText, botName);
  if (!cleaned) return { decision: null, note: "" };

  let obj;
  if (cleaned.startsWith("{")) {
    try { obj = JSON.parse(cleaned); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { decision: null, note: cleaned };
    }
  }
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    const rawDecision = typeof obj.decision === "string" ? obj.decision : typeof obj.verdict === "string" ? obj.verdict : "";
    const norm = rawDecision.trim().toLowerCase();
    const note = String(obj.note ?? obj.feedback ?? obj.reason ?? obj.comment ?? "").trim();
    if (APPROVE_WORDS.has(norm)) return { decision: "approved", note };
    if (REJECT_WORDS.has(norm)) return { decision: "changes_requested", note };
  }

  const lineMatch = /^(?:verdict|decision)\s*:\s*(approved|approve|pass|passed|changes_requested|changes requested|request_changes|request changes|reject|rejected|fail|failed)\b(?:[ \t]*[-–—:.]?[ \t]*(.*))?$/im.exec(cleaned);
  if (lineMatch) {
    const norm = lineMatch[1].trim().toLowerCase();
    const rest = cleaned.replace(lineMatch[0], "").trim();
    const inlineNote = (lineMatch[2] || "").trim();
    const note = [inlineNote, rest].filter(Boolean).join("\n").trim();
    if (APPROVE_WORDS.has(norm)) return { decision: "approved", note };
    if (REJECT_WORDS.has(norm)) return { decision: "changes_requested", note };
  }

  return { decision: null, note: cleaned };
}

// ── Scoped durable Inbox transport, attachments, chat attribution & sync ─────────────────────

/**
 * Uploads task attachments into the scoped Inbox ONLY when the principal holds `attachment.read`
 * for each file's digest. Skips missing, oversized, or ungranted files without exposing local paths.
 */
export function uploadScopedAttachments(ws, principalId, botId, files = []) {
  if (!Array.isArray(files) || !files.length || !ws?.inbox?.enabled) return [];
  const policy = ws.inbox.principals.effectivePolicy(principalId);
  const uploaded = [];
  for (const file of files) {
    if (uploaded.length >= MAX_EXTERNAL_ATTACHMENTS) break;
    if (!file || typeof file.path !== "string" || !file.path) continue;
    try {
      const st = statSync(file.path);
      if (!st.isFile() || st.size > MAX_EXTERNAL_ATTACHMENT_BYTES) continue;
      const bytes = readFileSync(file.path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (!decide(policy, principalId, "attachment.read", { id: sha256 }).ok) continue;
      const rawName = (typeof file.name === "string" && file.name.trim() ? file.name.trim() : basename(file.path))
        .replace(/[/\\\x00-\x1f\x7f]/g, "_")
        .slice(0, 255);
      if (!rawName || rawName === "." || rawName === "..") continue;
      const ext = extname(rawName).toLowerCase();
      const mediaType = MEDIA_TYPES[ext] ?? "application/octet-stream";
      const receipt = ws.inbox.service.host.upload(principalId, botId, bytes);
      uploaded.push({ name: rawName, mediaType, ...receipt });
    } catch {
      // Missing file or denied attachment: never fail open or expose local path.
    }
  }
  return uploaded;
}

/**
 * Ensures a real owner-only single-bot chat exists for durable Inbox binding without marking it
 * unread or cluttering the human Inbox.
 */
export function ensureExternalChat(ws, { existingChatId = null, botId, title, projectId = null, workflowId = null }) {
  let chat = existingChatId
    ? ws.state.chats.find((c) => c.id === existingChatId && c.botId === botId && !c.botIds && !c.archived)
    : null;
  if (!chat) {
    const id = ws.createChat(botId, title);
    chat = ws.state.chats.find((c) => c.id === id);
  }
  if (chat) {
    if (projectId && !chat.projectId) chat.projectId = projectId;
    if (workflowId && !chat.workflowId) chat.workflowId = workflowId;
    chat.unread = false;
  }
  return chat;
}

/** Appends a message with explicit attribution without setting unread or notifying the human. */
export function appendAttributedMessage(ws, chatId, { role = "assistant", text, from = null, meta = null }) {
  const chat = ws.state.chats.find((c) => c.id === chatId);
  if (!chat || !text) return;
  const now = Date.now();
  chat.messages.push({
    id: randomUUID(),
    role,
    text,
    time: now,
    ...(from && { from }),
    ...(meta && typeof meta === "object" ? meta : {}),
  });
  chat.time = now;
}

/** Sends a durable scoped Inbox request for a task, review, or workflow step. */
export function sendExternalWork(ws, { principalId, botId, chatId, turnId, text, idempotencyKey, threadId, conversationId, attachments }) {
  const origin = { chatId, turnId, unattended: true };
  return ws.inbox.service.host.send(
    { principalId, botId, origin },
    {
      version: 1,
      type: "request",
      text,
      idempotencyKey,
      ...(threadId && { threadId }),
      ...(conversationId && { conversationId }),
      ...(attachments?.length && { attachments }),
    },
  );
}

/** Idempotently cancels an open external Inbox request (swallowing already-settled/revoked errors). */
export function cancelExternalWork(ws, dispatch) {
  if (!dispatch?.requestId || !dispatch?.principalId || !dispatch?.botId || !dispatch?.chatId || !ws?.inbox?.enabled) return false;
  try {
    ws.inbox.service.host.cancel(
      { principalId: dispatch.principalId, botId: dispatch.botId, chatId: dispatch.chatId },
      { version: 1, type: "cancel", requestId: dispatch.requestId, idempotencyKey: "cancel:" + dispatch.requestId },
    );
    return true;
  } catch (error) {
    if (isInboxRefusal(error)) return false;
    throw error;
  }
}

/**
 * Reads all pending resume events (in commit order, provenance-validated) and/or the latest
 * committed update for one persisted external dispatch. Never calls `markResumed` itself so the
 * caller can durably persist state transitions before acknowledging the wake.
 */
export function collectExternalUpdates(ws, dispatch) {
  if (!dispatch?.requestId || !ws?.inbox?.enabled) {
    return { pendingItems: [], events: [], revokedError: null };
  }
  const host = ws.inbox.service.host;
  const pendingItems = [];
  for (const item of host.pending()) {
    if (
      item.ref.requestId !== dispatch.requestId ||
      item.ref.principalId !== dispatch.principalId ||
      item.ref.botId !== dispatch.botId
    ) {
      continue;
    }
    try {
      host.validate(item.ref);
      pendingItems.push(item);
    } catch (error) {
      if (isInboxRefusal(error)) {
        return { pendingItems: [], events: [], revokedError: error };
      }
      throw error;
    }
  }
  if (pendingItems.length) {
    return {
      pendingItems,
      events: pendingItems.map((item) => item.event),
      revokedError: null,
    };
  }
  // Fallback when events were already marked resumed or when syncing non-resume progress updates.
  try {
    const latest = host.update(dispatch.principalId, dispatch.botId, dispatch.requestId, {
      chatId: dispatch.chatId,
      turnId: dispatch.turnId,
    });
    return {
      pendingItems: [],
      events: latest ? [latest] : [],
      revokedError: null,
    };
  } catch (error) {
    if (error instanceof InboxError && error.code === "FORBIDDEN") {
      return { pendingItems: [], events: [], revokedError: error };
    }
    if (error instanceof InboxError && error.code === "NOT_FOUND") {
      // Cancelled requests clear origin in store.mjs; inspect wait() to confirm cancellation.
      try {
        const wait = host.wait(dispatch.principalId, dispatch.botId, dispatch.requestId);
        if (wait.state === "cancelled") {
          return {
            pendingItems: [],
            events: [{ eventId: "cancel:" + dispatch.requestId, type: "cancel", state: "cancelled", at: Date.now(), sender: { kind: "bot", id: dispatch.botId } }],
            revokedError: null,
          };
        }
      } catch (waitErr) {
        if (waitErr instanceof InboxError && waitErr.code === "FORBIDDEN") {
          return { pendingItems: [], events: [], revokedError: waitErr };
        }
      }
      return {
        pendingItems: [],
        events: [{ eventId: "gone:" + dispatch.requestId, type: "cancel", state: "cancelled", at: Date.now(), sender: { kind: "bot", id: dispatch.botId } }],
        revokedError: null,
      };
    }
    throw error;
  }
}

/** Acknowledges durable resume wakes after the caller has persisted its state transition. */
export function ackExternalPending(ws, pendingItems) {
  if (!Array.isArray(pendingItems) || !pendingItems.length || !ws?.inbox?.enabled) return;
  const host = ws.inbox.service.host;
  for (const item of pendingItems) {
    try {
      host.markResumed(item.ref);
    } catch (error) {
      if (!isInboxRefusal(error)) throw error;
    }
  }
}

/**
 * Acknowledges any pending wakes belonging to requests already durably settled in workspace state
 * (recovers cleanly from a crash between `ws.save()` and `host.markResumed(ref)`).
 */
export function ackSettledExternalRequests(ws, settledRequestIds) {
  if (!settledRequestIds?.size || !ws?.inbox?.enabled) return;
  const host = ws.inbox.service.host;
  for (const item of host.pending()) {
    if (!settledRequestIds.has(item.ref.requestId)) continue;
    try {
      host.markResumed(item.ref);
    } catch (error) {
      if (!isInboxRefusal(error)) throw error;
    }
  }
}
