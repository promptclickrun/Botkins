// Exercise both engines through a paired phone. Inspect what left the gateway as well as
// what came back to the phone. Background titles race the reply on both hosts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, himalayaPath } from "../../../../desktop/desktop/himalaya.mjs";
import { resultOf } from "../model.mjs";
import { memberPhone, ownerPhone, scene } from "../team-lib.mjs";
import { sameLoading } from "../tool-contract.mjs";

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const content = (message) => typeof message.content === "string" ? message.content : (message.content ?? []).map(part => part.text ?? "").join("");
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
const tool = (body, name) => body.tools?.find(item => nameOf(item) === name)?.function;
/** The settings the host wrote for the engine it runs. */
const engineSettings = (root) => {
  const data = join(root, "data");
  const file = readdirSync(data, { recursive: true }).find(path => path.replaceAll("\\", "/").endsWith("engine/config/opencode/opencode.json"));
  return file ? JSON.parse(readFileSync(join(data, file), "utf8")) : null;
};
const transcript = async (h, id) => (await h.raw("link.messages", id, 1e6, 200)).messages;
const setup = async h => {
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find(one => one.name === "Robin"), "the new bot");
  const create = async name => {
    const made = await h.raw("createChat", bot.id);
    const id = made.id ?? made;
    await h.until(() => h.chat(id), "the new chat");
    if (name) await h.raw("renameChat", id, name);
    return id;
  };
  return { bot, create };
};

const reaction = (text, body) => {
  if (title(text)) return "A short greeting";
  if (text.includes("Now say done.")) return "Done.";
  const actions = [["react", { emoji: "👍" }], ["react", { emoji: "🎉" }], ["emote", { expression: "wave" }]];
  const done = body.messages.filter(message => message.role === "tool").length;
  if (done >= actions.length) return "[SILENT]";
  const [name, args] = actions[done];
  const offered = tool(body, name);
  if (!offered) return "Missing " + name;
  return { tools: [{ name: offered.name, arguments: args }] };
};

const draft = "# Offline drafts\n\n## Local copy\nKeep a draft.\n\n## Reconnect\nKeep both versions.";
const edit = draft + "\n\n## Testing\nConfirm the saved copy.";

/** A bot that runs one long command, which notes its process, and says the command's result once it has it. */
const longCommand = seconds => (text, body) => {
  if (title(text)) return "The tests";
  if (body.messages.some(message => content(message).includes("result=8123"))) return "The result is 8123.";
  const file = /Run the tests in (.*processes\d*)\./.exec(text)?.[1];
  if (!file || resultOf(body) !== null) return "Noted, the tests are still running.";
  return { tools: [{ name: tool(body, "shell").name, arguments: { command: `echo $$ >> '${file}'; sleep ${seconds}; echo result=$((8000+123))` } }] };
};
/** The chats that such a command is started in. */
const commandChats = async h => {
  const { create } = await setup(h);
  await h.raw("setPreferences", { approval: "all" });
  let last = 0;
  /** Sends the message that starts it. The command is running when this returns. */
  return async (begin = "") => {
    const file = join(h.host.root, "processes" + ++last);
    const id = await create("The tests " + last);
    await h.raw("send", id, `${begin}Run the tests in ${file}.`);
    const processes = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
    await h.until(() => processes().length, "the command to start", 30000);
    const running = () => { try { return process.kill(processes()[0], 0); } catch { return false; } };
    const run = h.parts.runs.find(one => one.chatId === id && one.status === "Working");
    const asked = () => h.model.asked.filter(one => !title(one.last)).map(one => one.body.messages.map(content).join("\n")).filter(words => words.includes(file));
    const now = () => h.parts.runs.find(one => one.id === run.id);
    const over = (ms = 30000) => h.until(() => now().status !== "Working" && now(), "the end of the run", ms);
    const steer = text => h.raw("send", id, text, { delivery: "steer" });
    return { id, file, run, processes, running, asked, now, over, steer, read: text => h.until(() => asked().some(words => words.includes(text)), "the bot to read the message", 5000) };
  };
};
const startCommand = async h => (await commandChats(h))();
/** The commands of the chats that were stopped. */
const stopped = new Set();
const times = (words, part) => words.split(part).length - 1;

export default [
  {
    name: "review and accept an edited plan once",
    model: text => text.includes("Confirm the saved copy.") ? "Implemented." : "Save drafts locally. Test them offline.\n\n" + draft,
    async run(h) {
      const { create } = await setup(h);
      const chat = await create("Offline drafts");
      const messages = await h.turn(chat, "/plan Keep drafts offline");
      const first = messages.at(-1)?.a2uiSurfaces?.find(surface => surface.hostPlan);
      assert.ok(first, "The draft has a host plan card");
      const act = (surface, button, markdown) => h.raw("chat.a2uiAction", chat, {
        surfaceId: surface.surfaceId, sourceComponentId: button, name: "plan_" + button,
        context: { revision: surface.hostPlan.revision }, ...(markdown && { dataModel: { markdown } }),
      });
      const read = await act(first, "read");
      assert.equal(read.planDocument.markdown, draft);
      const saved = (await act(first, "save", edit)).surface;
      assert.equal(saved.hostPlan.revision, 2);
      await assert.rejects(act(first, "accept"), /changed/i);
      assert.equal(h.model.asked.length, 1);
      const accepted = await act(saved, "accept");
      const again = await act(saved, "accept");
      assert.equal(again.idempotent, true);
      await h.until(() => h.model.asked.length >= 2, "the accepted plan to resume", 60000);
      await h.idle(chat);
      const after = await act(saved, "read");
      assert.equal(after.planDocument.accepted, true);
      assert.equal(after.planDocument.markdown, edit);
      assert.equal(h.model.asked.length, 2);
      assert.match(h.model.asked[1].last, /Confirm the saved copy/);
      const reply = (await transcript(h, chat)).at(-1).text;
      assert.equal(reply, "Implemented.");
      h.keep("accepted plan", { route: accepted.route, revision: saved.hostPlan.revision, document: after.planDocument.markdown,
        duplicate: again.idempotent, continuations: h.model.asked.length - 1, reply });
    },
  },
  {
    name: "read a goal letter from its card without asking the model again",
    model(text, body) {
      if (resultOf(body) !== null) return "Your letter is ready.";
      const args = { goalId: /letter for ([\w-]+)/.exec(text)?.[1], date: "2026-12-08" };
      const direct = tool(body, "goal_letter_card");
      return { tools: [{ name: (direct ?? tool(body, "tool_call")).name,
        arguments: direct ? args : { name: "goal_letter_card", args } }] };
    },
    async run(h) {
      const { bot, create } = await setup(h);
      const chat = await create("Puzzle game");
      const made = await h.raw("goalCreate", { title: "Publish a puzzle game", botId: bot.id });
      const goalId = made.id ?? made;
      const date = "2026-12-08";
      const folder = join(h.host.root, "data", "goals", goalId, "briefs");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, date + ".md"), "# Level editor milestone\n\nPlaytest levels 1 through 5.");
      const messages = await h.turn(chat, "Show the letter for " + goalId);
      const letter = messages.flatMap(m => m.a2uiSurfaces ?? []).find(s => s.dataModel?.goalId === goalId);
      assert.ok(letter, "Goal tool produced a letter card. " + resultOf(h.model.asked.at(-1).body)?.slice(0, 160));
      const mark = await h.raw("chat.a2uiAction", chat, {
        surfaceId: letter.surfaceId, sourceComponentId: "btn_read", name: "goal_letter_mark_read",
        context: { goalId, date, read: true },
      });
      assert.equal(mark.route, "goal_letter");
      assert.equal(mark.read, true);
      const goal = await h.raw("goalRead", goalId);
      assert.equal(goal.briefs.find(b => b.date === date).read, true);
      assert.equal(h.model.asked.length, 2);
      h.keep("read receipt", { route: mark.route, read: mark.surface.dataModel.read, date: mark.date, modelRequests: h.model.asked.length });
    },
  },
  {
    name: "a workflow output button starts one new workflow run",
    async run(h) {
      const { bot, create } = await setup(h);
      const chat = await create("Workflow actions");
      const surface = { surfaceId: "checklist", components: [
        { id: "root", component: "Column", children: ["go"] },
        { id: "go", component: "Button", child: "label", action: { event: { name: "check_again", context: { tag: "second" } } } },
        { id: "label", component: "Text", text: "Check again" },
      ] };
      const workflow = await h.raw("workflowCreate", { name: "Checklist", enabled: true,
        nodes: [
          { id: "start", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "tag" }] } },
          { id: "send", kind: "output", config: { destination: "chat", botId: bot.id, chatId: chat,
            a2ui: { onAction: "trigger", messages: [{ version: "1.0", createSurface: surface }] } } },
        ], edges: [{ from: "start", to: "send", branch: "default" }],
      });
      const start = await h.raw("workflowRun", workflow.id, { inputs: { tag: "first" } });
      const card = run => h.until(async () => (await transcript(h, chat)).flatMap(m => m.a2uiSurfaces ?? [])
        .find(s => s.workflow?.runId === run), "the workflow's output card");
      const first = await card(start.id);
      const action = { surfaceId: first.surfaceId, sourceComponentId: "go", name: "check_again",
        actionId: "repeat-check", context: { tag: "second" } };
      const answer = await h.raw("chat.a2uiAction", chat, action);
      assert.equal(answer.route, "workflow");
      assert.equal(answer.workflowId, workflow.id);
      assert.ok(answer.workflowRunId && answer.workflowRunId !== start.id);
      const second = await card(answer.workflowRunId);
      assert.equal(second.workflow.workflowId, workflow.id);
      h.keep("workflow receipt", { route: answer.route, mode: answer.mode, newCard: second.workflow.onAction });
    },
  },
  {
    name: "a workflow approval button resumes its waiting run only once",
    async run(h) {
      const { bot, create } = await setup(h);
      const chat = await create("Checklist review");
      const card = { surfaceId: "review", components: [
        { id: "root", component: "Column", children: ["yes"] },
        { id: "yes", component: "Button", child: "label", action: { event: { name: "approve" } } },
        { id: "label", component: "Text", text: "Approve the checklist" },
      ] };
      const output = config => ({ destination: "chat", botId: bot.id, chatId: chat, ...config });
      const workflow = await h.raw("workflowCreate", { name: "Review", enabled: true,
        nodes: [
          { id: "start", kind: "trigger", triggerKind: "manual", config: {} },
          { id: "ask", kind: "output", config: output({ a2ui: {
            onAction: "resume", messages: [{ version: "1.0", createSurface: card }],
          } }) },
          { id: "review", kind: "approval", config: { message: "Approve the checklist?" } },
          { id: "ok", kind: "output", config: output({ template: "Checklist approved." }) },
          { id: "no", kind: "output", config: output({ template: "Checklist declined." }) },
        ],
        edges: [
          { from: "start", to: "ask", branch: "default" }, { from: "ask", to: "review", branch: "default" },
          { from: "review", to: "ok", branch: "approved" }, { from: "review", to: "no", branch: "rejected" },
        ],
      });
      const run = await h.raw("workflowRun", workflow.id);
      const runs = () => h.parts.workflowRuns?.filter(row => row.workflowId === workflow.id) ?? [];
      const settled = status => h.until(() => runs().some(row => row.id === run.id && row.status === status), status, 30000);
      await settled("waiting_approval");
      const surface = (await transcript(h, chat)).flatMap(m => m.a2uiSurfaces ?? []).find(s => s.workflow?.runId === run.id);
      assert.ok(surface, "Waiting run has a review card");
      const approve = () => h.raw("chat.a2uiAction", chat, { surfaceId: surface.surfaceId, sourceComponentId: "yes",
        name: "approve", actionId: "check-approval", context: { note: "Reviewed in chat" } });
      const receipt = await approve();
      assert.equal(receipt.workflowRunId, run.id);
      assert.equal(receipt.mode, "resume");
      await settled("completed");
      const duplicate = await approve();
      assert.equal(duplicate.idempotent, true);
      assert.equal(runs().length, 1);
      const results = (await transcript(h, chat)).filter(m => m.text?.includes("Checklist approved."));
      assert.equal(results.length, 1);
      h.keep("approval", { route: receipt.route, mode: receipt.mode, decision: receipt.decision, duplicate: duplicate.idempotent });
    },
  },
  {
    name: "only the member chat's own session files become artifacts",
    host: { env: { BOTKINS_PROVIDERS: "openrouter,foundry,openai-api,botkins,copilot" } },
    model: text => text.split("\n").filter(line => line.startsWith("/")).map(path => "MEDIA:" + path).join("\n"),
    run: scene(async h => {
      const { bot, create } = await setup(h);
      await h.raw("setPreferences", { autoSummarize: 0 });
      const other = await create("Other session");
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Reader", bots: [bot.id],
        perms: { agents: ["view", "chat"], chats: ["view", "create"], today: [], skills: [], mcp: [], plugins: [], settings: [] },
        projects: [], pages: [], workflows: [] });
      await h.call("link.team.saveGroup", { id: "g_readers", name: "Readers", roleId: "r_7A8B9C0D1E" });
      const invite = await h.raw("link.team.createInvite", { maxUses: 1 });
      h.known["<code>"] = invite.code;
      const member = await memberPhone(h, invite, "Reader", { group: "g_readers" });
      const chat = await member.call("createChat", bot.id);
      const picture = (id, name) => {
        const dir = join(h.host.root, "data", "copilot", "session-state", id, "files", "diagrams");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, name);
        writeFileSync(path, "fixture");
        return path;
      };
      const mine = picture(chat, "draft.png");
      const privateFile = picture(other, "private.png");
      const alias = join(dirname(mine), "alias.png");
      symlinkSync(privateFile, alias);
      await member.call("send", chat, ["Show these files", mine, privateFile, alias].join("\n"));
      await member.until(async () => (await transcript(member, chat)).some(m => m.role === "assistant" && m.text?.includes("alias.png")),
        "a reply naming all three files", 60000);
      const { items } = await h.raw("artifacts.list", { botId: bot.id, chatId: chat });
      const shown = items.map(item => item.name);
      assert.deepEqual(shown, ["draft.png"]);
      const resolved = await member.raw("artifacts.resolve", { chatId: chat, paths: [mine, privateFile, alias] });
      const receipts = resolved.items.map(item => item?.name ?? null);
      assert.deepEqual(receipts, ["draft.png", null, null]);
      assert.equal(h.model.asked.length, 1);
      h.keep("files in this chat", { shown, receipts });
    }),
  },
  {
    name: "the marketplace reuses the pinned local mail installation",
    async run(h) {
      // A non-executable marker proves the installer took the existing-file
      // branch. No download, mail client or configured mail account is needed.
      const data = join(h.host.root, "data");
      // Where the host under test looks for it: a Windows host under Wine wants the .exe.
      const binary = himalayaPath(data, h.host.kind === "rust" && process.env.BOTKINS_TEST_WINE ? "win32" : process.platform);
      mkdirSync(dirname(binary), { recursive: true });
      writeFileSync(binary, "test executable marker", { flag: "wx", mode: 0o600 });
      const result = await h.raw("mcpCatalog.addMail", { provider: "gmail", email: "fixture@example.invalid", bots: "all" }, "test-only");
      assert.ok(result.serverId);
      const config = configPath(data, "owner", result.serverId);
      assert.ok(existsSync(config), "The local account was configured");
      assert.ok(!readFileSync(config, "utf8").includes("test-only"));
      const removed = await h.raw("mcpCatalog.removeAccount", result.serverId);
      assert.equal(removed, true);
      await assert.rejects(h.raw("mcpCatalog.removeAccount", result.serverId));
      assert.equal(readFileSync(binary, "utf8"), "test executable marker");
      h.keep("local mail account", { next: result.next, removed, retainedSettings: existsSync(config) });
    },
  },
  {
    name: "two project file messages keep the latest attachment",
    model: text => "Project update\n\nMEDIA: " + /show (.+\.txt)/.exec(text)?.[1],
    async run(h) {
      const { bot } = await setup(h);
      await h.raw("setPreferences", { autoSummarize: 0 });
      const project = await h.raw("createProject", { name: "Attachment check" });
      const chat = await h.raw("projectChat", project, bot.id);
      await h.until(() => h.chat(chat), "the project's own chat");
      const path = join(h.host.root, "home", "report.txt");
      writeFileSync(path, "one report");
      const attach = async () => {
        await h.turn(chat, "Please show " + path);
        const { items } = await h.raw("projectArtifacts", project);
        assert.equal(items.length, 1);
        assert.equal(items[0].chatId, chat);
        return items[0];
      };
      const first = await attach();
      const second = await attach();
      assert.notEqual(second.id, first.id);
      assert.ok(second.messageIndex > first.messageIndex);
      const listed = await h.raw("artifacts.list", { botId: bot.id, chatId: chat });
      const files = listed.items.filter(item => item.name === "report.txt");
      assert.deepEqual(new Set(files.map(item => item.id)), new Set([first.id, second.id]));
      assert.equal(h.model.asked.length, 2);
      h.keep("project file", { source: second.source, earlier: first.messageIndex, latest: second.messageIndex, chatFiles: files.length });
    },
  },
  {
    name: "when the host names a chat",
    model: text => title(text) ? "The river crossing" : "Over the bridge.",
    async run(h) {
      const { create } = await setup(h);
      const fresh = await create();
      await h.turn(fresh, "How can I cross the river?");
      await h.until(() => h.chat(fresh)?.title === "The river crossing", "the model's title", 30000);
      await h.turn(fresh, "And on foot?");
      const named = await create("My chosen name");
      await h.turn(named, "Can I cycle across?");
      await h.raw("setPreferences", { autoSummarize: 0 });
      const off = await create();
      await h.turn(off, "What about a ferry?");
      const titles = h.model.asked.filter(one => title(one.last));
      h.keep("title requests", titles.map(one => one.last));
      h.keep("reply requests", h.model.asked.filter(one => !title(one.last)).length);
      h.keep("chat names", [fresh, named, off].map(id => h.chat(id).title));
      assert.equal(titles.length, 1);
      assert.match(titles[0].last, /Person: How can I cross the river\?/);
      assert.equal(h.model.asked.length, 5);
      // Workspace.send uses the first prompt as the initial title even on a
      // renamed empty chat. The rename keeps the summarizer from replacing it.
      assert.equal(h.chat(named).title, "Can I cycle across?");
    },
  },
  {
    name: "private chat prompt and tool contracts",
    model: () => "Ready.",
    async run(h) {
      const { create, bot } = await setup(h);
      // Exercise the direct task schema under an explicit override. All
      // remaining tools retain the native default discovery policy.
      await sameLoading(h, bot);
      await h.raw("setBotToolPolicy", bot.id, "task_create", "always", { scope: "tool" });
      const id = await create("Prompt test");
      await h.turn(id, "Describe the transport.");
      const [{ body }] = h.model.asked;
      const system = body.messages.filter(m => m.role === "system").map(content).join("\n");
      const transport = system.match(/Transport: [^.\n]+\./)?.[0];
      h.keep("transport", transport);
      const offered = body.tools.map(nameOf);
      // The native filesystem reader also exposes list under read access.
      if (h.host.kind === "js" && offered.includes("read")) offered.push("list");
      h.keep("offered", offered.sort());
      for (const name of ["react", "emote", "task_create", "skill_read"]) {
        const given = tool(body, name);
        h.keep(name, given && { description: given.description, parameters: given.parameters });
      }
      assert.equal(transport, "Transport: OpenAI endpoint.");
      assert.equal(h.model.asked.length, 1);
      assert.equal(tool(body, "task_create")?.parameters.properties.work_type.maxLength, 160);
      for (const name of ["react", "emote", "skill_read"]) assert.ok(tool(body, name), name);
    },
  },
  {
    name: "the same chat can publish a second panel through its offered tools",
    model(text, body) {
      if (title(text)) return "Two panels";
      if (resultOf(body) !== null) return "Published.";
      const key = text.includes("second") ? "second-panel" : "first-panel";
      const args = { key, title: key, blocks: [{ type: "markdown", text: key }] };
      const direct = tool(body, "today_publish");
      const offered = direct ?? tool(body, "tool_call");
      if (!offered) return "No panel tool offered.";
      return { tools: [{ name: offered.name, arguments: direct ? args : { name: "today_publish", args } }] };
    },
    async run(h) {
      const { create } = await setup(h);
      const chat = await create("Two panels");
      for (const which of ["first", "second"]) {
        const messages = await h.turn(chat, "Publish the " + which + " panel.");
        assert.equal(messages.at(-1).text, "Published.");
      }
      const requests = h.model.asked.filter(one => !title(one.last));
      const calls = requests.filter(one => resultOf(one.body) === null);
      assert.equal(calls.length, 2);
      const offers = calls.map(({ body }) => ["tool_call", "today_publish"].filter(name => tool(body, name)));
      h.keep("tools for each turn", offers);
      assert.deepEqual(offers, [["tool_call"], ["tool_call"]]);
      assert.equal(requests.length, 4);
      const today = h.parts.spaces.find(space => space.name === "Today");
      const { panels } = await h.raw("spaces.read", today.id);
      const keys = panels.map(panel => panel.key).sort();
      assert.deepEqual(keys, ["first-panel", "second-panel"]);
      h.keep("published", keys);
    },
  },
  {
    name: "the run records how its tools loaded",
    model: () => "Ready.",
    async run(h) {
      const { create } = await setup(h);
      for (const mode of ["auto", "always"]) {
        if (mode === "always") await h.raw("setPreferences", { toolLoading: mode });
        const id = await create("Tools " + mode);
        await h.turn(id, "Say ready.");
        // The phone's slim run omits tool diagnostics. Read the local window's record.
        const { runs } = await h.host.call("snapshot", []);
        const run = runs.find(item => item.chatId === id);
        const record = { loading: run.toolLoading, schema: run.toolSchema?.loading, routers: Object.hasOwn(run, "routers") };
        h.keep("Run with " + mode, record);
        const loading = mode === "auto" ? "deferred" : "always";
        assert.deepEqual(record, { loading, schema: loading, routers: false });
      }
    },
  },
  {
    name: "read a bundled skill and switch it off for the next chat",
    model: (text, body) => {
      if (text.includes("Check again.")) return "Checked.";
      if (resultOf(body) !== null) return "Read.";
      const offered = tool(body, "skill_read");
      return offered ? { tools: [{ name: offered.name, arguments: { name: "how-to-botkins" } }] } : "Missing skill.";
    },
    async run(h) {
      const { create, bot } = await setup(h);
      const first = await create("Read instructions");
      await h.turn(first, "Read the Botkins instructions.");
      const receipt = h.model.asked[1] && resultOf(h.model.asked[1].body);
      assert.match(receipt ?? "", /# How to Botkins/);
      await h.raw("setBotIntegrations", bot.id, { skillsOff: ["how-to-botkins"] });
      const second = await create("Switch");
      await h.turn(second, "Check again.");
      const advertised = h.model.asked.map(({ body }) =>
        body.messages.some(m => m.role === "system" && content(m).includes("how-to-botkins")));
      h.keep("skill in instructions", advertised);
      h.keep("reader offered", h.model.asked.map(({ body }) => !!tool(body, "skill_read")));
      assert.deepEqual(advertised, [true, true, false]);
    },
  },
  {
    name: "a reaction alone and three tool receipts",
    model: reaction,
    async run(h) {
      const { create, bot } = await setup(h);
      const id = await create("Acknowledgement");
      await h.raw("send", id, "Acknowledge this with a reaction.");
      // Reaction-only runs can disappear from the phone's live work before
      // the tool has returned. Queue a second message behind the silent turn.
      await h.until(() => h.model.asked.length >= 4, "all three tool continuations", 30000);
      await h.raw("send", id, "Now say done.", { delivery: "queue" });
      await h.until(async () => (await transcript(h, id)).at(-1)?.text === "Done.", "the next reply", 30000);
      const answers = h.model.asked.slice(0, 4).map(one => resultOf(one.body)).filter(answer => answer !== null);
      h.keep("receipts", answers);
      const messages = await transcript(h, id);
      h.keep("messages", messages.map(m => ({ role: m.role, text: m.text })));
      const found = messages[0].reactions?.map(r => ({ ownBot: r.actor === "bot:" + bot.id, emoji: r.emoji }));
      h.keep("reactions", found);
      assert.equal(h.model.asked.length, 5);
      assert.deepEqual(found, [{ ownBot: true, emoji: "👍" }]);
      assert.deepEqual(messages.map(m => m.role), ["user", "user", "assistant"]);
      assert.equal(answers.length, 3);
      assert.match(answers[0], /Reaction saved/);
      assert.match(answers[1], /Already reacted/);
      assert.match(answers[2], /Avatar expression set to wave/);
    },
  },
  {
    name: "one question and one continuation on the paired phone",
    model: (_text, body) => {
      const answer = resultOf(body);
      if (answer !== null) return "You picked " + answer.trim() + ".";
      const args = { question: "Pick a route", options: [{ label: "Hill" }, { label: "Lake" }], allowCustom: false };
      const ask = tool(body, "ask_person");
      return ask ? { tools: [{ name: ask.name, arguments: args }] } : "No question tool.";
    },
    async run(h) {
      const { create } = await setup(h);
      const id = await create("Question");
      await h.raw("send", id, "Ask which route to take.");
      const pending = () => h.parts.live?.requests?.find(item => item.chatId === id);
      await h.until(() => h.model.asked.length > 0, "the question call", 30000);
      const offered = h.model.asked[0].body;
      assert.ok(tool(offered, "ask_person"));
      const card = await h.until(() => pending() || h.model.asked.length > 1, "the question", 30000);
      assert.ok(card.id, resultOf(h.model.asked.at(-1).body)?.slice(0, 200) ?? "No question");
      const { kind, title, choices, freeform } = card;
      h.keep("question", { kind, title, choices, freeform });
      assert.deepEqual(choices, ["Hill", "Lake"]);
      assert.equal(freeform, false);
      assert.equal(h.model.asked.length, 1);
      await h.raw("respond", card.id, { action: "answer", value: "Lake" });
      const answer = await h.until(() => h.parts.runs?.find(run => run.chatId === id && run.status === "Completed"),
        "completion after the choice", 30000);
      await h.until(() => !pending(), "the question to close");
      const messages = await transcript(h, id);
      const receipt = resultOf(h.model.asked.at(-1).body);
      const steps = { count: answer.stepCount, kinds: answer.stepKinds, failed: answer.failedCount };
      h.keep("turn", { receipt, steps, final: messages.at(-1)?.text });
      assert.equal(receipt?.trim(), "Lake");
      assert.equal(messages.at(-1)?.text, "You picked Lake.");
      assert.equal(h.model.asked.length, 2);
    },
  },
  {
    name: "compact keeps the phone transcript and resumes the conversation",
    model: (text, body) => {
      if (body.messages.some(m => /summari[sz]e|compaction/i.test(content(m)) && m.role === "user" && !content(m).includes("marker"))) {
        return "The marker is amber.";
      }
      return text.includes("Recall the marker") ? "Amber." : "The marker is amber.";
    },
    async run(h) {
      const { create } = await setup(h);
      const id = await create("History");
      await h.turn(id, "Keep this marker in mind.");
      const before = await transcript(h, id);
      await h.raw("compact", id);
      const end = await h.until(() => {
        const progress = h.parts.live?.compactions?.[id];
        return progress && progress.status !== "compacting" && progress;
      }, "the compaction result", 45000);
      h.keep("compaction", { status: end.status, error: end.error });
      assert.equal(end.status, "compacted");
      const after = await transcript(h, id);
      assert.deepEqual(after.slice(0, before.length), before);
      const messages = await h.turn(id, "Recall the marker.");
      h.keep("messages after compact", messages.map(m => ({ role: m.role, text: m.text })));
      // Native compaction performs exactly one quiet summary call between
      // the two user turns. The external engine also asks for a continuation.
      const requests = h.model.asked;
      assert.equal(requests.length, h.host.kind === "rust" ? 3 : 4);
      assert.ok(requests[0].last.includes("Keep this marker in mind."));
      assert.ok(requests.at(-1).last.includes("Recall the marker."));
      assert.ok(requests.slice(1, -1).some(({ body }) => body.messages.some(m => content(m).includes("amber"))));
      h.keep("person's requests", [requests[0], requests.at(-1)].map(({ last }) => last.match(/Keep this marker in mind\.|Recall the marker\./)?.[0]));
      assert.equal(messages.at(-1)?.text, "Amber.");
      assert.ok(h.model.asked.at(-1).body.messages.some(m => content(m).includes("amber")));
    },
  },
  {
    name: "stop a partial reply and retry the original message",
    model: (text, body) => body.messages.filter(m => m.role === "user" && content(m).includes("Trace the path.")).length > 1
      ? "Here is the path."
      : { text: "Starting the long walk up the mountain before returning to the path below.", pace: 300 },
    async run(h) {
      const { create } = await setup(h);
      const id = await create("Stopped reply");
      await h.raw("send", id, "Trace the path.");
      const stream = () => h.parts[`text:${id}`]?.stream ?? h.parts.live?.streams?.[id];
      const first = await h.until(() => stream()?.startsWith("Starting") &&
        h.parts.runs?.find(run => run.chatId === id && run.status === "Working"), "a partial reply", 30000);
      assert.ok(!stream().endsWith("below."));
      await h.raw("stop", id);
      const stopped = await h.until(() => h.parts.runs?.find(run => run.id === first.id && run.status !== "Working"),
        "a stopped run", 30000);
      h.keep("stopped", { status: stopped.status, ending: stopped.ending });
      assert.equal(h.model.asked.length, 1);
      await h.raw("retry", first.id);
      const end = await h.until(() => h.parts.runs?.find(run =>
        run.chatId === id && run.id !== first.id && run.status === "Completed"), "a completed retry", 30000);
      const messages = await transcript(h, id);
      const users = messages.filter(m => m.role === "user").map(m => m.text);
      h.keep("retry", { users, requests: h.model.asked.length, status: end.status, final: messages.at(-1)?.text });
      assert.deepEqual(users, ["Trace the path.", "Trace the path."]);
      assert.equal(h.model.asked.length, 2);
      // Next can append reminders to a message. Compare the user requests
      // that actually reached the model, including the retained first one.
      const repeats = h.model.asked[1].body.messages.filter(m => m.role === "user" && content(m).includes("Trace the path."));
      assert.equal(repeats.length, 2);
      assert.ok(h.model.asked[1].last.includes("Trace the path."));
      assert.equal(messages.at(-1)?.text, "Here is the path.");
    },
  },
  {
    name: "steering a streaming reply",
    model: text => text.includes("Choose green.") ? "Green." : {
      text: "Considering red or blue while the person changes the choice in this conversation.",
      pace: 280,
    },
    async run(h) {
      const { create } = await setup(h);
      const id = await create("Colours");
      await h.raw("send", id, "Choose red or blue.");
      const stream = () => h.parts[`text:${id}`]?.stream ?? h.parts.live?.streams?.[id];
      const active = await h.until(() => stream()?.startsWith("Considering") &&
        h.parts.runs?.find(run => run.chatId === id && run.status === "Working"), "a partial reply", 30000);
      assert.ok(!stream().endsWith("conversation."));
      await h.raw("send", id, "Choose green.", { delivery: "steer" });
      const shown = new Set();
      const end = await h.until(() => {
        shown.add(stream()?.trim() ?? "");
        return h.parts.runs?.find(run => run.id === active.id && run.status !== "Working");
      }, "the steered run to finish", 45000);
      const messages = await transcript(h, id);
      const added = messages.find(m => m.text === "Choose green.");
      let final = messages.at(-1)?.text;
      // The frozen JavaScript host can put the last words of the old reply in front of the new one, when they come after
      // the answer to the interruption. The Rust host never may: they stay with the old reply.
      const old = "Considering red or blue while the person changes the choice in this conversation.";
      const late = final?.endsWith(" Green.") && old.includes(final.slice(0, -" Green.".length));
      if (h.host.kind === "js" && late) final = "Green.";
      h.keep("same run", added?.steeredRunId === active.id);
      h.keep("outcome", { status: end.status, final, requests: h.model.asked.length });
      assert.equal(added?.steeredRunId, active.id);
      assert.equal(end.status, "Completed");
      assert.equal(final, "Green.");
      if (h.host.kind === "rust") {
        const said = messages.slice(messages.findIndex(m => m.text === "Choose red or blue.")).map(m => m.text);
        assert.equal(said.length, 4, said.join(" | "));
        assert.ok(old.startsWith(said[1]) && said[2] === added.text, said.join(" | "));
        // Nor does the phone see the two in one text while they are written.
        const both = [...shown].filter(text => text.includes("G") && !"Green.".startsWith(text));
        assert.deepEqual(both, []);
      }
    },
  },
  {
    // #1433: the model used to read the message only when the command ended.
    name: "a message sent during a long command is read before it ends, and its result comes once",
    model: longCommand(8),
    async run(h) {
      const { id, run, processes, running, asked, now } = await startCommand(h);
      const sent = Date.now();
      await h.raw("send", id, "Use the short report", { delivery: "steer" });
      await h.until(() => asked().some(words => words.includes("Use the short report")), "the bot to read the message", 5000);
      const took = Date.now() - sent;
      assert.ok(took < 4000, `read after ${took} ms`);
      assert.equal(asked().length, 2);
      assert.ok(!asked()[1].includes("result=8123"), "read before the result");
      assert.ok(running(), "the command goes on when the message is read");
      await h.sleep(1500);
      assert.ok(running(), "the command goes on after the message was read");
      assert.equal(now().status, "Working", "the turn waits for the result");
      const end = await h.until(() => now().status !== "Working" && now(), "the result", 30000);
      const messages = await transcript(h, id);
      const added = messages.find(m => m.text === "Use the short report");
      const said = messages.filter(m => m.role === "assistant" && !m.interim).map(m => m.text);
      h.keep("outcome", { status: end.status, said, commands: processes().length, requests: asked().length,
        "same turn": added?.steeredRunId === run.id, results: asked().at(-1).split("result=8123").length - 1,
        runs: h.parts.runs.filter(one => one.chatId === id).length });
      assert.equal(end.status, "Completed");
      assert.equal(added?.steeredRunId, run.id);
      assert.equal(processes().length, 1, "the command ran once");
      assert.equal(asked().length, 3, "the bot is asked for the result once");
      assert.equal(asked().at(-1).split("result=8123").length - 1, 1, "the result is given once");
      assert.equal(messages.filter(m => m.text?.includes("The result is 8123.")).length, 1);
      assert.ok(said.at(-1).endsWith("The result is 8123."));
    },
  },
  {
    name: "Stop ends a command that goes on behind a message, and the bot isn't asked again",
    model: longCommand(60),
    async run(h) {
      const { id, running, asked, now } = await startCommand(h);
      await h.raw("send", id, "Use the short report", { delivery: "steer" });
      await h.until(() => asked().some(words => words.includes("Use the short report")), "the bot to read the message", 5000);
      await h.sleep(500);
      assert.ok(running(), "the command goes on");
      const at = Date.now();
      await h.raw("stop", id);
      const end = await h.until(() => now().status !== "Working" && now(), "the stopped run", 10000);
      await h.until(() => !running(), "the command to end", 3000);
      const took = Date.now() - at;
      assert.ok(took < 5000, `stopped after ${took} ms`);
      const before = asked().length;
      await h.sleep(1500);
      h.keep("outcome", { status: end.status, "asked again": asked().length - before });
      assert.equal(end.status, "Stopped");
      assert.equal(asked().length, before);
    },
  },
  {
    name: "messages sent together or one after another during a long command are all read once in its turn",
    model: longCommand(8),
    async run(h) {
      const start = await commandChats(h);
      const outcome = await Promise.all([true, false].map(async together => {
        const { id, run, processes, running, asked, over, steer, read } = await start();
        const said = ["Use the short report", "Name the slowest test"];
        if (together) await Promise.all(said.map(steer));
        else for (const text of said) {
          await steer(text);
          await read(text);
        }
        for (const text of said) await read(text);
        assert.ok(running(), "the command goes on");
        assert.ok(!asked().at(-1).includes("result=8123"), "read before the result");
        const end = await over();
        const added = (await transcript(h, id)).filter(m => said.includes(m.text));
        assert.deepEqual(said.map(text => times(asked().at(-1), text)), [1, 1], "each is read once");
        return { status: end.status, added: added.map(m => m.steeredRunId === run.id), commands: processes().length, results: times(asked().at(-1), "result=8123"),
          runs: h.parts.runs.filter(one => one.chatId === id).length };
      }));
      h.keep("outcome", outcome);
      for (const one of outcome) assert.deepEqual(one, { status: "Completed", added: [true, true], commands: 1, results: 1, runs: 1 });
    },
  },
  {
    // A message that the running turn has taken is stopped with it. One that Stop was ahead of goes next, in a run of its own.
    // The end of the command wakes the engine, so it can ask the bot once more before the Stop reaches it.
    name: "Stop right after a message leaves no command running, and nothing goes on without a run that shows it",
    model(text, body) {
      const file = [...stopped].find(one => body.messages.some(message => content(message).includes(one + ".")));
      if (!file || title(text)) return longCommand(60)(text, body);
      return JSON.stringify(body.messages).includes("echo after") ? "The short report." : { tools: [{ name: tool(body, "shell").name, arguments: { command: `echo after >> '${file}.after'` } }] };
    },
    async run(h) {
      const start = await commandChats(h);
      const outcome = await Promise.all([0, 5, 20, 60].map(async ms => {
        const { id, file, run, processes, running, asked, over, steer } = await start();
        const sent = steer("Use the short report");
        await h.sleep(ms);
        stopped.add(file);
        await h.raw("stop", id);
        await sent.catch(() => {});
        const end = await over(10000);
        await h.until(() => !running(), "the command to end", 3000);
        const said = async () => (await transcript(h, id)).filter(m => m.role === "assistant").map(m => m.text);
        const taken = (await transcript(h, id)).some(m => m.role === "user" && m.steeredRunId === run.id);
        const others = () => h.parts.runs.filter(one => one.chatId === id && one.id !== run.id);
        if (taken) {
          const [before, words] = [asked().length, await said()];
          await h.sleep(3000);
          assert.ok(asked().length - before <= 1, "it is asked once more at most");
          assert.deepEqual(await said(), words, "nothing is said after it");
        } else await h.until(() => others().length && others().every(one => one.status === "Completed"), "the message's own run", 20000);
        const after = existsSync(file + ".after") ? times(readFileSync(file + ".after", "utf8"), "after") : 0;
        return { ms, taken, status: end.status, commands: processes().length, after, others: others().length, answered: (await said()).includes("The short report.") };
      }));
      for (const { ms, taken, ...one } of outcome) assert.deepEqual({ ms, taken, ...one }, { ms, taken, status: "Stopped", commands: 1, after: taken ? 0 : 1, others: taken ? 0 : 1, answered: !taken });
      h.keep("outcome", outcome.map(({ ms, status, commands }) => ({ ms, status, commands })));
    },
  },
  {
    name: "a turn that fails after a message leaves no command running, and no reply behind it",
    model: (text, body) => !title(text) && body.messages.some(message => content(message).includes("Use the short report"))
      ? { status: 400, error: { message: "The request is not valid.", type: "invalid_request_error" } } : longCommand(60)(text, body),
    async run(h) {
      const { id, processes, running, asked, over, steer, read } = await startCommand(h);
      await steer("Use the short report");
      await read("Use the short report");
      const end = await over(20000);
      await h.until(() => !running(), "the command to end", 3000);
      const before = asked().length;
      await h.sleep(3000);
      h.keep("outcome", { status: end.status, "asked again": asked().length - before, commands: processes().length, working: h.parts.runs.filter(one => one.chatId === id && one.status === "Working").length });
      assert.notEqual(end.status, "Completed");
      assert.equal(asked().length, before);
      assert.equal(processes().length, 1);
    },
  },
  {
    name: "an approval that waits beside a long command stays open when a message moves the command",
    model(text, body) {
      if (title(text)) return "The tests";
      const words = body.messages.map(content).join("\n");
      if (words.includes("result=8123")) return "The result is 8123.";
      const file = /Run the tests in (.*processes\d*)\./.exec(text)?.[1];
      if (!file || resultOf(body) !== null) return "Noted, the tests are still running.";
      const shell = tool(body, "shell").name;
      return { tools: [`echo $$ >> '${file}'; sleep 10; echo result=$((8000+123))`, `echo second >> '${file}.second'; echo second is done`].map(command => ({ name: shell, arguments: { command } })) };
    },
    async run(h) {
      const { create } = await setup(h);
      await h.raw("setPreferences", { approval: "ask" });
      const file = join(h.host.root, "processes1");
      const id = await create("The tests");
      await h.raw("send", id, `Run the tests in ${file}.`);
      const cards = () => (h.parts.live?.requests ?? []).filter(one => one.chatId === id);
      const about = part => cards().find(card => JSON.stringify(card).includes(part));
      await h.until(() => about("sleep 10") && about("second is done"), "both cards", 30000);
      const card = about("second is done");
      await h.raw("respond", about("sleep 10").id, { action: "approve", reviewed: true });
      await h.until(() => existsSync(file), "the command to start", 10000);
      await h.raw("send", id, "Use the short report", { delivery: "steer" });
      await h.sleep(2000);
      h.keep("the card", { open: cards().map(one => one.id === card.id), ran: existsSync(file + ".second") });
      assert.deepEqual(cards().map(one => one.id), [card.id], "the card is the same");
      await h.raw("respond", card.id, { action: "approve", reviewed: true });
      const run = () => h.parts.runs.find(one => one.chatId === id);
      await h.until(() => run().status !== "Working", "the end of the run", 40000);
      const last = h.model.asked.filter(one => !title(one.last)).at(-1).body.messages.map(content).join("\n");
      h.keep("outcome", { status: run().status, first: times(readFileSync(file, "utf8"), "\n"), second: readFileSync(file + ".second", "utf8"), read: times(last, "Use the short report"), results: times(last, "result=8123") });
      assert.equal(run().status, "Completed");
      assert.equal(readFileSync(file + ".second", "utf8"), "second\n");
      assert.equal(times(last, "result=8123"), 1);
    },
  },
  {
    name: "a goal goes on past a long command that a message moved, and has its result once",
    model(text, body) {
      const native = text.startsWith("Review progress on the user's goal.") && text.includes("Goal and evidence:");
      if (!native && !text.includes('{"verdict":"done"')) return longCommand(8)(text, body);
      const done = body.messages.some(message => content(message).includes("result=8123"));
      if (native) return JSON.stringify(done ? { status: "complete", reason: "The result is 8123." } : { status: "paused", reason: "The tests are still running." });
      return JSON.stringify(done ? { verdict: "done", reason: "The result is 8123." } : { verdict: "wait", reason: "The tests are still running." });
    },
    async run(h) {
      const { id, run, processes, running, asked, over, steer, read } = await (await commandChats(h))("/goal ");
      await steer("Use the short report");
      await read("Use the short report");
      assert.ok(running(), "the command goes on");
      assert.ok(!asked().some(words => words.includes("result=8123")), "read before the result");
      const end = await over(60000);
      const said = (await transcript(h, id)).filter(m => m.role === "assistant" && m.text?.includes("The result is 8123.")).length;
      h.keep("outcome", { status: end.status, commands: processes().length, results: times(asked().at(-1), "result=8123"), said, runs: h.parts.runs.filter(one => one.chatId === id).length });
      assert.equal(end.status, "Completed");
      assert.equal(processes().length, 1, "the command ran once");
      assert.equal(times(asked().at(-1), "result=8123"), 1, "the result is given once");
      assert.equal(said, 1);
    },
  },
  {
    name: "a bot keeps its checklist",
    model(text, body) {
      if (title(text)) return "A checklist";
      if (resultOf(body) !== null) return "Planned.";
      const offered = tool(body, "update_plan");
      if (!offered) return "Missing update_plan";
      const steps = [{ id: "1", text: "Read the notes", status: "completed" }, { id: "2", text: "Write it", status: "in_progress", dependsOn: ["1"] }];
      return { tools: [{ name: offered.name, arguments: { steps } }] };
    },
    async run(h) {
      const { create } = await setup(h);
      const chat = await create("Checklist");
      await h.turn(chat, "Plan the work");
      const result = h.model.asked.map(one => resultOf(one.body)).find(found => found !== null);
      const todos = (await h.raw("link.messages", chat, 1e6, 200)).todos;
      assert.equal(todos?.length, 2);
      h.keep("checklist", { result, todos });
    },
  },
  {
    name: "a plan is left when its chat joins a project",
    model: () => "Save drafts locally. Test them offline.\n\n" + draft,
    async run(h) {
      const { create } = await setup(h);
      const chat = await create("Offline drafts");
      const card = async () => (await transcript(h, chat)).flatMap(m => m.a2uiSurfaces ?? []).find(s => s.hostPlan);
      await h.turn(chat, "/plan Keep drafts offline");
      assert.equal((await card()).hostPlan.status, "draft");
      const project = await h.raw("createProject", { name: "Drafts" });
      await h.raw("setChatProject", chat, project.id ?? project);
      await h.until(() => h.chat(chat)?.projectId, "the chat in its project");
      const left = await card();
      h.keep("left plan", { status: left.hostPlan.status, planning: h.chat(chat).planning ?? null });
      assert.equal(left.hostPlan.status, "superseded");
    },
  },
  {
    name: "the person's compaction setting reaches the engine",
    model(text) {
      if (title(text)) return "Compaction";
      if (text.startsWith("[Botkins conversation summary]")) return "Only the summary remains.";
      if (text.includes("Keep part")) {
        const first = text.includes("Keep part one");
        const total = first ? 139999 : 140000;
        return {
          text: (first ? "x" : "y").repeat(35500),
          usage: { prompt_tokens: total - 20, completion_tokens: 20, total_tokens: total },
        };
      }
      return "Hello.";
    },
    async run(h) {
      const { create } = await setup(h);
      await h.raw("setPreferences", { autoCompactPercent: 70, compactKeepPercent: 10 });
      const chat = await create("Compaction");
      await h.turn(chat, "Hi");
      if (h.host.kind === "rust") {
        // The native harness has no OpenCode configuration file. Exercise
        // its 200k window on either side of the configured 70% threshold.
        await h.turn(chat, "Keep part one.");
        await h.turn(chat, "Keep part two.");
        assert.equal(h.model.asked.length, 3, "139999 tokens should not compact");
        const { current, limit } = await h.until(() => {
          const context = h.chat(chat)?.context;
          return context?.current === 140000 && context;
        }, "the native engine's usage at the threshold");
        assert.equal(limit, 200000);
        await h.turn(chat, "What stayed?");
        assert.equal(h.model.asked.length, 5, "140000 tokens should trigger one summary");
        const summary = h.model.asked[3].last;
        assert.ok(summary.startsWith("[Botkins conversation summary]") && summary.includes("Hello."));
        const resumed = h.model.asked[4].body.messages.map(content);
        assert.ok(resumed.some(text => text.includes("Only the summary remains.")));
        // The 20k-token overlap keeps both ~10k parts, dropping the older
        // greeting. A 5% or 20% overlap would retain a different set.
        assert.ok(!resumed.includes("Hello."));
        for (const letter of ["x", "y"]) assert.ok(resumed.includes(letter.repeat(35500)));
        h.keep("compaction", { auto: summary.startsWith("[Botkins conversation summary]"), buffer: 100 - 100 * current / limit + "%" });
        return;
      }
      const compaction = await h.until(() => engineSettings(h.host.root)?.compaction, "the engine's compaction setting");
      const { keep, ...rest } = compaction;
      h.keep("compaction", rest);
      assert.equal(compaction.buffer, "30%");
      assert.deepEqual(keep, { tokens: 20000 });
    },
  },
  {
    name: "the owner's delegation rules are in the bot's prompt",
    model: text => title(text) ? "Rules" : "Done.",
    async run(h) {
      const { create } = await setup(h);
      await h.raw("setPreferences", { orchestrationRules: [{ id: "r1", workType: "code", defaultEffort: "low" }] });
      const chat = await create("Rules");
      await h.turn(chat, "Hi");
      const told = h.model.asked.flatMap(one => one.body.messages.map(content)).find(text => text.includes("## Delegated work only"));
      assert.ok(told, "The model was not told of the rules");
      h.keep("brief", told.slice(told.indexOf("## Delegated work only")).split("\n").slice(0, 3));
    },
  },
  {
    name: "a model on hold is not drawn with",
    model: (text) =>
      text.includes("Use it up.")
        ? { status: 429, error: { message: "You exceeded your current quota.", type: "insufficient_quota", code: "insufficient_quota" } }
        : "Hello.",
    async run(h) {
      const { create } = await setup(h);
      await h.raw("send", await create(), "Use it up.");
      await h.until(async () => (await h.raw("modelHolds")).length > 0, "the hold", 60000);
      h.keep("held", (await h.raw("modelHolds")).map((hold) => [hold.kind, hold.provider, hold.model ?? null]));
      const drawn = await h.raw("avatars.generate", { description: "A round green one" }).then(async ({ token }) => {
        for (let tries = 0; tries < 8; tries++) {
          const said = await h.raw("avatars.result", { token });
          if (!said.pending) return { name: said.name };
        }
        return { pending: true };
      }).catch((error) => ({ error: error.message }));
      h.keep("drawing", drawn);
    },
  },
  {
    // A stand-in extension answers the browser calls; no browser is started.
    name: "what a bot does in a browser is counted and its forms remembered",
    model: (text, body) => {
      if (title(text)) return "Counting";
      if (resultOf(body) !== null) return "Done.";
      const call = (name, args) => ({ tools: [{ name, arguments: args }] });
      if (text.includes("Read the form.")) return call("botkins_browser_snapshot", {});
      if (text.includes("Fill the form.")) {
        return call("botkins_browser_batch", { steps: [{ action: "type", ref: "e1", text: "Sam" }, { action: "type", ref: "e2", text: "Doe" }], verify: [{ text: "Saved" }] });
      }
      if (text.includes("Read it again.")) return call("botkins_browser_snapshot", {});
      return "Hello.";
    },
    run: scene(async (h) => {
      await h.raw("setPreferences", { toolLoading: "always" });
      const { create } = await setup(h);
      const chat = await create();
      const extension = await ownerPhone(h, "Browser", { name: "Chrome", platform: "chrome", kind: "browser" }, "meta");
      await extension.client.call("link.browser.state", { enabled: true, mode: "all", browser: "Chrome 120", profile: "Work", version: "1.2", batchV1: true });

      const field = (autocomplete, ref) => ({ ref, role: "textbox", inputType: "text", autocomplete, name: autocomplete });
      const page = { ok: true, tabId: 7, url: "https://example.com/signup", title: "Sign up", text: "Your name", elements: [field("given-name", "e1"), field("family-name", "e2")] };
      const seen = new Set();
      const served = [];
      const serve = async (turn) => {
        let done = false;
        const running = turn.finally(() => (done = true));
        while (!done) {
          for (const ask of extension.parts.asks ?? []) {
            if (seen.has(ask.id)) continue;
            seen.add(ask.id);
            served.push(ask.tool);
            const result = ask.tool === "browser_batch" ? { ok: true, verified: true, completedSteps: 2, tabId: 7, results: [{ ok: true }, { ok: true }] } : page;
            await extension.client.call("link.browser.answer", ask.id, { ok: true, result });
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return running;
      };
      for (const step of ["Read the form.", "Fill the form.", "Read it again."]) await serve(h.turn(chat, step));

      h.keep("served", served);
      const answers = h.model.asked.map((each) => resultOf(each.body)).filter((said) => said !== null);
      h.keep("answered", answers.map((said) => ({ bindings: /formBindings"?:\s*(\[[^\]]*\])/.exec(said)?.[1] ?? null, start: said.slice(0, 80) })));
      const { automation } = await h.raw("workspaceStats");
      h.keep("counted", {
        calls: automation.calls, operations: automation.operations, failures: automation.failures, verified: automation.verified,
        byTool: Object.keys(automation.byTool).map((tool) => [tool, automation.byTool[tool].calls, automation.byTool[tool].failures]),
        byAction: automation.byAction,
      });
    }),
  },
];
