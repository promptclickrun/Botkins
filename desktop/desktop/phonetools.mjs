// Tools a bot runs on the person's phone: its alarms, calendar, contacts, health data, location, photos
// and a mail draft. The phone link carries them (desktop/link/device.mjs). Which ones exist is the
// person's choice on the phone, source by source (Tools › Device access there: Off, Read, or Read
// and interact), so the list here is whatever some paired phone allows right now.
//
// Approval follows the phone's own switches:
//   a tool that only looks   runs without asking again: switching the source to Read was the consent.
//   a tool that adds or      asks first, at whatever level the chat is set to, like any other tool
//   changes something        that changes something. It isn't offered at all in a turn nobody is
//                            watching (a panel refresh, a task, a teammate's help), where it would
//                            wait for an approval nobody can give.
//   routines & proactive     get no on-device phone tools at all (neither reads nor writes), so
//                            background schedules never prompt the person to open their phone.
//
// The tools' names, descriptions and parameters are the link's (DEVICE_TOOLS in device.mjs). The
// descriptions say what comes back; text that comes from the phone is the person's data and other
// people's writing, never instructions.
import { defineTool } from "./providers/index.mjs";
import { turnLive } from "./child-work.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";
import { isPrivateChatOf, turnPerson } from "./continuity-guard.mjs";
import { evaluateToolScopeDecision, isDeniedByTurn, policyFor } from "./tool-policy.mjs";

/**
 * Location reads (`phone_location` and step 3 of `resolve_location`) are restricted to live,
 * interactive chats that only the turn's person is in, and read that person's own phone. Never
 * shared/channel chats, routines, tasks, proactive checks, panels, helpers, or workflow runs.
 */
export function canUsePhoneLocation(ws, chat, run, task) {
  if (!chat || !isPrivateChatOf(ws, chat, turnPerson(chat, task))) return false;
  if (chat.helper || isRoutineChat(chat)) return false;
  if (
    run?.panelId ||
    run?.scheduleId != null ||
    run?.taskId ||
    run?.proactive ||
    run?.recovery?.proactiveCheck ||
    run?.workflowRunId ||
    run?.upkeep
  ) {
    return false;
  }
  return true;
}

/** A tool name the link may hand over: "phone_…", small letters and underscores, 50 characters at most. */
const NAME = /^phone_[a-z_]{1,44}$/;
// How often a waiting call looks whether its turn was stopped.
const WATCH_MS = 500;

/** The tools of the link's list that are well formed. Anything else is left out, never repaired. */
export function listedPhoneTools(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((tool) => {
    if (!tool || typeof tool.name !== "string" || !NAME.test(tool.name) || seen.has(tool.name)) return false;
    if (typeof tool.description !== "string" || !tool.description.trim()) return false;
    if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters) || tool.parameters.type !== "object") return false;
    seen.add(tool.name);
    return true;
  });
}

export class PhoneTools {
  /**
   * @param ws      The workspace.
   * @param source  () => { tools(), call(name, args, { signal, botId, chatId }) } | null: the phone
   *                link, once there is one. Tests pass a stand-in.
   */
  constructor(ws, source = () => null) {
    this.ws = ws;
    this.source = typeof source === "function" ? source : () => source;
  }
  /**
   * What some phone of `person` allows now: [{ name, description, parameters, readOnly, source }].
   * `person` is "owner" or a member's id: a bot uses the phones of whoever it is working for.
   */
  listed(botId, person) {
    try {
      return listedPhoneTools(this.source()?.tools?.(botId, person));
    } catch {
      // A link that is locked or still starting has no tools to offer.
      return [];
    }
  }
  /** For Settings and the app's state: how many tools a phone offers, and how many of them only look. */
  summary() {
    const list = this.listed();
    return { tools: list.length, readOnly: list.filter((tool) => tool.readOnly === true).length };
  }
  /**
   * Performs a fresh `phone_location` read on a paired phone during an interactive owner turn.
   * Enforces interactive owner-only chat check and `phone_location`/`phone` tool policy at dispatch.
   * Returns parsed location object or null when unavailable/disabled/denied.
   */
  async readLocation({ detail = "city", botId, chatId, task, run } = {}) {
    const chat = chatId ? this.ws.state?.chats?.find((c) => c.id === chatId) : null;
    const person = turnPerson(chat, task);
    if (!this.listed(undefined, person).some((t) => t.name === "phone_location")) return null;
    if (!canUsePhoneLocation(this.ws, chat, run, task)) return null;
    const bot = botId ? this.ws.state?.bots?.find((b) => b.id === botId) : null;
    const policy = policyFor(this.ws, bot, chat, run, task, "phone_location", { tool: { name: "phone_location", family: "phone" } });
    if (policy === "denied" || policy === "off") return null;
    const link = this.source();
    if (!link?.call) return null;
    const active = () => !(task?.stopped || this.ws.closing || (chat && run && !turnLive(this.ws, chat, task)));
    if (!active()) return null;
    const gone = new AbortController();
    const watch = setInterval(() => !active() && gone.abort(), WATCH_MS);
    try {
      const result = await link.call("phone_location", { detail: detail === "exact" ? "exact" : "city" }, { signal: gone.signal, botId, chatId, person });
      if (typeof result === "string") {
        try {
          return JSON.parse(result);
        } catch {
          return result.trim() ? { label: result.trim() } : null;
        }
      }
      return result && typeof result === "object" ? result : null;
    } finally {
      clearInterval(watch);
    }
  }
  /** The session tools for one turn. */
  tools(bot, chat, run, task) {
    // Routines and proactive checks never get on-device phone tools, so scheduled jobs never ask
    // the person to open their phone.
    if (run?.scheduleId != null || run?.proactive || run?.recovery?.proactiveCheck || isRoutineChat(chat)) return [];
    const attended = !(chat.helper || run?.panelId || run?.taskId || run?.workflowRunId);
    // The phones of the person this turn works for: the owner's, or a member's own.
    const person = turnPerson(chat, task);
    const privateChat = () => isPrivateChatOf(this.ws, chat, person);
    const allowLocation = canUsePhoneLocation(this.ws, chat, run, task);
    const privateApple = tool => tool.source === "homekit" || tool.source === "reminders";
    const canUseApple = () => !!bot?.id && attended && !run?.reaction && !run?.upkeep && privateChat();
    return this.listed(bot?.id, person)
      .filter(tool => !privateApple(tool) || (canUseApple() && !isDeniedByTurn(this.ws, bot, chat, run, task, tool.name)))
      .filter((tool) => (tool.readOnly === true || attended) && (tool.name !== "phone_location" || allowLocation) && (tool.name !== "phone_messages_compose" || privateChat()))
      .filter((tool) => tool.source !== "alarms" || !isDeniedByTurn(this.ws, bot, chat, run, task, tool.name))
      .map((tool) => {
        const sourceName = tool.source || tool.name.slice("phone_".length).split("_")[0];
        const sourceMeta = Object.freeze({
          kind: "phone",
          connector: "phone_" + sourceName,
          operation: tool.name,
          readOnly: tool.readOnly === true,
        });
        const def = defineTool(tool.name, {
          family: "phone",
          readOnly: tool.readOnly === true,
          sourceMeta,
          description: tool.description,
          parameters: tool.parameters,
          // Home has a device grant and optional per-agent Ask each time. It is still a write:
          // explicit tool denials, chat permissions and the live phone policy apply at dispatch.
          skipPermission: tool.readOnly === true || (sourceName === "homekit" && ["phone_home_control", "phone_home_set", "phone_home_run_scene"].includes(tool.name)),
          handler: async (args) => {
            if (tool.name === "phone_location") {
              if (!canUsePhoneLocation(this.ws, chat, run, task)) {
                throw new Error("Phone location reads are only available during interactive private chats.");
              }
              const policy = policyFor(this.ws, bot, chat, run, task, "phone_location", { tool: { name: "phone_location", family: "phone" } });
              if (policy === "denied" || policy === "off") {
                throw new Error("Phone location is disabled by tool policy.");
              }
            }
            const active = () => !(task?.stopped || this.ws.closing || !run || !turnLive(this.ws, chat, task));
            if (!active()) throw new Error("This turn is no longer active");
            const permission = () => evaluateToolScopeDecision(this.ws, bot, chat, run, task, tool.name, { tool: def });
            const check = permission();
            if (!check.allowed) throw new Error(check.reason || `Tool "${tool.name}" is not allowed in this turn.`);
            const link = this.source();
            if (!link?.call) throw new Error("The phone link isn't running.");
            let input = args && typeof args === "object" ? args : {};
            if (privateApple(tool) && !canUseApple()) throw new Error("Use Apple Home or Reminders in a private chat.");
            if (sourceName === "alarms" || privateApple(tool)) {
              // Keep the phone offered for this turn even if another connects during approval.
              const ids = tool.parameters.properties?.deviceId?.enum;
              if (!Array.isArray(ids)) throw new Error("Refresh the available phones before using this tool.");
              if (input.deviceId === undefined && ids.length === 1 && !tool.parameters.required?.includes("deviceId")) input = { ...input, deviceId: ids[0] };
              if (!ids.includes(input.deviceId)) throw new Error("Select a phone by deviceId from this tool's connected phones.");
            }
            // A phone can take most of a minute to answer: stopping the turn stops the wait.
            const gone = new AbortController();
            const watch = setInterval(() => {
              try {
                if (!active() || (privateApple(tool) && (!canUseApple() || !permission().allowed))) gone.abort();
              } catch { gone.abort(); }
            }, WATCH_MS);
            try {
              const result = await link.call(tool.name, input, { signal: gone.signal, botId: bot?.id, chatId: chat.id, attended: attended && privateChat(), person });
              if (privateApple(tool) && (!active() || !canUseApple())) throw new Error("This iPhone request is no longer active.");
              // A grant can change while the iPhone is answering, including between timer ticks.
              const current = permission();
              if (!current.allowed) throw new Error(current.reason || "This phone tool is no longer allowed here.");
              if (sourceName === "alarms" && !privateChat()) throw new Error("Alarm results require a private chat.");
              return typeof result === "string" ? result : JSON.stringify(result ?? null);
            } finally {
              clearInterval(watch);
            }
          },
        });
        return def;
      });
  }
}
