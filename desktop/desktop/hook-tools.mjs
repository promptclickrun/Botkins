// The bots' tools for standalone hooks (desktop/hooks.mjs): a person can ask a bot in plain words
// ("format TypeScript files after every edit") and the bot proposes the hook. Anything that would
// run a command, or let a command run at a new event, goes on a card that shows the whole command,
// and nothing is saved without the person's yes, or approvals set to Approve all (approval-mode.mjs). Listing, reading the history and switching a hook
// off never run anything and need no card. Owner only; never in a turn nobody watches.
import { approval } from "./approval-mode.mjs";
import { defineTool } from "./providers/provider.mjs";
import { turnLive } from "./child-work.mjs";
import { HOOK_EVENTS, hookEvent, normalizeHook } from "./hooks.mjs";
import { shownScript } from "./script-commands.mjs";
import { shownText } from "./shown-text.mjs";

const REFUSED = "The person declined.";
const EVENT_WORDS = "sessionStart (once when a session opens), userPromptSubmitted (each message), preToolUse (before each tool call: can deny it or change arguments), postToolUse (after a tool call worked: good for formatters and linters), postToolUseFailure, agentStop (the bot finishes; can send it back to work, at most 3 times), subagentStart, subagentStop, sessionEnd, errorOccurred";

/** A hook as the card shows it: every field that decides what runs, and the command whole. */
function cardDetail(ws, hook, { before } = {}) {
  const bots = hook.bots === "all" ? "All bots, including bots added later" : hook.bots.map((id) => shownText(ws.state.bots.find((bot) => bot.id === id)?.name ?? id)).join(", ");
  const conditions = [hook.conditions?.tools && "tools " + hook.conditions.tools.map(shownText).join(", "), hook.conditions?.files && "files " + hook.conditions.files.map(shownText).join(", ")].filter(Boolean).join("; ");
  return (
    "This command runs on this computer, with your account's access, every time the event happens in a chat of the bots below. Its time limit is " + hook.timeoutSec + " seconds. Botkins' own keys are not passed to it.\n\n" +
    "Hook: " + shownText(hook.name) +
    "\nWhen: " + hook.event + (conditions ? " (only " + conditions + ")" : "") +
    "\nBots: " + bots +
    (before && before.command !== hook.command ? "\n\nCommand before:\n" + shownScript(before.command) : "") +
    "\n\nCommand:\n" + shownScript(hook.command)
  );
}

const view = (row) => ({
  id: row.id, name: row.name, ...(row.description && { description: row.description }), event: row.event, command: row.command,
  ...(row.conditions && { conditions: row.conditions }), bots: row.bots, timeoutSec: row.timeoutSec, enabled: row.enabled !== false,
  ...(row.lastRun && { lastRun: { outcome: row.lastRun.outcome, started: new Date(row.lastRun.started).toISOString(), ...(row.lastRun.error && { error: row.lastRun.error }) } }),
});

export function hookTools(ws, bot, chat, run, task) {
  if (!task || !run || chat.helper || run.scheduleId != null || run.panelId || run.taskId || run.reaction || run.workflowRunId || run.recovery?.proactiveCheck || task.unattended) return [];
  const active = () => {
    if (task.ended || task.stopped || ws.closing || !turnLive(ws, chat, task)) throw new Error("This turn has ended.");
  };
  const ask = async (title, detail) => {
    const decision = await approval(ws, chat, task, { botId: bot.id, kind: "permission", review: true, title, detail });
    active();
    return decision.action === "approve";
  };
  const str = { type: "string" };
  const list = { type: "array", items: str };
  const fields = {
    name: { ...str, description: "A short name, such as \"Format TypeScript\"." },
    description: { ...str, description: "Optional. One line on what it does." },
    event: { type: "string", enum: HOOK_EVENTS, description: "When it runs: " + EVENT_WORDS + "." },
    command: { ...str, description: "The shell command. It gets the event as JSON on standard input (toolName, toolArgs, workingDirectory, prompt…) and may print one JSON object to answer (additionalContext, permissionDecision, modifiedArgs, decision, reason; see Settings, Hooks). It runs in the chat's working folder; $HOOK_DATA is a folder of its own. Never put a secret in it." },
    conditions: { type: "object", properties: { tools: { ...list, description: "Tool names or globs (edit, write*, shell)." }, files: { ...list, description: "File globs (*.ts, src/**/*.tsx)." } }, additionalProperties: false, description: "Optional, tool events only: run only for these tools and/or files." },
    bots: { description: "\"all\" (every bot, including bots added later) or a list of bot ids. Leave out for this bot only.", anyOf: [{ type: "string", enum: ["all"] }, list] },
    timeoutSec: { type: "number", description: "Optional time limit, 0.25 to 30 seconds (10 when left out)." },
  };
  const id = { id: { ...str, description: "Hook id from hook_list." } };
  return [
    defineTool("hook_list", {
      family: "hooks",
      description: "List lifecycle hooks: shell commands that run at a chat event, such as formatting files after edits or blocking edits to .env files. Each has its event, conditions, bots, command, on/off state and last run.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        active();
        return JSON.stringify({ hooks: ws.hooks.list().map(view), events: HOOK_EVENTS });
      },
    }),
    defineTool("hook_runs", {
      family: "hooks",
      description: "A lifecycle hook's recent runs, newest first: outcome, event, tool, duration and the redacted error output of a failure.",
      parameters: { type: "object", properties: { ...id, limit: { type: "number", description: "Up to 50." } }, required: ["id"], additionalProperties: false },
      handler: ({ id: hookId, limit }) => {
        active();
        return JSON.stringify(ws.hooks.runs(String(hookId ?? ""), limit));
      },
    }),
    defineTool("hook_add", {
      family: "hooks",
      description: "Add a lifecycle hook (no plugin needed): a shell command for a chat event, such as a formatter after edit/write of *.ts files. The whole command is shown for approval before it is saved. Try it with hook_test.",
      parameters: { type: "object", properties: fields, required: ["name", "event", "command"], additionalProperties: false },
      handler: async (args) => {
        active();
        const hook = normalizeHook({ ...args, event: hookEvent(args?.event) ?? args?.event, bots: args?.bots ?? [bot.id] });
        if (!(await ask("Add the hook " + shownText(hook.name) + "?", cardDetail(ws, hook)))) return REFUSED;
        const saved = ws.hooks.create(hook, { by: bot.id });
        return JSON.stringify({ saved: view(saved), next: "Call hook_test to try it with a sample event." });
      },
    }),
    defineTool("hook_update", {
      family: "hooks",
      description: "Change a lifecycle hook. A new command, event, condition, bot scope or time limit, or switching it on, is shown for approval first; a rename or switching it off is not.",
      parameters: { type: "object", properties: { ...id, ...fields, enabled: { type: "boolean" } }, required: ["id"], additionalProperties: false },
      handler: async ({ id: hookId, enabled, ...patch }) => {
        active();
        const before = ws.hooks.find(String(hookId ?? ""));
        const after = normalizeHook({ ...patch, ...(patch.event && { event: hookEvent(patch.event) ?? patch.event }) }, before);
        const widens = after.command !== before.command || after.event !== before.event || JSON.stringify(after.conditions ?? null) !== JSON.stringify(before.conditions ?? null) || JSON.stringify(after.bots) !== JSON.stringify(before.bots) || after.timeoutSec !== before.timeoutSec || (enabled === true && before.enabled === false);
        // Switching a hook off is asked too: it may be a guard on this bot.
        const narrows = enabled === false && before.enabled !== false;
        if ((widens || narrows) && !(await ask("Change the hook " + shownText(before.name) + "?", cardDetail(ws, after, { before })))) return REFUSED;
        const saved = ws.hooks.update(before.id, { ...patch, ...(typeof enabled === "boolean" && { enabled }) });
        return JSON.stringify({ saved: view(saved) });
      },
    }),
    defineTool("hook_test", {
      family: "hooks",
      description: "Run a lifecycle hook once with a sample event, outside any chat, after approval. Returns the outcome, its answer and redacted error output.",
      parameters: { type: "object", properties: id, required: ["id"], additionalProperties: false },
      handler: async ({ id: hookId }) => {
        active();
        const row = ws.hooks.find(String(hookId ?? ""));
        if (!(await ask("Try the hook " + shownText(row.name) + " once?", "Botkins runs the command once now with a sample " + row.event + " event, in the hook's own folder.\n\nCommand:\n" + shownScript(row.command)))) return REFUSED;
        return JSON.stringify(await ws.hooks.test(row.id));
      },
    }),
    defineTool("hook_disable", {
      family: "hooks",
      description: "Switch a lifecycle hook off, after approval. It keeps its settings and history.",
      parameters: { type: "object", properties: id, required: ["id"], additionalProperties: false },
      handler: async ({ id: hookId }) => {
        active();
        // A hook can be a guard on this very bot (deny edits to .env): switching it off is the person's choice.
        const row = ws.hooks.find(String(hookId ?? ""));
        if (!(await ask("Switch off the hook " + shownText(row.name) + "?", "It stops running at " + row.event + " until you switch it on again.\n\nCommand:\n" + shownScript(row.command)))) return REFUSED;
        return JSON.stringify({ saved: view(ws.hooks.setEnabled(row.id, false)) });
      },
    }),
    defineTool("hook_delete", {
      family: "hooks",
      description: "Remove a lifecycle hook and its history, after approval.",
      parameters: { type: "object", properties: id, required: ["id"], additionalProperties: false },
      handler: async ({ id: hookId }) => {
        active();
        const row = ws.hooks.find(String(hookId ?? ""));
        if (!(await ask("Remove the hook " + shownText(row.name) + "?", "The hook and its run history are removed. This can't be undone.\n\nCommand:\n" + shownScript(row.command)))) return REFUSED;
        return JSON.stringify(ws.hooks.remove(row.id));
      },
    }),
  ];
}
