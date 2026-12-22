// What a background run records (upkeep.mjs, memory-import.mjs): the model that answered it, whose it is,
// the harness it ran in and the tokens it used. Usage reads who paid from the provider, so it is the one
// that served the run. Upkeep.recordRun saves the finished run.
import { recordCanvas } from "./canvas.mjs";
import { isRouterChoice } from "./router.mjs";

/** A model choice, in any form a setting or a pass holds it, as a run records it. */
export function normalizeRunModel(rawModel, fallbackId = "") {
  if (typeof rawModel === "string") {
    const slash = rawModel.indexOf("/");
    if (slash > 0 && slash < rawModel.length - 1) {
      return { provider: rawModel.slice(0, slash), model: rawModel.slice(slash + 1) };
    }
    return { model: rawModel || fallbackId };
  }
  if (rawModel && typeof rawModel === "object") {
    const modelId = rawModel.model || rawModel.id || fallbackId || "";
    const out = { model: modelId };
    // Botkins Router answers nothing itself: a run it never resolved for has no provider.
    if (typeof rawModel.provider === "string" && rawModel.provider && !isRouterChoice(rawModel)) out.provider = rawModel.provider;
    if (typeof rawModel.harness === "string" && rawModel.harness) out.harness = rawModel.harness;
    return out;
  }
  return { model: fallbackId || "" };
}

/**
 * The model of a run that `runner` (Workspace.runnerFor) opens a session for. `runner.choice` is what
 * really runs: the router's pick, or another model when that one is on hold. `runner.hosted.model` is
 * not read: it names the harness's connection to the provider, never the provider.
 */
export function servedRunModel(runner, model) {
  const harness = runner?.hosted ? (runner.via ?? "copilot") : runner?.provider?.id;
  return { ...normalizeRunModel(runner?.choice ?? model), ...(harness && { harness }) };
}

/** Adds one `assistant.usage` event of a background run's own session to the run, priced and billed. */
export function recordRunUsage(ws, run, event, sessionId) {
  const data = event.data.model || !run.model.model ? event.data : { ...event.data, model: run.model.model };
  if (data.model && !run.usage.model) run.usage.model = data.model;
  if (data.model && !run.model.model) run.model.model = data.model;
  const wrapped = { ...event, data };
  const enriched = typeof ws?.metered === "function" ? ws.metered(wrapped, run.model) : wrapped;
  // Its own session, so a plan's speed is never read from another chat's request.
  recordCanvas(run, { sessionId }, null, enriched);
  // A close ends and saves the run first (Upkeep.close). What its session still reports belongs to it.
  if (run.finished != null) ws.saveSoon?.();
}
