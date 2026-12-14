import { commitInterim, answerReceipt } from "./transcript.mjs";
// Approvals, questions and forms a turn needs from the person.
// Requests arrive in the provider-neutral shape of desktop/providers/provider.mjs.
import { createHash, randomUUID } from "node:crypto";

import { secureAnswer } from "./secure-input.mjs";
import { checkQuestionAnswer, questionView, restoredQuestion } from "./ask.mjs";
import { approvalFields, riskOf } from "./approval-fields.mjs";
import { canonicalRecipientApprovalKey, evaluateRecipientSendApproval } from "./recipient-grants.mjs";
import { evaluateToolScopeDecision } from "./tool-policy.mjs";
import { agentOriginOf } from "./child-work.mjs";
import { MAC_CHATS_MAX } from "./mactools.mjs";

// Only actual outbound send operations may use standing send grants (never edit/unsend/tapback/poll).
const MAC_RECIPIENT_SEND_TOOLS = new Set([
  "mail_send",
  "imessage_send",
  "imessage_send_rich",
]);

export { displayValue } from "./display.mjs";

/** How long a question waits with its turn before it is detached. That ends the wait, never the turn (desktop/AGENTS.md). */
export const DETACH_AFTER_MS = 10 * 60 * 1000;
/** What a detached question's tool call gets back. */
export const DETACHED_NOTE =
  "No answer yet. The question stays visible in the chat. If the person answers later, the answer will reach you as a new message that quotes the question. Finish this turn now.";

export class Interactions {
  entries = new Map();
  constructor(ws) {
    this.ws = ws;
    this.detachAfter = DETACH_AFTER_MS;
  }
  snapshot() {
    return [...this.entries.values()].map((e) => e.view);
  }
  // The Inbox owns persistence and cancellation. Never restore these as detached model questions.
  syncInbox(pending) {
    const ids = new Set(pending.filter(item => item.event.message?.choices).map(item => item.ref.requestId));
    for (const [id, entry] of this.entries) if (entry.inbox && !ids.has(id)) {
      this.entries.delete(id);
      this.ws.notify();
    }
  }
  inboxDecision(chat, ref, event, from) {
    if (this.entries.has(ref.requestId)) return;
    const view = { kind: "question", id: ref.requestId, chatId: chat.id, botId: ref.botId, time: event.at,
      title: `External agent ${from.name} asks: ${event.message.text}`, freeform: false, choices: event.message.choices,
      summary: "Your selection goes back to this agent in the original thread. It does not grant access." };
    this.entries.set(view.id, { view, chat, inbox: ref });
    this.ws.notify();
  }
  /** Detached model questions are stored in the workspace file. */
  detachedViews() {
    return [...this.entries.values()].filter((entry) => entry.detached).map((entry) => entry.view);
  }
  /**
   * Puts back the detached questions the workspace file kept, each with the id and time it had. A
   * record that doesn't hold up (no question, or a chat that is gone) is left out. Only a detached
   * question is ever restored: a live wait belonged to a turn that is gone.
   */
  restore(list) {
    for (const view of Array.isArray(list) ? list : []) {
      const chat = this.ws.state.chats.find((c) => c.id === view?.chatId);
      if (!chat || view.kind !== "question" || typeof view.id !== "string" || typeof view.title !== "string" || !Array.isArray(view.choices) || this.entries.has(view.id)) continue;
      this.entries.set(view.id, { chat, task: null, view: { ...restoredQuestion(view), detached: true }, resolve() {}, detached: true });
    }
  }
  /** The requests still open that were asked in a turn, a detached question among them. */
  openFor(task) {
    return [...this.entries.values()].filter((entry) => entry.task === task).map((entry) => entry.view);
  }
  request(chat, task, view, timeout, { detachAfter, signal } = {}) {
    if (task.stopped || task.ended || this.ws.closing || signal?.aborted)
      return Promise.resolve({ action: "cancel" });
    const id = randomUUID();
    const transcript = this.ws.state?.chats.find(c => c.id === chat.id) ?? chat;
    if (task.run) {
      const before = transcript.messages.length;
      commitInterim(transcript, task.run, task);
      if (transcript.messages.length > before) this.ws.artifactEvents?.messages(transcript);
    }
    return new Promise((resolve) => {
      const cancel = () => {
        if (this.entries.has(id)) this.respond(id, { action: "cancel" }, false);
      };
      this.entries.set(id, {
        chat: transcript, task,
        view: {
          botId: chat.botId,
          ...view,
          // When it was raised: reminders (desktop/reminders.mjs) and the Proactive agent wait this long before they speak of it.
          time: Date.now(),
          ...(task?.author && { askedBy: { memberId: task.author.memberId, name: task.author.name } }),
          id,
          chatId: chat.id,
        },
        timer: timeout && setTimeout(() => this.respond(id, { action: "cancel" }, false), timeout).unref(),
        resolve: answer => {
          signal?.removeEventListener("abort", cancel);
          resolve(answer);
        },
      });
      const entry = this.entries.get(id);
      if (detachAfter) {
        entry.detachTimer = setTimeout(() => this.detach(id), detachAfter);
        entry.detachTimer.unref?.();
      }
      signal?.addEventListener("abort", cancel, { once: true });
      this.ws.notify();
      this.ws.events?.emit("request", entry.view);
    });
  }
  /**
   * A question nobody answered in time lets its turn go on: the tool call gets DETACHED_NOTE, and the
   * question stays open (shown as waiting) for the person's answer, which then starts a new turn.
   */
  detach(id) {
    const entry = this.entries.get(id);
    if (!entry || entry.detached) return;
    entry.detached = true;
    entry.view = { ...entry.view, detached: true };
    clearTimeout(entry.detachTimer);
    entry.resolve({ action: "detached" });
    this.ws.save();
  }
  /** `person` is who answered ("owner" or a member's id), for an answer that outlived its turn. */
  respond(id, answer, human = true, person = "owner") {
    const entry = this.entries.get(id);
    if (!entry) throw new Error("This request has already closed.");
    const { view } = entry;
    if (view.dispatch && (person !== "owner" || (!human && answer.action !== "cancel")))
      throw new Error("Only the destination owner can answer this dispatch request.");
    if (
      view.kind === "permission" &&
      !["approve", "deny", "remember", "cancel"].includes(answer.action) &&
      !(view.dispatch && answer.action === "today") &&
      !(view.credentialGrant && answer.action === "deny_always")
    )
      throw new Error("Unknown approval response");
    // A request whose script is the point (a script command, desktop/script-commands.mjs) is approved only by an answer that says its whole text was shown:
    // the in-app request panel of the window and of the phone say so after they showed it. A notification's button, a Live Activity's, a gadget and a link
    // that opens the phone never do, so none of them can approve one.
    if (view.review && ["approve", "today", "remember"].includes(answer.action) && answer.reviewed !== true)
      throw new Error("This approval holds a script that has to be read first. Open the request in the app, where all of it is shown, and answer it there.");
    if (answer.action === "remember" && (!view.remember || view.otpGrant) && !view.dispatch)
      throw new Error("This approval cannot be remembered.");
    if (view.kind === "question") answer = checkQuestionAnswer(view, answer);
    if (entry.inbox) {
      if (person !== "owner" || !human) throw new Error("Only the owner can answer this external question.");
      this.ws.inbox.answerDecision(entry.inbox, answer);
      this.entries.delete(id);
      this.ws.notify();
      return;
    }
    if (view.kind === "secure") answer = secureAnswer(view, answer);
    if (entry.detached) {
      // Its turn is over: a dismissal just closes the card, and an answer is the person's next message, quoting the question.
      // The answer is delivered before the card goes, so one that can't be sent leaves the question open.
      if (answer.action !== "cancel") this.ws.answerDetached(view, answer.value, person);
      this.entries.delete(id);
      this.ws.save();
      return;
    }
    if (human && entry.task.run && !entry.task.run.noOutput) {
      commitInterim(entry.chat, entry.task.run, entry.task);
      entry.chat.messages.push({ role: "user", text: answerReceipt(view, answer), time: Date.now(), receipt: true,
        answer: { runId: entry.task.run.id, requestId: id, kind: view.kind, title: view.title } });
      this.ws.save();
    }
    clearTimeout(entry.timer);
    clearTimeout(entry.detachTimer);
    this.entries.delete(id);
    entry.resolve(answer);
    this.ws.notify();
  }
  /**
   * Cancels what a turn was waiting for. A detached question is no turn's: it stays until the person
   * answers or dismisses it, unless `detached` says the whole chat (or program) is going away.
   * With `keep` (the program is quitting) a detached question is left alone: the workspace file
   * holds it, and it comes back when Botkins opens again.
   */
  cancel(chatId, { detached = false, keep = false } = {}) {
    if (chatId && detached) this.ws.hostDispatch?.stop(chatId);
    this.ws.secureInputs?.cancel(chatId);
    this.ws.agentPayments?.cancel(chatId);
    let dropped = false;
    for (const [id, entry] of [...this.entries])
      if (!entry.inbox && (!chatId || entry.view.chatId === chatId) && (detached || (!entry.task?.childId && !entry.detached)) && !(keep && entry.detached)) {
        clearTimeout(entry.detachTimer);
        if (entry.detached) {
          this.entries.delete(id);
          dropped = true;
        } else this.respond(id, { action: "cancel" }, false);
      }
    if (dropped) this.ws.save();
    else if (detached) this.ws.notify();
  }
  /**
   * Decides one permission request: Botkins' own rules first, then the person.
   * Returns { allow, interactive? }.
   */
  async permission(chat, task, request, { signal } = {}) {
    // A turn that has ended approves nothing, even when a teammate it started is still winding down.
    if (task.stopped || task.ended || this.ws.closing) return { allow: false };
    if (task.run?.inbox) this.ws.inbox.validate(task.run, task);
    // A Botkins Router reviewer (desktop/router.mjs) reads and reports: anything else is refused, never asked.
    if (chat.readOnlyWorker && (!request.readOnly || request.sandboxEscape)) return { allow: false };
    // Route outbound Mail / iMessage send approvals through per-recipient standing grants ONLY when
    // provenance is Botkins's own local tool (never foreign MCP, hooks, managed approvals, or sandbox
    // escalations), AFTER verifying readOnlyWorker and connector scopes.
    if (
      this.ws.recipientGrants &&
      MAC_RECIPIENT_SEND_TOOLS.has(request?.toolName) &&
      request.toolSource === "botkins" &&
      !request.managed &&
      !request.sandboxEscape &&
      request.kind !== "mcp" &&
      request.kind !== "hook" &&
      !request.mcpServer
    ) {
      const toolArgs = request.toolArgs && typeof request.toolArgs === "object" ? request.toolArgs : {};
      const isMail = request.toolName === "mail_send";
      const bot = this.ws.state?.bots?.find((b) => b.id === chat.botId) ?? { id: chat.botId };
      const scopeCheck = evaluateToolScopeDecision(this.ws, bot, chat, task.run ?? null, task, request.toolName, {
        tool: {
          name: request.toolName,
          family: "mac",
          readOnly: false,
          sourceMeta: {
            kind: "mac",
            connector: isMail ? "mac_mail" : "mac_imessage",
            operation: request.toolName,
            readOnly: false,
          },
        },
      });
      if (!scopeCheck.allowed) return { allow: false };
      let resolvedChat = null;
      if (!isMail && toolArgs.chat_id != null && !toolArgs.to && this.ws.mac?.chats) {
        try {
          const list = await this.ws.mac.chats({ limit: MAC_CHATS_MAX });
          resolvedChat = (list?.chats ?? []).find((c) => String(c?.id ?? c?.chat_id ?? "") === String(toolArgs.chat_id)) ?? null;
        } catch {
          resolvedChat = null;
        }
      }
      const decision = await evaluateRecipientSendApproval({
        ws: this.ws,
        bot,
        chat,
        run: task.run ?? null,
        task,
        channel: isMail ? "email" : "imessage",
        connector: isMail ? "mac_mail" : "mac_imessage",
        args: toolArgs,
        title: request.title || (isMail ? "Send email via Mail?" : "Send iMessage?"),
        label: request.label || (isMail ? "Mail / mail_send" : "iMessage / " + request.toolName),
        preview: request.preview,
        resolvedChat,
      });
      if (decision.allow) {
        task._recipientApproved ??= new Set();
        task._recipientApproved.add(canonicalRecipientApprovalKey(request.toolName, toolArgs));
      }
      return decision;
    }
    // "Always allow" remembers the kind of request and what identifies its scope.
    const key = request.remember
      ? createHash("sha256")
          .update(JSON.stringify([request.kind, ...request.remember.slice(1)]))
          .digest("hex")
      : null;
    const mode = this.ws.effectiveApproval ? this.ws.effectiveApproval(chat) : (chat.approval ?? this.ws.state.settings.approval);
    // An outside agent's turn asks every time: it never rides the owner's YOLO, Approve all, read-only
    // yeses or remembered approvals, and an "Always allow" given on it is not kept for the chat.
    const agentTurn = !!agentOriginOf(task);
    if (
      !request.managed &&
      !agentTurn &&
      (mode === "all" ||
        // YOLO is per chat: only a coding chat set to YOLO, whose folder still exists, runs without asking.
        // External channel chats never auto-approve via YOLO. A request to leave or loosen the sandbox still asks.
        (!chat.channel && chat.mode === "yolo" && !!this.ws.projects?.folderFor(chat) && !request.sandboxEscape) ||
        (mode === "read" && request.readOnly && !request.sandboxEscape) ||
        (key && chat.approvals?.includes(key)))
    )
      return { allow: true };
    const { action } = await this.request(chat, task, {
      kind: "permission",
      label: request.label,
      preview: request.preview,
      title: request.title,
      detail: request.detail,
      remember: !agentTurn && request.remember ? request.remember[0] : null,
      // What Botkins knows about any harness's request: how risky it looks, and the folder a command or a change works in.
      ...approvalFields({
        ...request,
        risk: request.risk ?? riskOf(request),
        cwd: request.cwd ?? (["shell", "write"].includes(request.kind) ? this.ws.projects?.folderFor?.(chat) : undefined),
      }),
    }, undefined, { signal });
    if (signal?.aborted || task.stopped || task.ended || !["approve", "remember"].includes(action)) return { allow: false };
    if (task.run?.inbox) this.ws.inbox.validate(task.run, task);
    if (action === "remember" && key && !agentTurn) {
      chat.approvals = [...new Set([...(chat.approvals || []), key])];
      this.ws.save();
    }
    return { allow: true, interactive: true };
  }
  /**
   * Asks the person and waits. The request's rich fields are optional (desktop/ask.mjs). Resolves
   * { answer, wasFreeform } and, for a card of several questions, `answers` keyed by question id
   * (`answer` then reads every question with its answer).
   */
  async question(chat, task, req) {
    const view = questionView(req);
    const answer = await this.request(chat, task, view, undefined, { detachAfter: this.detachAfter, signal: req.signal });
    if (answer.action === "detached") return { answer: DETACHED_NOTE, wasFreeform: true };
    if (answer.action === "cancel")
      throw new Error("The user dismissed the question.");
    if (answer.answers) return { answer: answer.value, answers: answer.answers, wasFreeform: true };
    return {
      answer: answer.value,
      wasFreeform: !view.choices.includes(answer.value),
    };
  }
  async elicit(chat, task, req) {
    const reply = await this.request(chat, task, {
      kind: "form",
      title: req.message,
      schema: req.requestedSchema,
      url: req.mode === "url" ? req.url : undefined,
    }, undefined, { signal: req.signal });
    return reply.action === "accept"
      ? { action: "accept", content: reply.content ?? {} }
      : { action: "cancel" };
  }
}
