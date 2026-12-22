// A chat's model switch as a divider in its history: "<previous model> → <selected model>".
// Workspace pushes one when the person changes the chat's model (the picker, /model, a Router level)
// and when Botkins Router moves a chat's sticky
// parent to another model. It is a saved message (role "command" with `modelSwitch`), so it stays after a
// restart and reaches the phone and the Link with the rest of the chat. The apps draw it as a divider
// (src/TurnRoute.tsx ChatDivider, the phone's features/chat/TurnRoute.tsx), and it is never sent to a model
// (canvas.mjs transcripts skip it).
import { friendlyModel } from "./modelnames.mjs";

const ROUTER_PROVIDER = "botkins-router";

// The picker's effort words (src/providers.ts effortLabel).
const EFFORTS = { xhigh: "Extra high", max: "Max", none: "None", minimal: "Minimal" };
export const effortWord = (effort) => EFFORTS[effort] ?? String(effort).charAt(0).toUpperCase() + String(effort).slice(1);

/** A choice's model name as the picker shows it: its catalog name, else its id made readable. */
export function modelSwitchName(choice, catalog = []) {
  if (choice?.provider === ROUTER_PROVIDER) return "Botkins Router";
  const found = catalog.find((m) => m.id === choice?.model && (!choice.provider || m.provider === choice.provider));
  return found?.name || friendlyModel(choice?.model ?? "") || "Default model";
}

/** Whether two choices are the same model, provider and effort (a provider left out matches any). */
export function sameChoice(a, b) {
  if (!a?.model || !b?.model) return !a?.model === !b?.model;
  if (a.model !== b.model) return false;
  if (a.provider && b.provider && a.provider !== b.provider) return false;
  return (a.reasoningEffort ?? "") === (b.reasoningEffort ?? "");
}

/**
 * The two labels of a switch. A Router choice always names its level ("Botkins Router · Lite"). Another model
 * names its effort only when the effort changes, and then on both sides ("Default" for one that has none), so
 * neither side is ever blank.
 */
export function modelSwitchLabels(from, to, catalog = []) {
  const router = (c) => c?.provider === ROUTER_PROVIDER;
  // A Router side always names its level; an effort is compared only between two real models.
  const effortChanged = !router(from) && !router(to) && (from?.reasoningEffort ?? "") !== (to?.reasoningEffort ?? "");
  const label = (c) => {
    const name = modelSwitchName(c, catalog);
    if (router(c)) return name + " · " + effortWord(c.reasoningEffort ?? "balanced");
    if (!effortChanged) return name;
    return name + " · " + (c?.reasoningEffort ? effortWord(c.reasoningEffort) : "Default");
  };
  return { from: label(from), to: label(to) };
}

const brief = (c) => ({ model: c.model, ...(c.provider && { provider: c.provider }), ...(c.reasoningEffort && { reasoningEffort: c.reasoningEffort }) });

/**
 * The divider message for a switch from `from` to `to`, or null when nothing changed. `cause` says what made it:
 * "picker", "command" (/model) or "router" (a sticky-parent switch). Older messages can also say "bot-default".
 * `scope` is the setting the new model comes from (Workspace.modelScope), and `next` marks a change made during a
 * reply, which keeps its model: the new one starts with the next message.
 */
export function modelSwitchMessage(from, to, { catalog = [], cause = "picker", time = Date.now(), scope, next } = {}) {
  if (!from?.model || !to?.model || sameChoice(from, to)) return null;
  const labels = modelSwitchLabels(from, to, catalog);
  return {
    role: "command",
    plain: true,
    time,
    text: labels.from + " → " + labels.to,
    modelSwitch: { from: { ...brief(from), label: labels.from }, to: { ...brief(to), label: labels.to }, cause, ...(scope && { scope }), ...(next && { next: true }) },
  };
}

/** True for a model-switch divider: a line in the chat, never part of what a model reads. */
export const isModelSwitch = (message) => !!message?.modelSwitch;
