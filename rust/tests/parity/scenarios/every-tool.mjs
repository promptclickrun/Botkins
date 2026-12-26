// Every tool a bot is offered, from every kind of turn: a scripted model calls each one, once as it
// is meant to be and once as it must be refused, and both hosts answer alike. A turn that isn't a
// plain chat (a helper's, an outside agent's, a task's, a job's) takes its own paths through the
// host, and a path no test walks is where a host fails only the person who finds it. No scenario
// passes while the host's log has a panic in it.
//
// Left out, because a valid call would leave this computer or needs an account: the merchant tools,
// generate_image, the verification codes, filling a page or an app, computer use (never switched on
// here, as it would act on this screen) and web search. Their refusals are still asked for.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resultOf } from "../model.mjs";

const title = (text) => text.startsWith("<conversation>");
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));
const MARK = /EXERCISE\[([a-z-]+)\]/;

// Arguments that an earlier answer of the same turn has to name: `made("board_post")` is the id it gave.
const made = (tool, ...keys) => (ctx) => {
  const find = (value) => {
    if (!value || typeof value !== "object") return null;
    for (const key of [...keys, "id"]) if (typeof value[key] === "string") return value[key];
    for (const inner of Object.values(value)) {
      const found = find(inner);
      if (found) return found;
    }
    return null;
  };
  return find(ctx.answers.get(tool)) ?? "nothing-was-made";
};
const fill = (args, ctx) => {
  if (typeof args === "function") return args(ctx);
  if (Array.isArray(args)) return args.map((item) => fill(item, ctx));
  if (args && typeof args === "object") return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, fill(value, ctx)]));
  return args;
};

const trigger = { id: "t", kind: "trigger", triggerKind: "manual", label: "Go", config: {} };
const output = { id: "o", kind: "output", label: "Post", config: { destination: "feed", title: "Said", template: "done" } };
const flow = { nodes: [trigger, output], edges: [{ id: "e", from: "t", to: "o" }] };
const block = { type: "markdown", text: "Hello." };

/**
 * [tool, good arguments, refused arguments], in the order the calls are made: one call makes what a
 * later one changes. No good arguments: a valid call would leave this computer or needs an account.
 */
const CALLS = [
  ["how_to_botkins", { query: "routines" }, { id: "no-such-topic" }],
  ["emote", { expression: "happy" }, { expression: "furious" }],
  ["react", { emoji: "👍" }, { emoji: "" }],
  ["resolve_location", { stated_in_chat: "Lisbon", detail: "city" }, { detail: "street" }],
  ["update_plan", { steps: [{ id: "1", text: "Look", status: "completed" }] }, { steps: [{ id: "1", text: "Look", status: "lost" }] }],
  ["ask_person", { question: "Which one?", options: [{ label: "North" }, { label: "South" }] }, { options: [] }],
  ["a2ui_respond", null, { functionCallId: "no-such-call", value: 1 }],
  // A file of each turn's own: helpers that run at once share a folder.
  ["write", (ctx) => ({ path: ctx.file, content: "hello\n" }), { path: "/dev/null/x", content: "x" }],
  ["read", (ctx) => ({ path: ctx.file }), { path: "no-such-file.txt" }],
  ["edit", (ctx) => ({ path: ctx.file, oldString: "hello", newString: "bye" }), (ctx) => ({ path: ctx.file, oldString: "not there", newString: "x" })],
  ["glob", (ctx) => ({ pattern: ctx.file }), { pattern: "*", path: "no-such-folder" }],
  ["grep", (ctx) => ({ pattern: "bye", include: ctx.file }), { pattern: "(" }],
  ["shell", { command: "echo shell-ran" }, { command: "exit 3" }],
  ["memory_save", { text: "The shed is painted red." }, { text: "" }],
  ["memory_read", {}, { extra: 1 }],
  ["memory_search", { query: "shed" }, { kind: "rumour" }],
  ["memory_explain", { query: "shed" }, { id: "no-such-memory" }],
  ["memory_forget", { text: "The shed is painted red." }, { text: "Nothing like this was ever saved." }],
  ["people_update", { action: "add", kind: "person", name: "Jo Park", relation: "friend", summary: "Grows beans." }, { action: "merge", sourceSlug: "nobody", targetSlug: "nobody-else" }],
  ["people_search", { query: "Jo" }, { query: "x", kind: "animal" }],
  ["people_read", { slug: "jo-park" }, { slug: "nobody" }],
  ["note_add", { kind: "finding", text: "The water is off." }, { kind: "rumour", text: "x" }],
  ["note_list", {}, { since: "yesterday-ish" }],
  ["note_resolve", { id: made("note_add", "noteId"), reason: "Fixed." }, { id: "no-such-note" }],
  ["profile_read", { file: "USER.md" }, { file: "SECRETS.md" }],
  ["profile_write", { file: "TOOLS.md", text: "- The shed key hangs by the door.\n" }, { file: "TOOLS.md", text: "x", previous: "not what it says" }],
  ["wiki_write", { path: "notes/shed.md", content: "# Shed\n\nThe shed is red.\n" }, { path: "../outside.md", content: "x" }],
  ["wiki_read", { path: "notes/shed.md" }, { path: "notes/nothing.md" }],
  ["wiki_search", { query: "shed" }, { query: "" }],
  ["wiki_edit", { path: "notes/shed.md", find: "red", replace: "blue" }, { path: "notes/shed.md", find: "not there", replace: "x" }],
  ["wiki_organize", { action: "move", path: "notes/shed.md", to: "notes/barn.md" }, { action: "move", path: "notes/nothing.md", to: "notes/x.md" }],
  ["board_post", { kind: "goal", title: "Grow beans", body: "By summer." }, { kind: "goal", title: "" }],
  ["board_list", { kind: "goal" }, { kind: "wish" }],
  ["board_update", { id: made("board_post"), body: "Before summer." }, { id: "no-such-card", title: "x" }],
  ["goal_read", { goalId: made("board_post") }, { goalId: "no-such-goal" }],
  ["goal_progress_add", { goalId: made("board_post"), text: "Seeds bought.", confidence: 0.6 }, { goalId: "no-such-goal", text: "x" }],
  ["goal_subgoal_create", { parentGoalId: made("board_post"), title: "Dig the bed" }, { parentGoalId: "no-such-goal", title: "x" }],
  ["goal_letter_card", { goalId: made("board_post") }, { goalId: "no-such-goal" }],
  ["goal_lead_respond", null, { leadId: "no-such-lead", decision: "dismiss" }],
  ["feed_brief_update", { text: "Garden news only." }, { text: "" }],
  ["feed_brief_get", {}, { extra: 1 }],
  ["routine_create", { name: "Water the beans", instructions: "Say: water them.", cadence: "daily", time: "07:30", timezone: "UTC" }, { name: "Never", instructions: "x", cadence: "daily", time: "29:90" }],
  ["routine_list", {}, { extra: 1 }],
  ["routine_update", { id: made("routine_create", "routineId"), name: "Water all the beans" }, { id: "no-such-routine", name: "x" }],
  ["routine_pause", { id: made("routine_create", "routineId") }, { id: "no-such-routine" }],
  ["routine_resume", { id: made("routine_create", "routineId") }, { id: "no-such-routine" }],
  ["routine_delete", { id: made("routine_create", "routineId") }, { id: "no-such-routine" }],
  ["routine_notify_targets", {}, { extra: 1 }],
  ["routine_notify", { mode: "none" }, { mode: "shout" }],
  ["hook_add", { name: "Count the ends", event: "sessionEnd", command: "true" }, { name: "x", event: "never", command: "true" }],
  ["hook_list", {}, { extra: 1 }],
  ["hook_update", { id: made("hook_add", "hookId"), name: "Count every end" }, { id: "no-such-hook", name: "x" }],
  ["hook_test", { id: made("hook_add", "hookId") }, { id: "no-such-hook" }],
  ["hook_runs", { id: made("hook_add", "hookId"), limit: 3 }, { id: "no-such-hook" }],
  ["hook_disable", { id: made("hook_add", "hookId") }, { id: "no-such-hook" }],
  ["hook_delete", { id: made("hook_add", "hookId") }, { id: "no-such-hook" }],
  ["show_app", { title: "Counter", description: "Counts.", html: "<p>1</p>" }, { title: "", description: "x", html: "<p>x</p>" }],
  ["update_app", { id: made("show_app", "appId"), html: "<p>2</p>" }, { id: "no-such-app", html: "<p>2</p>" }],
  ["render_card", { title: "Beans", blocks: [block] }, { title: "x", blocks: [] }],
  ["render_ui", { recipe: "no-such-recipe", dataModel: {} }, { messages: [{ nonsense: true }] }],
  ["render_widget", { title: "Beans", kind: "metric", items: [{ label: "Beans", value: "12" }] }, { reviewId: "no-such-review" }],
  ["recipe_library", { op: "list" }, { op: "get", id: "no-such-recipe" }],
  ["side_pane_show", { kind: "details", title: "Beans", html: "<p>Twelve.</p>" }, { kind: "table", columns: [], rows: [] }],
  ["side_pane_list", {}, { extra: 1 }],
  ["side_pane_update", { id: made("side_pane_show", "paneId"), title: "More beans" }, { id: "no-such-pane", title: "x" }],
  ["side_pane_web", { url: "http://127.0.0.1:9/", title: "Local" }, { url: "file:///etc/hosts" }],
  ["side_pane_close", { id: made("side_pane_show", "paneId") }, { id: "no-such-pane" }],
  ["script_command_create", { name: "hey", description: "Says hey.", script: "echo hey\n" }, { name: "Not A Name", description: "x", script: "true" }],
  ["script_command_list", {}, { extra: 1 }],
  ["skill_read", { name: "hey" }, { name: "no-such-skill" }],
  ["today_publish", { key: "beans", title: "Beans", blocks: [block], sqlite: true }, { key: "beans", title: "x", blocks: [], revision: 99 }],
  ["today_list", { key: "beans", full: true }, { key: "no-such-panel" }],
  ["today_db_exec", { key: "beans", sql: "CREATE TABLE IF NOT EXISTS beans (n INTEGER)" }, { key: "beans", sql: "DROP NOTHING" }],
  ["today_db_query", { key: "beans", sql: "SELECT COUNT(*) AS n FROM beans" }, { key: "no-such-panel", sql: "SELECT 1" }],
  ["today_routine", { key: "beans", action: "set", cron: "0 7 * * *", timezone: "UTC", prompt: "Count the beans." }, { key: "beans", action: "set", cron: "not a cron" }],
  ["today_remove", { key: "beans", revision: 1 }, { key: "no-such-panel", revision: 1 }],
  ["space_list", {}, { extra: 1 }],
  ["project_info", {}, { extra: 1 }],
  ["todo_add", { text: "Buy twine." }, { text: "" }],
  ["todo_list", { open_only: true }, { open_only: "maybe" }],
  ["todo_update", { id: made("todo_add", "todoId"), done: true }, { id: "no-such-todo", done: true }],
  ["shared_todos", {}, { extra: 1 }],
  ["channel_goal", { text: "Beans by summer." }, { id: "no-such-goal", done: true }],
  ["channel_goals", {}, { extra: 1 }],
  ["task_create", { title: "Sweep the path", status: "later" }, { title: "" }],
  ["task_list", {}, { kind: "chore" }],
  ["task_update", { id: made("task_create", "taskId"), title: "Sweep both paths", note: "Both." }, { id: "no-such-task", title: "x" }],
  ["task_interject", { id: made("task_create", "taskId"), text: "Use the stiff broom." }, { id: "no-such-task", text: "x" }],
  ["task_inbox", { action: "list" }, { action: "approve", key: "no-such-item" }],
  ["workflow_create", { name: "Say done", ...flow }, { name: "Broken", nodes: [], edges: [] }],
  ["workflow_list", {}, { extra: 1 }],
  ["workflow_get", { id: made("workflow_create", "workflowId") }, { id: "no-such-workflow" }],
  ["workflow_update", { id: made("workflow_create", "workflowId"), description: "Says done." }, { id: "no-such-workflow", name: "x" }],
  ["workflow_pause", { id: made("workflow_create", "workflowId") }, { id: "no-such-workflow" }],
  ["workflow_resume", { id: made("workflow_create", "workflowId") }, { id: "no-such-workflow" }],
  ["workflow_run", { id: made("workflow_create", "workflowId") }, { id: "no-such-workflow" }],
  ["workflow_delete", { id: made("workflow_create", "workflowId") }, { id: "no-such-workflow" }],
  ["workflow_inbox", { action: "list" }, { action: "approve", key: "no-such-item" }],
  ["orchestration_rules", {}, { role: "boss" }],
  ["orchestration_rule_set", { rule: { id: "beans", role: "subagent", defaultEffort: "low" } }, { removeId: "no-such-rule" }],
  ["proactive_rule", { rule: "never", topic: "the weather" }, { rule: "sometimes", topic: "x" }],
  ["proactive_trace", { limit: 3 }, { outcome: "lost" }],
  ["hill_settings", {}, { maxChanges: 999 }],
  ["hill_digest", null, { chatId: "no-such-chat" }],
  ["hill_log", { target: "tools", change: "Noted the key.", why: "Asked twice." }, { target: "", change: "x", why: "x" }],
  ["hill_pending", {}, { extra: 1 }],
  ["hill_score", {}, { extra: 1 }],
  ["hill_verdict", { id: made("hill_log", "changeId"), verdict: "kept" }, { id: "no-such-change", verdict: "kept" }],
  ["hill_reviewed", {}, { through: "not a time" }],
  ["guest_invite", { name: "Sam", can: "read", days: 1 }, { channel: "no-such-channel" }],
  ["guest_links", {}, { channel: "no-such-channel" }],
  ["guest_change", { id: made("guest_invite", "guestId"), turn_off: true }, { id: "no-such-guest" }],
  ["find_saved_credentials", { query: "shed", includeManagers: false }, { kind: "cookie" }],
  ["use_credential", null, { credentialId: "no-such-credential", operation: "env_exec", args: ["true"], envVar: "KEY" }],
  ["request_secure_input", { title: "A token", operation: "https_form", url: "https://example.invalid/form", fields: [{ key: "token", label: "Token", kind: "password" }] }, { title: "", operation: "page_fill", fields: [{ key: "a", label: "A", kind: "text" }] }],
  ["use_secure_input", null, { handles: ["no-such-handle"] }],
  ["find_verification_code", null, { url: "" }],
  ["use_verification_code", null, { handle: "no-such-handle" }],
  ["generate_image", null, { prompt: "" }],
  ["merchant_discover", null, { store: "" }],
  ["merchant_search", null, { merchant: "no-such-merchant", query: "beans" }],
  ["merchant_product", null, { merchant: "no-such-merchant", productId: "1" }],
  ["merchant_global_search", null, { limit: 0 }],
  ["merchant_global_product", null, { id: "" }],
  ["merchant_cart", null, { merchant: "no-such-merchant", action: "get" }],
  ["merchant_quote", null, { merchant: "no-such-merchant" }],
  ["merchant_continue", null, { merchant: "no-such-merchant" }],
  ["search_plugins", null, { query: "" }],
  ["propose_plugin", null, { id: "no-such-plugin", action: "install" }],
  ["usage_report", { scope: "chat" }, { scope: "galaxy" }],
  ["session_search", { query: "EXERCISE", includeThisChat: true }, { query: "" }],
  ["session_read", { chatId: made("session_search", "chatId"), count: 2 }, { chatId: "no-such-chat" }],
  ["inbox_project", null, { id: "no-such-project" }],
  ["inbox_attachment", null, { attachmentId: "00000000-0000-4000-8000-000000000000" }],
  ["inbox_reply", { type: "progress", text: "Looking.", idempotencyKey: "00000000-0000-4000-8000-0000000000aa" }, { type: "reply", text: "", idempotencyKey: "not a key" }],
  ["subagent_run", (ctx) => ({ task: "EXERCISE[" + ctx.helper + "] look", label: "Look" }), { task: "" }],
  ["subagent_wait", { timeoutSeconds: 30 }, { id: "no-such-helper" }],
  ["subagent_status", {}, { id: "no-such-helper" }],
  ["subagent_stop", null, { id: "no-such-helper" }],
  ["ask_teammate", (ctx) => ({ teammate: "@Wren", message: "EXERCISE[" + ctx.helper + "] help" }), { teammate: "@Nobody", message: "help" }],
  // Only the Rust host has these, so they come last: the calls before them keep their numbers on both.
  ["manage_widget", { action: "save", updates: "off" }, { action: "remove", id: "no-such-widget" }],
];
const KNOWN = new Set(CALLS.map(([name]) => name));

/** An answer as data where it is data, with the ids each host makes up for itself named alike. */
const parsed = (text) => {
  const named = String(text)
    .replace(/\b(per|ses|msg)_[0-9A-Za-z]{20,}/g, "<$1>")
    // The scripted model numbers its calls, and turns that run at once take the numbers in either order.
    .replace(/\bcall_\d+_\d+\b/g, "<call>")
    .replace(/\bsub-[0-9a-f]{8}-[0-9a-f]{3}\b/g, "<helper>")
    .replace(/\bc(?=[0-9a-z]*\d)[0-9a-z]{12}\b/g, "<change>");
  try {
    return JSON.parse(named);
  } catch {
    return named;
  }
};

/** What a turn of one kind, of one bot, is told to do: the calls, each with a name of its own. */
const planOf = (kind, offered) => {
  if (kind === "leaf") return [];
  // Helpers started from the turn that asks for them, in front and behind, of both sorts.
  if (kind === "delegator") {
    return [
      ["ask_teammate", { teammate: "@Wren", message: "EXERCISE[mate] help" }, "in front"],
      ["ask_teammate", { teammate: "@Wren", message: "EXERCISE[mate-behind] help", background: true }, "behind"],
      ["subagent_run", { task: "EXERCISE[sub] look", label: "Front" }, "in front"],
      ["subagent_run", { task: "EXERCISE[sub-behind] look", label: "Behind", async: true }, "behind"],
      ["subagent_wait", { timeoutSeconds: 60 }, "all"],
    ];
  }
  // What a bot makes and leaves there, to see afterwards whose it is.
  if (kind === "second")
    return CALLS.filter(([name, good]) => good !== null && offered.has(name) && !/_(delete|remove|forget|close|stop|resolve|disable|pause)$/.test(name)).map(([name, good]) => [name, good, "good"]);
  const plan = [];
  for (const [name, good, bad] of CALLS) {
    if (!offered.has(name)) continue;
    if (good !== null) plan.push([name, good, "good"]);
    if (bad !== null) plan.push([name, bad, "refused"]);
  }
  return plan;
};

/** What the helpers of a turn are told to do: theirs do nothing, so nothing goes on for ever. */
const HELPERS_OF = { outside: "outside-helper" };

/**
 * The scripted model. A turn says which kind it is in its message; the model then calls one tool
 * after the other and keeps what each answered. `seen(model)` reads it afterwards.
 */
const states = new WeakMap();
const stateOf = (asked) => states.get(asked) ?? states.set(asked, { turns: new Map(), unlisted: new Set() }).get(asked);
const exercise = (text, body, asked) => {
  if (title(text)) return "Every tool";
  const state = stateOf(asked);
  const asks = (test) => body.messages.findLastIndex((message) => message.role === "user" && test(textOf(message.content)));
  const at = asks((said) => MARK.test(said));
  if (at < 0) return "Nothing to do.";
  // The last mark: a bot new to a chat is told what was said in it before, marks and all.
  const kind = [...textOf(body.messages[at].content).matchAll(new RegExp(MARK, "g"))].at(-1)[1];
  // A run of the host's own that reads a chat quotes the mark too, without being any bot.
  const bot = /You are (Robin|Wren)\b/.exec(textOf(body.messages[0].content))?.[1];
  if (!bot) return "Nothing to do.";
  const key = kind + " " + bot;
  const done = body.messages.slice(at + 1).filter((message) => message.role === "tool").length;
  const offered = new Map((body.tools ?? []).map((tool) => [nameOf(tool), tool.function.name]));
  let turn = state.turns.get(key);
  if (!turn) {
    for (const name of offered.keys()) if (!KNOWN.has(name)) state.unlisted.add(name);
    turn = { offered: [...offered.keys()].sort(), plan: planOf(kind, offered), answers: new Map(), said: [], helper: HELPERS_OF[kind] ?? "leaf", file: "note-" + kind + ".txt", done: false };
    state.turns.set(key, turn);
  }
  if (done > 0 && done <= turn.plan.length) {
    const [name, , label] = turn.plan[done - 1];
    const answer = parsed(resultOf(body) ?? "(no answer)");
    turn.said[done - 1] = [name + " " + label, answer];
    if (label !== "refused") turn.answers.set(name, answer);
    // What a shown draft says of manage_widget, which the JavaScript host doesn't have.
    if (name === "render_widget" && answer?.displayed) turn.said[done - 1][1] = { displayed: answer.displayed, saved: answer.saved };
    // EVERY_TOOL_TRACE=1 shows each call as it is answered, which is where a turn that stops did so.
    if (process.env.EVERY_TOOL_TRACE) console.error(asked.length, key, name, label, String(resultOf(body)).slice(0, 160).replaceAll("\n", " "));
  }
  if (process.env.EVERY_TOOL_TRACE === "all") console.error("ask", asked.length, key, done + "/" + turn.plan.length, offered.size, textOf(body.messages[0].content).slice(0, 120).replaceAll("\n", " "), "| last:", textOf(body.messages.at(-1).content).slice(0, 100).replaceAll("\n", " "));
  if (done >= turn.plan.length) {
    turn.done = true;
    return "Finished " + kind + ".";
  }
  const [name, args] = turn.plan[done];
  if (!offered.has(name)) return { tools: [{ name: "no_such_tool_" + name, arguments: {} }] };
  return { tools: [{ name: offered.get(name), arguments: fill(args, turn) }] };
};

/** What the cards ask: each is answered the same way on both hosts, and kept. */
const answerCards = (h) => {
  const seen = new Set();
  const cards = [];
  let over = false;
  const loop = (async () => {
    while (!over) {
      for (const card of h.parts.live?.requests ?? []) {
        if (seen.has(card.id)) continue;
        if (process.env.EVERY_TOOL_TRACE) console.error("card", card.kind, card.title);
        seen.add(card.id);
        cards.push([card.kind ?? null, card.title ?? null, card.label ?? null, card.detail == null ? null : parsed(card.detail), card.choices ?? null]);
        const answer = card.kind === "question" ? { action: "answer", value: card.choices?.[0] ?? "North" } : card.kind === "permission" ? { action: "approve", reviewed: true } : { action: "cancel" };
        await h.raw("respond", card.id, answer).catch((error) => cards.push(["respond failed", card.title ?? null, error.message]));
      }
      await h.sleep(25);
    }
  })();
  return {
    async end(label) {
      over = true;
      await loop;
      // Turns that run at once put up their cards in either order.
      h.keep(label + ": cards", cards.map((card) => JSON.stringify(card)).sort().map((card) => JSON.parse(card)));
    },
  };
};

/** No scenario passes on a host that panicked, whatever its answers were. */
const noPanic = (h) => {
  const bad = h.host.log().split("\n").find((line) => /panicked|is asked for again|a second lock is asked for/.test(line));
  if (bad) throw new Error("The host panicked: " + bad.slice(0, 400));
};

const add = async (h, name, color = "blue") => {
  await h.raw("addBot", { name, role: "Assistant", instructions: "Answer the person directly.", color });
  return h.until(() => h.parts.bots?.find((bot) => bot.name === name), "the bot " + name);
};
const opened = async (h, answer) => {
  const id = answer?.id ?? answer;
  await h.until(() => h.chat(id), "the new chat");
  return id;
};

/** Waits until the turns named `keys` have made all their calls. */
const finished = (h, ...keys) => h.until(() => keys.every((key) => stateOf(h.model.asked).turns.get(key)?.done), "the calls of " + keys.join(", "), 240000);

/** Waits until no run of this host is under way any more. */
const quiet = async (h) => {
  await h.until(() => !(h.parts.runs ?? []).some((run) => run.status === "Working") && !Object.keys(h.parts.live?.streams ?? {}).length, "every turn to end", 90000);
};

/** Keeps what each turn was offered and answered, and what is left that the person sees. */
const keepTurns = async (h) => {
  const state = stateOf(h.model.asked);
  for (const key of [...state.turns.keys()].sort()) {
    const turn = state.turns.get(key);
    h.keep(key + ": offered", turn.offered);
    h.keep(key + ": answered", Object.fromEntries(turn.said.map(([call, answer], index) => [call + " #" + index, answer])));
  }
  // A tool without an entry in CALLS is a tool this file doesn't try.
  h.keep("tools without a call", [...state.unlisted].sort());
  if (state.unlisted.size) throw new Error("No call is written for: " + [...state.unlisted].join(", "));
};
const keepLeft = async (h) => {
  const left = await h.host.call("snapshot", []);
  const who = (id) => h.parts.bots?.find((bot) => bot.id === id)?.name ?? null;
  h.keep("left: tasks", (left.tasks ?? []).map((task) => [task.title, task.status, who(task.botId), task.body ?? null, (task.updates ?? []).map((update) => [update.kind, update.text])]));
  h.keep("left: routines", (left.routines ?? []).map((routine) => [routine.name, who(routine.botId), routine.enabled ?? null, routine.cadence ?? null]));
  h.keep("left: chats", (left.chats ?? []).map((chat) => [chat.title, (chat.messages ?? []).map((message) => [message.role, message.text ?? null])]).sort());
  h.keep("left: panels", (left.panels ?? []).map((panel) => [panel.title, panel.key ?? null, who(panel.botId)]));
  h.keep("left: workflows", (left.workflows ?? []).map((one) => [one.name, one.enabled ?? null, who(one.botId)]));
};

/** The steps of one scenario: two bots, then `steps`, then everything kept and looked at. */
const scene = (steps) => async (h) => {
  const robin = await add(h, "Robin");
  const wren = await add(h, "Wren", "green");
  // All tools are offered at once here; the search and its tool_call have a scenario of their own.
  await h.raw("setPreferences", { toolLoading: "always" });
  const cards = answerCards(h);
  try {
    await steps(h, robin, wren);
  } finally {
    await cards.end("all");
  }
  await quiet(h);
  await keepTurns(h);
  await keepLeft(h);
  noPanic(h);
};

/** Where the hosts differ and why, for every scenario here. */
const IGNORE = {
  "how_to_botkins (good|refused) #\\d+\\.here$": "the Rust host has one harness, and says so",
  "\\.(ms|durationMs)$": "measured",
  "(offered\\[manage_widget\\]|answered\\.manage_widget .*)$": "only the Rust host lets a bot manage widgets",
};
// A JavaScript fault: in a group chat its tools get a copy of the chat that holds only the bot's own messages. So `react`
// finds no person to answer, a memory can't say which message it came from, and a side pane is put on the copy and lost.
const GROUP_VIEW = {
  "(group|pair|second) \\w+: answered\\.react (good|refused) #\\d+$": "the JavaScript's group view has no message of the person",
  "(group|pair|second) \\w+: answered\\.memory_(search|explain) .*\\.source\\.(message|messageTime|excerpt)$": "the JavaScript's group view can't name the message",
  "(group|pair|second) \\w+: answered\\.side_pane_list (good|refused) #\\d+\\.panels\\[\\d+\\]$": "the JavaScript loses a pane put up in a group",
};
const scenario = (name, steps, more = {}) => ({ name, model: exercise, ignore: { ...IGNORE, ...more.ignore }, host: more.host, run: scene(steps) });

/** An agent of this computer that the owner let in, as Hermes would be. */
const outsideAgent = async (h) => {
  const all = { mode: "all" };
  const invitation = await h.host.call("externalAgentCreateInvitation", [{ roleId: "xt_collaborator", overrides: { bots: { view: all, send: all, receive: all, delegate: all } } }]);
  const post = async (path, body, token) => {
    const answer = await fetch("http://127.0.0.1:" + h.host.external + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body),
    });
    return answer.json();
  };
  const { token } = await post("/v1/enroll", { code: invitation.code, profile: { name: "Hermes" } });
  return (path, body) => post(path, body, token);
};

/** A folder under git for a project, with one commit. */
const repository = (h) => {
  const repo = join(h.host.root, "home", "work", "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Base");
  return repo;
};
const gitless = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null" };

export default [
  scenario("every tool of a plain chat", async (h, robin) => {
    const chat = await opened(h, await h.raw("createChat", robin.id));
    await h.raw("send", chat, "EXERCISE[plain] go");
    await finished(h, "plain Robin");
  }),
  scenario("every tool of a group, addressed and one bot after the other", async (h, robin, wren) => {
    const group = await opened(h, await h.raw("createGroupChat", [robin.id, wren.id], "Both"));
    await h.raw("send", group, "@Robin EXERCISE[group] go");
    await finished(h, "group Robin");
    await quiet(h);
    await h.raw("send", group, "@Robin @Wren EXERCISE[pair] go");
    await finished(h, "pair Robin", "pair Wren");
  }, { ignore: GROUP_VIEW }),
  scenario("every tool of a group, where the bot asked is not the first", async (h, robin, wren) => {
    const group = await opened(h, await h.raw("createGroupChat", [robin.id, wren.id], "Both"));
    await h.raw("send", group, "@Wren EXERCISE[second] go");
    await finished(h, "second Wren");
  }, { ignore: GROUP_VIEW }),
  scenario("every tool of a helper, in front and behind", async (h, robin) => {
    const chat = await opened(h, await h.raw("createChat", robin.id));
    await h.raw("send", chat, "EXERCISE[delegator] go");
    await finished(h, "delegator Robin", "mate Wren", "mate-behind Wren", "sub Robin", "sub-behind Robin");
  }),
  scenario(
    "every tool of a turn for an outside agent, and of its helper",
    async (h, robin) => {
      const agent = await outsideAgent(h);
      await agent("/v1/inbox/mutate", { botId: robin.id, version: 1, type: "request", text: "@Robin EXERCISE[outside] go", idempotencyKey: "00000000-0000-4000-8000-000000000001" });
      await finished(h, "outside Robin", "outside-helper Wren");
      await quiet(h);
      const read = await agent("/v1/inbox/read", { botId: robin.id });
      h.keep("outside: what the agent reads", (read.messages ?? read.items ?? []).map((message) => [message.type ?? message.role ?? null, message.text ?? null]));
    },
    { host: { env: { BOTKINS_EXTERNAL_PORT: "free" } } },
  ),
  scenario("every tool of a task, at work and in review", async (h, robin, wren) => {
    const project = await h.raw("createProject", { name: "Board" });
    const task = await h.raw("saveTask", {
      title: "Do EXERCISE[task]",
      body: "EXERCISE[task]",
      botId: robin.id,
      projectId: project?.id ?? project,
      review: "bot",
      reviewers: [{ kind: "bot", id: wren.id }],
    });
    await h.raw("startTask", task?.id ?? task);
    await finished(h, "task Robin", "task Wren");
  }),
  scenario("every tool of a routine", async (h, robin) => {
    const routine = await h.raw("createRoutine", { botId: robin.id, name: "Check", prompt: "EXERCISE[routine]", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC" });
    await h.raw("runRoutine", routine?.id ?? routine);
    await finished(h, "routine Robin");
  }),
  scenario("every tool of a workflow's agent", async (h, robin) => {
    const workflow = await h.raw("workflowCreate", {
      name: "Flow",
      nodes: [
        { id: "t", kind: "trigger", triggerKind: "manual" },
        { id: "a", kind: "agent", config: { botId: robin.id, prompt: "EXERCISE[workflow]" } },
      ],
      edges: [{ from: "t", to: "a" }],
    });
    await h.raw("workflowRun", workflow.id);
    await finished(h, "workflow Robin");
  }),
  scenario(
    "every tool of a job in a project's worktree",
    async (h, robin) => {
      const project = await h.raw("createProject", { name: "Jobs", folder: repository(h) });
      await h.raw("startProjectJob", project?.id ?? project, { botIds: [robin.id], prompt: "EXERCISE[job] go", where: "worktree", mode: "yolo" });
      await finished(h, "job Robin");
    },
    { host: { env: gitless } },
  ),
];
