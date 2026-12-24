// With approvals set to Approve all, a bot's own change puts up no card (desktop/desktop/approval-mode.mjs
// and rust/crates/bk-core/src/approval_mode.rs). A scripted model makes each change that asks first,
// once with Ask and once with Approve all, and both hosts show the same cards and answer alike.

const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));
const MARK = /CHANGES\[([a-z-]+)\]/;
const recipe = (kind) => ({
  format: "botkins.a2ui-recipe", schemaVersion: 1, protocolVersion: "1.0", minCatalogVersion: 3, id: "local/garden-" + kind, version: "1.0.0", author: { id: "local", name: "You" },
  title: "Garden card", description: "What grew.", tags: ["garden"], sampleData: { line: "Three tomatoes" },
  dataSchema: { type: "object", properties: { line: { type: "string" } }, required: ["line"] },
  components: [{ id: "root", component: "Text", text: { "@path": "/line" } }],
});
const CALLS = (kind) => [
  // A watcher: a script that runs on a schedule and wakes the bot only when it has something to say.
  ["routine_create", { name: "Watch " + kind, script: "echo '{\"wakeAgent\": false}'", followUp: true, instructions: "Tell me what changed.", cadence: "daily", time: "07:30", timezone: "UTC" }],
  ["routine_create", { name: "Script " + kind, script: "echo done", cadence: "daily", time: "08:30", timezone: "UTC" }],
  ["routine_create", { name: "Typed " + kind, instructions: "/known now", cadence: "daily", time: "09:30", timezone: "UTC" }],
  ["task_create", { title: "Run it " + kind, details: "/known later", status: "later" }],
  ["script_command_create", { name: "new-" + kind, description: "Says hey.", script: "echo hey\n" }],
  ["hook_add", { name: "Count " + kind, event: "sessionEnd", command: "true" }],
  ["recipe_library", { op: "save", envelope: recipe(kind) }],
];

const model = (text, body) => {
  if (process.env.APPROVALS_TRACE) console.error("asked:", text.slice(0, 120).replaceAll("\n", " "), body.messages.length, body.messages.at(-1).role);
  const at = body.messages.findLastIndex((message) => message.role === "user" && MARK.test(textOf(message.content)));
  if (at < 0 || text.startsWith("<conversation>")) return "Nothing to do.";
  const calls = CALLS([...textOf(body.messages[at].content).matchAll(new RegExp(MARK, "g"))].at(-1)[1]);
  const answers = body.messages.slice(at + 1).filter((message) => message.role === "tool");
  if (answers.length >= calls.length) return "Made.\n" + answers.map((answer, index) => calls[index][0] + ": " + textOf(answer.content)).join("\n");
  const [name, args] = calls[answers.length];
  const tool = (body.tools ?? []).find((offered) => nameOf(offered) === name);
  return { tools: [{ name: tool?.function.name ?? "no_such_tool_" + name, arguments: args }] };
};

/** Answers every card the same way until `over`, and keeps what they were. */
const cardsOf = (h, answer) => {
  const [seen, cards] = [new Set(), []];
  let over = false;
  const loop = (async () => {
    while (!over) {
      for (const card of h.parts.live?.requests ?? []) {
        if (seen.has(card.id)) continue;
        seen.add(card.id);
        cards.push([card.kind ?? null, card.title ?? null, card.review ?? null, card.detail ?? null]);
        await h.raw("respond", card.id, answer);
      }
      await h.sleep(20);
    }
  })();
  return async () => ((over = true), await loop, cards);
};

async function change(h, bot, kind, approval, answer) {
  await h.raw("setPreferences", { approval });
  const made = await h.raw("createChat", bot.id);
  const chat = made?.id ?? made;
  await h.until(() => h.chat(chat), "the chat");
  const cards = cardsOf(h, answer);
  const messages = await h.turn(chat, "CHANGES[" + kind + "] go");
  const shown = await cards();
  const said = messages.find((message) => /^Made\./.test(message.text ?? ""))?.text;
  if (!said) throw new Error("The changes weren't made: " + JSON.stringify(messages).slice(0, 600));
  h.keep(kind + ": cards", shown);
  h.keep(kind + ": answers", said.split("\n"));
  return shown;
}

export default [
  {
    name: "a bot's own changes put up a card with Ask and none with Approve all",
    model,
    ignore: { "(answers|left).*(createdAt|nextRun|savedAt)": "the time of day" },
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
      const robin = await h.until(() => h.parts.bots?.find((bot) => bot.name === "Robin"), "the bot");
      await h.raw("setPreferences", { toolLoading: "always" });
      await h.raw("skills.saveScript", { name: "known", description: "Known.", script: "echo known\n" });
      const denied = await change(h, robin, "no", "ask", { action: "deny", reviewed: true });
      const approved = await change(h, robin, "yes", "ask", { action: "approve", reviewed: true });
      const all = await change(h, robin, "all", "all", { action: "deny", reviewed: true });
      if (!denied.length || denied.length !== approved.length) throw new Error("With Ask every change asks: " + denied.length + " and " + approved.length + " cards.");
      if (all.length) throw new Error("Approve all put up a card: " + JSON.stringify(all));
      const left = await h.host.call("snapshot", []);
      h.keep("left: routines", (left.routines ?? []).map((routine) => [routine.name, routine.script ?? null, routine.enabled ?? null]));
      h.keep("left: tasks", (left.tasks ?? []).map((task) => [task.title, task.status]));
      h.keep("left: hooks", (await h.host.call("hooks.list", [])).hooks.map((hook) => [hook.name, hook.enabled ?? null]));
    },
  },
];
