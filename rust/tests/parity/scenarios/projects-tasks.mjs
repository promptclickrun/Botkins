// Projects, the Task Board, to-dos, files, the router, external agents and GitHub calls without a sign-in.
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resultOf } from "../model.mjs";
import { memberPhone, scene } from "../team-lib.mjs";

// The GitHub CLI is a stand-in that never reaches GitHub (fixtures/gh), first in PATH for both hosts.
const FAKE_GH = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const GH_ENV = { PATH: FAKE_GH + ":" + process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" };
// A repository on this disk that the stand-in for gh clones from (read only, the same for both hosts).
const CLONE_SOURCE = (() => {
  const dir = mkdtempSync(join(tmpdir(), "bk-parity-source-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "Parity", GIT_AUTHOR_EMAIL: "parity@example.com", GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_NAME: "Parity", GIT_COMMITTER_EMAIL: "parity@example.com", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z", GIT_CONFIG_GLOBAL: "/dev/null" };
  const run = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  run("init", "-q", "-b", "main");
  writeFileSync(join(dir, "base.txt"), "from the source\n");
  run("add", "-A");
  run("commit", "-q", "-m", "Source");
  return dir;
})();
// Both hosts' git processes get the same author and times, so a commit has the same id on both.
const GIT_ENV = { GIT_AUTHOR_NAME: "Parity", GIT_AUTHOR_EMAIL: "parity@example.com", GIT_COMMITTER_NAME: "Parity", GIT_COMMITTER_EMAIL: "parity@example.com", GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" };
// What the model was asked, without the requests that name a chat (they come when they come) and without the clock.
const asked = (h) => h.model.asked.map((one) => one.last).filter((line) => !/Reply with the title/.test(line)).map((line) => line.replace(/local time: [^\]]*/g, "local time: <time>").replace(/, \d+:\d\d [AP]M[^:\]]*:/g, ", <time>:"));
/** A call as this computer's own window makes it, kept with its answer or refusal. */
const own = async (h, method, ...args) => {
  let said;
  try {
    said = { ok: (await h.host.call(method, args)) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("own " + method, said);
  return said.ok;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
const folder = (h, ...names) => {
  const dir = join(h.host.root, "home", "work", ...names);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const scenarios = [
  {
    name: "projects: made, changed, removed",
    async run(h) {
      const a = folder(h, "alpha");
      const b = folder(h, "beta");
      const id = await h.call("createProject", { name: "Alpha", description: "First", color: "teal" });
      await h.part("projects", (list) => list.length === 1);
      await h.try("createProject", { name: "" });
      await h.try("createProject", { name: "x".repeat(61) });
      await h.try("createProject", { name: "Bad", folder: "relative/dir" });
      await h.try("createProject", { name: "Bad", description: "d".repeat(2001) });
      await h.try("updateProject", id, { color: "nope" });
      await h.try("updateProject", id, { mode: "weird" });
      await h.try("updateProject", id, { size: 3 });
      await h.try("updateProject", id, { shipBypassRules: "yes" });
      await h.call("updateProject", id, { description: "Second", color: null, mode: "plan" });
      await h.call("renameProject", id, "Alpha two");
      await h.try("renameProject", id, " ");
      await h.try("renameProject", "missing", "X");
      await h.try("updateProject", "missing", {});
      await h.call("addProjectFolder", a);
      await h.try("addProjectFolder", a);
      await h.try("addProjectFolder", "relative");
      await h.try("addProjectFolder", join(h.host.root, "nowhere"));
      await h.call("editProjectFolder", id, "add", b);
      await h.try("editProjectFolder", id, "add", b);
      await h.try("editProjectFolder", id, "add", "relative");
      await h.try("editProjectFolder", id, "sideways", b);
      await h.try("editProjectFolder", id, "remove", join(h.host.root, "not-there"));
      await h.call("editProjectFolder", id, "remove", b);
      await h.call("updateProject", id, { folder: b });
      await h.part("projects", (list) => list.find((one) => one.id === id)?.folders?.length === 1);
      await h.try("removeProject", "missing");
      await h.call("removeProject", id);
      await h.part("projects", (list) => !list.some((one) => one.id === id));
    },
  },
  {
    name: "to-dos, notebook and attached files of a project",
    async run(h) {
      const id = await h.call("createProject", { name: "Todos" });
      await h.try("addTodo", id, "");
      await h.try("addTodo", id, "x".repeat(501));
      await h.try("addTodo", "missing", "a");
      await h.try("addTodo", id, 5);
      const first = await h.call("addTodo", id, "  First thing  ");
      const second = await h.call("addTodo", id, "Second");
      const third = await h.call("addTodo", id, "x".repeat(500));
      await h.part("projects", (list) => list[0]?.todos.length === 3);
      await h.part("tasks", (list) => list.length === 3);
      await h.call("updateTodo", id, second, { done: true });
      await h.try("updateTodo", id, second, { done: "yes" });
      await h.try("updateTodo", id, second, { text: " " });
      await h.try("updateTodo", id, "missing", { done: true });
      await h.call("updateTodo", id, second, { done: false, text: "Second renamed" });
      await h.call("moveTodo", id, third, -1);
      await h.call("moveTodo", id, first, -1);
      await h.try("moveTodo", id, first, 2);
      await h.try("moveTodo", id, "missing", 1);
      await h.part("projects", (list) => list[0]?.todos[1]?.id === third && list[0].todos[2].text === "Second renamed");
      await h.part("tasks", (list) => list.some((task) => task.title === "Second renamed"));
      await h.call("deleteTodo", id, first);
      await h.try("deleteTodo", id, first);
      await h.part("projects", (list) => list[0]?.todos.length === 2);
      await h.part("tasks", (list) => list.length === 2);
      for (let i = 0; i < 3; i++) await h.call("addTodo", id, "item " + i);
      await h.part("projects", (list) => list[0]?.todos.length === 5);

      // Artifacts a person attached
      await h.call("projectArtifacts", id);
      await h.try("projectArtifacts", "missing");
      await h.try("addProjectArtifact", id, "nothing-like-this");
      await h.try("addProjectArtifact", "missing", "x");
      await h.call("removeProjectArtifact", id, "nothing-like-this");
      await h.try("removeProjectArtifact", "missing", "x");
      await h.try("artifacts.list");
      await h.try("artifacts.read", { id: "nothing" });
      await h.try("artifacts.read", "nothing");
      await h.try("artifacts.resolve", { chatId: "c", paths: [] });
      await h.try("artifacts.thumbnail", "nothing");
      await h.try("artifacts.saveMarkdown", "nothing", { version: "v", markdown: "# t" });

      // The notebook
      await h.call("projectNotebook", id);
      await h.try("projectNotebook", "missing");
      await h.try("projectNotebook", id, { view: "sideways" });
      await h.try("projectNotebook", id, { kind: "gossip" });
      await h.try("projectNotebook", id, { limit: 0 });
      await h.try("projectNotebook", id, { limit: 101 });
      await h.try("projectNotebook", id, { query: "q".repeat(201) });
      for (const view of ["overview", "journal", "wiki"]) await h.call("projectNotebook", id, { view });
      const empty = { kind: "decision", text: "" };
      await h.try("saveProjectNote", id, empty);
      await h.try("saveProjectNote", id, { kind: "decision", text: "t".repeat(601) });
      await h.try("saveProjectNote", id, { kind: "gossip", text: "hello" });
      await h.try("saveProjectNote", id, "text");
      await h.try("saveProjectNote", "missing", { kind: "decision", text: "x" });
      const note = await h.call("saveProjectNote", id, { kind: "decision", text: "Use Postgres.", topic: "database", branch: "main", pr: "https://example.com/pr/1", suggestWiki: true });
      const blocker = await h.call("saveProjectNote", id, { kind: "blocker", text: "Waiting for access.", topic: "access" });
      await h.call("saveProjectNote", id, { kind: "finding", text: "A fact.", replaces: note?.id });
      await h.call("projectNotebook", id, { view: "journal" });
      await h.call("projectNotebook", id, { kind: "blocker" });
      await h.call("projectNotebook", id, { query: "Postgres" });
      await h.call("projectNotebook", id, { topic: "access", limit: 5 });
      if (note?.id) await h.call("projectNotebook", id, { history: note.id });
      await h.try("resolveProjectNote", id, "nothing");
      await h.try("resolveProjectNote", id, "n".repeat(81));
      if (blocker?.id) {
        await h.try("resolveProjectNote", id, blocker.id, "r".repeat(201));
        await h.call("resolveProjectNote", id, blocker.id, "Done");
        await h.try("resolveProjectNote", id, blocker.id, "Done again");
        await own(h, "deleteNote", blocker.id);
        await own(h, "deleteNote", blocker.id);
      }
      await own(h, "deleteNote", "missing");
      await h.call("projectNotebook", id, { view: "journal" });
      await h.part("projects", (list) => list[0]?.todos.length === 5);
    },
  },
  {
    name: "tasks: made, edited, moved, limited and deleted",
    async run(h) {
      await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
      const project = await h.call("createProject", { name: "Board" });
      const find = (list, id) => list.find((task) => task.id === id);
      await h.try("saveTask", { title: "" });
      await h.try("saveTask", { title: "t".repeat(161) });
      await h.try("saveTask", { title: "ok", body: "b".repeat(100001) });
      await h.try("saveTask", { title: "ok", priority: "meh" });
      await h.try("saveTask", { title: "ok", kind: "story" });
      await h.try("saveTask", { title: "ok", review: "never" });
      await h.try("saveTask", { title: "ok", reviewRule: "some" });
      await h.try("saveTask", { title: "ok", status: "done" });
      await h.try("saveTask", { title: "ok", botId: "missing" });
      await h.try("saveTask", { title: "ok", projectId: "missing" });
      await h.try("saveTask", { title: "ok", parentId: "missing" });
      await h.try("saveTask", { title: "ok", dependsOn: "x" });
      await h.try("saveTask", { title: "ok", shipBypassRules: "yes" });
      await h.try("saveTask", { title: "ok", targetDate: "tomorrow" });
      await h.try("saveTask", "text");
      const one = await h.call("saveTask", { title: "  First task  ", body: "Do the first thing.", priority: "high", projectId: project, targetDate: "2030-01-15" });
      const epic = await h.call("saveTask", { title: "An epic", kind: "epic", body: "Plan" });
      const two = await h.call("saveTask", { title: "Second", parentId: epic, dependsOn: [one], botId: bot.id, status: "later" });
      await h.part("tasks", (list) => find(list, two) && find(list, epic) && find(list, one));
      await h.try("saveTask", { id: one, title: "First", dependsOn: [one] });
      await h.try("saveTask", { id: one, title: "First", dependsOn: [two] });
      await h.try("saveTask", { id: epic, title: "Epic", parentId: two });
      await h.try("saveTask", { id: "missing", title: "x" });
      await h.call("saveTask", { id: one, title: "First task, edited", body: "More detail.", priority: "urgent", reviewers: [{ kind: "person", id: "owner" }], reviewRule: "any" });
      await h.call("saveTask", { id: one, title: "First task, edited", orchestrator: { kind: "bot", id: bot.id }, shipBypassRules: true });
      await h.call("saveTask", { id: one, title: "First task, edited", shipBypassRules: null, targetDate: null, dependsOn: null });
      await h.part("tasks", (list) => find(list, one)?.title === "First task, edited" && !find(list, one).dependsOn && !find(list, one).shipBypassRules);
      // Lanes
      await h.try("moveTask", one, "working");
      await h.try("moveTask", one, "sideways");
      await h.try("moveTask", one, "done");
      await h.call("moveTask", one, "ready");
      await h.call("moveTask", one, "later", { note: "Not yet." });
      await h.call("moveTask", one, "blocked", { note: "Waiting." });
      await h.call("moveTask", one, "ready");
      await h.call("moveTask", one, "review");
      await h.call("moveTask", one, "done", { note: "Fine." });
      await h.call("moveTask", one, "ready", { note: "Again." });
      await h.try("moveTask", one, "done", { note: "n".repeat(4001) });
      await h.try("moveTask", "missing", "ready");
      await h.part("tasks", (list) => find(list, one)?.status === "ready");
      await h.part("tasks", (list) => find(list, two));
      // Reviews and updates
      await h.try("reviewTask", one, "approved");
      await h.try("reviewTask", one, "maybe");
      await h.try("reviewTask", "missing", "approved");
      await h.call("moveTask", one, "review");
      await h.try("reviewTask", one, "approved", "n".repeat(4001));
      await h.call("reviewTask", one, "changes_requested", "Please redo.");
      await h.call("moveTask", one, "review");
      await h.call("reviewTask", one, "approved", "Good.");
      await h.try("interjectTask", one, "");
      await h.try("interjectTask", one, "x".repeat(4001));
      await h.try("interjectTask", "", "hello");
      await h.try("interjectTask", one, "hello", { kind: "shout" });
      await h.try("interjectTask", "missing", "hello");
      await h.call("interjectTask", one, "A note for later.");
      await h.call("interjectTask", one, "Actually, do it differently.", { kind: "correction" });
      await h.call("taskNotes", one);
      await h.try("taskNotes", "missing");
      await h.part("tasks", (list) => find(list, one)?.updates?.some((update) => update.kind === "correction") && find(list, one).status === "done");
      // Starts that are refused
      await h.try("startTask", "missing");
      await h.try("startTask", epic);
      await h.try("startTask", one);
      // Deletion
      await h.call("deleteTask", epic);
      await h.try("deleteTask", epic);
      await h.part("tasks", (list) => !find(list, epic) && find(list, two) && !find(list, two).parentId);
      await h.call("deleteTask", two);
      await h.call("deleteTask", one);
      await h.part("tasks", (list) => list.length === 0);
    },
  },
  {
    name: "tasks: started with the scripted model",
    model: (text) => (/title/i.test(text) ? "A task chat" : "I finished the work: all done."),
    async run(h) {
      await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
      const project = await h.call("createProject", { name: "Board" });
      const find = (list, id) => list.find((task) => task.id === id);
      const task = await h.call("saveTask", { title: "Write the report", body: "A short report.", botId: bot.id, projectId: project });
      await h.try("startTask", task);
      await h.part("tasks", (list) => ["review", "blocked"].includes(find(list, task)?.status), (list) => find(list, task));
      h.keep("asked", asked(h));
      await h.call("interjectTask", task, "One more thing.");
      await h.call("taskNotes", task);
      await h.try("reviewTask", task, "changes_requested", "Add a summary.");
      // The JavaScript host starts a Ready task on its next five-second pass, the Rust host as soon as it is Ready.
      await h.until(() => ["ready", "working", "review"].includes(find(h.parts.tasks, task)?.status));
      await h.raw("startTask", task).catch(() => {});
      await h.part("tasks", (list) => find(list, task)?.status === "review" && find(list, task).history.length >= 6, (list) => find(list, task));
      await h.try("reviewTask", task, "approved", "Good work.");
      await h.part("tasks", (list) => find(list, task)?.status === "done", (list) => find(list, task));
      h.keep("asked again", asked(h));
      await h.try("startTask", task);
      await h.part("tasks", (list) => find(list, task)?.status === "review" && find(list, task).history.length >= 9, (list) => find(list, task));
      await h.try("deleteTask", task);
      await h.part("tasks", (list) => !find(list, task));
    },
  },
  {
    name: "pipelines: saved, bound, moved and decided",
    async run(h) {
      const find = (list, id) => list.find((task) => task.id === id);
      const project = await h.call("createProject", { name: "Piped" });
      const other = await h.call("createProject", { name: "Other" });
      await h.call("taskPipelines");
      await h.call("taskPipelines", project);
      await h.try("taskPipelines", "x".repeat(201));
      const stage = (name, extra = {}) => ({ name, mappedStatus: "working", entryAction: { kind: "none" }, exitGate: { kind: "person_approval" }, ...extra });
      await h.try("saveTaskPipeline", null);
      await h.try("saveTaskPipeline", { name: "", stages: [stage("A")] });
      await h.try("saveTaskPipeline", { name: "n".repeat(81), stages: [stage("A")] });
      await h.try("saveTaskPipeline", { name: "None", stages: [] });
      await h.try("saveTaskPipeline", { name: "Many", stages: Array.from({ length: 13 }, (_, i) => stage("S" + i)) });
      await h.try("saveTaskPipeline", { name: "Bad", stages: [stage("")] });
      await h.try("saveTaskPipeline", { name: "Bad", stages: [stage("A", { mappedStatus: "elsewhere" })] });
      await h.try("saveTaskPipeline", { name: "Bad", stages: [stage("A", { entryAction: { kind: "dance" } })] });
      await h.try("saveTaskPipeline", { name: "Bad", stages: [stage("A", { exitGate: { kind: "never" } })] });
      await h.try("saveTaskPipeline", { name: "Bad", stages: [stage("A", { exitGate: { kind: "auto", sendBackTo: "z" } })] });
      await h.try("saveTaskPipeline", { name: "Bad", projectId: "missing", stages: [stage("A")] });
      const saved = await h.call("saveTaskPipeline", {
        name: "Review flow",
        description: "A flow for checks.",
        stages: [
          stage("Draft", { id: "Draft!" }),
          stage("Check", { mappedStatus: "review", entryAction: { kind: "review" }, exitGate: { kind: "reviewers_any", sendBackTo: "draft" } }),
          stage("Draft", { entryAction: { kind: "run", actor: "orchestrator", where: "chat", prompt: "  Write it.  " }, exitGate: "auto" }),
        ],
      });
      const mine = saved?.id;
      await h.call("saveTaskPipeline", { id: mine, name: "Review flow 2", stages: [stage("Only", { mappedStatus: "later", exitGate: { kind: "person_approval" } }), stage("Next", { exitGate: { kind: "auto" } })] });
      await h.try("saveTaskPipeline", { id: "missing", name: "x", stages: [stage("A")] });
      await h.call("saveTaskPipeline", { id: "builtin:software", name: "Software copy", stages: [stage("A")] });
      await h.call("taskPipelines", project);
      await h.try("deleteTaskPipeline", "builtin:software");
      await h.try("deleteTaskPipeline", "missing");
      // Binding
      await h.try("setProjectPipeline", project, "missing");
      await h.try("setProjectPipeline", "missing", mine);
      await h.call("setProjectPipeline", project, mine);
      await h.call("setProjectPipeline", other, "builtin:software");
      await h.call("setProjectPipeline", other, null);
      await h.try("setProjectShipBypassRules", project, "yes");
      await h.try("setProjectShipBypassRules", "missing", true);
      await h.call("setProjectShipBypassRules", project, true);
      await h.call("setProjectShipBypassRules", project, false);
      await h.part("projects", (list) => list.find((one) => one.id === project)?.defaultPipelineId === mine && !list.find((one) => one.id === project).shipBypassRules);
      // A task made in the project joins the pipeline
      const task = await h.call("saveTask", { title: "Piped task", projectId: project, status: "ready" });
      await h.part("tasks", (list) => find(list, task)?.stageId, (list) => find(list, task));
      await h.try("moveTaskStage", task, "missing");
      await h.try("moveTaskStage", "missing", "only");
      await h.try("moveTaskStage", task, "x".repeat(201));
      await h.try("moveTaskStage", task, "next", "n".repeat(4001));
      await h.try("taskStageGate", task, "ship");
      await h.try("taskStageGate", task, "maybe");
      await h.try("taskStageGate", task, "approve", "n".repeat(4001));
      await h.try("taskStageGate", "missing", "approve");
      await h.try("taskStageGate", task, "approve", "Looks fine.");
      await h.call("moveTaskStage", task, "next");
      await h.part("tasks", (list) => find(list, task)?.stageId === "next" && find(list, task).stageHistory.length >= 3, (list) => find(list, task));
      await h.call("moveTaskStage", task, "only", "Back to the start.");
      await h.part("tasks", (list) => find(list, task)?.stageId === "only" && find(list, task).stageHistory.length >= 3, (list) => find(list, task));
      await h.try("saveTask", { id: task, title: "Piped task", pipelineId: "missing" });
      await h.try("setTaskPipeline", task, "missing");
      await h.try("setTaskPipeline", "missing", mine);
      await h.call("setTaskPipeline", task, null);
      await h.part("tasks", (list) => !find(list, task)?.pipelineId, (list) => find(list, task));
      await h.call("setTaskPipeline", task, "builtin:software");
      await h.part("tasks", (list) => find(list, task)?.pipelineId === "builtin:software", (list) => find(list, task));
      await h.try("setTaskPipeline", task, "builtin:software");
      // An Epic binds a pipeline, and its tasks follow
      const epic = await h.call("saveTask", { title: "Epic", kind: "epic" });
      await h.call("setTaskPipeline", epic, mine);
      const child = await h.call("saveTask", { title: "Child", parentId: epic });
      await h.part("tasks", (list) => find(list, child)?.pipelineId === mine, (list) => find(list, child));
      await h.call("deleteTaskPipeline", mine);
      await h.part("tasks", (list) => !find(list, child)?.pipelineId && !find(list, epic)?.pipelineId, (list) => [find(list, child), find(list, epic)]);
      await h.part("projects", (list) => !list.find((one) => one.id === project)?.defaultPipelineId);
      await h.call("taskPipelines");
    },
  },
  {
    name: "coordinator, brief, project chat and threads",
    model: (text) => (/Reply with the title/.test(text) ? "Thread one" : "On it: the thread is done."),
    async run(h) {
      const bots = {};
      for (const [name, color] of [["Ada", "blue"], ["Bob", "green"], ["Cy", "pink"]]) {
        await h.raw("addBot", { name, role: "Helper " + name, instructions: "You help.", color });
        bots[name] = await h.until(() => h.parts.bots?.find((one) => one.name === name), "the bot " + name);
      }
      const project = await h.call("createProject", { name: "Coordinated", description: "A project with a coordinator." });
      const bare = await h.call("createProject", { name: "Bare" });
      // The coordinator
      await h.try("setProjectCoordinator", project, { botId: "missing" });
      await h.try("setProjectCoordinator", project, { botId: bots.Ada.id, thinking: "extreme" });
      await h.try("setProjectCoordinator", project, { botId: bots.Ada.id, model: { model: "" } });
      await h.try("setProjectCoordinator", project, { botId: bots.Ada.id, routing: { sensitivity: "wild" } });
      await h.try("setProjectCoordinator", project, { botId: "" });
      await h.try("setProjectCoordinator", "missing", { botId: bots.Ada.id });
      await h.try("setProjectCoordinator", project, 5);
      await h.call("setProjectCoordinator", project, { botId: bots.Ada.id, thinking: "high", model: { model: "botkins-test-model", provider: "openai-api" }, routing: { sensitivity: "balanced", gateWakes: true } });
      await h.part("projects", (list) => list.find((one) => one.id === project)?.coordinator?.botId === bots.Ada.id);
      await h.call("setProjectCoordinator", project, { botId: bots.Bob.id });
      await h.call("setProjectCoordinator", bare, null);
      // The brief
      await h.call("projectBrief", project);
      await h.try("projectBrief", "missing");
      await h.try("setProjectBrief", project, 5);
      await h.try("setProjectBrief", project, "b".repeat(20001));
      await h.try("setProjectBrief", "missing", "x");
      await h.call("setProjectBrief", project, "  Goals:\r\n- one\r\n- two  ");
      await h.call("projectBrief", project);
      await h.call("setProjectBrief", project, "b".repeat(20000));
      await h.call("setProjectBrief", project, "   ");
      await h.call("projectBrief", project);
      await h.call("setProjectBrief", project, "Final brief.");
      await h.part("projects", (list) => list.find((one) => one.id === project)?.brief?.text === "Final brief.");
      // The project's own chat
      await h.try("projectChat", "missing");
      await h.try("projectChat", project, "missing");
      const chat = await h.call("projectChat", project, bots.Ada.id);
      await h.call("projectChat", project, bots.Cy.id);
      await h.part("chats", (list) => list.some((one) => one.id === chat), (list) => list.find((one) => one.id === chat));
      await h.call("chatProjectFolder", chat);
      await h.try("chatProjectFolder", "missing");
      // Chats in a project
      await h.try("startProjectChat", [], project);
      await h.try("startProjectChat", [bots.Ada.id], "missing");
      await h.try("startProjectChat", ["missing"], project);
      await h.try("startProjectChat", [bots.Ada.id], project, "weird");
      const plain = await h.call("startProjectChat", [bots.Ada.id], project, "plan");
      const group = await h.call("startProjectChat", [bots.Ada.id, bots.Bob.id], bare);
      await h.part("chats", (list) => list.some((one) => one.id === plain) && list.some((one) => one.id === group), (list) => [list.find((one) => one.id === plain), list.find((one) => one.id === group)]);
      await h.call("chatProjectFolder", plain);
      await h.try("setChatProject", plain, project, "yolo");
      await h.try("setChatProject", chat, bare);
      await h.try("setChatFolder", plain, "/nowhere");
      // Threads
      await h.call("projectThreadStatus", project);
      await h.try("projectThreadStatus", "missing");
      await h.try("startProjectThread", project, { botId: bots.Ada.id, prompt: "" });
      await h.try("startProjectThread", project, { botId: bots.Ada.id, prompt: "p".repeat(32001) });
      await h.try("startProjectThread", project, { botId: bots.Ada.id, prompt: "Go", where: "moon" });
      await h.try("startProjectThread", project, { botId: "missing", prompt: "Go", where: "chat" });
      await h.try("startProjectThread", project, { prompt: "Go" });
      await h.try("startProjectThread", project, { botId: bots.Ada.id, prompt: "Go", where: "worktree" });
      const thread = await h.call("startProjectThread", project, { botId: bots.Bob.id, prompt: "Please do the thread work.", where: "chat", title: "Thread one" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === thread?.chatId && run.status !== "Working") && h.chat(thread?.chatId)?.title === "Thread one", "the thread's turn");
      // The thread's result card wakes the coordinator with a turn of its own.
      await h.until(() => h.model.asked.some((one) => /result card/.test(one.last)), "the coordinator's wake");
      const project_chat = await h.until(() => h.chat(chat), "the project chat");
      await h.idle(chat);
      await h.call("projectThreadStatus", project);
      await h.part("chats", (list) => list.some((one) => one.id === chat), (list) => list.find((one) => one.id === chat));
      h.keep("asked", asked(h));
      await h.call("removeProject", bare);
      await h.part("chats", (list) => list.find((one) => one.id === group) && !list.find((one) => one.id === group).projectId, (list) => list.find((one) => one.id === group));
    },
  },
  {
    name: "git: changes, diff and commit of a project folder",
    host: { env: GIT_ENV },
    async run(h) {
      const repo = folder(h, "repo");
      const plain = folder(h, "plain");
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
      writeFileSync(join(repo, "b.txt"), "bee\n");
      writeFileSync(join(repo, "keep.txt"), "keep\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "First");
      const project = await h.call("createProject", { name: "Repo", folder: repo });
      const unversioned = await h.call("createProject", { name: "Plain", folder: plain });
      const nowhere = await h.call("createProject", { name: "Nowhere" });
      await h.call("projectChanges", project);
      await h.call("projectChanges", unversioned);
      await h.try("projectChanges", nowhere);
      await h.try("projectChanges", "missing");
      await h.try("projectChanges", project, "/somewhere/else");
      await h.try("projectDiff", project, "a.txt");
      await h.try("projectDiff", nowhere, "a.txt");
      // Edits of every kind
      writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\nfour\n");
      git(repo, "rm", "-q", "b.txt");
      git(repo, "mv", "keep.txt", "kept.txt");
      writeFileSync(join(repo, "new.txt"), "new\nfile\n");
      writeFileSync(join(repo, "staged.txt"), "staged\n");
      git(repo, "add", "staged.txt");
      writeFileSync(join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3, 0]));
      mkdirSync(join(repo, "sub"));
      writeFileSync(join(repo, "sub", "deep.txt"), "deep\n");
      await h.call("projectChanges", project);
      await h.call("projectChanges", project, repo);
      for (const file of ["a.txt", "b.txt", "kept.txt", "new.txt", "staged.txt", "binary.bin", "sub/deep.txt", "missing.txt"]) await h.try("projectDiff", project, file);
      await h.try("projectDiff", project, "../outside.txt");
      await h.try("projectDiff", project, "/etc/passwd");
      await h.try("projectDiff", project, "");
      await h.try("projectDiff", project, 5);
      await h.try("projectDiff", project, "a.txt", "/somewhere/else");
      await h.call("projectDiff", unversioned, "x.txt").catch(() => {});
      // Commit
      await h.try("projectCommit", project, "");
      await h.try("projectCommit", project, "m".repeat(2001));
      await h.try("projectCommit", project, 5);
      await h.try("projectCommit", nowhere, "x");
      await h.try("projectCommit", unversioned, "not a repo");
      const hash = await h.call("projectCommit", project, "Edit everything");
      h.keep("log", git(repo, "log", "--format=%s%n%an <%ae>%n%ad", "-n", "1").trim().split("\n"));
      h.keep("status", git(repo, "status", "--porcelain=v1"));
      await h.try("projectCommit", project, "Nothing to commit");
      await h.call("projectChanges", project);
      h.keep("hash", hash);
      // A second folder
      const second = folder(h, "second");
      git(second, "init", "-q", "-b", "trunk");
      writeFileSync(join(second, "s.txt"), "s\n");
      await h.call("editProjectFolder", project, "add", second);
      await h.call("projectChanges", project, second);
      await h.try("projectCommit", project, "Second repo", second);
      await h.call("projectChanges", project, second);
    },
  },
  {
    name: "jobs: set up, started in a worktree, brought in and removed",
    host: { env: GIT_ENV },
    model: (text, body) => {
      if (/Reply with the title/.test(text)) return "A job";
      if (resultOf(body) !== null) return "The job is finished.";
      const file = /job two/i.test(text) ? "two.txt" : /job three/i.test(text) ? "three.txt" : "one.txt";
      return { tools: [{ name: "bash", arguments: { command: "echo " + file + " > " + file, description: "Writes a file" } }] };
    },
    async run(h) {
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      const repo = folder(h, "jobs-repo");
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "base.txt"), "base\n");
      mkdirSync(join(repo, ".botkins"));
      writeFileSync(join(repo, ".botkins", "worktrees.json"), JSON.stringify({ setup: ["echo made > .setup-made"], branch: "parity/{topic}" }));
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "Base");
      const project = await h.call("createProject", { name: "Jobs", folder: repo });
      const bare = await h.call("createProject", { name: "No folder" });
      const plain = await h.call("createProject", { name: "Plain", folder: folder(h, "jobs-plain") });
      const info = await h.call("projectJobSetup", project);
      await h.call("projectJobSetup", bare);
      await h.call("projectJobSetup", plain);
      await h.try("projectJobSetup", "missing");
      await h.try("projectJobSetup", project, "/somewhere/else");
      // Refusals before a start
      await h.try("startProjectJob", project, { botIds: [bot.id], prompt: "Job one", where: "worktree" });
      await h.try("startProjectJob", project, { botIds: [], prompt: "Job one" });
      await h.try("startProjectJob", project, { botIds: [bot.id], prompt: "" });
      await h.try("startProjectJob", project, { botIds: [bot.id], prompt: "x".repeat(32001) });
      await h.try("startProjectJob", project, { botIds: [bot.id], prompt: "Job one", mode: "weird" });
      await h.try("startProjectJob", project, { botIds: ["missing"], prompt: "Job one" });
      await h.try("startProjectJob", project, "text");
      await h.try("startProjectJob", bare, { botIds: [bot.id], prompt: "Job one", where: "worktree" });
      await h.try("startProjectJob", plain, { botIds: [bot.id], prompt: "Job one", where: "worktree" });
      await h.try("startProjectJob", project, { botIds: [bot.id, "other"], prompt: "Job one", where: "checkout" });
      await h.try("approveJobSetup", project, undefined, "nothex");
      await h.try("approveJobSetup", project, undefined, "abc123");
      await h.try("approveJobSetup", plain, undefined, "abc123");
      await h.try("approveJobSetup", "missing", undefined, "abc123");
      await h.call("approveJobSetup", project, undefined, info?.hash);
      await h.call("projectJobSetup", project);
      // A job that writes a file, then is brought in
      const [one] = await h.call("startProjectJob", project, { botIds: [bot.id], prompt: "Job one: write a file", where: "worktree", mode: "yolo" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === one && run.status !== "Working") && h.chat(one)?.title, "the first job");
      await h.idle(one);
      h.keep("job messages", (await h.raw("link.messages", one, 1e6, 50)).messages);
      await h.call("projectJobStatus", one);
      await h.try("projectJobStatus", "missing");
      await h.try("projectJobStatus", (await h.call("projectChat", project, bot.id)));
      await h.try("startJobTurn", one);
      await h.try("catchUpJob", "missing");
      await h.try("bringInJob", one, "m".repeat(2001));
      await h.try("bringInJob", one, 5);
      writeFileSync(join(repo, "dirty.txt"), "untracked is fine\n");
      writeFileSync(join(repo, "base.txt"), "changed in checkout\n");
      await h.call("projectJobStatus", one);
      await h.try("bringInJob", one, "Bring it");
      git(repo, "checkout", "-q", "--", "base.txt");
      await h.call("projectJobStatus", one);
      const brought = await h.call("bringInJob", one, "Bring in job one");
      h.keep("files", existsSync(join(repo, "one.txt")) && readFileSync(join(repo, "one.txt"), "utf8"));
      h.keep("setup file in checkout", existsSync(join(repo, ".setup-made")));
      h.keep("branches", git(repo, "branch", "--format=%(refname:short)").trim().split("\n").sort());
      h.keep("log", git(repo, "log", "--format=%s", "-n", "4").trim().split("\n"));
      h.keep("worktrees", git(repo, "worktree", "list").trim().split("\n").length);
      await h.call("projectJobStatus", one);
      await h.try("bringInJob", one);
      await h.try("removeJobWorktree", one);
      await h.try("catchUpJob", one);
      // A job that is removed, and one that waits behind a failed setup
      const [two] = await h.call("startProjectJob", project, { botIds: [bot.id], prompt: "Job two: more work", where: "worktree", mode: "yolo" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === two && run.status !== "Working"), "the second job");
      await h.idle(two);
      await h.call("projectJobStatus", two);
      await h.call("removeJobWorktree", two);
      await h.call("projectJobStatus", two);
      h.keep("branch two", git(repo, "log", "--format=%s", "parity/job-two-more-work").trim().split("\n"));
      await h.try("removeJobWorktree", two);
      await h.try("bringInJob", two);
      await h.try("startJobTurn", two);
      // The checkout moved on and clashes: the job cannot come in
      const [three] = await h.call("startProjectJob", project, { botIds: [bot.id], prompt: "Job three: third work", where: "worktree", mode: "yolo" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === three && run.status !== "Working"), "the third job");
      await h.idle(three);
      writeFileSync(join(repo, "three.txt"), "a clash\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "Clash");
      await h.call("projectJobStatus", three);
      await h.call("bringInJob", three);
      await h.call("catchUpJob", three);
      await h.until(() => h.model.asked.some((one) => /moved on since this job started/.test(one.last)), "the catch up prompt");
      await h.idle(three);
      const [four] = await h.call("startProjectJob", project, { botIds: [bot.id], prompt: "In the checkout: more", where: "checkout", mode: "yolo" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === four && run.status !== "Working"), "the fourth job");
      await h.idle(four);
    },
  },
  {
    name: "files and folders: places, list, find and folder browsing",
    host: { env: GIT_ENV },
    async run(h) {
      const repo = folder(h, "files-repo");
      git(repo, "init", "-q", "-b", "main");
      mkdirSync(join(repo, "src", "deep"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(repo, "README.md"), "# Readme\n");
      writeFileSync(join(repo, ".gitignore"), "ignored.log\nbuild/\n");
      writeFileSync(join(repo, "ignored.log"), "noise\n");
      writeFileSync(join(repo, "src", "main.rs"), "fn main() {}\n");
      writeFileSync(join(repo, "src", "deep", "main_two.rs"), "fn two() {}\n");
      writeFileSync(join(repo, "docs", "Guide.md"), "guide\n");
      writeFileSync(join(repo, "node_modules", "dep", "index.js"), "x\n");
      for (const name of ["a1.txt", "a2.txt", "a10.txt", "B.txt"]) writeFileSync(join(repo, "docs", name), name);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "Files");
      writeFileSync(join(repo, "untracked.txt"), "new\n");
      const plain = folder(h, "files-plain");
      mkdirSync(join(plain, "one"));
      mkdirSync(join(plain, ".hidden"));
      writeFileSync(join(plain, "note.txt"), "note\n");
      writeFileSync(join(plain, "Zed.txt"), "zed\n");
      const project = await h.call("createProject", { name: "Files", folder: repo });
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      const chatId = await h.call("projectChat", project, bot.id);
      await h.try("files.places", "missing");
      await h.try("files.places", "");
      await h.try("files.places");
      await h.call("files.places", chatId);
      await h.call("files.list", { chatId });
      await h.call("files.list", { chatId, path: join(repo, "docs") });
      await h.call("files.list", { chatId, path: join(repo, "docs"), limit: 2 });
      await h.call("files.list", { chatId, path: join(repo, "docs"), limit: 2, offset: 2 });
      await h.call("files.list", { chatId, path: join(repo, "docs"), limit: 2, after: { kind: "file", name: "a2.txt" } });
      await h.call("files.list", { chatId, path: join(repo, "docs"), after: { kind: "folder", name: "zzz" } });
      await h.call("files.list", { chatId, path: repo });
      await h.call("files.list", { chatId, path: plain });
      await h.call("files.list", { chatId, path: plain, prefetch: true });
      await h.try("files.list", { chatId, path: join(repo, "nope") });
      await h.try("files.list", { chatId, path: join(repo, "README.md") });
      await h.try("files.list", { chatId, path: "relative/path" });
      await h.try("files.list", { chatId, path: "~/Documents" });
      await h.try("files.list", { chatId, path: "/a/../b" });
      await h.try("files.list", { chatId, path: "//server/share" });
      await h.try("files.list", { chatId, path: "x".repeat(5000) });
      await h.try("files.list", { chatId: "missing" });
      await h.try("files.list", { chatId, limit: 0 });
      await h.try("files.list", { chatId, limit: 2001 });
      await h.try("files.list", { chatId, offset: -1 });
      await h.try("files.list", { chatId, prefetch: "yes" });
      await h.try("files.list", { chatId, after: { kind: "other", name: "x" } });
      await h.try("files.list", { chatId, after: { kind: "file", name: "a/b" } });
      await h.try("files.list", "text");
      await h.try("files.list", [chatId]);
      await h.try("files.list");
      await h.call("files.find", { chatId, query: "main" });
      await h.call("files.find", { chatId, query: "main", limit: 1 });
      await h.call("files.find", { chatId, query: "guide" });
      await h.call("files.find", { chatId, query: "src/deep" });
      await h.call("files.find", { chatId, query: "mrs" });
      await h.call("files.find", { chatId, query: "ignored" });
      await h.call("files.find", { chatId, query: "untracked" });
      await h.call("files.find", { chatId, query: "index" });
      await h.call("files.find", { chatId, query: "note", path: plain });
      await h.call("files.find", { chatId, query: "zed", path: plain });
      await h.call("files.find", { chatId, query: "hidden", path: plain });
      await h.call("files.find", { chatId, query: "nothing-matches-this" });
      await h.try("files.find", { chatId, query: "" });
      await h.try("files.find", { chatId, query: "   " });
      await h.try("files.find", { chatId, query: "x".repeat(201) });
      await h.try("files.find", { chatId, query: "main", limit: 0 });
      await h.try("files.find", { chatId, query: "main", limit: 201 });
      await h.try("files.find", { chatId, query: "main", path: "relative" });
      await h.try("files.find", { chatId, query: "main", path: join(repo, "gone") });
      await h.try("files.find", { chatId: "missing", query: "main" });
      await h.try("files.find", { query: "main" });
      await h.try("files.find");
      // The folder browser: only inside the home folder, no hidden folders
      const home = join(h.host.root, "home");
      await h.call("listFolders", home);
      await h.call("listFolders", join(home, "work"));
      await h.call("listFolders", plain);
      await h.call("listFolders", repo);
      await h.try("listFolders", join(plain, ".hidden"));
      await h.try("listFolders", join(plain, "note.txt"));
      await h.try("listFolders", join(plain, "gone"));
      await h.try("listFolders", "relative");
      await h.try("listFolders", "/");
      await h.try("listFolders", "/etc");
      await h.try("listFolders", "/a/../etc");
      await h.try("listFolders", 5);
    },
  },
  {
    name: "router and orchestration preview",
    async run(h) {
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      const project = await h.call("createProject", { name: "Routing" });
      await h.call("routerStatus");
      await h.call("routerStatus", "ignored");
      await h.try("setRouter");
      await h.try("setRouter", "text");
      await h.try("setRouter", []);
      await h.try("setRouter", {});
      await h.try("setRouter", { other: true });
      await h.try("setRouter", { enabled: "yes" });
      await h.try("setRouter", { preferPlan: 1 });
      await h.try("setRouter", { pool: "none" });
      await h.try("setRouter", { pool: new Array(49).fill({ provider: "openrouter", model: "a/b" }) });
      await h.try("setRouter", { pool: [null] });
      await h.try("setRouter", { pool: [{ provider: "bad provider", model: "a/b" }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "" }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "a/b", tier: "huge" }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "a/b", roles: [] }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "a/b", roles: ["fast", "x"] }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "a/b", roles: ["fast", "fast"] }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "a/b", source: "x".repeat(65) }] });
      await h.try("setRouter", { enabled: true });
      await h.call("routerStatus");
      await h.call("setRouter", { preferPlan: true });
      await h.call("routerStatus");
      await h.try("setRouter", { enabled: true, pool: [{ provider: "openrouter", model: "not/a-model", tier: "fast" }] });
      await h.try("setRouter", { pool: [{ provider: "openrouter", model: "not/a-model", roles: ["fast", "frontier"] }] });
      await h.call("routerStatus");
      await h.call("setRouter", { pool: [] });
      await h.call("setRouter", { enabled: false, preferPlan: false });
      await h.call("routerStatus");
      await h.try("setRouter", { edit: "text" });
      await h.try("setRouter", { edit: { provider: "openrouter" } });
      await h.try("setRouter", { edit: { provider: "openrouter", model: "a/b", roles: ["fast"], expect: { roles: ["fast"], enabled: "yes" } } });
      await h.try("setRouter", { edit: { provider: "openrouter", model: "a/b", roles: ["huge"], expect: { roles: [], enabled: false } } });
      await h.try("setRouter", { edit: { provider: "openrouter", model: "a/b", roles: ["fast"], expect: { roles: [], enabled: false } }, enabled: true });
      await h.try("setRouter", { edit: { provider: "openrouter", model: "a/b", roles: ["fast"], expect: { roles: [], enabled: false } } });
      await h.try("setRouter", { edit: { provider: "openrouter", model: "a/b", roles: ["fast"], expect: { roles: ["fast"], enabled: false, turnsOff: true } } });
      await h.call("routerStatus");
      // The preview of a dispatch
      await h.try("previewOrchestration", {});
      await h.try("previewOrchestration", { botId: bot.id });
      await h.try("previewOrchestration", { botId: bot.id, role: "reviewer" });
      await h.try("previewOrchestration", { role: "subagent", workType: "code" });
      await h.try("previewOrchestration", { effort: "high" });
      await h.try("previewOrchestration", { provider: "openrouter" });
      await h.try("previewOrchestration", { provider: "openrouter", model: "not/a-model" });
      await h.try("previewOrchestration", { rules: [] });
      await h.try("previewOrchestration", { botId: bot.id, rules: [{ id: "r1", workType: "code", defaultEffort: "low" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", workType: "code", preferredModel: "openrouter/some-model" }], workType: "code" });
      await h.try("previewOrchestration");
      await h.try("previewOrchestration", "text");
      await h.try("previewOrchestration", []);
      await h.try("previewOrchestration", { other: 1 });
      await h.try("previewOrchestration", { botId: 5 });
      await h.try("previewOrchestration", { role: "boss" });
      await h.try("previewOrchestration", { effort: "extreme" });
      await h.try("previewOrchestration", { rules: "none" });
      await h.try("previewOrchestration", { rules: [{ id: "r1" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", unknown: "x", defaultEffort: "low" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", defaultEffort: "low" }, { id: "r1", defaultEffort: "low" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", model: "a", family: "b", defaultEffort: "low" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", preferredModel: "nomodel" }] });
      await h.try("previewOrchestration", { rules: [{ id: "r1", defaultEffort: "low", allowedEfforts: ["high"] }] });
      await h.try("previewOrchestration", { rules: new Array(65).fill({ id: "r", defaultEffort: "low" }) });
      // A sample message through a project's routing: it needs a decision model, which isn't here
      await h.try("testProjectRouting", project, "Fix the build");
      await h.try("testProjectRouting", project, "Fix the build", { provider: "openrouter", model: "a/b" });
      await h.try("testProjectRouting", project, "");
      await h.try("testProjectRouting", project, "x".repeat(4001));
      await h.try("testProjectRouting", "missing", "Fix the build");
      await h.try("testProjectRouting", "", "Fix the build");
      await h.try("testProjectRouting", project, "Fix", { provider: "other", model: "a/b" });
      await h.try("testProjectRouting", project, "Fix", { provider: "openrouter", model: "bad model" });
      await h.try("testProjectRouting", project, "Fix", "text");
      await h.try("testProjectRouting");
    },
  },
  {
    name: "external agents: roles, invitations and refusals",
    async run(h) {
      // A code is a secret: its answer is kept without it.
      const hidden = (value) => (value && typeof value === "object" && "code" in value ? { ...value, code: typeof value.code === "string" && value.code.length > 8 ? "<a code>" : value.code } : value);
      const secretly = async (method, ...args) => {
        const said = await h.raw(method, ...args).then((ok) => ({ ok: hidden(ok) ?? null }), (error) => ({ error: error?.message ?? String(error) }));
        h.keep("secret " + method, said);
        return said.ok;
      };
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      await h.call("createProject", { name: "Agents" });
      await h.call("externalAgentsOverview");
      await h.try("externalAgentsOverview", 1);
      await h.try("externalAgentAudit");
      await h.try("externalAgentAudit", { limit: 5 });
      await h.try("externalAgentAudit", { principalId: "missing" });
      await h.try("externalAgentAudit", { before: 0 });
      await h.try("externalAgentAudit", { before: 1.5 });
      await h.try("externalAgentAudit", { limit: 0 });
      await h.try("externalAgentAudit", { limit: 501 });
      await h.try("externalAgentAudit", { other: 1 });
      await h.try("externalAgentAudit", "text");
      await h.try("externalAgentAudit", {}, {});
      // Templates and roles
      const policy = { bots: { view: { mode: "all", ids: [] }, send: { mode: "selected", ids: [bot.id] } }, resources: { chats: { mode: "all", actions: ["read"] }, wiki: { mode: "none", actions: [] } } };
      await h.try("externalAgentSaveRole");
      await h.try("externalAgentSaveRole", "text");
      await h.try("externalAgentSaveRole", { name: "" });
      await h.try("externalAgentSaveRole", { name: "x".repeat(61), policy });
      await h.try("externalAgentSaveRole", { name: "Two\nlines", policy });
      await h.try("externalAgentSaveRole", { name: "Reader", other: 1 });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: "all" });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { other: 1 } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { view: { mode: "weird" } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { view: { mode: "all", other: 1 } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { fly: { mode: "all" } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { view: { mode: "selected", ids: ["*"] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { view: { mode: "selected", ids: [""] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { bots: { view: { mode: "selected", ids: "a" } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { resources: { chats: { mode: "all", actions: ["run"] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { resources: { workflows: { mode: "all", actions: ["write"] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { resources: { things: { mode: "all" } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { resources: { chats: { mode: "all", actions: ["read"], other: 1 } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: "all" } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: { other: 1 } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: { bots: { x: [] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: { bots: { x: ["fly"] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: { resources: { things: ["a"] } } } });
      await h.try("externalAgentSaveRole", { name: "Reader", policy: { deny: { resources: { chats: "a" } } } });
      const saved = await h.call("externalAgentSaveRole", { name: "Reader", policy });
      await h.call("externalAgentSaveRole", { name: "  Denier  ", policy: { deny: { bots: { [bot.id]: ["send", "view"], "*": ["*"] }, resources: { chats: ["*"], wiki: ["a/b.md", "a/b.md"], tasks: [] } } } });
      await h.call("externalAgentSaveRole", { name: "Empty", policy: {} });
      await h.try("externalAgentSaveRole", { name: "Empty" });
      await h.call("externalAgentSaveRole", { id: saved.role.id, name: "Reader renamed", policy });
      await h.try("externalAgentSaveRole", { id: "missing", name: "Nobody", policy });
      await h.try("externalAgentSaveRole", { id: "x".repeat(161), name: "Long id", policy });
      await h.call("externalAgentsOverview");
      await h.try("externalAgentDeleteRole");
      await h.try("externalAgentDeleteRole", "");
      await h.try("externalAgentDeleteRole", "missing");
      await h.try("externalAgentDeleteRole", 5);
      await h.try("externalAgentDeleteRole", "a", "b");
      // Invitations
      await secretly("externalAgentCreateInvitation", 5);
      await secretly("externalAgentCreateInvitation", [], {});
      await secretly("externalAgentCreateInvitation", { other: 1 });
      await secretly("externalAgentCreateInvitation", { roleId: "" });
      await secretly("externalAgentCreateInvitation", { roleId: "missing" });
      await secretly("externalAgentCreateInvitation", { note: "x".repeat(201) });
      await secretly("externalAgentCreateInvitation", { note: "two\nlines" });
      await secretly("externalAgentCreateInvitation", { note: 5 });
      await secretly("externalAgentCreateInvitation", { ttlMs: 1000 });
      await secretly("externalAgentCreateInvitation", { ttlMs: 31 * 24 * 3600 * 1000 });
      await secretly("externalAgentCreateInvitation", { ttlMs: 1.5e6 });
      await secretly("externalAgentCreateInvitation", { setup: { client: "pigeon" } });
      await secretly("externalAgentCreateInvitation", { setup: { pickup: "now" } });
      await secretly("externalAgentCreateInvitation", { setup: { intervalMinutes: 4 } });
      await secretly("externalAgentCreateInvitation", { setup: { intervalMinutes: 61 } });
      await secretly("externalAgentCreateInvitation", { setup: { other: 1 } });
      await secretly("externalAgentCreateInvitation", { setup: { client: "cli", pickup: "live" } });
      await secretly("externalAgentCreateInvitation", { setup: { client: "mcp", pickup: "scheduled" } });
      await secretly("externalAgentCreateInvitation", { overrides: { bots: "none" } });
      const first = await secretly("externalAgentCreateInvitation");
      const second = await secretly("externalAgentCreateInvitation", { roleId: saved.role.id, note: "  For the build bot  ", ttlMs: 3600000, setup: { client: "sdk", pickup: "scheduled", intervalMinutes: 15 }, overrides: { bots: { delegate: { mode: "selected", ids: [bot.id] } } } });
      await secretly("externalAgentCreateInvitation", { setup: { client: "json", pickup: "manual" } });
      await secretly("externalAgentCreateInvitation", null);
      await h.call("externalAgentsOverview");
      await h.try("externalAgentRevokeInvitation");
      await h.try("externalAgentRevokeInvitation", "");
      await h.try("externalAgentRevokeInvitation", "missing");
      await h.try("externalAgentRevokeInvitation", "a", "b");
      await h.call("externalAgentRevokeInvitation", second.invitation.id);
      await h.try("externalAgentRevokeInvitation", second.invitation.id);
      await h.call("externalAgentsOverview");
      // A role that an invitation uses can't go; one that nothing uses can
      await h.try("externalAgentDeleteRole", saved.role.id);
      // Nobody has enrolled (a trial run listens for no one), so every call about an agent is refused
      for (const method of ["externalAgentDetail", "externalAgentRevoke", "externalAgentIssueCredential", "externalAgentRotateCredential", "externalAgentRevokeCredential"]) {
        await h.try(method);
        await h.try(method, "");
        await h.try(method, "missing");
        await h.try(method, 5);
        await h.try(method, "x".repeat(161));
        await h.try(method, "a", "b");
      }
      await h.try("externalAgentSetRole", "missing", saved.role.id);
      await h.try("externalAgentSetRole", "missing");
      await h.try("externalAgentSetRole", "", "x");
      await h.try("externalAgentSetOverrides", "missing", {});
      await h.try("externalAgentSetOverrides", "missing", { bots: { view: { mode: "all" } } });
      await h.try("externalAgentSetOverrides", "missing", "none");
      await h.try("externalAgentSetOverrides", "missing");
      await h.try("externalAgentSetSetup", "missing", { client: "cli" });
      await h.try("externalAgentSetSetup", "missing", {});
      await h.try("externalAgentSetSetup", "missing", null);
      await h.try("externalAgentSetSetup", "missing", { pickup: "now" });
      await h.try("externalAgentSetSetup", "missing");
      void first;
    },
  },
  {
    name: "github: no sign-in, with a stand-in for gh",
    host: { env: GH_ENV },
    async run(h) {
      const repo = folder(h, "gh-repo");
      const project = await h.call("createProject", { name: "Hub", folder: repo });
      const bare = await h.call("createProject", { name: "No folder" });
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      const chat = await h.call("projectChat", project, bot.id);
      const loose = await h.call("projectChat", bare, bot.id);
      // Workflow GitHub triggers
      await h.call("workflowGithubStatus");
      await h.call("workflowGithubStatus", { includeRepos: true });
      await h.call("workflowGithubStatus", "text");
      await h.call("workflowGithubCatalog");
      await h.call("workflowGithubCatalog", { repo: "acme/widgets" });
      await h.call("workflowGithubCatalog", { repos: ["acme/widgets", " "], includeLabels: false });
      await h.call("workflowGithubCatalog", { repos: ["not a repo"] });
      await h.try("workflowGithubDeliveries");
      await h.try("workflowGithubDeliveries", "");
      await h.try("workflowGithubDeliveries", "missing");
      await h.try("workflowGithubDeliveries", "missing", "node");
      await h.try("workflowGithubDeliveries", "missing", 5);
      await h.try("workflowGithubReplayLast");
      await h.try("workflowGithubReplayLast", "missing");
      await h.try("workflowGithubReplayLast", "missing", "node");
      await h.try("workflowGithubSignInCancel");
      await h.call("workflowGithubSignInStart");
      await h.call("workflowGithubStatus");
      await h.try("workflowGithubSignInStart");
      await h.call("workflowGithubSignInCancel");
      await h.call("workflowGithubStatus");
      await h.try("workflowGithubSignInCancel");
      // The GitHub App
      await h.call("githubAgentStatus");
      // The link holds this computer's keys: only its shape is kept.
      const install = await h.raw("githubAgentInstallUrl").then((ok) => ok, (error) => ({ error: error.message }));
      const state = typeof install?.url === "string" ? JSON.parse(Buffer.from(new URL(install.url).searchParams.get("state"), "base64url").toString()) : null;
      h.keep("githubAgentInstallUrl", { ...install, ...(state && { url: install.url.split("?")[0], state: { v: state.v, fields: Object.keys(state).sort(), ten_minutes: state.exp * 1000 - Date.now() > 9 * 60_000 && state.exp * 1000 - Date.now() <= 10 * 60_000 } }) });
      await h.call("githubAgentRefresh");
      await h.try("githubAgentUnbind");
      await h.try("githubAgentUnbind", 0);
      await h.try("githubAgentUnbind", "abc");
      await h.try("githubAgentUnbind", -4);
      await h.try("githubAgentUnbind", 1.5);
      await h.try("githubAgentUnbind", 99);
      await h.call("githubAgentSetSettings");
      await h.call("githubAgentSetSettings", { relayUserTokenFallback: true });
      await h.call("githubAgentStatus");
      await h.call("githubAgentSetSettings", { relayUserTokenFallback: false, other: 1 });
      await h.try("githubAgentSetRepo");
      await h.try("githubAgentSetRepo", "nope");
      await h.try("githubAgentSetRepo", 5);
      await h.try("githubAgentSetRepo", "a/b/c");
      await h.try("githubAgentSetRepo", "x".repeat(101) + "/y");
      await h.try("githubAgentSetRepo", "acme/widgets");
      await h.try("githubAgentSetRepo", "Acme/Widgets", { answerMentions: true, defaultBotId: bot.id, allowlist: ["ada", " ", "bob"] });
      await h.try("githubAgentSetRepo", "acme/widgets", { defaultBotId: "missing" });
      await h.try("githubAgentSetRepo", "acme/widgets", { allowlist: "ada, bob" });
      await h.try("githubAgentSetRepo", "acme/widgets", { answerMentions: false, defaultBotId: "" });
      await h.call("githubAgentStatus");
      // Pull requests, read through gh
      await h.call("link.pullRequests", { chatId: chat });
      await h.call("link.pullRequests", { chatId: loose });
      await h.call("link.pullRequests", { projectId: project }, "fix");
      await h.call("link.pullRequests", { projectId: project }, "#7");
      await h.call("link.pullRequests", { projectId: project }, "label:bug repo:other/place org:x");
      await h.call("link.pullRequests", { projectId: bare });
      await h.call("link.pullRequests", { projectId: "missing" });
      await h.call("link.pullRequests", { chatId: "missing" });
      await h.call("link.pullRequests", {});
      await h.call("link.pullRequests");
      await h.call("link.pullRequests", { chatId: chat }, 5);
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/pull/7" });
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/pull/7/files#diff" });
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/issues/7" });
      await h.call("link.pullRequest", { url: "http://github.com/acme/widgets/pull/7" });
      await h.call("link.pullRequest", { url: "https://example.com/acme/widgets/pull/7" });
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/pull/0" });
      await h.call("link.pullRequest", { url: "https://github.com/acme/../pull/7" });
      await h.call("link.pullRequest", { url: 5 });
      await h.call("link.pullRequest", {});
      await h.call("link.pullRequest");
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7", path: "build.txt" });
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7" });
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7", path: "" });
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7", path: "x".repeat(4097) });
      await h.call("link.pullRequestDiff", { url: "nope", path: "a" });
      await h.call("link.pullRequestDiff");
    },
  },
  {
    name: "github: signed in, with a stand-in for gh",
    host: { env: { ...GH_ENV, GH_FAKE_SIGNED_IN: "1" } },
    async run(h) {
      const repo = folder(h, "gh-repo-in");
      const project = await h.call("createProject", { name: "Hub", folder: repo });
      await h.call("workflowGithubStatus");
      await h.call("workflowGithubStatus", { includeRepos: true });
      await h.call("workflowGithubCatalog", { repo: "acme/widgets" });
      await h.call("workflowGithubCatalog", { repos: ["acme/widgets", "acme/other"], includeAssignees: false });
      await h.call("workflowGithubCatalog", { repo: "acme/widgets", includeLabels: false });
      await h.call("workflowGithubSignInStart");
      await h.call("workflowGithubStatus");
      await h.call("workflowGithubSignInCancel");
      await h.call("link.pullRequests", { projectId: project });
      await h.call("link.pullRequests", { projectId: project }, "fix");
      await h.call("link.pullRequests", { projectId: project }, "7");
      await h.call("link.pullRequests", { projectId: project }, "#999");
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/pull/7" });
      await h.call("link.pullRequest", { url: "https://github.com/acme/widgets/pull/8" });
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7", path: "build.txt" });
      await h.call("link.pullRequestDiff", { url: "https://github.com/acme/widgets/pull/7", path: "other.txt" });
      await h.call("githubAgentStatus");
    },
  },
  {
    name: "clone, to-dos of the Inbox, the board, spaces and window-only calls",
    host: { env: { ...GH_ENV, GH_FAKE_SIGNED_IN: "1", GH_FAKE_CLONE_FROM: CLONE_SOURCE } },
    async run(h) {
      const home = join(h.host.root, "home");
      const work = folder(h);
      // Cloning, through the stand-in for gh from a repository on this disk
      await h.try("cloneProjectRepository");
      await h.try("cloneProjectRepository", 5);
      await h.try("cloneProjectRepository", "");
      await h.try("cloneProjectRepository", "nope");
      await h.try("cloneProjectRepository", "a/b/c");
      await h.try("cloneProjectRepository", "-a/b");
      await h.try("cloneProjectRepository", "acme/.git");
      await h.try("cloneProjectRepository", "acme/repo.", work);
      await h.try("cloneProjectRepository", "x".repeat(513));
      await h.try("cloneProjectRepository", "https://example.com/acme/widgets", work);
      await h.try("cloneProjectRepository", "acme/widgets", "relative/place");
      await h.try("cloneProjectRepository", "acme/widgets", "/etc");
      await h.try("cloneProjectRepository", "acme/widgets", join(home, ".hidden"));
      await h.try("cloneProjectRepository", "acme/widgets", join(work, "nowhere"));
      await h.try("cloneProjectRepository", "acme/widgets", work, "missing");
      mkdirSync(join(work, "full"));
      writeFileSync(join(work, "full", "file.txt"), "occupied\n");
      await h.try("cloneProjectRepository", "acme/full", work);
      const made = await h.try("cloneProjectRepository", "https://github.com/acme/widgets.git", work, undefined, { name: "Widgets", description: "Cloned" });
      h.keep("cloned files", existsSync(join(work, "widgets", "base.txt")) && readFileSync(join(work, "widgets", "base.txt"), "utf8"));
      h.keep("cloned log", existsSync(join(work, "widgets", ".git")) ? git(join(work, "widgets"), "log", "--format=%s").trim().split("\n") : null);
      h.keep("cloned leftovers", readdirSync(work).sort());
      await h.try("cloneProjectRepository", "acme/widgets", work);
      const second = await h.call("createProject", { name: "Second" });
      await h.try("cloneProjectRepository", "git@github.com:acme/gadgets.git", work, second);
      await h.call("projectBrief", second);
      await h.until(() => h.parts.projects?.find((one) => one.name === "Second")?.folders?.length, "the cloned folder");
      h.keep("projects", h.parts.projects?.map((one) => ({ name: one.name, description: one.description, folders: one.folders })));
      void made;
      // The Inbox's to-dos
      const id = (n) => "todo-" + String(n).padStart(16, "0");
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      await h.call("inboxTodos", { op: "list" });
      await h.try("inboxTodos");
      await h.try("inboxTodos", "list");
      await h.try("inboxTodos", [{ op: "list" }]);
      await h.try("inboxTodos", { op: "list", other: 1 });
      await h.try("inboxTodos", { op: "list" }, "extra");
      await h.try("inboxTodos", { op: "save", id: "short", revision: 0, title: "x", sharedWith: [], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: -1, title: "x", sharedWith: [], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "", sharedWith: [], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x".repeat(121), sharedWith: [], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "two\nlines", sharedWith: [], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: "none", remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [bot.id, bot.id], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: 0 });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: "soon" });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [bot.id], remindAt: null, assignTo: bot.id });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: null, other: 1 });
      await h.try("inboxTodos", { op: "other", id: id(1), revision: 0 });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: ["missing"], remindAt: null });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: null, assignTo: "missing" });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: Date.now() - 1000 });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 0, title: "x", sharedWith: [], remindAt: Date.now() + 86_400_000 });
      await h.try("inboxTodos", { op: "save", id: id(1), revision: 3, title: "Stale", sharedWith: [], remindAt: null });
      const base = { op: "save", id: id(2), revision: 0, title: "  Buy milk  ", sharedWith: [bot.id], remindAt: null };
      await h.call("inboxTodos", base);
      await h.call("inboxTodos", base);
      await h.try("inboxTodos", { ...base, revision: 5 });
      await h.call("inboxTodos", { ...base, revision: 1, title: "Buy oat milk", sharedWith: [] });
      await h.call("inboxTodos", { ...base, id: id(3), title: "Second one" });
      await h.try("inboxTodos", { op: "complete", id: id(2), revision: 0, done: true });
      await h.try("inboxTodos", { op: "complete", id: id(9), revision: 1, done: true });
      await h.try("inboxTodos", { op: "complete", id: id(2), revision: 2, done: "yes" });
      await h.call("inboxTodos", { op: "complete", id: id(2), revision: 2, done: true });
      await h.call("inboxTodos", { op: "complete", id: id(2), revision: 2, done: true });
      await h.call("inboxTodos", { op: "complete", id: id(2), revision: 3, done: false });
      await h.try("inboxTodos", { op: "save", id: id(2), revision: 4, title: "Buy tea", sharedWith: [bot.id], remindAt: null, assignTo: bot.id });
      await h.call("inboxTodos", { op: "list" });
      // The board: a goal made on the way, then every action on it
      const goal = await h.raw("goalCreate", { title: "Read more", body: "A page a day", category: "interests" });
      const item = goal?.id ?? goal;
      h.keep("goal", typeof item === "string");
      for (const action of ["read", "unread", "clear", "reopen", "done", "reopen", "notToday", "reopen", "up", "up", "down", "yes", "goal"]) await h.try("boardAct", item, action);
      await h.try("boardAct", item, "down", "bad-reason");
      await h.try("boardAct", item, "down", "wrong");
      await h.try("boardAct", item, "weird");
      await h.try("boardAct", "missing", "read");
      await h.try("boardAct");
      await h.try("boardAct", item);
      await h.try("boardAct", 5, "read");
      await h.try("boardAct", item, "delete");
      await h.try("boardAct", item, "read");
      // Spaces and project sharing
      const space = await h.raw("spaces.create", { name: "Plans" });
      const spaceId = space?.id ?? space;
      await h.try("spaces.setProject", spaceId, second);
      await h.try("spaces.setProject", spaceId, null);
      await h.try("spaces.setProject", spaceId, "missing");
      await h.try("spaces.setProject", "missing", second);
      await h.try("spaces.setProject", "", second);
      await h.try("spaces.setProject");
      await h.try("spaces.setPanelProject", "missing", second);
      await h.try("spaces.setPanelProject", "", null);
      await h.try("spaces.setPanelProject");
      await h.try("nodeShareProject", second);
      await h.try("nodeShareProject", second, false);
      await h.try("nodeShareProject", second, "yes");
      await h.try("nodeShareProject", "missing");
      await h.try("nodeShareProject", "");
      await h.try("nodeShareProject");
      // The window's own calls: no dialog opens on a host with no window
      await own(h, "addProject");
      await own(h, "chooseProjectFolder", second);
      await own(h, "chooseProjectFolder", second, true);
      await own(h, "revealProject", second);
      await own(h, "revealProject", "missing");
      await h.try("revealProject", second);
      await h.try("addProject");
      await h.try("chooseProjectFolder", second);
    },
  },
  {
    name: "team members: projects, tasks and to-dos",
    run: scene(async (h) => {
      const ada = await h.raw("addBot", { name: "Ada", role: "Answers", instructions: "You answer.", color: "blue" });
      const adaId = ada?.id ?? ada;
      const project = await h.raw("createProject", { name: "Greenhouse", description: "Glass and beams" });
      const other = await h.raw("createProject", { name: "Orchard" });
      const projectId = project?.id ?? project;
      const otherId = other?.id ?? other;
      await h.part("projects", (list) => list.length === 2);
      const base = { agents: ["view", "chat", "create"], today: ["view", "use"], skills: ["read", "use"], mcp: ["view", "use"], plugins: ["view", "use"], settings: [] };
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Narrow", perms: { ...base, chats: ["view", "create", "invite", "export", "upload"], projects: ["view", "contribute", "files"], tasks: ["view", "create"], wiki: ["view"] }, bots: [adaId], projects: [projectId], pages: [], workflows: [] });
      await h.call("link.team.saveGroup", { id: "g_narrow", name: "Narrow", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const narrow = await memberPhone(h, invite, "Narrow", { group: "g_narrow" });
      const many = await memberPhone(h, invite, "Many", { group: "g_admins" });
      const few = await memberPhone(h, invite, "Few", { group: "g_everyone" });
      for (const [name, phone] of [["narrow", narrow], ["many", many], ["few", few]]) {
        h.keep(name + " projects", phone.parts.projects?.map((one) => one.name) ?? null);
      }
      // What a member may do in a project they can reach, and in one they can't
      await narrow.try("projectNotebook", projectId);
      await narrow.try("projectNotebook", otherId);
      await narrow.try("addTodo", projectId, "Order glass");
      await narrow.try("addTodo", otherId, "Plant trees");
      await narrow.try("projectArtifacts", projectId);
      await narrow.try("projectArtifacts", otherId);
      await narrow.try("projectBrief", projectId);
      await narrow.try("projectBrief", otherId);
      await narrow.try("setProjectBrief", projectId, "A brief");
      await narrow.try("setProjectCoordinator", projectId, adaId);
      await narrow.try("projectChanges", projectId);
      await narrow.try("projectCommit", projectId, "Nope");
      await narrow.try("updateProject", projectId, { name: "Renamed" });
      await narrow.try("renameProject", projectId, "Renamed");
      await narrow.try("removeProject", projectId);
      await narrow.try("createProject", { name: "Mine" });
      await narrow.try("startProjectChat", [adaId], projectId);
      await narrow.try("projectChat", projectId, adaId);
      await narrow.try("projectChat", otherId, adaId);
      await narrow.try("projectThreadStatus", projectId);
      await narrow.try("taskPipelines", projectId);
      await narrow.try("taskPipelines", otherId);
      await narrow.try("taskPipelines");
      await narrow.try("setProjectPipeline", projectId, null);
      await narrow.try("saveTaskPipeline", { name: "Mine", stages: [{ id: "a", name: "Do", kind: "work" }] });
      // Tasks: a member may make and look at tasks, and only the owner starts them
      const made = await narrow.try("saveTask", { title: "Frame it", projectId, botId: adaId, status: "later" });
      await narrow.try("saveTask", { title: "Prune", projectId: otherId, botId: adaId, status: "later" });
      await narrow.try("saveTask", { title: "Nobody's", status: "later" });
      const task = await h.until(() => h.parts.tasks?.find((one) => one.title === "Frame it"), "the member's task");
      await h.until(() => h.parts.tasks?.some((one) => one.title === "Order glass"), "the to-do's task");
      await narrow.until(() => ["Frame it", "Order glass"].every((title) => narrow.parts.tasks?.some((one) => one.title === title)), "the member's own list");
      h.keep("owner tasks", h.parts.tasks.map((one) => ({ title: one.title, status: one.status, projectId: one.projectId === projectId ? "greenhouse" : one.projectId, createdBy: one.createdBy ?? null, by: one.by ?? null })));
      h.keep("narrow tasks", narrow.parts.tasks?.map((one) => one.title) ?? null);
      h.keep("few tasks", few.parts.tasks?.map((one) => one.title) ?? null);
      await narrow.try("saveTask", { id: task.id, title: "Frame it well", projectId, botId: adaId, status: "later" });
      await narrow.try("moveTask", task.id, "ready", 0);
      await narrow.try("moveTask", task.id, "later", 0);
      await narrow.try("taskNotes", task.id);
      await narrow.try("interjectTask", task.id, "A thought");
      await narrow.try("reviewTask", task.id, "approve");
      await narrow.try("startTask", task.id);
      await narrow.try("deleteTask", task.id);
      await few.try("saveTask", { title: "Few's", status: "later" });
      await few.try("moveTask", task.id, "later", 0);
      await few.try("taskNotes", task.id);
      await few.try("deleteTask", task.id);
      await many.try("moveTask", task.id, "later", 0);
      await many.try("taskNotes", task.id);
      await many.try("interjectTask", task.id, "From many");
      await many.try("startTask", task.id);
      await many.try("deleteTask", task.id);
      h.keep("tasks left", h.parts.tasks?.map((one) => one.title));
      // The Inbox's to-dos are a person's own
      await narrow.try("inboxTodos", { op: "list" });
      await many.try("inboxTodos", { op: "list" });
      await few.try("inboxTodos", { op: "list" });
      await narrow.try("inboxTodos", { op: "save", id: "todo-0000000000000001", revision: 0, title: "Mine", sharedWith: [], remindAt: null });
      await narrow.try("inboxTodos", { op: "save", id: "todo-0000000000000002", revision: 0, title: "Assigned", sharedWith: [], remindAt: null, assignTo: adaId });
      await narrow.try("inboxTodos", { op: "list" });
      await h.call("inboxTodos", { op: "list" });
      // Files, git and the owner's own settings stay out of reach
      for (const phone of [narrow, many, few]) {
        await phone.try("files.places", "missing");
        await phone.try("listFolders");
        await phone.try("routerStatus");
        await phone.try("setRouter", { enabled: false });
        await phone.try("externalAgentsOverview");
        await phone.try("githubAgentStatus");
        await phone.try("workflowGithubStatus");
        await phone.try("link.pullRequests", { projectId });
        await phone.try("nodeShareProject", projectId);
        await phone.try("cloneProjectRepository", "acme/widgets");
        await phone.try("previewOrchestration", {});
        await phone.try("spaces.setProject", "missing", null);
        await phone.try("boardAct", "missing", "read");
        await phone.try("revealProject", projectId);
      }
      void made;
    }),
  },
  {
    name: "artifacts: made by a bot, read, saved and attached to a project",
    host: { env: GIT_ENV },
    model: (text, body) => {
      if (/Reply with the title/.test(text)) return "Report";
      if (resultOf(body) !== null) return "The report is written.";
      return { tools: [{ name: "bash", arguments: { command: "printf '# Report\\n\\nAll good.\\n' > report.md && printf 'plain notes\\n' > notes.txt && mkdir -p sub && printf 'deep\\n' > sub/deep.md", description: "Writes files" } }] };
    },
    async run(h) {
      // Files of one command are all made in the same moment: they come in the order of their random ids, and a file's version is its time in nanoseconds.
      const shown = async (method, ...args) => {
        const said = await h.raw(method, ...args).then((ok) => ({ ok: ok ?? null }), (error) => ({ error: error?.message ?? String(error) }));
        const text = JSON.stringify(said).replace(/\b1[5-9]\d{15,18}\b/g, "<ns>");
        const out = JSON.parse(text);
        if (Array.isArray(out.ok?.items)) out.ok.items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        h.keep(method, out);
        return said.ok;
      };
      await h.raw("addBot", { name: "Ada", role: "Helper", instructions: "You help.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the bot");
      const project = await h.call("createProject", { name: "Reports", folder: folder(h, "reports") });
      const other = await h.call("createProject", { name: "Others" });
      const chat = await h.raw("createChat", bot.id).then((made) => made?.id ?? made);
      await h.raw("setChatProject", chat, project, "yolo");
      await h.turn(chat, "Write the report");
      await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status !== "Working"), "the turn");
      await h.idle(chat);
      const listed = await shown("artifacts.list", { botId: bot.id });
      const found = (listed?.items ?? []).map((item) => ({ name: item.name ?? item.title, kind: item.kind, type: item.type ?? item.mime }));
      h.keep("found", found.sort((a, b) => String(a.name).localeCompare(String(b.name))));
      await shown("artifacts.list", { botId: bot.id, chatId: chat });
      await shown("artifacts.list", { botId: bot.id, kind: "files" });
      await shown("artifacts.list", { botId: bot.id, kind: "media" });
      await h.try("artifacts.list", { botId: bot.id, kind: "other" });
      await h.try("artifacts.list", { botId: bot.id, cursor: "garbage" });
      await h.try("artifacts.list", { botId: bot.id, chatId: 5 });
      await h.try("artifacts.list", { botId: "missing" });
      await h.try("artifacts.list", {});
      const report = (listed?.items ?? []).find((item) => /report\.md$/.test(item.name ?? item.title ?? item.path ?? ""));
      const id = report?.id;
      h.keep("report id", typeof id);
      if (id) {
        const read = await shown("artifacts.read", id);
        await shown("artifacts.read", id, { offset: 2, length: 5 });
        await h.try("artifacts.read", id, { offset: -1 });
        await h.try("artifacts.read", id, { length: 0 });
        await h.try("artifacts.read", id, { length: 99999999999 });
        await shown("artifacts.resolve", { chatId: chat, paths: [id] });
        await h.call("artifacts.thumbnail", id);
        await h.try("artifacts.thumbnail", id, { size: 8 });
        await h.try("artifacts.saveMarkdown", id, { version: "stale", markdown: "# New" });
        const version = read?.artifact?.version;
        if (version) {
          await shown("artifacts.saveMarkdown", id, { version, markdown: "# Report\n\nEdited.\n" });
          await h.try("artifacts.saveMarkdown", id, { version, markdown: "# Again" });
        }
        await shown("artifacts.read", id);
        // Attached to a project
        await h.call("addProjectArtifact", project, id);
        await h.call("addProjectArtifact", project, id);
        await shown("projectArtifacts", project);
        await h.try("addProjectArtifact", other, id);
        await shown("projectArtifacts", other);
        await h.call("removeProjectArtifact", project, id);
        await shown("projectArtifacts", project);
      }
    },
  },
];

// DUMP=<file prefix> writes each host's own transcript (and its folder, which KEEP=1 keeps), to look at one side by itself.
export default scenarios.map((scenario) => ({
  ...scenario,
  async run(h) {
    try {
      await scenario.run(h);
    } finally {
      if (process.env.DUMP) {
        const file = process.env.DUMP + "-" + scenario.name.replace(/\W+/g, "_").slice(0, 20) + "-" + h.host.kind;
        writeFileSync(file + ".json", JSON.stringify(h.transcript, null, 1));
        writeFileSync(file + ".root", h.host.root);
      }
    }
  },
}));
