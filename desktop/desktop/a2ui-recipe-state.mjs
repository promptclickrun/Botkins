import { getRecipe } from "./a2ui-recipes.mjs";
import { recipeStudioTransition, resolveRecipeStudio } from "./link/a2ui-recipe.mjs";
import { A2UI_LIMITS, validateSurfaceTree } from "./link/a2ui.mjs";

// Only the host sets recipeStateId. null is the base view, absence means a
// regular surface. Never read the state, target or permissions from live data.
export function refreshRecipeView(ws, surface, action) {
  if (!Object.hasOwn(surface, "recipeStateId") || surface.deleted) return surface;
  const pin = surface.recipe;
  const record = getRecipe(ws, pin.recipeId, { version: pin.version, botId: surface.ownerBotId });
  if (!record?.envelope.studio || record.id !== pin.recipeId || record.version !== pin.version || record.sha256 !== pin.sha256) {
    throw new Error("Pinned Studio recipe is unavailable or changed. Render a new card.");
  }

  let stateId = surface.recipeStateId;
  if (action) {
    const source = surface.components.find((c) => c.id === action.sourceComponentId);
    if (!source || !declaresEvent(source, action.name)) {
      throw new Error("Studio action must come from a visible component that declares the event.");
    }
    stateId = recipeStudioTransition(record.envelope, source.id, action.name) ?? stateId;
  }
  // Replace the complete list. An updateComponents merge would leave hidden
  // controls actionable, and a patch on the last view would leak prior states.
  const components = resolveRecipeStudio(record.envelope, surface.dataModel, stateId);
  const next = { ...surface, components, recipeStateId: stateId };
  const tree = validateSurfaceTree(next);
  if (!tree.valid) throw new Error(tree.errors.join("; "));
  if (Buffer.byteLength(JSON.stringify(next)) > A2UI_LIMITS.maxPayloadBytes) {
    throw new Error("Studio surface exceeds the maximum stored size.");
  }
  return next;
}

// Match the static slots in a2ui-recipe.mjs:eachRecipeAction. Never search
// arbitrary nested objects (event contexts can contain user-supplied data).
function declaresEvent(source, name) {
  if (source.component === "QuestionCard" && !source.submitAction && name === "question_card.submit") return true;
  const matches = (action) => action?.event?.name === name;
  const rows = (list, check) => Array.isArray(list) && list.some(check);
  const hasAction = (item) => matches(item?.action);
  if ([source.action, source.approveAction, source.rejectAction, source.completeAction,
    source.submitAction, source.dismissAction].some(matches) || rows(source.actions, hasAction)) return true;
  if (source.component === "Checklist") return rows(source.items, (item) => hasAction(item) || matches(item.pillAction));
  if (source.component === "TriageList") return rows(source.items, (item) =>
    matches(item.replyAction) || matches(item.reply?.sendAction) || rows(item.actions, hasAction));
  return source.component === "ControlGrid" && (rows(source.tiles, hasAction) || rows(source.scenes, hasAction));
}
