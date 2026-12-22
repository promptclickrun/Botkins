// An unopened chat has no transcript on Link. Project only an opaque identity, the kind of
// decision and where to open it. Actions still go through the original chat controls and ACLs.
import { createHash } from "node:crypto";
import { pendingA2uiDecisions } from "./link/a2ui.mjs";
import { a2uiPromptKind } from "./link/a2ui-prompt.mjs";

const keyOf = (...ids) => createHash("sha256").update(JSON.stringify(ids)).digest("base64url").slice(0, 22);

function surfaceActions(surface, at, time, rows, superseded, historical) {
  // Workflow resumes already have a pendingApproval. Only the host can issue a checkout.
  if (surface.workflow?.onAction === "resume" || (surface.surfaceId.startsWith("payment_approval_") && !surface.hostPayment)) return;
  for (const { kind, id, scopePath, shared, dispatch } of pendingA2uiDecisions(surface)) {
    // Only retire conversational prompts from the queue, never approve, submit or close a card.
    const personal = kind !== "approval" && !dispatch && !surface.workflow?.onAction && !shared;
    if (superseded && personal) continue;
    const key = keyOf(kind, surface.surfaceId, surface.createdAt, scopePath ? [id, scopePath] : id);
    rows.push({ key, kind, time: surface.createdAt ?? time, at,
      ...(historical && personal && { optional: true }),
      // A new bot prompt can reuse a pending approval. Local answers and draft edits
      // change updatedAt, not promptAt, and must not revive dismissed siblings.
      ...((historical && personal || surface.promptAt != null) && { revision: surface.promptAt ?? surface.createdAt ?? time }),
      ...(shared && { members: surface.workflow?.onAction ? "workflow" : "chat" }) });
  }
}

// Only index message positions. Reread the actual cards every time: resolution and data-model
// patches replace objects in place without changing message count, layout or chat timestamps.
const positions = new WeakMap();

// Attachment can move a card between existing messages without changing the array or its tail.
export function invalidateCardPositions(messages) {
  positions.delete(messages);
}

function cardPositions({ messages, layout }) {
  const held = positions.get(messages);
  if (held && held.length === messages.length && held.layout === layout && held.last === messages.at(-1)) return held;
  const indices = [];
  const prompts = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.actionCard || message.a2uiSurfaces?.length) indices.push(i);
    // Card receipts also use the user role. A tap on one option must not retire its siblings.
    if (message.role === "user" && !message.from && !message.automatic && !message.taskUpdate &&
        !message.receipt && !message.answer && !message.steeredRunId &&
        (!message.author?.memberId || message.author.memberId === "owner")) prompts.push(i);
  }
  const index = { length: messages.length, last: messages.at(-1), layout, indices, prompts };
  positions.set(messages, index);
  return index;
}

export function withInboxActions(chats, runs) {
  const byChat = new Map();
  const automatic = new Set();
  const live = new Set();
  const refreshed = new Map();
  for (const run of runs) {
    if (run?.id && (run.scheduleId != null || run.panelId || run.taskId || run.workflowRunId || run.reaction || run.proactive || run.internal)) automatic.add(run.id);
    if (run?.id && run.status === "Working") {
      live.add(run.id);
      if (run.a2uiUpdatedIds?.length) {
        const ids = refreshed.get(run.chatId) ?? new Set();
        for (const id of run.a2uiUpdatedIds) ids.add(id);
        refreshed.set(run.chatId, ids);
      }
    }
    if (!run?.connects?.length && !run?.a2uiSurfaces?.length) continue;
    const list = byChat.get(run.chatId) ?? [];
    list.push(run);
    byChat.set(run.chatId, list);
  }
  return chats.map(chat => {
    if (!chat.messages || chat.panelId || chat.helper || chat.hostDispatch) return chat;
    const rows = [];
    const seen = new Set();
    const { indices, prompts } = cardPositions(chat);
    if (!indices.length && !byChat.has(chat.id)) return chat;
    const lastPrompt = prompts.find(at => {
      const message = chat.messages[at];
      return !automatic.has(message.runId) && !a2uiPromptKind(message.text);
    });
    const collect = (source, at) => {
      const laterTurn = lastPrompt !== undefined && at !== undefined && at < lastPrompt;
      const historical = source.status !== "Working" && !live.has(source.runId);
      for (const surface of source.a2uiSurfaces ?? []) {
        if (!surface?.surfaceId || seen.has(surface.surfaceId)) continue;
        seen.add(surface.surfaceId);
        // A bot can update an earlier card in place in response to the new prompt.
        const finished = historical && !refreshed.get(chat.id)?.has(surface.surfaceId);
        const superseded = finished && (chat.archived || laterTurn && !((surface.promptAt ?? surface.updatedAt) > chat.messages[lastPrompt].time));
        surfaceActions(surface, at, source.time ?? 0, rows, superseded, finished);
      }
    };
    // Match findChatSurface: newest message first, then live run, including tombstones.
    for (const at of indices) {
      const message = chat.messages[at];
      const card = message.actionCard;
      if (card?.id && card.state === "open" && card.needsYou === true && card.dispatch?.prompt?.trim()) {
        rows.push({ key: keyOf("dispatch", card.id), kind: "action", at, time: message.time ?? 0 });
      }
      collect(message, at);
    }
    const connections = new Map();
    for (const run of byChat.get(chat.id) ?? []) {
      if (run.forkId && run.forkId !== chat.activeFork) continue;
      const at = chat.messages.findLastIndex(m => m.runId === run.id);
      if (at < 0 && run.status !== "Working") continue;
      collect(run, at < 0 ? undefined : at);
      for (const card of run.connects ?? []) {
        // A card its bot took back says nothing about an earlier one for the same app.
        if (card.status === "withdrawn") continue;
        const prior = connections.get(card.toolkit);
        if (!prior || prior.card.updatedAt < card.updatedAt) connections.set(card.toolkit, { card, at });
      }
    }
    for (const { card, at } of connections.values()) {
      if (card.status !== "expired" || card.resumed || !card.id) continue;
      rows.push({ key: keyOf("connection", card.id), kind: "connection", time: card.updatedAt, at: at < 0 ? undefined : at });
    }
    return rows.length ? { ...chat, inboxActions: rows } : chat;
  });
}
