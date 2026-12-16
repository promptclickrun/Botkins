import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";
import { supportsGoal } from "./chat-goals.mjs";
import { A2UI_BOTKINS_CATALOG_ID, PLAN_DOCUMENT_BYTES, applyA2uiMessages } from "./link/a2ui.mjs";

export const planAdmission = Symbol("plan decision");
const PLAN_COMMAND = /^\/plan(?:\s+|$)/i;
export const isPlanSurface = id => /^plan_[a-f0-9-]{36}$/.test(id);
export const drafting = run => !!run?.planTurn && run.planTurn.kind !== "implement";

const hash = text => createHash("sha256").update(text).digest("hex");
const directory = (ws, chat) => join(ws.dir, "chat-plans", hash(chat.id));
const file = (ws, chat, ref) => join(directory(ws, chat), `${ref.surfaceId}.${ref.revision}.md`);

export function removeChatPlans(ws, chat) {
  rmSync(directory(ws, chat), { recursive: true, force: true });
}

function documentText(ws, chat, ref) {
  if (!isPlanSurface(ref.surfaceId) || !Number.isSafeInteger(ref.revision)) throw new Error("This plan is unavailable.");
  const markdown = readFileSync(file(ws, chat, ref), "utf8");
  if (hash(markdown) !== ref.digest) throw new Error("The saved plan changed on disk. Create a new plan before continuing.");
  return markdown;
}

// Only actual document headings are navigation targets. Examples can contain Markdown themselves.
function outline(markdown) {
  if (typeof markdown !== "string" || !markdown.trim() || Buffer.byteLength(markdown) > PLAN_DOCUMENT_BYTES)
    throw new Error("The plan must contain text and fit in 128 KB.");
  // Phone-only installs also load the card dispatcher, but only the host parses documents.
  const { marked } = createRequire(import.meta.url)("marked");
  let title;
  const sections = [];
  marked.walkTokens(marked.lexer(markdown), token => {
    if (token.type !== "heading") return;
    const heading = token.text.replace(/\s+/g, " ").trim().slice(0, 160);
    if (token.depth === 1) title ??= heading;
    if (token.depth === 2 && sections.length < 100) sections.push(heading || `Section ${sections.length + 1}`);
  });
  return { title: title || "Plan", sections, digest: hash(markdown) };
}

function makeSurface(botId, surfaceId, plan, previous) {
  const draft = plan.status === "draft";
  const caption = ({ draft: "Draft", revising: "Revising", active: "Accepted", paused: "Paused", done: "Completed", superseded: "Earlier draft" })[plan.status];
  const actions = draft ? ["read", "accept", "change"] : ["read"];
  const components = [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["title", "caption", ...(draft && plan.sections.length ? ["outline"] : []), "actions"] },
    { id: "title", component: "Text", variant: "h3", text: plan.title },
    { id: "caption", component: "Text", variant: "caption", text: `${caption} ${plan.revision}` },
    ...(draft && plan.sections.length ? [{ id: "outline", component: "Text", text: plan.sections.map((heading, i) => `${i + 1}. ${heading}`).join("\n").slice(0, 8000) }] : []),
    { id: "actions", component: "Row", children: actions },
    ...actions.flatMap(id => [
      { id, component: "Button", child: id + "Label", variant: id === "read" ? "primary" : "default",
        action: { event: { name: "plan_" + id, context: { revision: plan.revision } } } },
      { id: id + "Label", component: "Text", text: ({ read: "Read Plan", accept: "Accept", change: "Change" })[id] },
    ]),
  ];
  const created = applyA2uiMessages([], [{ version: "1.0", createSurface: {
    surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components, dataModel: {},
  } }], { botId, now: Date.now() });
  const surface = created.surfaces.get(surfaceId);
  if (previous) {
    surface.createdAt = previous.createdAt;
    surface.updatedAt = Math.max(previous.updatedAt + 1, surface.updatedAt);
  }
  return { ...surface, ownerOnly: true, hostPlan: plan };
}

function writeDraft(ws, chat, botId, surfaceId, revision, markdown, previous) {
  const surface = makeSurface(botId, surfaceId, { ...outline(markdown), revision, status: "draft" }, previous);
  mkdirSync(directory(ws, chat), { recursive: true, mode: 0o700 });
  writeAtomic(file(ws, chat, { surfaceId, revision }), markdown);
  if (chat.acceptedPlan) chat.acceptedPlan.lastDraftRevision = Math.max(chat.acceptedPlan.lastDraftRevision ?? 0, revision);
  return surface;
}

function locate(chat, surfaceId) {
  if (!isPlanSurface(surfaceId)) return;
  const message = chat.messages.findLast(m => m.a2uiSurfaces?.some(s => s.surfaceId === surfaceId && s.hostPlan));
  if (!message) return;
  const surface = message.a2uiSurfaces.find(s => s.surfaceId === surfaceId);
  return { surface, replace(next) { message.a2uiSurfaces = message.a2uiSurfaces.map(s => s === surface ? next : s); } };
}

function setStatus(chat, surfaceId, status, revision) {
  const target = locate(chat, surfaceId);
  if (!target) return;
  const { ownerBotId, hostPlan } = target.surface;
  if ((revision && revision !== hostPlan.revision) || hostPlan.status === status) return;
  target.replace(makeSurface(ownerBotId, surfaceId, { ...hostPlan, status }, target.surface));
}

export function canPlan(ws, chat) {
  return supportsGoal(chat) && isOwnerOnlyChat(ws, chat);
}

function assertOwner(ws, chat) {
  if (!canPlan(ws, chat))
    throw new Error("Use /plan in a private chat with one bot or in a private project chat.");
}

export function leavePlan(chat) {
  if (chat.planning) setStatus(chat, chat.planning, "superseded");
  delete chat.planning;
}

export function planCommand(ws, chat, text, options) {
  if (options[planAdmission]) return options[planAdmission];
  const command = PLAN_COMMAND.test(text);
  if (!command && !chat.planning) return;
  if (options.author?.memberId || options.from || options.agentOrigin || options.reaction || options.scheduleId || options.taskId || options.panelId || options.workflowRunId || options.proactiveCheck || options.recipeEvent) {
    if (command) throw new Error("Only the owner can use /plan in an interactive chat.");
    return;
  }
  const request = command && text.replace(PLAN_COMMAND, "").trim();
  const off = command && /^off$/i.test(request);
  if (!off) {
    assertOwner(ws, chat);
    if (chat.chatGoal?.status === "active") throw new Error("Pause the goal before starting a plan.");
  }
  if (command && (!request || off)) {
    if (options.attachments?.length || options.mentions?.length || options.quote) throw new Error("Include your plan request with the attachment or quote.");
    if (off) {
      leavePlan(chat);
      if (chat.mode === "plan") chat.mode = "default";
    } else chat.planning ||= true;
    chat.time = Date.now();
    chat.messages.push({ role: "command", plain: true, time: chat.time, ...(options.clientMessageId && { clientMessageId: options.clientMessageId }),
      text: off ? "Plan mode is off." : "Plan mode is on. What would you like to plan?" });
    ws.save();
    return { kind: "command" };
  }
  const previous = locate(chat, chat.planning)?.surface;
  if (typeof chat.planning === "string" && !previous) throw new Error("This plan is unavailable. Send /plan off to start over.");
  return previous ? { kind: "revise", source: reference(previous) } : { kind: "draft" };
}

function reference({ surfaceId, hostPlan }) {
  return { surfaceId, revision: hostPlan.revision, digest: hostPlan.digest };
}

// Called after admission, before the run and its user message are first saved together.
export function startPlanTurn(chat, run) {
  const { kind, source } = run.planTurn;
  if (kind === "implement") {
    chat.acceptedPlan = { ...source, status: "active" };
    delete chat.planning;
    if (chat.mode === "plan") chat.mode = "default";
    setStatus(chat, source.surfaceId, "active", source.revision);
  } else {
    // Keep planning armed if the first draft fails, including for queued follow-ups.
    chat.planning = source?.surfaceId ?? true;
    if (source) setStatus(chat, source.surfaceId, "revising", source.revision);
  }
}

export function planPrompt(ws, chat, run, prompt) {
  assertOwner(ws, chat);
  const { kind, source } = run.planTurn;
  if (kind === "draft") return prompt.replace(PLAN_COMMAND, "");
  const text = documentText(ws, chat, source);
  const instruction = kind === "implement"
    ? "Implement only this accepted revision, including the person's edits. It replaces all earlier drafts. Normal tool approvals still apply."
    : "Revise the following saved draft using the person's feedback. Remain in plan mode. Do not implement it.";
  return `${prompt.replace(PLAN_COMMAND, "")}\n\n${instruction}\n\n${text}`;
}

export function finishPlanDraft(ws, chat, run, bot, text) {
  assertOwner(ws, chat);
  const raw = String(text ?? "").trim().replace(/^```(?:md|markdown)\s*\n([\s\S]*)\n```$/i, "$1");
  if (!raw || raw === "[SILENT]") throw new Error("No plan was returned. Try the request again.");
  const start = raw.search(/^#[ \t]+\S/m);
  const preface = start > 0 ? raw.slice(0, start).trim() : "";
  const sentences = Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(preface), s => s.segment.trim());
  const concise = sentences.length === 2 && preface.length <= 600;
  const markdown = concise ? raw.slice(start) : raw;
  if (start < 0 && !/^##[ \t]+\S/m.test(raw)) throw new Error("The reply did not include a Markdown plan. Try again with more detail.");
  const source = run.planTurn.source;
  const surface = writeDraft(ws, chat, bot.id, "plan_" + randomUUID(), (source?.revision ?? 0) + 1, markdown);
  if (source) setStatus(chat, source.surfaceId, "superseded", source.revision);
  chat.planning = surface.surfaceId;
  (run.a2uiSurfaces ??= []).push(surface);
  return concise ? sentences.join(" ")
    : `I drafted a plan for ${surface.hostPlan.title}. Read it or suggest changes before I start.`;
}

export function settlePlanTurn(chat, run) {
  if (!chat || !run.planTurn) return;
  const { kind, source } = run.planTurn;
  if (kind === "revise" && chat.planning === source.surfaceId) setStatus(chat, source.surfaceId, "draft", source.revision);
  if (kind !== "implement" || chat.acceptedPlan?.surfaceId !== source.surfaceId || chat.acceptedPlan.revision !== source.revision) return;
  const status = run.status === "Completed" && !run.stoppedOpen && !run.failures?.length ? "done" : "paused";
  chat.acceptedPlan = { ...chat.acceptedPlan, status };
  setStatus(chat, source.surfaceId, status, source.revision);
}

export function assertPlanRetry(ws, chat, run) {
  assertOwner(ws, chat);
  const { kind, source } = run.planTurn;
  const accepted = chat.acceptedPlan;
  const matches = (kind === "draft" && chat.planning === true) ||
    (kind === "revise" && chat.planning === source.surfaceId && locate(chat, chat.planning)?.surface.hostPlan.revision === source.revision) ||
    (kind === "implement" && !chat.planning && accepted?.status === "paused" && accepted.surfaceId === source.surfaceId && accepted.revision === source.revision);
  if (!matches || run.status === "Completed" || ws.active.has(chat.id) || ws.isCompacting(chat.id) || chat.chatGoal?.status === "active")
    throw new Error("Review the latest plan before starting more work.");
}

export function handlePlanAction(ws, chat, target, action, actor) {
  const { surfaceId, sourceComponentId: id, name, actionId, context } = action;
  const { surface } = target;
  if (actor !== "owner" || !surface.hostPlan || !isPlanSurface(surfaceId) || name !== `plan_${id}` || !["read", "save", "accept", "change"].includes(id))
    throw new Error("Choose a plan from your own chat.");
  assertOwner(ws, chat);
  const accepted = chat.acceptedPlan?.surfaceId === surfaceId && chat.acceptedPlan.revision === context.revision;
  const current = reference(surface);
  const stale = () => new Error("This plan changed. Open the latest draft and review it first.");
  if (context.revision !== current.revision && !(accepted && (id === "read" || id === "save"))) throw stale();
  const result = { ok: true, route: "plan", actionId, idempotent: false, surface };
  const markdown = documentText(ws, chat, accepted ? chat.acceptedPlan : current);
  const draft = surface.hostPlan.status === "draft" && chat.planning === surfaceId;
  const busy = ws.active.has(chat.id) || ws.isCompacting(chat.id) || chat.chatGoal?.status === "active" || chat.acceptedPlan?.status === "active";
  const editable = !busy && (draft || (accepted && !chat.planning));
  if (id === "read") {
    if (accepted && context.revision !== current.revision) {
      result.surface = makeSurface(surface.ownerBotId, surfaceId, { ...outline(markdown), revision: context.revision, status: chat.acceptedPlan.status });
    }
    return { ...result, planDocument: { markdown, revision: context.revision, accepted, editable } };
  }
  if (accepted && id === "accept") return { ...result, idempotent: true };
  if (id === "save") {
    if (busy) throw new Error("Wait for the current reply to finish before saving this draft.");
    if (!editable) throw stale();
    const next = action.dataModel?.markdown;
    if (markdown === next) return { ...result, idempotent: true, planDocument: { markdown, revision: context.revision, accepted, editable } };
    // The receipt may be outside the loaded transcript. Put its new draft in the latest page.
    const revision = (accepted ? Math.max(current.revision, chat.acceptedPlan.lastDraftRevision ?? 0) : current.revision) + 1;
    const saved = writeDraft(ws, chat, surface.ownerBotId, accepted ? "plan_" + randomUUID() : surfaceId, revision, next, accepted ? undefined : surface);
    if (accepted) {
      chat.time = Date.now();
      chat.messages.push({ role: "assistant", time: chat.time, botId: surface.ownerBotId, text: "Plan draft saved.", textFromCards: true, a2uiSurfaces: [saved] });
    } else target.replace(saved);
    chat.planning = saved.surfaceId;
    ws.save();
    return { ...result, surface: saved, planDocument: { markdown: next, revision, accepted: false, editable: true } };
  }
  if (!draft) throw stale();
  if (ws.active.has(chat.id) || ws.isCompacting(chat.id)) throw new Error("Wait for the current reply to finish before deciding.");
  if (chat.chatGoal?.status === "active") throw new Error("Pause the goal before continuing the plan.");
  const feedback = typeof context.feedback === "string" ? context.feedback.trim() : "";
  if (id === "change" && !feedback) throw new Error("Describe the change you want.");
  if (chat.projectChat ? !chat.botIds?.includes(surface.ownerBotId) : chat.botId !== surface.ownerBotId) throw new Error("This plan's bot is no longer in the chat.");
  const turn = ws.send(chat.id, id === "accept" ? "Implement the accepted plan." : `Change the plan: ${feedback}`, {
    [planAdmission]: { kind: id === "accept" ? "implement" : "revise", source: current },
    ...(chat.projectChat && { agent: { botId: surface.ownerBotId } }), keepTitle: true,
  });
  return { ...result, surface: locate(chat, surfaceId).surface, turn };
}
