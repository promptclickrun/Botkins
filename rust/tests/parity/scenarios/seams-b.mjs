// Places where one part of the host has to reach another: what the window does with spaces and the
// link, goals and the bot that watches the person, and what the parts of the work tell each other.
// Every name and value here is made up, and nothing leaves this computer.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL } from "../model.mjs";

/** Adds a bot and answers it as the phone is sent it. */
const bot = async (h, name) => {
  await h.raw("addBot", { name, role: "Helps", instructions: "You help.", color: "blue" });
  return h.until(() => h.parts.bots?.find((one) => one.name === name), "the bot " + name);
};
const nameOf = (h, id) => h.parts.bots?.find((one) => one.id === id)?.name ?? null;

/** A workflow of these steps, one after the other, run by hand. Answers its run once it ends. */
const ran = async (h, name, steps) => {
  const nodes = [{ id: "start", kind: "trigger", triggerKind: "manual" }, ...steps.map(([id, config]) => ({ id, kind: "output", config }))];
  const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id }));
  const made = await h.raw("workflowCreate", { name, nodes, edges });
  const run = await h.raw("workflowRun", made.id);
  return h.until(() => h.parts.workflowRuns?.find((one) => one.id === run.id && !["running", "queued"].includes(one.status)), "the run of " + name);
};
/** How each step of a run ended and what it said of itself. */
const said = (run) => [run.status, Object.entries(run.nodeStates ?? {}).map(([id, state]) => [id, state.status, state.summary ?? state.error ?? null])];

export default [
  {
    name: "a space the window makes is pinned, and read with what the link adds",
    async run(h) {
      const id = await h.host.call("spaces.create", [{ name: "Garden" }]);
      await h.until(() => h.parts.spaces?.some((one) => one.name === "Garden"), "the space");
      await h.sleep(1000);
      await h.part("spaces", () => true, (list) => list.map((one) => [one.name, one.pinned === true]));
      const read = await h.host.call("spaces.read", [id]);
      h.keep("what the window is sent", Object.keys(read).sort());
      await h.host.call("spaces.remove", [id]);
      await h.part("spaces", (list) => !list.some((one) => one.name === "Garden"), (list) => list.map((one) => one.name));
    },
  },
  {
    name: "a goal the window makes goes to the bot that watches the person",
    model: () => "Nothing to report.",
    async run(h) {
      await bot(h, "Ada");
      const watcher = await bot(h, "Bea");
      await h.raw("setBotProactive", watcher.id, { setUp: true, enabled: true, watch: ["context"], people: { owner: { on: true, notify: false } }, sweepHours: 0 });
      await h.until(() => h.parts.proactive?.bots?.[watcher.id]?.enabled === true, "the agent");
      const goal = await h.host.call("goalCreate", [{ title: "Sleep better" }]);
      h.keep("whose goal it is", nameOf(h, goal.botId));
    },
  },
  {
    name: "a workflow's steps work on the Task Board: a task made, noted, moved on in its pipeline and handed over",
    async run(h) {
      await bot(h, "Ada");
      const pipeline = await h.raw("saveTaskPipeline", { name: "Garden", stages: [{ name: "Plan", mappedStatus: "later" }, { name: "Dig", mappedStatus: "later" }] });
      const task = "{{taskId}}";
      const run = await ran(h, "Board work", [
        ["make", { destination: "task", action: "create", title: "Water", template: "The beds.", assignee: "Ada", pipelineId: pipeline.id }],
        ["note", { destination: "task", action: "note", taskId: task, template: "The soil is dry.", noteKind: "finding" }],
        ["dig", { destination: "task", action: "move", taskId: task, stageId: "dig", status: "later" }],
        ["hand", { destination: "task", action: "assign", taskId: task, assignee: "owner" }],
        ["finish", { destination: "task", action: "move", taskId: task, status: "done" }],
      ]);
      h.keep("the run", said(run));
      await h.sleep(500);
      const made = h.parts.tasks?.find((one) => one.title === "Water");
      h.keep("the task", made && [made.status, made.stageId ?? null, made.assignee ?? null, made.createdBy?.startsWith("workflow:") ?? null]);
      h.keep("its notes", made && (await h.raw("taskNotes", made.id)).map((note) => [note.kind, note.text, note.by, note.author ?? null, note.taskTitle]));
    },
  },
  {
    name: "a workflow's gated step asks the Decision model whether it has to run",
    // Sure that the first note needs nothing, and that the second does.
    model: Object.assign(() => "Done.", { decide: (body) => ({ needs_step: { noul: JSON.parse(body.state.inputs).note === "nothing new" ? 0.05 : 0.95 } }) }),
    async run(h) {
      await bot(h, "Ada");
      await h.try("setModel", "decision", null, { provider: "openai-api", model: MODEL });
      const config = { botName: "Ada", prompt: "Look at {{note}}.", gate: { question: "Is there anything to do?" } };
      const nodes = [{ id: "start", kind: "trigger", triggerKind: "manual" }, { id: "look", kind: "agent", config }];
      const made = await h.raw("workflowCreate", { name: "Watch", nodes, edges: [{ from: "start", to: "look" }] });
      for (const note of ["nothing new", "a leak in the shed"]) {
        const run = await h.raw("workflowRun", made.id, { inputs: { note } });
        const ended = await h.until(() => h.parts.workflowRuns?.find((one) => one.id === run.id && !["running", "queued"].includes(one.status)), "the run with " + note);
        h.keep("the run with " + note, [ended.status, Object.entries(ended.steps ?? {}).map(([id, step]) => [id, step.status, step.summary ?? step.error ?? null, step.decision ?? null])]);
        h.keep("turns the model was asked for", h.model.asked.filter((one) => !one.last.startsWith("<conversation>")).length);
      }
      h.keep("what the Decision model was asked", h.model.decided.map((body) => [body.model, body.state, body.questions]));
      await h.sleep(3000);
      h.keep("titles the model was asked for", h.model.asked.filter((one) => one.last.startsWith("<conversation>")).map((one) => one.last));
      const report = await h.host.call("usage", [1]);
      h.keep("what the usage report says of the Decision model", report.decisions ?? null);
    },
  },
  {
    name: "a task that runs a script command is saved only with the person's yes, and runs it without a model",
    model: (text, body) => {
      const found = body.tools?.find((one) => one.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === "task_create");
      if (!found || !text.includes("Make the task.")) return "Nothing.";
      if (!found) return "No task tool: " + body.tools?.map((one) => one.function.name).join(" ");
      return body.messages.at(-1)?.role === "tool" ? "Done." : { tools: [{ name: found.function.name, arguments: { title: "Greet", details: "/greet the shed", assignee: "Ada", status: "later" } }] };
    },
    async run(h) {
      const ada = await bot(h, "Ada");
      await h.raw("skills.saveScript", { name: "greet", description: "Says hello", script: "echo \"hello $BOTKINS_ARGS\"\n" });
      const made = await h.raw("createChat", ada.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      const card = () => h.parts.live?.requests?.find((one) => one.chatId === chat);
      // A new chat's title is asked for on the side, whenever it comes: only the turn's own requests count.
      const turns = () => h.model.asked.filter((one) => !one.last.startsWith("<conversation>"));
      for (const answer of ["deny", "approve"]) {
        const before = turns().length;
        await h.raw("send", chat, "Make the task.");
        const asked = await h.until(() => card() || turns().length > before + 1, "the card", 30000);
        h.keep("the card to " + answer, [asked.kind ?? null, asked.title ?? null, asked.detail ?? null]);
        if (asked.id) await h.raw("respond", asked.id, { action: answer, reviewed: true });
        await h.idle(chat);
        await h.sleep(500);
        const told = turns().at(-1).body.messages.at(-1);
        h.keep("what the bot was told after " + answer, told?.role === "tool" ? /declined/.test(JSON.stringify(told.content)) : null);
        h.keep("tasks after " + answer, (h.parts.tasks ?? []).map((one) => [one.title, one.status, one.botId === ada.id]));
      }
      const task = h.parts.tasks?.find((one) => one.title === "Greet");
      if (!task) return;
      const asked = turns().length;
      await h.host.call("startTask", [task.id]);
      // The command ran by itself: its words are the result, and then the bot that made the task reviews it.
      const done = await h.until(() => h.parts.tasks?.find((one) => one.id === task.id && one.result), "the task's result", 60000);
      await h.sleep(3000);
      h.keep("the task", [done.status, done.result]);
      h.keep("requests of the model since", turns().slice(asked).map((one) => one.last.includes("ready for your review")));
      const own = (await h.raw("link.messages", done.chatId, 1e6, 50)).messages;
      h.keep("its chat", own.map((message) => [message.role, message.text]));
    },
  },
  {
    name: "a task a bot hands to another is shown on the step of the call that made it",
    model: (text, body) => {
      const found = body.tools?.find((one) => one.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === "task_create");
      if (!found || !text.includes("Hand it over.")) return "Nothing.";
      return body.messages.at(-1)?.role === "tool" ? "Done." : { tools: [{ name: found.function.name, arguments: { title: "Water the beds", assignee: "Bea", status: "later" } }] };
    },
    async run(h) {
      const ada = await bot(h, "Ada");
      await bot(h, "Bea");
      const made = await h.raw("createChat", ada.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      await h.raw("send", chat, "Hand it over.");
      await h.until(() => h.parts.tasks?.length, "the task", 30000);
      await h.idle(chat);
      await h.sleep(500);
      // The window is sent the run whole: its steps, and the card of what it handed on.
      const { runs } = await h.host.call("snapshot", []);
      const run = runs.find((one) => one.chatId === chat);
      const steps = (run.steps ?? []).map((one) => [one.id, one.name]);
      h.keep("the call's step", steps.map(([, name]) => name));
      h.keep("the card", (run.taskHandoffs ?? []).map((one) => [one.title, one.status, one.toolCallId === undefined ? null : steps.findIndex(([id]) => id === one.toolCallId)]));
    },
  },
  {
    name: "a task pipeline is kept as a workflow: made, renamed and removed",
    async run(h) {
      const fields = { name: "Garden", stages: [{ name: "Plan", mappedStatus: "later" }, { name: "Dig", mappedStatus: "later" }] };
      const made = await h.raw("saveTaskPipeline", fields);
      h.keep("what saving answers", made);
      await h.sleep(500);
      const kept = () => (h.parts.workflows ?? []).filter((one) => one.id === made.id);
      h.keep("the workflow", kept());
      await h.raw("saveTaskPipeline", { ...fields, id: made.id, name: "Allotment", description: "Outside." });
      await h.sleep(500);
      h.keep("renamed", kept());
      await h.try("workflowRun", made.id);
      await h.try("saveTaskPipeline", { id: made.id, name: "  ", stages: fields.stages });
      await h.try("removeTaskPipeline", made.id);
      await h.sleep(500);
      h.keep("removed", kept());
    },
  },
  {
    name: "a provider the person switched off answers nothing",
    model: () => "ok",
    async run(h) {
      const ada = await bot(h, "Ada");
      const made = await h.raw("createChat", ada.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      // Another one has to be on before this one can be switched off.
      await h.try("setProviderEnabled", "openrouter", true);
      await h.try("setProviderEnabled", "openai-api", false);
      await h.try("send", chat, "Hello");
      await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status !== "Working"), "the run to end", 30000);
      await h.idle(chat);
      const { messages } = await h.raw("link.messages", chat, 1e6, 50);
      h.keep("what was said", messages.map((message) => [message.role, message.text ?? null]));
      const run = h.parts.runs.find((one) => one.chatId === chat);
      h.keep("how the run ended", [run.status, run.detail ?? null, run.ending ?? null]);
      h.keep("how often the model was asked", h.model.asked.length);
    },
  },
  {
    name: "a job's setup commands run under the computer's watch, and are listed with its other commands",
    model: () => "The job is finished.",
    async run(h) {
      const ada = await bot(h, "Ada");
      const repo = join(h.host.root, "home", "work", "garden");
      mkdirSync(join(repo, ".botkins"), { recursive: true });
      // One date, so the commit is the same one on both hosts.
      const none = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
      const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, ...none } });
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, ".botkins", "worktrees.json"), JSON.stringify({ setup: ["echo made > .setup-made"], branch: "parity/{topic}" }));
      git("add", "-A");
      git("commit", "-q", "-m", "Base");
      const project = await h.call("createProject", { name: "Garden", folder: repo });
      const setup = await h.call("projectJobSetup", project);
      await h.call("approveJobSetup", project, undefined, setup.hash);
      const [chat] = await h.call("startProjectJob", project, { botIds: [ada.id], prompt: "Look at the garden", where: "worktree" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status !== "Working"), "the job's reply", 30000);
      await h.idle(chat);
      const { jobs } = await h.host.call("hostResources", []);
      // The ids are written as hashes, which differ with the ids.
      h.keep("the commands listed", jobs.map(({ tool, kind, state, project, bot, chat, botName }) => ({ tool, kind, state, whose: [!!project, !!bot, !!chat, botName] })));
    },
  },
];
