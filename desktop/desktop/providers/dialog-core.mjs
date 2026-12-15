// The transport-independent part of an extension's native dialog (select, input, editor,
// confirm, form). The Pi harness reaches it from Pi's RPC (providers/pi/dialogs.mjs) and the
// Botkins harness from its host process (providers/botkins/capabilities/dialogs.capability.mjs).
// Both share the same refusal rules, validation and answer shapes, so a dialog answers the
// same way on either harness.
import { DETACHED_NOTE } from "../interactions.mjs";
import { dialogForm, formData } from "./shared/dialog-form.mjs";

export const DIALOG_METHODS = new Set(["select", "input", "editor", "confirm", "form"]);
export const cancelled = { cancelled: true };
const text = (value) => typeof value === "string" && value.length <= 32000 ? value : "";

/**
 * The dialogs waiting on the person for one session. `run` asks once per request id; `cancel`
 * ends one and `stop` ends them all (Stop, a steer, close). A dialog delivers at most one answer,
 * and only while the turn that asked it is still the session's turn.
 */
export class DialogRequests {
  pending = new Map();
  seen = new Set();

  cancel(id, reply = false) {
    const entry = this.pending.get(id);
    if (!entry) return;
    entry.finish(reply ? cancelled : null);
    entry.controller.abort();
  }

  stop() {
    for (const id of this.pending.keys()) this.cancel(id, true);
  }

  /**
   * Asks `request` in `session`. `deliver(answer)` sends the answer to the extension; it is
   * called at most once, never after `cancel` without a reply. `current()` says whether the
   * transport still belongs to `session` when the answer arrives.
   */
  async run(session, request, deliver, current) {
    const { id, method } = request;
    if (!DIALOG_METHODS.has(method) || typeof id !== "string" || !id || this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value);
    const turn = session?.turn;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (answer) => {
      if (!this.pending.delete(id) || !answer) return;
      deliver(answer);
    };
    this.pending.set(id, { controller, finish });
    let response = cancelled;
    try {
      if (dialogAllowed(session, request)) response = await respond(session, session.spec.handlers, request, signal);
    } catch {
      // A dismissed or unavailable shared interaction is a native cancellation.
    }
    if (signal.aborted) return;
    finish(current() && session?.turn === turn && !session?.stopRequested ? response : cancelled);
  }
}

/**
 * Whether a person may be asked at all: a live turn of an open session with native dialogs
 * allowed (never a routine, task, panel, reaction, helper or sources-only run), and never a
 * secret or a checkbox list, which a chat question can't show safely.
 */
export function dialogAllowed(session, request) {
  const turn = session?.turn;
  return !!(session?.spec.handlers && turn && !turn.ended && !session.stopRequested && !session.closed && session.spec.nativeDialogs === true &&
    !session.spec.sourcesOnly && request.secret !== true && request.selectionMarker !== "checkbox");
}

/** Turns one dialog into the chat's question, form or plan-exit card and its answer back. */
export async function respond(session, handlers, request, signal) {
  const { method } = request;
  if (method === "form") {
    const form = dialogForm(request.html);
    if (!form || !handlers.form) return cancelled;
    const answer = await handlers.form({ ...form, mode: "form", signal });
    const data = answer?.action === "accept" && formData(form.requestedSchema, answer.content);
    return data ? { data } : cancelled;
  }
  const title = text(request.title);
  if (!title) return cancelled;
  const options = method === "select" && Array.isArray(request.options) && request.options.length <= 100
    ? request.options.map(text) : [];
  if (method === "select" && (!options.length || options.some(option => !option))) return cancelled;
  if (method === "confirm" && session.mode === "plan" && handlers.planExit) {
    const actions = ["Approve"];
    const reply = await handlers.planExit({ summary: title, planContent: text(request.message), actions, signal });
    return { confirmed: reply?.approved === true && reply.selectedAction === actions[0] };
  }
  if (!handlers.question) return cancelled;
  const choices = method === "confirm" ? ["Yes", "No"] : options;
  const question = method === "confirm" && text(request.message) ? `${title}\n\n${request.message}` : title;
  const answer = await handlers.question({ question, choices, allowFreeform: choices.length === 0, signal });
  if (method === "confirm") return { confirmed: answer?.answer === "Yes" };
  if (typeof answer?.answer !== "string" || (choices.length && !choices.includes(answer.answer))) return cancelled;
  if (answer.answer === DETACHED_NOTE && method === "editor") return cancelled;
  return { value: answer.answer };
}
