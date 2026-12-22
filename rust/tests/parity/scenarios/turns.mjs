// Exercise both engines through a paired phone. Inspect what left the gateway as well as
// what came back to the phone. Background titles race the reply on both hosts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, himalayaPath } from "../../../../desktop/desktop/himalaya.mjs";
import { resultOf } from "../model.mjs";
import { memberPhone, ownerPhone, scene } from "../team-lib.mjs";

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const content = (message) => typeof message.content === "string" ? message.content : message.content.map(part => part.text ?? "").join("");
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
      const { create } = await setup(h);
      const id = await create("Prompt test");
      await h.turn(id, "Describe the transport.");
      const [{ body }] = h.model.asked;
      const system = body.messages.filter(m => m.role === "system").map(content).join("\n");
      const transport = system.match(/Transport: [^.\n]+\./)?.[0];
      h.keep("transport", transport);
      h.keep("offered", body.tools.map(nameOf).sort());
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
      h.keep("requests", h.model.asked.length);
      assert.equal(messages.at(-1)?.text, "Amber.");
      assert.ok(h.model.asked.length >= 3);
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
      const end = await h.until(() => h.parts.runs?.find(run => run.id === active.id && run.status !== "Working"),
        "the steered run to finish", 45000);
      const messages = await transcript(h, id);
      const added = messages.find(m => m.text === "Choose green.");
      h.keep("same run", added?.steeredRunId === active.id);
      h.keep("outcome", { status: end.status, final: messages.at(-1)?.text, requests: h.model.asked.length });
      assert.equal(added?.steeredRunId, active.id);
      assert.equal(end.status, "Completed");
      assert.equal(messages.at(-1).text, "Green.");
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
    model: text => title(text) ? "Compaction" : "Hello.",
    async run(h) {
      const { create } = await setup(h);
      await h.raw("setPreferences", { autoCompactPercent: 70, compactKeepPercent: 10 });
      const chat = await create("Compaction");
      await h.turn(chat, "Hi");
      const compaction = await h.until(() => engineSettings(h.host.root)?.compaction, "the engine's compaction setting");
      h.keep("compaction", compaction);
      assert.equal(compaction.buffer, "30%");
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
