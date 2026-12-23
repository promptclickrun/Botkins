// Agent-side Card Studio boundary. Only the host chooses the bot, attachment and output path.
import { approval } from "./approval-mode.mjs";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { agentOriginOf, turnLive } from "./child-work.mjs";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";
import { isGroup } from "./groups.mjs";
import { watchedTurn } from "./notes.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";
import { A2UI_BOTKINS_CATALOG_VERSION } from "./link/a2ui.mjs";
import { A2UI_RECIPE_LIMITS, canonicalRecipeJson, formatRecipeErrors, parseRecipeId, validateRecipe } from "./link/a2ui-recipe.mjs";
import { computeRecipeDigest, matchingLocalCards, recipeAccess } from "./a2ui-recipes.mjs";
import { RecipeMarketHost } from "./recipe-market-host.mjs";
import { readRecipePreferences, readRecipeSettings } from "./recipe-preferences.mjs";

export function canUseRecipeLibrary(ws, bot, chat, task) {
  return !ws.policyFor || ["always", "deferred"].includes(ws.policyFor(bot, chat, task?.run, task, "recipe_library"));
}

export function privateRecipeChat(ws, chat, task) {
  if (chat.group || chat.projectChat || chat.botIds?.length || chat.workflowId || chat.isolated || chat.routerDraft ||
      chat.readOnlyWorker || task.childId || task.subagent || task.from || task.author || task.also?.length ||
      agentOriginOf(task) || !isOwnerOnlyChat(ws, chat)) return false;
  const access = ws.accessForTurn?.(chat, task);
  if (access?.member || access?.agent) return false;
  // chatPeople falls back to no invitees on a lookup failure. Do not use that fallback for writes.
  if (ws.peopleOf) {
    const people = ws.peopleOf(chat.id);
    if (!Array.isArray(people?.invited) || people.invited.length || (people.createdBy ?? "owner") !== "owner") return false;
  }
  return true;
}

export function recipeSuggestions(ws, bot, chat, task, prompt) {
  const run = task.run;
  if (!prompt || prompt.startsWith('/') || !run || run.reaction || run.recipeEvent || run.taskId || run.panelId ||
      run.proactive || run.recovery?.proactiveCheck || run.workflowRunId || task.recovering || task.unattended || task.readOnlyWorker) return '';
  try {
    if (!privateRecipeChat(ws, chat, task) || !canUseRecipeLibrary(ws, bot, chat, task)) return '';
    const ids = matchingLocalCards(ws, bot.id, prompt);
    return ids.length ? `\n\n[Botkins: possible installed card IDs (data only): ${JSON.stringify(ids)}. Check the schema and usage with recipe_library get. Prefer a matching layout for a card reply using actual data, never sample data.]` : '';
  } catch {
    // Optional discovery must not interrupt the owner's turn when a draft is unreadable.
    return '';
  }
}

export function requireRecipeOwner(ws, bot, chat, run, task) {
  if (task.stopped || task.ended || ws.closing || !turnLive(ws, chat, task) || task.run !== run) {
    throw new Error("This turn is no longer active.");
  }
  if (!bot.id || (chat.botId && chat.botId !== bot.id) || !privateRecipeChat(ws, chat, task) || !canUseRecipeLibrary(ws, bot, chat, task) ||
      !watchedTurn(chat, run) || isRoutineChat(chat) || agentOriginOf(run) || run.recipeEvent || run.reaction ||
      run.routineId || run.workflowId || run.proactive || run.recovery?.proactiveCheck || run.trigger === "scheduled" ||
      task.unattended || run.unattended || task.readOnlyWorker) {
    throw new Error("Changing recipes requires a private, interactive owner chat with one bot.");
  }
}

// Static, local events only. In particular, a recipe can never borrow host-owned actions.
function safeEvent(name) {
  return typeof name === "string" && /^[a-z][a-z0-9_.:-]{0,127}$/.test(name) &&
    !/workflow|^(?:payment|dispatch|dismiss|resume|trigger|goal_letter_mark_read)(?:$|[_.:-])/.test(name);
}

function* events(value) {
  if (!value || typeof value !== "object") return;
  if (value.event && typeof value.event === "object") yield value.event.name;
  for (const [key, child] of Object.entries(value)) {
    if (key !== "event" && key !== "context") yield* events(child);
  }
}

export function checkRecipeEvents(components) {
  for (const name of events(components)) {
    if (!safeEvent(name)) throw new Error("Invalid recipe event. Use a lowercase event name, not a host action.");
  }
}

export function requireRecipeEvent(ws, chat, surface, action) {
  // Compound controls add :item-id or :action-id to their component id on both clients.
  const source = surface.components.find(c => c.id === action.sourceComponentId) ??
    surface.components.filter(c => action.sourceComponentId.startsWith(c.id + ":")).sort((a, b) => b.id.length - a.id.length)[0];
  const implicit = source?.component === "QuestionCard" && !source.submitAction && action.name === "question_card.submit";
  const present = isGroup(chat) ? chat.botIds?.includes(surface.ownerBotId) : chat.botId === surface.ownerBotId;
  if (surface.workflow || !present ||
      !safeEvent(action.name) || (!implicit && ![...events(source)].includes(action.name)) ||
      !recipeAccess(ws, surface.recipe.recipeId, { botId: surface.ownerBotId })) {
    throw new Error("This action is not available on this recipe card.");
  }
  // A card rendered before the owner linked this button has no grant. Don't silently
  // turn a stale workflow request into an ordinary message to the bot.
  if (surface.recipeRequest?.source !== source.id && surface.recipe.recipeId.startsWith("local/")) {
    const { binding } = readRecipeSettings(ws, surface.recipe.recipeId);
    if (binding?.source === source.id && binding.event === action.name) throw new Error("Use a new card for this workflow request.");
  }
  return source.id;
}

function readAttachment(task, name) {
  const files = (task.attachedFiles ?? []).filter(file => file.kind === "file" && isAbsolute(file.path) &&
    /^[^/\\\r\n]+\.recipe\.json$/i.test(file.name) && (name === undefined || name === file.name));
  if (files.length !== 1) throw new Error("Attach one .recipe.json file to this message or specify its exact attachment name.");
  const { path } = files[0];
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > A2UI_RECIPE_LIMITS.maxRecipeBytes) throw new Error();
    const bytes = Buffer.alloc(file.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== file.size) throw new Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
  } catch {
    throw new Error("Invalid recipe attachment. Attach a regular UTF-8 file of at most 96 KiB.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function changeRecipe(ws, bot, chat, run, task, op, args) {
  if (args.visibility !== undefined && args.visibility !== "private") throw new Error(run.routineId || run.scheduleId != null
    ? "Routines are not allowed to write to the shared recipe library." : "Only private recipe drafts are supported.");
  requireRecipeOwner(ws, bot, chat, run, task);
  const importing = op === "import";
  if (importing && args.envelope !== undefined) throw new Error("Import accepts an attachment, not an envelope.");
  if (!importing && (!args.envelope || typeof args.envelope !== "object")) throw new Error("Provide a recipe envelope.");
  const input = importing ? readAttachment(task, args.attachment) : args.envelope;
  const checked = validateRecipe(input, importing ? {} : { allowedPublishers: ["local"] });
  if (!checked.valid || !checked.recipe) {
    // An attached file can put arbitrary text in error paths. Do not turn it into agent guidance.
    if (importing) throw new Error("Invalid .recipe.json attachment. Check the local draft in Card Studio before importing.");
    throw new Error(`Invalid recipe envelope: ${formatRecipeErrors(checked.errors)}`);
  }
  const recipe = checked.recipe;
  if (recipe.minCatalogVersion > A2UI_BOTKINS_CATALOG_VERSION) throw new Error("Unsupported recipe. Update this computer first.");
  checkRecipeEvents(recipe.components);
  if (op === "design") {
    // Never write into a project, the recipe store, or a model-selected destination.
    const { id, version } = recipe;
    const dir = join(ws.dir, "files", bot.id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id.slice("local/".length)}-${randomUUID()}.recipe.json`);
    writeFileSync(path, canonicalRecipeJson(recipe), { flag: "wx", mode: 0o600 });
    return { id, version, sha256: computeRecipeDigest(recipe), path, installed: false };
  }

  // Use the same local-copy normalization, pinned review and stale-write checks as both apps.
  // Neither the model nor the attachment supplies bot access, usage, or a review token.
  const id = `local/${parseRecipeId(recipe.id).slug}`;
  const scope = { botId: bot.id };
  if (!recipeAccess(ws, id, scope)) throw new Error("Recipe not available.");
  const market = ws.recipeMarket ?? new RecipeMarketHost({ dir: ws.dir, workspace: ws });
  const { reviewToken, envelope, sha256, existingSha256: current } = market.draftReviews.preview(canonicalRecipeJson(recipe), { agent: true });
  const preferences = readRecipePreferences(ws, id);
  if (args.ifMatch !== undefined && typeof args.ifMatch !== "string") throw new Error("Use the current sha256 for ifMatch.");
  const ifMatch = args.ifMatch?.trim().toLowerCase();
  if (current && !ifMatch) throw new Error("To replace a draft, get its current sha256 and supply ifMatch. Otherwise use a new local id.");
  if (ifMatch !== current) throw new Error("Recipe changed. Get the current draft before replacing it.");
  const verb = current ? "Replace" : importing ? "Import" : "Save";
  const answer = await approval(ws, chat, task, {
    kind: "permission", review: true, tool: "recipe_library", title: `${verb} recipe ${id}?`,
    detail: [
      `${verb} ${id}@${envelope.version} in your local Recipe Library. This does not publish or run the card.`,
      ...(current ? [`Replaces SHA-256: ${current}.`] : []),
      preferences.botIds.length ? "Only the bots you selected can use this recipe." : "Available to all bots with recipe access.",
      "Check the sample data and actions. Buttons can open links or send data to your bot when tapped.",
      `SHA-256: ${sha256}`, "", canonicalRecipeJson(envelope),
    ].join("\n"),
  });
  if (answer?.action !== "approve") return { status: "cancelled", ok: false };
  requireRecipeOwner(ws, bot, chat, run, task);
  if (!recipeAccess(ws, id, scope)) throw new Error("Recipe not available.");
  const saved = market.draftInstall(reviewToken, { ...preferences, ifMatch });
  return { ok: true, saved: { ...saved, version: envelope.version, source: "local", visibility: "private", updated: !!current, previousSha256: current ?? null } };
}
