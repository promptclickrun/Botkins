// Goals > Following up ("continuous-improvement-v1"): the owner's devices and agents on the ONE
// private matter store, ws.matters (desktop/improvement/matters.mjs). This file keeps no rows of
// its own. It only checks who may act, turns a chat message into host-verified evidence, and
// shapes the owner-only Link part, detail read and agent tool.
//
// Only an explicit Track this or a commitment the agent itself makes creates a watch. Each is
// bound to a stable event identity: a chat message by its chat and message key, a commitment by
// the agent's eventKey. The same event again reuses the same matter, job and history.
import { createHash } from "node:crypto";
import { defineTool } from "../providers/provider.mjs";
import { isOwnerOnlyChat } from "../continuity-guard.mjs";
import { turnLive } from "../child-work.mjs";
import { access, IMPROVEMENT } from "./contract.mjs";

/** Off until integration enables it after the benchmark passes. */
export const followingEnabled = (env = process.env) => env.BOTKINS_ENABLE_FOLLOWING === "1";
export const FOLLOWING_METHODS = ["improvementRead", "improvementMutate"];
const MESSAGE_KEY = /^[0-9]{1,16}$/;
// Marks of a message no person or bot wrote in this conversation (see matters.mjs NOT_A_REPLY).
const NOT_TRACKABLE = ["automatic", "taskResult", "taskUpdate", "recipeEvent", "workflowRunId", "reaction", "agent"];
const hash = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 32);

/** The host's view of an owner request from the window or a trusted paired device (device-call.mjs refuses the rest). */
export function ownerContext(ws) {
  const work = ws.matters.ownerWork();
  return { ...work, device: "desktop", synced: true, capabilities: [IMPROVEMENT.capability] };
}

/** The owner-only sync part, or undefined while off. */
export function followingPart(ws, enabled) {
  if (!enabled || !ws.matters) return undefined;
  const ctx = ownerContext(ws);
  return { version: 1, hostId: ws.matters.hostId, following: ws.matters.following(ctx) };
}

/** `chat:<chatId>:<messageKey>`, where the key is the message's `time`. */
export function messageSource(chatId, message) {
  return "chat:" + chatId + ":" + message.time;
}

/**
 * The message a Track this names, re-checked now: the owner's own private chat (live audience),
 * a message a person or the chat's bot wrote, and that bot is one of the owner's.
 */
function trackedMessage(ws, sourceId, botId) {
  const [kind, chatId, key, extra] = String(sourceId).split(":");
  if (kind !== "chat" || !chatId || !MESSAGE_KEY.test(key ?? "") || extra !== undefined) return null;
  const chat = ws.state.chats.find((c) => c.id === chatId);
  if (!chat || chat.botId !== botId || !isOwnerOnlyChat(ws, chat)) return null;
  const message = chat.messages.find((m) => String(m.time) === key && (m.role === "user" || m.role === "assistant"));
  if (!message || typeof message.text !== "string" || NOT_TRACKABLE.some((mark) => message[mark] != null && message[mark] !== false)) return null;
  return { chat, message };
}

/**
 * The watches the agent committed to in the turn that wrote this message. Track this on that
 * reply means those, so it never starts another watch beside them.
 */
function commitmentsOf(ws, chat, message) {
  if (message.role !== "assistant" || !message.runId) return [];
  const prefix = "commit:" + chat.id + ":" + message.runId + ":";
  const ids = new Set(ws.matters.sources.filter((s) => s.sourceId.startsWith(prefix) && s.botId === chat.botId).map((s) => s.matterId));
  return ws.matters.matters.filter((m) => ids.has(m.matterId));
}

/** Owner Link and window calls. Every call re-checks the switch, the host and the message. */
export function followingHandlers(ws, { enabled, ownerGoalIds }) {
  return {
    improvementRead(input) {
      if (!enabled()) return { version: 1, status: "unsupported" };
      return ws.matters.read(ownerContext(ws), input);
    },
    improvementMutate(input) {
      if (!enabled()) return { version: 1, status: "unsupported" };
      const ctx = ownerContext(ws);
      if (input?.type === "track" && input.hostId === ctx.hostId) {
        // An exact replay goes straight to the store, which returns its first answer.
        const replay = ws.matters.receipts.some((e) => e.receipt.idempotencyKey === input.idempotencyKey);
        if (!replay) {
          const found = trackedMessage(ws, input.sourceId, input.botId);
          if (!found) return { version: 1, status: "not-found" };
          // Observing evidence persists it, so validate the whole command first.
          const status = access(ctx, input);
          if (status !== "ok") return { version: 1, status };
          // Already watched by the agent's commitment: the person sees that row, not a second one.
          const committed = commitmentsOf(ws, found.chat, found.message).filter((m) => ws.matters.visible(ctx, m));
          if (committed.length) {
            const ended = committed.every((m) => m.state === "handled" || m.state === "stopped");
            return { version: 1, status: "conflict", reason: ended ? "terminal" : "revision", currentRevision: committed[0].revision };
          }
          ws.matters.observe(ctx, {
            botId: input.botId, sourceId: input.sourceId, evidenceKey: "chat-message",
            eventKey: hash(found.chat.id + ":" + found.message.time), sourceRevision: hash(found.message.text),
          });
        }
      }
      const result = ws.matters.mutate({ ...ctx, authorizedGoalIds: ownerGoalIds(input) }, input);
      // Matters saves quietly; tell the owner's windows and devices the rows changed.
      if (result.status === "applied") ws.save?.();
      return result;
    },
  };
}

/**
 * `follow_up_commit`: offered only in the owner's own private chat while on, and re-checked when
 * it runs: the switch, the turn, the chat's live private audience and the bot. Nothing is written
 * on a refusal.
 */
export function followingTools(ws, bot, chat, run, task, enabled) {
  const allowed = () => enabled() && !!ws.state.chats.find((c) => c.id === chat?.id) && isOwnerOnlyChat(ws, ws.state.chats.find((c) => c.id === chat.id))
    && ws.matters.ownerWork().ownerBotIds.includes(bot.id);
  if (!chat || !task || !run || !allowed()) return [];
  return [defineTool("follow_up_commit", {
    description: "Add a follow-up you yourself commit to, to the person's Goals > Following up. Use only when you promise to check back on something (for example \"I'll follow up until the refund arrives\") or the person asks you to track it. Never for something you merely noticed, a suggestion they dismissed, or an experiment. eventKey names the one underlying thing (an order or refund number): the same eventKey reuses the same row, a different one is a different follow-up. nextCheckAt is an ISO 8601 time.",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "next", "nextCheckAt", "eventKey"],
      properties: { title: { type: "string" }, next: { type: "string" }, nextCheckAt: { type: "string" }, eventKey: { type: "string" } },
    },
    handler: (args) => {
      if (task.stopped || ws.closing || !turnLive(ws, chat, task)) throw new Error("This turn is no longer active");
      if (!allowed()) throw new Error("Following up is only for the owner's own private chat.");
      const at = Date.parse(String(args?.nextCheckAt ?? ""));
      if (!Number.isFinite(at)) throw new Error("Give nextCheckAt as an ISO 8601 time.");
      const eventKey = String(args?.eventKey ?? "").trim().toLowerCase();
      if (!eventKey) throw new Error("Give eventKey: the one thing this follow-up is about.");
      const work = ws.matters.ownerWork();
      const sourceId = "commit:" + chat.id + ":" + run.id + ":" + hash(eventKey).slice(0, 16);
      const clip = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
      ws.matters.observe(work, { botId: bot.id, sourceId, evidenceKey: "commitment", eventKey: hash(eventKey), sourceRevision: hash(eventKey) });
      const { matter, created } = ws.matters.track(work, { botId: bot.id, sourceId, title: clip(args.title), next: clip(args.next), nextCheckAt: at });
      if (created) ws.save?.();
      const ended = matter.state === "handled" || matter.state === "stopped";
      return JSON.stringify({
        ok: !ended, matterId: matter.matterId, created,
        note: created ? "Shown privately in Goals > Following up." : ended ? "The person ended this follow-up. Do not restart it." : "Already following up on this; nothing new was added.",
      });
    },
  }), ...answerTools(ws, bot, chat, run, task, allowed)];
}

const OUTCOMES = ["intentional", "handled", "corrected", "dismissed", "remind"];

/**
 * `follow_up_answer`: offered only when the message that started this turn is the person's direct
 * reply to an alert this bot delivered (Matters.replyTarget). The agent says what the reply means;
 * the host binds it to that exact alert, so a retry is the same answer and a stale one is refused.
 */
function answerTools(ws, bot, chat, run, task, allowed) {
  const live = () => ws.state.chats.find((c) => c.id === chat.id);
  const index = () => live()?.messages.findIndex((m) => m.role === "user" && m.runId === run.id) ?? -1;
  const target = () => index() >= 0 ? ws.matters.replyTarget(live(), index()) : null;
  if (!target()) return [];
  return [defineTool("follow_up_answer", {
    description: "The person's message that started this turn replies to an alert you sent them. If it clearly answers that alert, record what it means so the next check compares against it: intentional (they confirm it was expected, like a purchase they made), handled (they dealt with it), corrected (they correct a fact in it), dismissed (they don't want to hear about it), remind (they ask to be reminded at a time they say; give that time as remindAt in ISO 8601, and only then). summary is a short note in your words. Don't call it when the message is about something else. One answer covers only that alert, never similar ones.",
    parameters: {
      type: "object", additionalProperties: false, required: ["outcome", "summary"],
      properties: { outcome: { type: "string", enum: OUTCOMES }, summary: { type: "string" }, remindAt: { type: "string" } },
    },
    handler: (args) => {
      if (task.stopped || ws.closing || !turnLive(ws, chat, task)) throw new Error("This turn is no longer active");
      if (!allowed() || !target()) throw new Error("This message doesn't answer one of your alerts.");
      const outcome = String(args?.outcome ?? "");
      const summary = String(args?.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
      if (!OUTCOMES.includes(outcome) || !summary) throw new Error("Give an outcome and a short summary.");
      const remindAt = args?.remindAt == null || args.remindAt === "" ? undefined : Date.parse(String(args.remindAt));
      if (outcome === "remind" && !Number.isFinite(remindAt)) throw new Error("For remind, give remindAt: the time the person asked for, in ISO 8601.");
      if (outcome !== "remind" && remindAt !== undefined) throw new Error("remindAt goes only with remind.");
      const result = ws.matters.answerTurn(ws.matters.ownerWork(), live(), run.id, { outcome, summary, ...(outcome === "remind" && { remindAt }) });
      if (result.applied && !result.replay) ws.save?.();
      if (result.applied) return JSON.stringify({ ok: true, note: result.remindAt ? "Recorded. A reminder is scheduled for " + new Date(result.remindAt).toISOString() + "." : "Recorded against that alert." });
      return JSON.stringify({ ok: false, reason: result.reason,
        ...(result.reason === "not-scheduled" && { note: "No reminder was set. Tell the person; don't promise one." }) });
    },
  })];
}
