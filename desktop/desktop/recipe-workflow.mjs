// A recipe tap can only ask. The second call takes an opaque ticket, never a target or inputs.
import { randomBytes } from "node:crypto";
import { getRecipe } from "./a2ui-recipes.mjs";
import { isLocalRecipeId } from "./link/a2ui-recipe.mjs";
import { A2UI_LIMITS } from "./link/a2ui.mjs";
import { manualRecipeWorkflow, recipeButtons } from "./link/recipe-drafts.mjs";
import { canUseRecipeLibrary, privateRecipeChat, requireRecipeEvent } from "./recipe-agent.mjs";
import { readRecipeSettings } from "./recipe-preferences.mjs";

const pending = new WeakMap();

// Pin a non-authorizing marker so a revoked button never falls through to a bot turn.
// Neither workflow metadata nor a confirmation ticket goes into the chat or the model result.
export function recipeRequestMarker(ws, record, chat, run) {
  if (!isLocalRecipeId(record.id)) return undefined;
  const { binding } = readRecipeSettings(ws, record.id);
  if (!binding || binding.sha256 !== record.sha256) return undefined;
  const { source, event, grant } = binding;
  return { source, event, grant, ...(!privateRecipeChat(ws, chat, run) && { blocked: true }) };
}

function target(ws, chat, surface, actor) {
  const marker = surface.recipeRequest;
  const bot = ws.state.bots?.find(b => b.id === surface.ownerBotId);
  if (actor !== "owner" || !bot || ws.closing || !marker?.grant || marker.blocked || surface.deleted ||
      !privateRecipeChat(ws, chat, {}) || !canUseRecipeLibrary(ws, bot, chat, {}) ||
      (ws.policyFor && !["always", "deferred"].includes(ws.policyFor(bot, chat, undefined, {}, "workflow_run")))) {
    throw new Error("Only the owner can request this workflow in a permitted private chat.");
  }
  const { recipeId, sha256 } = surface.recipe;
  const record = getRecipe(ws, recipeId, { botId: bot.id });
  const { binding } = readRecipeSettings(ws, recipeId);
  if (!isLocalRecipeId(recipeId) || record?.source !== "local" || record.readOnly || record.sha256 !== sha256 ||
      !surface.components.some(c => c.component === "Button" && c.id === marker.source && c.action?.event?.name === marker.event) ||
      binding?.sha256 !== sha256 || binding.grant !== marker.grant || binding.event !== marker.event || binding.source !== marker.source ||
      !recipeButtons(record.envelope, surface.dataModel, surface.recipe.stateId).some(b => b.source === marker.source && b.event === marker.event)) {
    throw new Error("This workflow link changed or was removed. Review the recipe again.");
  }
  const workflow = manualRecipeWorkflow(ws.workflows?.get(binding.workflowId));
  if (!workflow || workflow.id !== binding.workflowId || workflow.revision !== binding.revision) {
    throw new Error("The workflow changed or is paused. Review the recipe again.");
  }
  return workflow;
}

export function requestRecipeWorkflow(ws, chat, surface, action, actor) {
  const marker = surface.recipeRequest;
  if (!marker || marker.source !== action.sourceComponentId || marker.event !== action.name) {
    throw new Error("Use the original workflow button.");
  }
  const { name, id, revision } = target(ws, chat, surface, actor);
  const result = { ok: true, actionId: action.actionId, surface };
  if (marker.completed) return { ...result, idempotent: true, route: "builtin" };
  const tickets = pending.get(ws) ?? new Map();
  pending.set(ws, tickets);
  const now = Date.now();
  for (const [key, ticket] of tickets) {
    if (ticket.expires <= now || ticket.surface === surface) tickets.delete(key);
  }
  if (tickets.size >= 64) tickets.delete(tickets.keys().next().value);
  const token = randomBytes(24).toString("base64url");
  tickets.set(token, { chatId: chat.id, surface, actionId: action.actionId, id, revision, expires: now + 120_000 });
  return { ...result, idempotent: false, route: "recipeWorkflow", request: { token, name, id } };
}

export function confirmRecipeWorkflow(ws, findSurface, chatId, token, approved, actor) {
  if (actor !== "owner") throw new Error("Only the owner can confirm workflow requests.");
  const tickets = pending.get(ws);
  const ticket = tickets?.get(token);
  tickets?.delete(token);
  if (!ticket || ticket.chatId !== chatId || ticket.expires <= Date.now() || typeof approved !== "boolean") {
    throw new Error("This request expired. Tap the workflow button again.");
  }
  if (!approved) return { started: false };
  const chat = ws.chat(chatId);
  const found = findSurface(chat, ws.state.runs, ticket.surface.surfaceId);
  if (found?.surface !== ticket.surface || ticket.surface.recipeRequest?.completed) throw new Error("The card changed. Tap the workflow button again.");
  const { surface } = found;
  const { source, event } = surface.recipeRequest;
  requireRecipeEvent(ws, chat, surface, { sourceComponentId: source, name: event });
  const workflow = target(ws, chat, surface, actor);
  if (workflow.id !== ticket.id || workflow.revision !== ticket.revision) throw new Error("The workflow changed. Review the recipe again.");
  // Synchronous recheck and start. Do not copy any context, model, message or event fields.
  ws.workflows.runManual(workflow.id, { triggerNodeId: workflow.triggerNodeId, inputs: {} });
  const acted = { ...surface.acted, [ticket.actionId]: { route: "builtin", actedBy: actor, actedAt: Date.now() } };
  found.replace({ ...surface, updatedAt: Date.now(), recipeRequest: { ...surface.recipeRequest, completed: true },
    acted: Object.fromEntries(Object.entries(acted).slice(-A2UI_LIMITS.maxActedRecords)) });
  ws.save();
  return { started: true };
}
