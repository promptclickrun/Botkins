// The `usage_report` bot tool: read-only, family "usage", found on demand. It answers with the same
// JSON as the command line (`botkins usage show|turns|chat --json`, desktop/usage.mjs), so a bot, a
// person and a script read the same numbers.
//
// Who may read what:
//   turn, chat   this chat, or another chat of this bot. Always.
//   bot          this bot. Another bot only in the owner's own chat.
//   workspace    every bot and chat. Only in the owner's own chat.
// "The owner's own chat" is a turn the owner wrote in a chat of theirs, as hill-climber.mjs
// `botWritten` says: not a member's, a channel's, a routine's, a task's, a helper's or a panel's.
import { defineTool } from "./providers/provider.mjs";
import { botWritten } from "./hill-climber.mjs";
import { chatUsage, jobUsage, USAGE_GROUPS, USAGE_RANGES, usageReport, usageTurns, withoutSamples } from "./usage.mjs";
import { turnLive } from "./child-work.mjs";

export const USAGE_SCOPES = ["turn", "chat", "bot", "workspace", "job"];

/** Whether a turn is the owner's own, in a private chat of theirs (no invited members). */
export function ownerTurn(chat, run, task, ws) {
  const message = [...(chat?.messages ?? [])].reverse().find((m) => m.role === "user");
  if (botWritten(chat, run, task?.author ? { author: task.author } : message, run?.recovery?.proactiveCheck) !== null) return false;
  if (ws && chat?.id && ws.chatPeople(chat.id).invited.length > 0) return false;
  return true;
}

/** Whether a non-owner chat (member, shared, or channel) is talking in this turn. */
function externalTurn(chat, task) {
  return !!(task?.author?.memberId || chat?.createdBy || chat?.channel);
}

/**
 * The report for one call. `state` is the workspace's; `bot`, `chat`, `run` the turn's; `owner`
 * whether the turn is the owner's own. Throws a sentence when the call is refused or wrong.
 */
export function usageAnswer(state, who, args = {}, options = {}) {
  // The samples behind each median stay out of a bot's answer: the medians and their counts are the same.
  return withoutSamples(answer(state, who, args, options));
}
function answer(state, { bot, chat, run, owner, external = false }, args = {}, { now = Date.now(), timeZone } = {}) {
  const scope = args.scope ?? "chat";
  if (!USAGE_SCOPES.includes(scope)) throw new Error("scope is turn, chat, bot, workspace or job.");
  const days = args.days ?? 30;
  if (!USAGE_RANGES.includes(days)) throw new Error("days is 1, 7, 30 or 90.");
  const group = args.group ?? "day";
  if (!USAGE_GROUPS.includes(group)) throw new Error("group is day, week or month.");
  if (scope === "workspace") {
    if (!owner) throw new Error("The workspace's usage can be read only in the owner's own chat.");
    return { scope, report: usageReport(state, { days, now, timeZone, group }) };
  }
  if (scope === "job") {
    // A Botkins Router job: this turn's own job by default. Its runs span chats and bots, so another job is the owner's.
    const job = args.jobId ?? run?.routerPolicy?.job;
    if (!job) throw new Error("This turn isn't part of a Botkins Router job. Give jobId.");
    if (job !== run?.routerPolicy?.job && !owner) throw new Error("Another job's usage can be read only in the owner's own chat.");
    const report = jobUsage(state, job);
    if (!report) throw new Error("There is no Botkins Router job with that id.");
    return { scope, ...report };
  }
  if (scope === "bot") {
    const botId = args.botId ?? bot.id;
    if ((botId !== bot.id || external) && !owner) throw new Error("Another bot's usage can be read only in the owner's own chat.");
    if (!state.bots.some((b) => b.id === botId)) throw new Error("There is no bot with that id.");
    return { scope, botId, report: usageReport(state, { days, now, timeZone, group, botId }) };
  }
  const chatId = args.chatId ?? chat.id;
  const target = state.chats.find((c) => c.id === chatId);
  if (!target) throw new Error("There is no chat with that id.");
  if (chatId !== chat.id && (external || target.botId !== bot.id) && !owner) throw new Error("Another bot's chat can be read only in the owner's own chat.");
  if (scope === "turn") {
    const turns = usageTurns(state, { chatId, limit: 1 });
    // This turn is still working: the one the bot can price is the chat's newest finished turn.
    return { scope, chatId, turn: turns[0] ?? null, ...(run?.id && { working: run.id }) };
  }
  return { scope, chatId, ...chatUsage(state, chatId, { limit: 20 }) };
}

/** The tool for one turn. */
export function usageTools(ws, bot, chat, run, task) {
  if (!run || !chat) return [];
  return [
    defineTool("usage_report", {
      family: "usage",
      description:
        "Read what turns cost at API list price, with tokens, cache hit rate, billing kind (plan, api, credits, local), fast mode, and cross-chat context and TTFT stats (`context` and `byChatContext` on bot/workspace reports). scope: turn (this chat's newest finished turn), chat (a chat's totals and last 20 turns), bot (a bot's report over days), workspace (every bot; only in the owner's own chat), job (a Botkins Router job's whole cost across its turns, subagents, teammates, tasks and stages, with each step's level, pattern, models and efforts, counted once; this turn's job by default). Read-only. Billing kinds are never added together; a model with no known price has apiCost null. bot and workspace reports include `decisions` when the Decision model ran: its calls, their API price, and the estimated tokens and USD saved (routingSavedTokens, routingSavedUsd) by Coordinator routing, skipped wakes and Workflow step gates.",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: USAGE_SCOPES, description: "What to report. Default chat." },
          chatId: { type: "string", description: "For turn or chat: the chat. Default this chat." },
          botId: { type: "string", description: "For bot: the bot. Default you." },
          jobId: { type: "string", description: "For job: the Botkins Router job (the id of the routed run that began it). Default this turn's." },
          days: { type: "integer", enum: USAGE_RANGES, description: "For bot or workspace: 1 (today), 7, 30 or 90. Default 30." },
          group: { type: "string", enum: USAGE_GROUPS, description: "For bot or workspace: group the series by day, week or month. Default day." },
        },
        additionalProperties: false,
      },
      handler: (args) => {
        if (task?.stopped || ws.closing || !turnLive(ws, chat, task)) throw new Error("This turn is no longer active");
        const owner = ownerTurn(chat, run, task, ws);
        const external = externalTurn(chat, task) || ws.chatPeople(chat.id).invited.length > 0;
        return JSON.stringify(usageAnswer(ws.state, { bot, chat, run, owner, external }, args ?? {}, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
      },
    }),
  ];
}
