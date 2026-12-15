// An unopened chat has no transcript on Link. Project only an opaque identity, the kind of
// decision and where to open it. Actions still go through the original chat controls and ACLs.
import { createHash } from "node:crypto";
import { a2uiActionReceipt, getDataAtPointer, isCardDeckStepResolved, resolveDynamicString, resolveDynamicValue, resolveQuestionCardState } from "./link/a2ui.mjs";
import { a2uiPromptKind } from "./link/a2ui-prompt.mjs";

const keyOf = (...ids) => createHash("sha256").update(JSON.stringify(ids)).digest("base64url").slice(0, 22);
const inputs = new Set(["TextField", "CheckBox", "ChoicePicker", "DateTimeInput", "Slider"]);
const acknowledgement = value => /^(?:ok(?:ay)?|got it|understood|noted|thanks|thank you|ack|acknowledged?|dismiss|close|sounds good|👍)[.!\s]*$/i.test(value.trim());

function stepResolved(step, completed, model, ctx) {
  const status = resolveDynamicString(step.status, model, ctx).trim();
  // A bound status can reopen a step. A static "pending" yields to the saved completion.
  if (status && typeof step.status?.["@path"] === "string") return isCardDeckStepResolved(status);
  if (isCardDeckStepResolved(status)) return true;
  if (Array.isArray(completed)) return completed.includes(step.id);
  const saved = completed?.[step.id];
  return saved === true || isCardDeckStepResolved(saved);
}

function surfaceActions(surface, at, time, rows, superseded, historical) {
  // A workflow's resume card is another way to answer the same pendingApproval, even after
  // the run changes state. A deleted or replaced component can remain in the flat catalog.
  if (surface.deleted || surface.state === "dismissed" || surface.state === "dispatched" || surface.workflow?.onAction === "resume") return;
  const components = new Map(surface.components?.map(c => [c.id, c]));
  // Both renderers send <surface>:<source component>:<event>:<item index>. Match the
  // recorded receipt, even for static statuses. A tap elsewhere must not retire this item.
  const pending = (ctx, kind, id, choices) => {
    let actionable = false;
    let shared = false;
    let dispatch = false;
    for (const [source, action] of choices) {
      const name = action?.event?.name?.trim();
      if (!name || name === "noop") continue;
      if (a2uiActionReceipt(surface, source, action, ctx)) return;
      if (name === "dismiss") continue;
      if (name === "dispatch" && !surface.dispatch?.prompt && !action.event.context?.prompt) continue;
      if (name === "dispatch") dispatch = true;
      actionable = true;
      if (name !== "dispatch" && surface.allowMembers === true) shared = true;
    }
    if (!actionable) return;
    // Only retire conversational prompts from the queue, never approve, submit or close a card.
    const personal = kind !== "approval" && !dispatch && !surface.workflow && !shared;
    if (superseded && personal) return;
    const key = keyOf(kind, surface.surfaceId, surface.createdAt, ctx.scopePath ? [id, ctx.scopePath] : id);
    rows.push({ key, kind, time: surface.createdAt ?? time, at,
      ...(historical && personal && { optional: true, revision: surface.promptAt ?? surface.createdAt ?? time }),
      ...(shared && { members: surface.workflow?.onAction ? "workflow" : "chat" }) });
  };

  // A template reuses the same component IDs in every row. Keep references and form
  // controls together only within their rendered scope, never across sibling rows.
  const scopes = new Map();
  function visit(id, ctx, depth) {
    const c = components.get(id);
    if (!c || depth > 24) return;
    let scope = scopes.get(ctx.scopePath);
    if (!scope) {
      scope = { ctx, seen: new Set(), buttons: [], form: false };
      scopes.set(ctx.scopePath, scope);
    }
    if (scope.seen.has(id)) return;
    scope.seen.add(id);
    const child = childId => visit(childId, ctx, depth + 1);
    if (c.component === "CardDeck" && c.steps?.length) {
      const completed = getDataAtPointer(surface.dataModel, c.completedPath, ctx.scopePath);
      const open = c.steps.filter(step => !stepResolved(step, completed, surface.dataModel, ctx));
      for (const step of open) child(step.child);
      if (!open.length) pending(ctx, "form", id, [[`${id}:complete`, c.completeAction]]);
      return;
    }
    child(c.child);
    child(c.trigger);
    child(c.content);
    for (const tab of c.tabs ?? []) child(tab.child);
    if (Array.isArray(c.children)) c.children.forEach(child);
    else if (c.children?.componentId) {
      const { componentId, path } = c.children;
      const items = getDataAtPointer(surface.dataModel, path, ctx.scopePath);
      if (Array.isArray(items)) {
        const base = path.startsWith("/") ? path.replace(/\/$/, "") : `${ctx.scopePath}/${path}`;
        // Match the renderChildren limit on both clients. Hidden rows have no control to tap.
        for (let i = 0; i < Math.min(items.length, 50); i++) {
          visit(componentId, { scopePath: `${base}/${i}`, itemIndex: i }, depth + 1);
        }
      }
    }
    const status = c.component === "QuestionCard" ? resolveQuestionCardState(surface, c, surface.dataModel, ctx).status : resolveDynamicValue(c.status, surface.dataModel, ctx);
    if (status && status !== "pending" && status !== "open") return;
    if (inputs.has(c.component)) scope.form = true;
    if (c.component === "Button") scope.buttons.push([id, c.action]);
    if (c.component === "ApprovalCard") pending(ctx, "approval", id, [[`${id}:approve`, c.approveAction], [`${id}:reject`, c.rejectAction]]);
    const label = value => resolveDynamicString(value, surface.dataModel, ctx);
    const questions = c.component === "QuestionCard" && resolveDynamicValue(c.questions, surface.dataModel, ctx);
    if (Array.isArray(questions) && questions.length) {
      if (!surface.workflow && !surface.dispatch && !c.confirm && questions.every(q => Array.isArray(q?.options) &&
          q.options.length && q.options.every(option => acknowledgement(label(option?.label))))) return;
      pending(ctx, "question", id, [[id, c.submitAction ?? { event: { name: "question_card.submit" } }], [id, c.dismissAction]]);
    }
    if (c.component === "ActionRow" && Array.isArray(c.actions)) {
      if (!surface.workflow && !surface.dispatch && c.actions.every(a => !a.confirm && a.action?.event?.name !== "dispatch" &&
          acknowledgement(label(a.label ?? a.labelTemplate) || label(a.action?.event?.name)))) return;
      pending(ctx, "action", id, c.actions.map((a, i) => [`${id}:${a.id ?? i}`, a.action]));
    }
  }
  visit("root", { scopePath: "" }, 0);
  for (const { ctx, form, buttons } of scopes.values()) {
    if (form) pending(ctx, "form", "root", buttons);
    else if (surface.hostPayment) {
      const pay = buttons.filter(([, action]) => ["payment_wallet", "payment_review"].includes(action?.event?.name?.trim()));
      if (pay.length) pending(ctx, "approval", "root", pay);
    }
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
