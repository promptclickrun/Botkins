// Projects, to-dos, tasks, working notes and artifacts: the commands (cli/commands/index.mjs adds them).
// `projectsCommands` maps a top-level word to a group `{ summary, commands }`: `botkins projects`,
// `botkins todos`, `botkins tasks`, `botkins jobs` and `botkins artifacts`.
//
// What these hold to (desktop/AGENTS.md):
//  - A project's folder is a path on the computer that runs Botkins. The app's own rule says which folders can be
//    chosen (the home folder of the service's user, or a plugged-in disk: `botkins folders`). There is no second check here.
//  - `projects commit` makes a git commit in the project's folder. It shows the files that go into it first and
//    needs a yes (`--yes` with no terminal). Git hooks do not run.
//  - `tasks start` and `projects chat` are about a turn of a model: the text says what starts, and what does not.
//  - `jobs start` runs a repository's setup commands (.botkins/worktrees.json) only once the person saw them and said yes,
//    and `jobs bring-in` shows the files it merges first. Both yeses are a person's at a terminal: --yes doesn't give them,
//    so a bot's shell (which has `botkins` and the socket) can't allow commands it wrote or merge into the checkout.
//  - A text that somebody else wrote (a name, a to-do, a task's details, a diff, a file's content) is made safe
//    before it is printed to a person. `--json` and a pipe get it as it is.
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ago, CliError, EXIT, table, usage } from "../output.mjs";
import { shellWord } from "./tools.mjs";
import { shownText } from "../../desktop/shown-text.mjs";
import { ask, confirm, readAll, withScriptYes } from "./input.mjs";

// No short form: the same as in the commands of tools.
const YES = { yes: { type: "boolean", about: "Do not ask first" } };
const NO_IDENTITY = { "no-identity": { type: "boolean", about: "Send as yourself, not as the agent identity set here (`botkins identity`)" } };
const safe = shownText;
/** Text of more than one line as a person can be shown it: the line ends and the tabs stay, every other control character is written as its number. */
const safeLines = (text) => String(text).split(/\r?\n/).map((line) => line.split("\t").map(safe).join("\t")).join("\n");
/** What must be seen is written to standard error whatever --json is: a caller that reads JSON still shows its person. */
const show = (context, text) => void context.stderr.write(text + "\n");
const COLORS = "coral, amber, green, teal, blue, violet, pink or gray";
const LANES = "later, ready, review, blocked, done or archived";
const PRIORITIES = "low, normal, high or urgent";
/** A word as a command that is printed for someone to run: the name, or a placeholder when it cannot be written as a word. */
const word = (name, placeholder) => shellWord(name, placeholder);
const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);

const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
/** A file's text, or standard input for "-". */
async function textFrom(context, path, what) {
  if (path === "-") return readAll(context.stdin);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError("The " + what + " " + path + " cannot be read: " + error.message);
  }
}
/** A long text: from its own option, or from a file (`--<name>-file`; "-" is standard input). Both is a mistake. */
async function longText(context, name, what) {
  const { options } = context;
  const inline = options[name];
  const file = options[name + "-file"];
  if (inline !== undefined && file !== undefined) throw usage("Give the " + what + " with --" + name + " or with --" + name + "-file, not both.");
  if (file !== undefined) return (await textFrom(context, file, what + " file")).replace(/\r\n/g, "\n").trimEnd();
  return inline;
}
/** The words after the leading arguments, as one text; or the text of --file. */
async function wordsOrFile(context, skip, what) {
  const words = context.args.slice(skip).join(" ").trim();
  const file = context.options.file;
  if (words && file !== undefined) throw usage("Give the " + what + " as words, or with --file, not both.");
  if (file !== undefined) return (await textFrom(context, file, what + " file")).replace(/\r\n/g, "\n").trimEnd();
  return words;
}

const parseShipBypass = (value) => {
  if (value === undefined) return undefined;
  const v = String(value).trim().toLowerCase();
  if (v === "on") return true;
  if (v === "off") return false;
  if (v === "inherit") return null;
  throw usage("Use inherit, on or off for --ship-bypass.");
};

// ── How a project, a to-do and a task are shown ──
const todoCount = (todos) => todos.open + " open" + (todos.done ? ", " + todos.done + " done" : "");
const projectText = (p) =>
  [
    safe(p.name) + "   " + p.id,
    p.folder ? "Folder: " + JSON.stringify(safe(p.folder)) + (p.folderMissing ? " (missing)" : "") : "No folder.",
    ...(p.folders ?? []).slice(1).map((path) => "Folder: " + JSON.stringify(safe(path))),
    p.mode ? "Mode: " + p.mode : null,
    p.description ? "Description: " + safeLines(p.description) : null,
    p.color ? "Color: " + p.color : null,
    "To-dos: " + todoCount(p.todos) + ". Chats: " + p.chats + ". Attached artifacts: " + p.artifacts + ".",
    ...(p.todoItems?.length ? ["", ...p.todoItems.map((todo) => todo.position + ". " + (todo.done ? "[x] " : "[ ] ") + safe(todo.text))] : []),
  ]
    .filter((line) => line !== null)
    .join("\n");
const todoTable = (todos) => table(["#", "DONE", "TO-DO", "ID"], todos.map((todo) => [todo.position, todo.done ? "yes" : "no", safe(todo.text), todo.id]));
const taskText = (t) =>
  [
    (t.kind === "epic" ? "[EPIC] " : "") + safe(t.title) + "   " + t.id,
    "Status: " + t.status + (t.reviewer ? " (reviewing: " + safe(t.reviewer) + ")" : "") + ". Priority: " + t.priority + ". Bot: " + (t.bot ? safe(t.bot) : (t.assignee?.kind === "person" ? safe(t.assignee.name) + " (person)" : "none")) + (t.orchestrator ? ". Orchestrator: " + safe(t.orchestrator) : "") + ". Added by: " + safe(t.createdBy) + (t.review ? ". Review: " + t.review : "") + ".",
    t.reviewers?.length && !(t.reviewers.length === 1 && t.reviewers[0].kind === "person" && t.reviewers[0].id === "owner" && !t.reviewRule) ? "Reviewers (" + (t.reviewRule ?? "all") + "): " + t.reviewers.map((r) => safe(r.name) + " (" + r.kind + ")").join(", ") : null,
    t.targetDate ? "Target date: " + safe(t.targetDate) : null,
    t.progress ? "Progress: " + t.progress.done + "/" + t.progress.total + " done" + (t.progress.review ? ", " + t.progress.review + " in review" : "") + (t.progress.working ? ", " + t.progress.working + " working" : "") + (t.progress.blocked ? ", " + t.progress.blocked + " blocked" : "") + "." : null,
    t.project ? "Project: " + safe(t.project.name) : null,
    t.pipeline ? "Pipeline: " + safe(t.pipeline.name ?? t.pipeline.id) + (t.stage ? ". Stage: " + safe(t.stage.name) : "") + (t.gate ? ". Waiting on: " + t.gate.waitingOn.map((a) => safe(a.name)).join(", ") : "") + (t.branch ? ". Branch: " + safe(t.branch) : "") : null,
    typeof t.shipBypassRules === "boolean" ? "Ship merge rules: " + (t.shipBypassRules ? "bypass rules" : "require rules") : null,
    t.stageHistory?.length ? "Stages: " + t.stageHistory.map((h) => safe(h.name) + (h.outcome ? " (" + h.outcome.replace("_", " ") + ")" : " (now)")).join(" → ") : null,
    t.parent ? "Part of: " + safe(t.parent.title) + " (" + t.parent.status + ")" : null,
    t.dependsOn?.length ? "Waits on: " + t.dependsOn.map((other) => safe(other.title) + " (" + other.status + ")").join(", ") + (t.waitingOn?.length ? "" : ". All of them are finished.") : null,
    t.subtasks?.length ? "Parts: " + t.subtasks.map((other) => safe(other.title) + " (" + other.status + ")").join(", ") : null,
    t.problem ? "Problem: " + safeLines(t.problem) : null,
    t.details ? "Details: " + safeLines(t.details) : null,
    t.attachments?.length ? "Attachments: " + t.attachments.map((file) => safe(file.name) + " (" + safe(file.path) + ")").join(", ") : null,
    t.result ? "Result: " + safeLines(t.result) : null,
    t.chatId ? "Chat: " + t.chatId : null,
    t.orchestrationChatId ? "Orchestration chat: " + t.orchestrationChatId : null,
    t.reviewChatId ? "Review chat: " + t.reviewChatId : null,
    ...(t.updates?.length ? ["Updates:", ...t.updates.slice(-10).map((u) => "  [" + safe(u.kind) + "] " + safe(u.byName ?? u.by) + ": " + safe(u.text) + (u.deliveryNote ? " (" + safe(u.deliveryNote) + ")" : u.delivery ? " (" + u.delivery + ")" : ""))] : []),
    ...(t.history?.length ? ["History:", ...t.history.slice(-10).map((h) => "  " + h.from + " → " + h.to + " (" + safe(h.byName ?? h.by) + ")" + (h.note ? ": " + safe(h.note) : ""))] : []),
  ]
    .filter((line) => line !== null)
    .join("\n");
/** What ties a task, as the options of `tasks add` and `tasks edit`. */
const TIES = {
  project: { type: "string", value: "project", about: "The project it belongs to: its bot shares that project's working notes" },
  parent: { type: "string", value: "task", about: "The task it is a part of" },
  after: { type: "string", value: "task", multiple: true, about: "A task it waits on: it starts only when that one is Done (give it more than once for several)" },
};
/** A sentence for a Ready task that waits on others, or "". */
const waits = (t) => (t.waitingOn?.length ? " It waits on " + t.waitingOn.map((other) => safe(other.title)).join(", ") + ", and starts once " + (t.waitingOn.length > 1 ? "they are" : "it is") + " Done." : "");
const noteLine = (n) => "[" + n.kind + (n.topic ? " · " + safe(n.topic) : "") + "] " + safe(n.text) + "\n    " + safe(n.by) + ", " + ago(Date.parse(n.at)) + (n.unattended ? ", with nobody watching" : "") + (n.task ? ", on " + safe(n.task.title) : "") + (n.project ? ", in " + safe(n.project) : "") + (n.resolved ? ". Resolved by " + safe(n.resolved.by) + (n.resolved.reason ? ": " + safe(n.resolved.reason) : "") : "") + "   " + n.id;
/** A project's notebook as the terminal shows it: its notes in the order the view gives, then its wiki pages, then where it goes on. */
const notebookText = (page, view) => {
  const notes = page.notes.length ? page.notes.map(noteLine) : [view === "wiki" ? "No notes suggested for the wiki." : "No notes. Bots leave them with note_add; add one with `botkins notes add`."];
  const pages = page.pages ? ["", page.pages.length ? "Wiki pages:" : "No wiki pages for this project.", ...page.pages.map((p) => "  " + safe(p.title) + "   " + safe(p.path) + (p.summary ? "\n    " + safe(p.summary) : ""))] : [];
  return [...notes, ...pages, ...(page.next ? ["", "More: --cursor " + page.next] : [])].join("\n");
};
const artifactName = (item) => safe(item.name ?? item.id);
const size = (bytes) => (bytes === null || bytes === undefined ? "" : bytes < 1024 ? bytes + " B" : bytes < 1048576 ? Math.round(bytes / 102.4) / 10 + " KB" : Math.round(bytes / 104857.6) / 10 + " MB");
const artifactTable = (items) => table(["NAME", "KIND", "SIZE", "WHEN", "SOURCE", "ID"], items.map((item) => [artifactName(item), item.kind, size(item.size), ago(item.time), item.source, item.id]));

/** A file's text is text when its type says so. */
const isText = (mime) => /^text\//.test(mime ?? "") || /^application\/(json|xml|javascript|x-javascript|ecmascript|x-yaml|yaml|toml|sql|x-sh|x-ndjson|x-httpd-php)$/.test(mime ?? "") || /\+(json|xml)$/.test(mime ?? "");
const MAX_JSON_TEXT = 8 * 1024 * 1024;

/** The commit's message: --message, --file, or a line typed at a terminal. */
async function commitMessage(context) {
  const { message, file } = context.options;
  if (message !== undefined && file !== undefined) throw usage("Give the commit message with --message or with --file, not both.");
  let text;
  if (message !== undefined) text = message === "-" ? await readAll(context.stdin) : message;
  else if (file !== undefined) text = await textFrom(context, file, "message file");
  else if (context.stdin.isTTY && !context.json) text = (await ask(context, "Commit message: ")) ?? "";
  else throw usage("Give the commit message with --message <text>, or --file <path> (\"-\" reads standard input).");
  text = text.replace(/\r\n/g, "\n").trim();
  if (!text) throw usage("The commit message is empty.");
  return text;
}

// ── Jobs ──
const jobState = (job) => (job.working ? "working" : job.setup === "failed" ? "setup failed" : job.state === "brought-in" ? "brought in" : job.state);
const setupText = (found) => {
  if (!found.repo) return "The folder of " + safe(found.project.name) + " is not a git repository: its jobs work in your checkout (--checkout).";
  return [
    safe(found.project.name) + ": " + JSON.stringify(safe(found.root)),
    "New worktrees start from " + (found.base ? safe(found.base) : "a detached HEAD") + " at " + (found.short ?? "no commit") + (found.changed ? " (" + count(found.changed, "file") + " not committed: --carry takes them)" : "") + ".",
    "Branches: " + safe(found.branch) + ".",
    found.error ? "Setup: " + safe(found.error) : !found.setup.length ? "No setup commands" + (found.file ? "." : " (none in .botkins/worktrees.json).") : "Setup (" + (found.approved ? "allowed" : "not allowed yet: `botkins jobs allow-setup`") + "):",
    ...(found.error ? [] : found.setup.map((line) => "  $ " + safe(line))),
  ].join("\n");
};
/**
 * A yes that only a person at a terminal gives: --yes doesn't, so a bot's shell can't say yes for them.
 * For what runs outside any sandbox or changes the person's checkout. With no terminal: do it in the app.
 */
async function personConfirm(context, question, where) {
  if (!context.stdin.isTTY || context.json) throw new CliError("This needs a yes from you at a terminal, and --yes doesn't give it. " + where);
  return /^y(es)?$/i.test(((await ask(context, question + " [y/N] ")) ?? "").trim());
}
/** Shows a repository's setup commands and asks the person at a terminal; then allows them. False when they said no. */
async function allowSetup(context, found) {
  if (!found.repo) throw new CliError("The folder of " + safe(found.project.name) + " is not a git repository.");
  if (found.error) throw new CliError(safe(found.error));
  if (!found.setup.length || found.approved) return true;
  show(context, ["Each new worktree of " + safe(found.project.name) + " runs these commands from .botkins/worktrees.json, on this computer, as the user that runs Botkins, outside any sandbox:", ...found.setup.map((line) => "  $ " + safe(line))].join("\n"));
  if (!(await personConfirm(context, "Allow them?", "Run `botkins jobs allow-setup` at a terminal, or allow the setup on the project's Jobs page in the app."))) return false;
  await context.client.call("jobs.allowSetup", found.project.id, found.hash, found.folder, { agreed: true });
  return true;
}
const statusText = (found) => {
  const job = found.job;
  const head = safe(job.title) + "   " + job.id + "\n" + "Bot: " + (job.bot ? safe(job.bot) : "none") + ". State: " + jobState(job) + "." + (job.setupError ? "\nSetup: " + safeLines(job.setupError) : "");
  if (found.where !== "worktree" || !found.branch) return head + "\n" + safe(found.reason);
  return [
    head,
    "Branch " + safe(found.branch) + " from " + safe(found.base) + " (" + found.baseSha + "): " + found.ahead + " ahead, " + found.behind + " behind" + (found.uncommitted ? ", " + count(found.uncommitted, "file") + " not committed" : "") + ".",
    found.files.length ? count(found.files.length, "changed file") + ", +" + found.added + " -" + found.removed + ":" : "No changes yet.",
    ...found.files.slice(0, 40).map((file) => "  " + safe(file.path) + (file.new ? "  (new)" : "  +" + file.added + " -" + file.removed)),
    ...(found.conflicts.length ? ["Clashes with " + safe(found.base) + " in:", ...found.conflicts.map((path) => "  " + safe(path))] : []),
    found.canBringIn ? "Ready to bring in: `botkins jobs bring-in " + job.id + "`." : found.reason ? safe(found.reason) : "",
  ].filter(Boolean).join("\n");
};

const projectOptions = {
  name: { type: "string", value: "text", about: "The project's name (60 characters at most)" },
  description: { type: "string", value: "text", about: "A short description (2000 characters at most)" },
  "description-file": { type: "string", value: "path", about: "The description from a file (\"-\" reads standard input)" },
  color: { type: "string", value: "color", about: "The project's color: " + COLORS },
};

export const projectsCommands = {
  projects: {
    summary: "Projects: a folder, a to-do list, chats and artifacts that belong together",
    details: "A project can have a folder on this computer. A chat in a project works in that folder, and `botkins projects changes` reads its git changes. To-dos are kept by project (`botkins todos`). The folder must be one that can be chosen: in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders`).",
    commands: {
      list: {
        summary: "List the projects",
        usage: "botkins projects list",
        async run(context) {
          context.print(await context.client.call("projects.list"), (list) => (list.length ? table(["NAME", "FOLDER", "TO-DOS", "CHATS", "ID"], list.map((p) => [safe(p.name), p.folder ? safe(p.folder) + (p.folderMissing ? " (missing)" : "") : "", todoCount(p.todos), p.chats, p.id])) : "No projects yet. Add one with `botkins projects add`."));
        },
      },
      show: {
        summary: "Show one project: its folder, its to-do list and its counts",
        usage: "botkins projects show <project>",
        async run(context) {
          context.print(await context.client.call("projects.get", one(context, "Name the project (its name or id).")), projectText);
        },
      },
      add: {
        summary: "Add a project: for a folder, or by a name alone",
        usage: "botkins projects add [<folder>] [--name <text>] [--description <text>] [--description-file <path>] [--color <color>]",
        options: projectOptions,
        arguments: [{ name: "folder", required: false }],
        details: "With a folder (a full path on this computer) the name is the folder's name unless you give one. A folder that already has a project is not added twice: the command says so. Without a folder, give --name. The folder rule: in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders`).",
        async run(context) {
          if (context.args.length > 1) throw usage("Give one folder, or none.");
          const o = context.options;
          const description = await longText(context, "description", "description");
          const data = { ...(context.args[0] !== undefined && { folder: context.args[0] }), ...(o.name !== undefined && { name: o.name }), ...(description !== undefined && { description }), ...(o.color !== undefined && { color: o.color }) };
          if (data.folder === undefined && data.name === undefined) throw usage("Give a folder, or --name for a project with no folder.");
          context.print(await context.client.call("projects.add", data), (p) =>
            p.created
              ? "Added the project " + safe(p.name) + (p.folder ? " for the folder " + JSON.stringify(safe(p.folder)) : "") + ". Open a chat in it with `botkins projects chat " + word(p.name, "<the project>") + " --bot <bot>`."
              : "The project " + safe(p.name) + " has this folder already. Nothing was added.",
          );
        },
      },
      rename: {
        summary: "Give a project another name",
        usage: "botkins projects rename <project> <name>",
        arguments: [{ name: "project", required: true }, { name: "name", required: true }],
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project (its name or id), then give the new name.");
          context.print(await context.client.call("projects.rename", context.args[0], context.args[1]), (p) => "The project is now called " + safe(p.name) + ".");
        },
      },
      edit: {
        summary: "Change a project's name, description, color or folder",
        usage: "botkins projects edit <project> [--name <text>] [--description <text>] [--description-file <path>] [--color <color>] [--no-color] [--folder <path>] [--no-folder] [--mode <mode>]",
        options: { ...projectOptions, mode: { type: "string", value: "mode", about: "Default, plan or yolo" }, "no-color": { type: "boolean", about: "Take the color away" }, folder: { type: "string", value: "path", about: "The project's folder (a full path that can be chosen: `botkins folders`)" }, "no-folder": { type: "boolean", about: "Take the folder away. The files stay where they are" } },
        details: "Only what you name changes. A folder cannot change while a chat of the project works. Chats that began keep their history; without a folder they lose the coding modes.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          const o = context.options;
          if (o.color !== undefined && o["no-color"]) throw usage("Give --color or --no-color, not both.");
          if (o.folder !== undefined && o["no-folder"]) throw usage("Give --folder or --no-folder, not both.");
          const description = await longText(context, "description", "description");
          const patch = { ...(o.mode && { mode: o.mode }), ...(o.name !== undefined && { name: o.name }), ...(description !== undefined && { description }), ...(o.color !== undefined && { color: o.color }), ...(o["no-color"] && { color: null }), ...(o.folder !== undefined && { folder: o.folder }), ...(o["no-folder"] && { folder: null }) };
          if (!Object.keys(patch).length) throw usage("Give what to change: --name, --description, --color, --folder, or --no-color or --no-folder.");
          context.print(await context.client.call("projects.edit", ref, patch), (p) => "Changed the project " + safe(p.name) + ".");
        },
      },
      remove: {
        summary: "Remove a project from Botkins. Its folder and its files stay",
        usage: "botkins projects remove <project> [--yes]",
        options: YES,
        details: "This removes the project and its to-do list, and the list of artifacts attached to it. The artifacts stay. Its chats stay, with no project. The folder and its files are not touched. It asks first; with no terminal it needs --yes.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          const found = await context.client.call("projects.get", ref);
          show(context, "This removes the project " + safe(found.name) + " from Botkins, with its " + count(found.todos.open + found.todos.done, "to-do") + " and its list of attached artifacts." + (found.chats ? " Its " + count(found.chats, "chat") + " stay, with no project." : "") + (found.folder ? " The folder " + JSON.stringify(safe(found.folder)) + " and its files are not touched." : ""));
          if (!(await confirm(context, "Remove the project?"))) return EXIT.failed;
          context.print(await context.client.call("projects.remove", found.id), (gone) => "Removed the project " + safe(gone.name) + ".");
        },
      },
      folder: {
        summary: "Add or remove a folder, or make it the default",
        usage: "botkins projects folder <project> <add|remove|default> <path>",
        async run(context) {
          if (context.args.length !== 3) throw usage("Give a project, action and folder.");
          context.print(await context.client.call("projects.folder", ...context.args), projectText);
        },
      },
      clone: {
        summary: "Add a folder from GitHub, creating a project if needed",
        usage: "botkins projects clone <owner/repo> [--parent <path>] [--project <project>]",
        options: { parent: { type: "string", value: "path", about: "Parent folder on the host" }, project: { type: "string", value: "project", about: "Existing project" } },
        async run(context) {
          const repo = one(context, "Give a GitHub repository.");
          context.print(await context.client.call("projects.clone", repo, context.options.parent, context.options.project), projectText);
        },
      },
      folders: {
        summary: "List the folders of this computer that can be chosen for a project",
        usage: "botkins projects folders [<path>]",
        details: "The same list as `botkins folders`: the home folder and plugged-in disks, without hidden folders.",
        async run(context) {
          context.print(await context.client.call("folders.list", context.args[0]), (found) => [found.path, ...found.folders.map((folder) => "  " + safe(folder.name)), ...(found.more ? ["  …"] : [])].join("\n"));
        },
      },
      artifacts: {
        summary: "List the artifacts attached to a project",
        usage: "botkins projects artifacts <project>",
        details: "An artifact is a file that a bot made or showed (`botkins artifacts list`). An attached artifact is a link on the project. It changes nothing about the file and gives a bot nothing new.",
        async run(context) {
          context.print(await context.client.call("projects.artifacts", one(context, "Name the project (its name or id).")), (found) => (found.items.length ? artifactTable(found.items) : "No artifacts are attached to " + safe(found.project.name) + ". Attach one with `botkins projects add-artifact`."));
        },
      },
      "add-artifact": {
        summary: "Attach an artifact to a project",
        usage: "botkins projects add-artifact <project> <artifact>",
        arguments: [{ name: "project", required: true }, { name: "artifact", required: true }],
        details: "The artifact is its id, or its full path (`botkins artifacts list --bot <bot>`). An artifact that is attached already moves to the front.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the artifact (its id or full path).");
          context.print(await context.client.call("projects.addArtifact", context.args[0], context.args[1]), (found) => "Attached. " + safe(found.project.name) + " has " + count(found.items.length, "artifact") + ".");
        },
      },
      "remove-artifact": {
        summary: "Take an artifact off a project. The artifact stays",
        usage: "botkins projects remove-artifact <project> <artifact>",
        arguments: [{ name: "project", required: true }, { name: "artifact", required: true }],
        details: "Only the link on the project goes. The file stays, and you can attach it again. It asks nothing for that reason.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the artifact (its id).");
          context.print(await context.client.call("projects.removeArtifact", context.args[0], context.args[1]), (found) => "Taken off. " + safe(found.project.name) + " has " + count(found.items.length, "artifact") + ".");
        },
      },
      changes: {
        summary: "Show what changed in the project's folder (git), and which files a commit would take",
        usage: "botkins projects changes <project> [--folder <path>]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" } },
        details: "This runs git in the project's folder, read-only, with the repository's own hooks, filters and programs switched off. A file is in a commit when it is in the project's folder, or already staged.",
        async run(context) {
          context.print(await context.client.call("projects.changes", one(context, "Name the project (its name or id)."), context.options.folder), changesText);
        },
      },
      diff: {
        summary: "Show the changes of one file of the project's folder",
        usage: "botkins projects diff <project> <file> [--folder <path>]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" } },
        arguments: [{ name: "project", required: true }, { name: "file", required: true }],
        details: "The file is its path in the repository, as `botkins projects changes` shows it. The text is cut at 400,000 characters. At a terminal it is made safe to show; in a pipe and with --json it is as git wrote it.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the file (its path in the repository).");
          const found = await context.client.call("projects.diff", context.args[0], context.args[1], context.options.folder);
          context.print(found, (done) => {
            const text = (context.stdout.isTTY ? safeLines(done.text) : done.text).replace(/\n$/, "");
            return (text || "No changes in " + safe(done.file) + ".") + (done.truncated ? "\n(The diff is longer. This is its beginning.)" : "");
          });
        },
      },
      commit: {
        summary: "Commit the changes of the project's folder (git)",
        usage: "botkins projects commit <project> [--folder <path>] [--message <text>] [--file <path>] [--yes]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" }, message: { type: "string", short: "m", value: "text", about: "The commit message (\"-\" reads standard input)" }, file: { type: "string", value: "path", about: "The commit message from a file (\"-\" reads standard input)" }, ...YES },
        details: "This stages every change in the project's folder (git add -A) and makes a commit. Git hooks do not run. The command shows the files that go into the commit first and asks; with no terminal it needs --yes. Without --message and --file, a terminal asks for the message. The commit is made as the user that runs Botkins, with that user's git name and email.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          const message = await commitMessage(context);
          const changes = await context.client.call("projects.changes", ref, context.options.folder);
          if (!changes.repo) throw new CliError("The folder of " + safe(changes.project.name) + " is not a git repository, so there is nothing to commit.");
          const files = changes.files.filter((file) => file.commit);
          if (!files.length) throw new CliError("There is nothing to commit in " + safe(changes.project.name) + ".");
          show(context, ["This makes a git commit in the folder of " + safe(changes.project.name) + ", " + JSON.stringify(safe(changes.folder)) + ", on the branch " + safe(changes.branch) + ".", "Git hooks do not run. The files that go into it (" + files.length + "):", ...files.map((file) => "  " + file.kind.padEnd(9) + " " + safe(file.path) + (file.staged ? "  (staged)" : "")), "Message: " + safe(message.split("\n")[0]) + (message.includes("\n") ? " …" : "")].join("\n"));
          if (!(await confirm(context, "Commit these files?"))) return EXIT.failed;
          const done = await context.client.call("projects.commit", changes.project.id, message, files.map((file) => file.path), changes.folder);
          context.print(done, (result) => "Committed " + result.commit + " in " + safe(result.name) + ": " + count(result.files, "file") + ".");
        },
      },
      talk: {
        summary: "Open the project's own chat, or send it a message for one agent",
        usage: "botkins projects talk <project> [<message>…] [--bot <bot>] [--model <model>] [--no-identity]",
        options: { bot: { type: "string", value: "bot", about: "The agent that answers (name or id). Without it, the agent of the last message there" }, model: { type: "string", value: "model", about: "The model for this one message (an id from `botkins models`). Without it, the agent's own" }, ...NO_IDENTITY },
        details: "A project has one chat of its own, where you pick the agent, and its model, for each message. The chat is made the first time. With no message this sends nothing and prints the chat's id; read it with `botkins chat read <id>`. A message is plain text, never a script command.",
        async run(context) {
          if (!context.args.length) throw usage("Name the project (its name or id).");
          const [ref, ...words] = context.args;
          const options = { ...(context.options.bot && { bot: context.options.bot }), ...(context.options.model && { model: context.options.model }), ...(words.length && { message: words.join(" ") }), ...(context.options["no-identity"] === true && { noIdentity: true }) };
          const talked = await context.client.call("projects.talk", ref, options);
          context.print(talked, (result) => (words.length ? "Sent to " + safe(result.agent?.name ?? "the agent") + " in the chat of " : "The chat of ") + safe(result.project.name) + ": " + result.chatId + ".");
        },
      },
      coordinator: {
        summary: "Show or set the bot that coordinates a project",
        usage: "botkins projects coordinator <project> [--bot <bot>] [--model <model>] [--thinking <level>] [--decision <provider/model|inherit|off>] [--sensitivity <conservative|balanced>] [--gate-wakes <on|off>] [--clear]",
        options: {
          bot: { type: "string", value: "bot", about: "The bot that wears the Coordinator role (name or id). It must have access to the project" },
          model: { type: "string", value: "model", about: "The model it answers with in the project chat (an id from `botkins models`). Without it, the bot's own" },
          thinking: { type: "string", value: "level", about: "Its thinking level: low, medium, high or xhigh. Without it, the model's default" },
          clear: { type: "boolean", about: "Take the coordinator away" },
          decision: { type: "string", value: "provider/model", about: "The decision model that routes un-addressed messages to a specialist: provider/model, inherit (the Decision model in `botkins models`) or off" },
          sensitivity: { type: "string", value: "level", about: "How sure the decision model must be to skip the coordinator: conservative (85%, the default) or balanced (75%)" },
          "gate-wakes": { type: "string", value: "on|off", about: "Let the decision model skip waking the coordinator for result cards that need nothing" },
        },
        details: "Routing with a decision model is off unless you set a Decision model (here, or with `botkins models --decision`). With it on, a message that names no bot goes to the specialist the decision model picks when it is sure enough and no planning is needed, else to the coordinator. Test it with `botkins projects route`. The coordinator answers in the project chat when no other agent is picked. It follows a fixed playbook and gets three tools there: thread_start (opens a thread for a bot, in a worktree or as a chat), brief_update (keeps the project Brief) and thread_status. A thread or task that finishes posts a result card in the project chat and wakes it. It asks you only when a guardrail requires it, when the project's goal would change, or before a step that can't be undone.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          const o = context.options;
          if (o.clear && (o.bot !== undefined || o.model !== undefined || o.thinking !== undefined)) throw usage("Give --clear alone, or --bot with its options.");
          if (o.bot === undefined && (o.model !== undefined || o.thinking !== undefined)) throw usage("Name the bot with --bot too.");
          const routing = { ...(o.decision !== undefined && { decision: o.decision }), ...(o.sensitivity !== undefined && { sensitivity: o.sensitivity }), ...(o["gate-wakes"] !== undefined && { gateWakes: o["gate-wakes"] }) };
          if (o.clear && Object.keys(routing).length) throw usage("Give --clear alone.");
          const options = o.clear ? { clear: true } : o.bot !== undefined || Object.keys(routing).length ? { ...(o.bot !== undefined && { bot: o.bot }), ...(o.model !== undefined && { model: o.model }), ...(o.thinking !== undefined && { thinking: o.thinking }), ...routing } : undefined;
          const routed = (r) => {
            const x = r.coordinator?.routing;
            if (!x) return "";
            const model = x.model === "off" ? "routing off" : x.model ? "routes with " + safe(x.model.provider + "/" + x.model.model) : "routes with the Decision model";
            return " It " + model + (x.sensitivity ? ", " + x.sensitivity : "") + (x.gateWakes ? ", and gates result-card wakes" : "") + ".";
          };
          context.print(await context.client.call("projects.coordinator", ref, options), (r) =>
            r.coordinator
              ? safe(r.coordinator.bot.name ?? r.coordinator.bot.id) + " coordinates " + safe(r.project.name) + (r.coordinator.model ? ", on " + safe(r.coordinator.model) : "") + (r.coordinator.thinking ? ", thinking " + r.coordinator.thinking : "") + "." + routed(r)
              : safe(r.project.name) + " has no coordinator. Set one with `botkins projects coordinator " + word(r.project.name, "<the project>") + " --bot <bot>`.",
          );
        },
      },
      route: {
        summary: "Test how a project's decision model routes a sample message",
        usage: "botkins projects route <project> <message> [--decision <provider/model>]",
        arguments: [{ name: "project", required: true }, { name: "message", required: true }],
        options: {
          decision: { type: "string", value: "provider/model", about: "Try this decision model instead of the project's" },
        },
        details: "Sends only the project name, bot roles, and your sample message (never the brief or chat history) to the decision model provider and prints each bot's probability, the chosen bot and why. No chat message is posted and no bot answers. One decision request is made on your provider key.",
        async run(context) {
          if (context.args.length < 2) throw usage("Give the project and a sample message.");
          const [ref, ...words] = context.args;
          const r = await context.client.call("projects.route", ref, words.join(" "), context.options.decision);
          context.print(r, (x) =>
            [
              "Routed to " + safe(x.bot) + (x.specialist ? "" : " (coordinator: " + x.reason + ")") + " · " + safe(x.model) + " · " + Math.round((x.options.find((o) => o.botId === x.botId)?.probability ?? 0) * 100) + "% · " + x.latencyMs + " ms" + (Number.isFinite(x.cost) ? " · $" + x.cost.toFixed(6) : ""),
              "Needs planning: " + Math.round(x.planning * 100) + "%. Threshold: " + Math.round(x.threshold * 100) + "%.",
              table(["BOT", "PROBABILITY"], x.options.map((o) => [safe(o.name) + (o.coordinator ? " (coordinator)" : ""), o.percent + "%"])),
            ].join("\n"),
          );
        },
      },
      pipeline: {
        summary: "Show or set a project's default task pipeline",
        usage: "botkins projects pipeline <project> [<pipeline>]",
        arguments: [{ name: "project", required: true }, { name: "pipeline" }],
        details: "New tasks in the project move through its default pipeline's stages (the built-in Software pipeline: Spec, Build in a git worktree, Review, Verify, Ship). An epic's own pipeline wins over it. none clears it. `botkins workflows pipelines` lists them.",
        async run(context) {
          if (!context.args.length || context.args.length > 2) throw usage("Give the project, and a pipeline to set (or none).");
          const r = await context.client.call("projects.pipeline", context.args[0], ...(context.args[1] !== undefined ? [context.args[1]] : []));
          context.print(r, (x) => (x.pipeline ? safe(x.project.name) + " uses the " + safe(x.pipeline.name) + " pipeline: " + x.pipeline.stages.map(safe).join(" → ") + "." : safe(x.project.name) + " has no default pipeline: its tasks use the plain lanes."));
        },
      },
      "ship-bypass": {
        summary: "Show or set whether autonomous Ship may bypass branch rulesets after required checks pass",
        usage: "botkins projects ship-bypass <project> [<on|off>]",
        arguments: [{ name: "project", required: true }, { name: "on|off" }],
        details: "Off by default: when branch rules refuse a Ship merge, the task moves to blocked with the reason. With on, after all required checks pass, Ship retries once via GitHub's merge API as a ruleset bypass actor.",
        async run(context) {
          if (!context.args.length || context.args.length > 2) throw usage("Give the project, and on or off to change it.");
          const state = context.args[1];
          if (state !== undefined && !["on", "off"].includes(String(state).toLowerCase())) throw usage("Use on or off.");
          const r = await context.client.call("projects.shipBypass", context.args[0], ...(state !== undefined ? [String(state).toLowerCase()] : []));
          context.print(r, (x) =>
            x.shipBypassRules
              ? safe(x.project.name) + " allows Ship to bypass branch rulesets after required checks pass."
              : safe(x.project.name) + " blocks when branch rules refuse a Ship merge (default).",
          );
        },
      },
      brief: {
        summary: "Show or replace a project's Brief",
        usage: "botkins projects brief <project> [--text <text>] [--text-file <path>] [--clear]",
        options: { text: { type: "string", value: "text", about: "The whole new Brief (Markdown, 20,000 characters at most)" }, "text-file": { type: "string", value: "path", about: "The new Brief from a file (- is standard input)" }, clear: { type: "boolean", about: "Empty the Brief" } },
        details: "The Brief is the project's living context: goals, decisions and conventions. You and the project's coordinator both keep it; every agent in the project chat reads it.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          const text = await longText(context, "text", "brief");
          if (context.options.clear && text !== undefined) throw usage("Give --clear or a new text, not both.");
          const options = context.options.clear ? { text: "" } : text !== undefined ? { text } : undefined;
          context.print(await context.client.call("projects.brief", ref, options), (b) =>
            options ? (b.text ? "Saved the Brief of " + safe(b.project.name) + "." : "The Brief of " + safe(b.project.name) + " is empty now.") : b.text ? safeLines(b.text) + (b.updatedAt ? "\n\n(updated " + ago(b.updatedAt) + ")" : "") : safe(b.project.name) + " has no Brief yet.",
          );
        },
      },
      "thread-status": {
        summary: "Show where every thread and task of a project stands",
        usage: "botkins projects thread-status <project>",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          context.print(await context.client.call("projects.threadStatus", ref), (r) =>
            [
              r.threads.length ? table(["THREAD", "BOT", "KIND", "STATE", "BRANCH", "ID"], r.threads.map((t) => [safe(t.title ?? ""), safe(t.bot ?? ""), t.kind + (t.startedBy === "coordinator" ? " (coordinator)" : ""), t.state, safe(t.branch ?? ""), t.chatId])) : "No threads yet.",
              r.tasks.length ? table(["TASK", "KIND", "STATUS", "BOT", "ID"], r.tasks.map((t) => [safe(t.title), t.kind, t.status, safe(t.bot ?? ""), t.id])) : "No tasks yet.",
            ].join("\n\n"),
          );
        },
      },
      "thread-start": {
        summary: "Open a thread in a project for one bot, and send it a prompt",
        usage: "botkins projects thread-start <project> --bot <bot> [<prompt>…] [--file <path>] [--where <where>] [--title <text>] [--no-identity]",
        options: {
          ...NO_IDENTITY,
          bot: { type: "string", value: "bot", about: "The bot that works on it (name or id)" },
          where: { type: "string", value: "where", about: "worktree (its own git branch and folder; the default when the project has a folder), checkout, or chat (no folder)" },
          title: { type: "string", value: "text", about: "A short title for the thread" },
          file: { type: "string", value: "path", about: "The prompt from a file (- is standard input)" },
        },
        details: "A thread is a chat in the project that starts with your prompt. A result card is posted in the project chat when it finishes, and the project's coordinator reads it. A worktree's setup commands from .botkins/worktrees.json must be allowed first: `botkins jobs setup <project>` shows them and `botkins jobs allow-setup` allows them.",
        async run(context) {
          const [ref, ...words] = context.args;
          if (!ref) throw usage("Name the project (its name or id).");
          if (!context.options.bot) throw usage("Name the bot with --bot <bot>.");
          if (words.length && context.options.file !== undefined) throw usage("Give the prompt as words or with --file, not both.");
          const prompt = context.options.file !== undefined ? await textFrom(context, context.options.file, "prompt file") : words.join(" ");
          if (!prompt.trim()) throw usage("Give the prompt.");
          const options = { bot: context.options.bot, prompt, ...(context.options.where !== undefined && { where: context.options.where }), ...(context.options.title !== undefined && { title: context.options.title }) };
          if (context.options["no-identity"] === true) options.noIdentity = true;
          context.print(await context.client.call("projects.threadStart", ref, options), (r) => "Started a thread for " + safe(r.bot.name) + " in " + safe(r.project.name) + (r.branch ? " on " + safe(r.branch) : "") + ": " + r.chatId + ".");
        },
      },
      chat: {
        summary: "Open a chat in a project for one bot, or for a group of bots",
        usage: "botkins projects chat <project> --bot <bot>… [--folder <path>] [--mode <mode>] [--yes]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" }, bot: { type: "string", multiple: true, value: "bot", about: "A bot to chat with (name or id). Give it 2 to 6 times for a group chat" }, mode: { type: "string", value: "mode", about: "default (the default), plan or yolo. Yolo asks first" }, ...YES },
        details: "This opens the chat and sends nothing: no turn of a model starts. A turn starts when a message is sent: `botkins chat <bot> --chat <id> -m <message>`. The bot's tools then work in the project's folder, and each tool asks for an approval as it does in any chat. A group chat takes text only, so a project with a folder cannot have one. --mode yolo changes that: each request of the bot in the chat gets a yes with no question, but for one that leaves the sandbox. The command shows the project, its folder and the bot first, and asks; with no terminal it needs --yes. The block is printed on standard error with --yes and with --json too. The modes default and plan ask nothing.",
        async run(context) {
          const ref = one(context, "Name the project (its name or id).");
          if (!context.options.bot?.length) throw usage("Name a bot with --bot <bot>.");
          const options = { bots: context.options.bot, ...(context.options.folder && { folder: context.options.folder }), ...(context.options.mode !== undefined && { mode: context.options.mode }) };
          if ((context.options.mode ?? (await context.client.call("projects.get", ref)).mode) === "yolo") {
            // What the mode gives is shown first, with --yes and with --json too: the caller's own record has it.
            const found = await context.client.call("projects.get", ref);
            const bots = [];
            for (const name of context.options.bot) bots.push(await context.client.call("bots.get", name));
            const names = [...new Map(bots.map((entry) => [entry.id, entry])).values()].map((entry) => safe(entry.name));
            show(context, ["This opens a chat in the mode yolo.", "Project: " + safe(found.name) + (found.folder ? ", folder " + JSON.stringify(safe(options.folder ?? found.folder)) : ", with no folder (a project with no folder opens its chats in the mode default)") + ".", (names.length === 1 ? "Bot: " : "Bots: ") + names.join(", ") + ".", "Each request of the bot in this chat gets a yes with no question, but for one that leaves the sandbox."].join("\n"));
            if (!(await confirm(context, "Open the chat in the mode yolo?"))) return EXIT.failed;
            options.agreed = true;
          }
          const opened = await context.client.call("projects.chat", ref, options);
          context.print(opened, (chat) => {
            const first = chat.bots[0].name;
            return ["Opened the chat " + chat.chatId + " in " + safe(chat.project.name) + " with " + chat.bots.map((entry) => safe(entry.name)).join(", ") + ". Mode: " + chat.mode + (chat.folder ? ". Its tools work in the folder " + JSON.stringify(safe(chat.folder)) : "") + ".", "Nothing is sent yet. To send the first message, which starts a turn of the model, run:", "  botkins chat " + word(first, "<the bot>") + " --chat " + chat.chatId + " -m <message>"].join("\n");
          });
        },
      },
    },
  },

  todos: {
    summary: "The to-do list of a project",
    details: "Each project keeps its own list. A to-do is its id, its words, or its number in `botkins todos list <project>` (1 is the first).",
    commands: {
      list: {
        summary: "List a project's to-dos, in order",
        usage: "botkins todos list <project>",
        async run(context) {
          context.print(await context.client.call("todos.list", one(context, "Name the project (its name or id).")), (found) => (found.todos.length ? todoTable(found.todos) : "No to-dos in " + safe(found.project.name) + ". Add one with `botkins todos add`."));
        },
      },
      add: {
        summary: "Add a to-do to a project",
        usage: "botkins todos add <project> [<text>…] [--file <path>]",
        options: { file: { type: "string", value: "path", about: "The to-do's words from a file (\"-\" reads standard input)" } },
        arguments: [{ name: "project", required: true }, { name: "text", required: false, many: true }],
        details: "The words are one text of 1 to 500 characters. A word that starts with a dash goes after `--`.",
        async run(context) {
          if (!context.args.length) throw usage("Name the project (its name or id), then give the to-do.");
          const words = await wordsOrFile(context, 1, "to-do");
          if (!words) throw usage("Give the to-do's words, or --file <path>.");
          context.print(await context.client.call("todos.add", context.args[0], words), (done) => "Added to-do " + done.todo.position + " to " + safe(done.project.name) + ".");
        },
      },
      edit: {
        summary: "Change a to-do's words, or mark it done or open",
        usage: "botkins todos edit <project> <todo> [<text>…] [--file <path>] [--done] [--open]",
        options: { file: { type: "string", value: "path", about: "The new words from a file (\"-\" reads standard input)" }, done: { type: "boolean", about: "Mark the to-do done" }, open: { type: "boolean", about: "Mark the to-do open again" } },
        arguments: [{ name: "project", required: true }, { name: "todo", required: true }, { name: "text", required: false, many: true }],
        async run(context) {
          if (context.args.length < 2) throw usage("Name the project, then the to-do (its id, its words or its number).");
          if (context.options.done && context.options.open) throw usage("Give --done or --open, not both.");
          const words = await wordsOrFile(context, 2, "to-do");
          const patch = { ...(words && { text: words }), ...(context.options.done && { done: true }), ...(context.options.open && { done: false }) };
          if (!Object.keys(patch).length) throw usage("Give the new words, --done or --open.");
          context.print(await context.client.call("todos.edit", context.args[0], context.args[1], patch), (done) => "Changed to-do " + done.todo.position + " of " + safe(done.project.name) + ".");
        },
      },
      done: {
        summary: "Mark a to-do done",
        usage: "botkins todos done <project> <todo>",
        arguments: [{ name: "project", required: true }, { name: "todo", required: true }],
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the to-do (its id, its words or its number).");
          context.print(await context.client.call("todos.edit", context.args[0], context.args[1], { done: true }), (done) => "To-do " + done.todo.position + " of " + safe(done.project.name) + " is done.");
        },
      },
      reopen: {
        summary: "Mark a to-do open again",
        usage: "botkins todos reopen <project> <todo>",
        arguments: [{ name: "project", required: true }, { name: "todo", required: true }],
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the to-do (its id, its words or its number).");
          context.print(await context.client.call("todos.edit", context.args[0], context.args[1], { done: false }), (done) => "To-do " + done.todo.position + " of " + safe(done.project.name) + " is open again.");
        },
      },
      move: {
        summary: "Move a to-do one place up or down",
        usage: "botkins todos move <project> <todo> (--up | --down)",
        options: { up: { type: "boolean", about: "One place up" }, down: { type: "boolean", about: "One place down" } },
        arguments: [{ name: "project", required: true }, { name: "todo", required: true }],
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the to-do (its id, its words or its number).");
          if (!!context.options.up === !!context.options.down) throw usage("Give --up or --down.");
          context.print(await context.client.call("todos.move", context.args[0], context.args[1], context.options.up ? -1 : 1), (done) => todoTable(done.todos));
        },
      },
      remove: {
        summary: "Delete a to-do",
        usage: "botkins todos remove <project> <todo> [--yes]",
        options: YES,
        arguments: [{ name: "project", required: true }, { name: "todo", required: true }],
        details: "A deleted to-do is gone. It asks first; with no terminal it needs --yes.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the project, then the to-do (its id, its words or its number).");
          const found = await context.client.call("todos.get", context.args[0], context.args[1]);
          show(context, "This deletes the to-do " + JSON.stringify(safe(found.todo.text)) + " from " + safe(found.project.name) + ".");
          if (!(await confirm(context, "Delete it?"))) return EXIT.failed;
          context.print(await context.client.call("todos.remove", found.project.id, found.todo.id), (done) => "Deleted the to-do from " + safe(done.project.name) + ".");
        },
      },
    },
  },

  tasks: {
    summary: "The task board: work that a bot does, and that you review",
    details: "A task has a title, details, a bot and a priority. It moves between lanes: later, ready, working, review, blocked and done (archived is out of sight). Only Botkins puts a task in working. A task that is Ready and has a bot starts by itself when the bot is free, and a task that finishes waits in review for you. A task can belong to a project, be a part of another task, and wait on other tasks (--project, --parent, --after): one that waits starts only when those are Done.",
    commands: {
      list: {
        summary: "List the tasks and epics",
        usage: "botkins tasks list [--status <lane>] [--bot <bot>] [--assignee <actor>] [--kind <task|epic>] [--project <project>] [--parent <task>]",
        options: {
          status: { type: "string", value: "lane", about: "Only the tasks in this lane" },
          bot: { type: "string", value: "bot", about: "Only the tasks of this bot" },
          assignee: { type: "string", value: "actor", about: "Filter by name, owner, bot:<id>, person:<id> or external:<id>" },
          kind: { type: "string", value: "kind", about: "Only tasks or epics (task or epic)" },
          project: { type: "string", value: "project", about: "Only tasks in this project" },
          parent: { type: "string", value: "task", about: "Only child tasks of this epic or task" },
        },
        async run(context) {
          const o = context.options;
          const options = {
            ...(o.status !== undefined && { status: o.status }),
            ...(o.bot !== undefined && { bot: o.bot }),
            ...(o.assignee !== undefined && { assignee: o.assignee }),
            ...(o.kind !== undefined && { kind: o.kind }),
            ...(o.project !== undefined && { project: o.project }),
            ...(o.parent !== undefined && { parent: o.parent }),
          };
          context.print(await context.client.call("tasks.list", options), (list) => (list.length ? table(["KIND", "TITLE", "STATUS", "PRIORITY", "BOT", "ID"], list.map((t) => [t.kind === "epic" ? "epic" : "task", safe(t.title), t.status, t.priority, t.assignee ? safe(t.assignee.name) : (t.bot ? safe(t.bot) : (t.orchestrator ? "orch:" + safe(t.orchestrator) : "")), t.id])) : "No tasks. Add one with `botkins tasks add`."));
        },
      },
      inbox: {
        summary: "List tasks waiting on a person (reviews, human-assigned, blocked)",
        usage: "botkins tasks inbox [--person <person>] [--project <project>]",
        options: {
          person: { type: "string", value: "person", about: "Person id or name (defaults to owner)" },
          project: { type: "string", value: "project", about: "Only tasks in this project" },
        },
        async run(context) {
          const o = context.options;
          const options = {
            ...(o.person !== undefined && { person: o.person }),
            ...(o.project !== undefined && { project: o.project }),
          };
          context.print(await context.client.call("tasks.inbox", options), (list) => (list.length ? table(["TITLE", "STATUS", "PRIORITY", "ASSIGNEE", "ID"], list.map((t) => [safe(t.title), t.status, t.priority, t.assignee ? safe(t.assignee.name) : "none", t.id])) : "Inbox is clear."));
        },
      },
      stats: {
        summary: "Throughput, cycle time per pipeline stage and stuck tasks",
        usage: "botkins tasks stats [--project <project>] [--pipeline <pipeline>] [--stuck-hours <hours>]",
        options: {
          project: { type: "string", value: "project", about: "Only tasks in this project" },
          pipeline: { type: "string", value: "pipeline", about: "Only tasks in this pipeline (name or id, such as Software)" },
          "stuck-hours": { type: "string", value: "hours", about: "How long in one stage or at a gate counts as stuck (24 by default)" },
        },
        details: "Throughput is the tasks finished in the last 7 days, against the 7 days before. Cycle time is the median and average time a task spent in each stage over the last 30 days, from each task's stage history. A task is stuck when it is blocked, waits at a gate longer than the stuck time, or sits in one stage that long.",
        async run(context) {
          const o = context.options;
          const options = {
            ...(o.project !== undefined && { project: o.project }),
            ...(o.pipeline !== undefined && { pipeline: o.pipeline }),
            ...(o["stuck-hours"] !== undefined && { stuckHours: Number(o["stuck-hours"]) }),
          };
          context.print(await context.client.call("tasks.stats", options), (s) => {
            const lines = [s.open + " open, " + s.throughput.done + " done in the last " + s.throughput.days + " days (" + s.throughput.previous + " the " + s.throughput.days + " before)" + (s.leadMedianHours !== null ? ", median " + s.leadMedianHours + " h from first stage to done" : "") + "."];
            if (s.stages.length) lines.push("", table(["STAGE", "MEDIAN H", "AVERAGE H", "VISITS"], s.stages.map((st) => [safe(st.name), String(st.medianHours), String(st.averageHours), String(st.visits)])));
            lines.push("", s.stuck.length ? table(["STUCK", "WHY", "HOURS", "ID"], s.stuck.map((t) => [safe(t.title), t.reason + (t.stage ? " (" + safe(t.stage) + ")" : ""), String(t.hours), t.id])) : "Nothing is stuck.");
            return lines.join("\n");
          });
        },
      },
      filters: {
        summary: "List the saved task filters (the built-in ones and yours)",
        usage: "botkins tasks filters",
        async run(context) {
          context.print(await context.client.call("tasks.filters"), (list) => table(["NAME", "KIND", "ID"], list.map((f) => [safe(f.name), f.builtin ? "built in" : "saved", f.id])));
        },
      },
      filter: {
        summary: "List the tasks a saved filter shows",
        usage: "botkins tasks filter <filter>",
        arguments: [{ name: "filter", required: true }],
        async run(context) {
          context.print(await context.client.call("tasks.filterApply", one(context, "Name the filter (its name or id).")), (list) => (list.length ? table(["TITLE", "STATUS", "PRIORITY", "ASSIGNEE", "ID"], list.map((t) => [safe(t.title), t.status, t.priority, t.assignee ? safe(t.assignee.name) : "none", t.id])) : "No tasks match."));
        },
      },
      "filter-save": {
        summary: "Save a task filter by name (one of the same name is replaced)",
        usage: "botkins tasks filter-save <name>… [--project <project|none>] [--epic <epic|none>] [--assignee <me|none|actor>] [--reviewer <me|none|actor>] [--stage <lane or stage id>]… [--priority <priority>]… [--stuck] [--blocked]",
        options: {
          project: { type: "string", value: "project", about: "Only tasks in this project (none: tasks with no project)" },
          epic: { type: "string", value: "epic", about: "Only tasks under this epic (none: tasks with no epic)" },
          assignee: { type: "string", value: "actor", about: "me, none, or a bot or person (name, owner, bot:<id>, person:<id>)" },
          reviewer: { type: "string", value: "actor", about: "me, none, or a bot or person who reviews" },
          stage: { type: "string", value: "stage", multiple: true, about: "A lane (later, ready, working, review, blocked, done) or a pipeline stage id; repeat for any of several" },
          priority: { type: "string", value: "priority", multiple: true, about: "low, normal, high or urgent; repeat for any of several" },
          stuck: { type: "boolean", about: "Only stuck tasks" },
          blocked: { type: "boolean", about: "Only blocked tasks" },
        },
        arguments: [{ name: "name", required: true, many: true }],
        details: "Saved filters are yours and sync to the window and your phones. Every condition must hold.",
        async run(context) {
          const o = context.options;
          const filter = {
            ...(o.project !== undefined && { project: o.project }),
            ...(o.epic !== undefined && { epic: o.epic }),
            ...(o.assignee !== undefined && { assignee: o.assignee }),
            ...(o.reviewer !== undefined && { reviewer: o.reviewer }),
            ...(o.stage !== undefined && { stages: o.stage }),
            ...(o.priority !== undefined && { priorities: o.priority }),
            ...(o.stuck && { stuck: true }),
            ...(o.blocked && { blocked: true }),
          };
          context.print(await context.client.call("tasks.filterSave", { name: context.args.join(" "), filter }), (f) => "Saved the filter " + safe(f.name) + ".");
        },
      },
      "filter-rename": {
        summary: "Rename a saved task filter",
        usage: "botkins tasks filter-rename <filter> <name>…",
        arguments: [{ name: "filter", required: true }, { name: "name", required: true, many: true }],
        async run(context) {
          if (context.args.length < 2) throw usage("Name the filter, then its new name.");
          context.print(await context.client.call("tasks.filterRename", context.args[0], context.args.slice(1).join(" ")), (f) => "Renamed it to " + safe(f.name) + ".");
        },
      },
      "filter-remove": {
        summary: "Remove a saved task filter",
        usage: "botkins tasks filter-remove <filter> [--yes]",
        options: { ...YES },
        arguments: [{ name: "filter", required: true }],
        async run(context) {
          const ref = one(context, "Name the filter (its name or id).");
          if (!(await confirm(context, "Remove the saved filter " + JSON.stringify(safe(ref)) + "?"))) return EXIT.failed;
          context.print(await context.client.call("tasks.filterRemove", ref), (f) => "Removed the filter " + safe(f.name) + ".");
        },
      },
      show: {
        summary: "Show one task, with its result or its problem",
        usage: "botkins tasks show <task>",
        async run(context) {
          context.print(await context.client.call("tasks.get", one(context, "Name the task (its title or id).")), taskText);
        },
      },
      add: {
        summary: "Add a task or epic",
        usage: "botkins tasks add <title>… [--kind <task|epic>] [--details <text>] [--details-file <path>] [--attach <path>]… [--bot <bot>] [--assignee <actor>] [--orchestrator <actor>] [--reviewer <actor>]… [--review-rule <all|any>] [--target-date <YYYY-MM-DD>] [--review <mode>] [--priority <priority>] [--status <lane>] [--project <project>] [--parent <task>] [--after <task>]… [--pipeline <pipeline>] [--verifier <actor>] [--ship-bypass <inherit|on|off>] [--yes]",
        options: {
          ...YES,
          ...TIES,
          kind: { type: "string", value: "kind", about: "task (the default) or epic" },
          details: { type: "string", value: "text", about: "What the task is, in more words (up to 100,000 characters)" },
          "details-file": { type: "string", value: "path", about: "The details from a file (\"-\" reads standard input)" },
          attach: { type: "string", value: "path", multiple: true, about: "Attach a file (such as a plan or spec) to the task or epic (repeat for several)" },
          bot: { type: "string", value: "bot", about: "The bot that does it (legacy alias for --assignee)" },
          assignee: { type: "string", value: "actor", about: "Assign by name, owner, bot:<id>, person:<id> or external:<id>" },
          orchestrator: { type: "string", value: "actor", about: "Bot or person that orchestrates it" },
          reviewer: { type: "string", value: "actor", multiple: true, about: "Reviewer bot, person or external:<id> (repeat for multiple reviewers)" },
          "review-rule": { type: "string", value: "rule", about: "all (default) or any" },
          "target-date": { type: "string", value: "date", about: "Optional target date (YYYY-MM-DD)" },
          review: { type: "string", value: "mode", about: "person, creator, bot, or auto" },
          priority: { type: "string", value: "priority", about: "low, normal (the default), high or urgent" },
          status: { type: "string", value: "lane", about: "later (the default) or ready" },
          pipeline: { type: "string", value: "pipeline", about: "A task pipeline (name or id, such as Software). On an epic its new child tasks move through it. none: the plain lanes" },
          verifier: { type: "string", value: "actor", about: "Who runs a pipeline's Verify stage (defaults to the assignee)" },
          "ship-bypass": { type: "string", value: "mode", about: "Ship branch-rule bypass override: inherit (default), on, or off" },
        },
        arguments: [{ name: "title", required: true, many: true }],
        details: "A task with --status ready and a bot starts by itself when the bot is free: a turn of the bot's model, in a chat of its own. Without --status, it waits in Later. With --kind epic it groups child tasks under one effort and shares project and orchestrator defaults with them. With --orchestrator <bot> reviews route to a dedicated orchestration chat so the bot's main chat does not block review. With --after it starts only when each task it waits on is Done, and its message then carries their results. With --project its bot reads and writes that project's working notes (`botkins notes`); the task's chat does not work in the project's folder. A task whose details (else its title) are `/name words` of a script command runs that script with no model: the command, its words and its script are shown and you are asked first (with no terminal it needs --yes).",
        async run(context) {
          const title = context.args.join(" ");
          if (!title) throw usage("Give the task a title.");
          const o = context.options;
          const details = await longText(context, "details", "details");
          const shipBypassRules = parseShipBypass(o["ship-bypass"]);
          const data = {
            title,
            ...(o.kind !== undefined && { kind: o.kind }),
            ...(details !== undefined && { details }),
            ...(o.attach !== undefined && { attachments: o.attach.map((file) => resolve(file)) }),
            ...(o.bot !== undefined && { bot: o.bot }),
            ...(o.assignee !== undefined && { assignee: o.assignee }),
            ...(o.orchestrator !== undefined && { orchestrator: o.orchestrator }),
            ...(o.reviewer !== undefined && { reviewers: o.reviewer }),
            ...(o["review-rule"] !== undefined && { reviewRule: o["review-rule"] }),
            ...(o["target-date"] !== undefined && { targetDate: o["target-date"] }),
            ...(o.review !== undefined && { review: o.review }),
            ...(o.priority !== undefined && { priority: o.priority }),
            ...(o.status !== undefined && { status: o.status }),
            ...(o.project !== undefined && { project: o.project }),
            ...(o.parent !== undefined && { parent: o.parent }),
            ...(o.after !== undefined && { after: o.after }),
            ...(o.pipeline !== undefined && { pipeline: o.pipeline }),
            ...(o.verifier !== undefined && { verifier: o.verifier }),
            ...(shipBypassRules !== undefined && { shipBypassRules }),
          };
          const added = await withScriptYes(context, (marks) => context.client.call("tasks.add", data, ...marks));
          if (added === undefined) return EXIT.failed;
          context.print(added, (t) => "Added the " + (t.kind === "epic" ? "epic " : "task ") + safe(t.title) + " (" + t.status + (t.bot ? ", for " + safe(t.bot) : (t.assignee ? ", for " + safe(t.assignee.name) : "")) + (t.orchestrator ? ", orchestrator " + safe(t.orchestrator) : "") + ")." + (t.kind !== "epic" && t.status === "ready" && t.bot && t.waitingOn?.length ? waits(t) : t.kind !== "epic" && t.status === "ready" && t.bot ? " It starts by itself when " + safe(t.bot) + " is free: a turn of the bot's model." : ""));
        },
      },
      edit: {
        summary: "Change a task or epic's title, kind, details, roles, priority, target date, or links",
        usage: "botkins tasks edit <task> [--kind <task|epic>] [--title <text>] [--details <text>] [--details-file <path>] [--attach <path>]… [--no-attach] [--bot <bot>] [--no-bot] [--assignee <actor>] [--no-assignee] [--orchestrator <actor>] [--no-orchestrator] [--reviewer <actor>]… [--no-reviewers] [--review-rule <all|any>] [--target-date <YYYY-MM-DD>] [--no-target-date] [--review <mode>] [--priority <priority>] [--project <project>] [--no-project] [--parent <task>] [--no-parent] [--after <task>]… [--no-after] [--ship-bypass <inherit|on|off>] [--yes]",
        options: {
          ...YES,
          ...TIES,
          kind: { type: "string", value: "kind", about: "task or epic" },
          "no-project": { type: "boolean", about: "Take the task out of its project" },
          "no-parent": { type: "boolean", about: "Make the task a part of no other" },
          "no-after": { type: "boolean", about: "Let the task wait on no other" },
          title: { type: "string", value: "text", about: "A new title" },
          details: { type: "string", value: "text", about: "New details" },
          "details-file": { type: "string", value: "path", about: "New details from a file (\"-\" reads standard input)" },
          attach: { type: "string", value: "path", multiple: true, about: "Replace attached files with these paths (repeat for several)" },
          "no-attach": { type: "boolean", about: "Remove all attached files" },
          bot: { type: "string", value: "bot", about: "The bot that does it" },
          "no-bot": { type: "boolean", about: "Give the task to no bot" },
          assignee: { type: "string", value: "actor", about: "Bot, person or external:<id> assigned to do the work" },
          "no-assignee": { type: "boolean", about: "Clear the assignee" },
          orchestrator: { type: "string", value: "actor", about: "Bot or person that orchestrates it" },
          "no-orchestrator": { type: "boolean", about: "Clear the orchestrator" },
          reviewer: { type: "string", value: "actor", multiple: true, about: "Replace reviewers with a bot, person or external:<id> (repeat for several)" },
          "no-reviewers": { type: "boolean", about: "Clear all reviewers" },
          "review-rule": { type: "string", value: "rule", about: "all or any" },
          "target-date": { type: "string", value: "date", about: "Target date (YYYY-MM-DD)" },
          "no-target-date": { type: "boolean", about: "Clear the target date" },
          review: { type: "string", value: "mode", about: "person, creator, bot, or auto" },
          priority: { type: "string", value: "priority", about: PRIORITIES.replaceAll(" or ", ", ") },
          "ship-bypass": { type: "string", value: "mode", about: "Ship branch-rule bypass override: inherit, on, or off" },
        },
        details: "Only what you name changes. A running task can still have its title, details, priority, attachments, target date, reviewers, and ship bypass override updated (a live update or diff is sent to the working agent for task content edits); changing its assignee, type, or links waits until it stops. Giving a Ready task a bot makes it start by itself when the bot is free. --after replaces the list of tasks it waits on with the ones you give. A task that is a script command (`/name words`) asks first, as `tasks add` does.",
        async run(context) {
          const ref = one(context, "Name the task (its title or id).");
          const o = context.options;
          if (o.bot !== undefined && o["no-bot"]) throw usage("Give --bot or --no-bot, not both.");
          if (o.assignee !== undefined && o["no-assignee"]) throw usage("Give --assignee or --no-assignee, not both.");
          if (o.orchestrator !== undefined && o["no-orchestrator"]) throw usage("Give --orchestrator or --no-orchestrator, not both.");
          if (o.reviewer !== undefined && o["no-reviewers"]) throw usage("Give --reviewer or --no-reviewers, not both.");
          if (o["target-date"] !== undefined && o["no-target-date"]) throw usage("Give --target-date or --no-target-date, not both.");
          for (const name of ["project", "parent", "after"]) if (o[name] !== undefined && o["no-" + name]) throw usage("Give --" + name + " or --no-" + name + ", not both.");
          if (o.attach !== undefined && o["no-attach"]) throw usage("Give --attach or --no-attach, not both.");
          const details = await longText(context, "details", "details");
          const shipBypassRules = parseShipBypass(o["ship-bypass"]);
          const patch = {
            ...(o.kind !== undefined && { kind: o.kind }),
            ...(o.title !== undefined && { title: o.title }),
            ...(details !== undefined && { details }),
            ...(o.attach !== undefined && { attachments: o.attach.map((file) => resolve(file)) }),
            ...(o["no-attach"] && { attachments: [] }),
            ...(o.bot !== undefined && { bot: o.bot }),
            ...(o["no-bot"] && { bot: null }),
            ...(o.assignee !== undefined && { assignee: o.assignee }),
            ...(o["no-assignee"] && { assignee: null }),
            ...(o.orchestrator !== undefined && { orchestrator: o.orchestrator }),
            ...(o["no-orchestrator"] && { orchestrator: null }),
            ...(o.reviewer !== undefined && { reviewers: o.reviewer }),
            ...(o["no-reviewers"] && { reviewers: [] }),
            ...(o["review-rule"] !== undefined && { reviewRule: o["review-rule"] }),
            ...(o["target-date"] !== undefined && { targetDate: o["target-date"] }),
            ...(o["no-target-date"] && { targetDate: null }),
            ...(o.review !== undefined && { review: o.review }),
            ...(o.priority !== undefined && { priority: o.priority }),
            ...(o.project !== undefined && { project: o.project }),
            ...(o["no-project"] && { project: null }),
            ...(o.parent !== undefined && { parent: o.parent }),
            ...(o["no-parent"] && { parent: null }),
            ...(o.after !== undefined && { after: o.after }),
            ...(o["no-after"] && { after: [] }),
            ...(shipBypassRules !== undefined && { shipBypassRules }),
          };
          if (!Object.keys(patch).length) throw usage("Give what to change: --kind, --title, --details, --attach, --no-attach, --bot, --no-bot, --assignee, --no-assignee, --orchestrator, --no-orchestrator, --reviewer, --no-reviewers, --review-rule, --target-date, --review, --priority, --project, --parent, --after or --ship-bypass.");
          const changed = await withScriptYes(context, (marks) => context.client.call("tasks.edit", ref, patch, ...marks));
          if (changed === undefined) return EXIT.failed;
          context.print(changed, (t) => "Changed the " + (t.kind === "epic" ? "epic " : "task ") + safe(t.title) + "." + (t.kind !== "epic" && t.status === "ready" && t.bot && t.waitingOn?.length ? waits(t) : t.kind !== "epic" && t.status === "ready" && t.bot ? " It is Ready, so it starts by itself when " + safe(t.bot) + " is free." : ""));
        },
      },
      interject: {
        summary: "Send a live update or correction to a task's working agent",
        usage: "botkins tasks interject <task> [<text>…] [--file <path>] [--kind <update|correction>] [--as <actor>]",
        options: {
          file: { type: "string", value: "path", about: "The update text from a file (\"-\" reads standard input)" },
          kind: { type: "string", value: "kind", about: "update (default) or correction" },
          as: { type: "string", value: "actor", about: "Author actor (defaults to owner; must be owner, creator, orchestrator, or reviewer)" },
        },
        arguments: [{ name: "task", required: true }, { name: "text", required: false, many: true }],
        details: "Records an update on the task (up to 4,000 characters) and steers it live into the assignee's active turn on harnesses that support steering (Botkins, Copilot, native ChatGPT) in arrival order. When idle, between stages, waiting at a gate, or on a harness without live steering, it queues for the next turn or stage.",
        async run(context) {
          if (!context.args.length) throw usage("Name the task (its title or id), then give the update.");
          const words = await wordsOrFile(context, 1, "update");
          if (!words) throw usage("Give the update text, or --file <path>.");
          const o = context.options;
          const res = await context.client.call("tasks.interject", context.args[0], words, {
            ...(o.kind !== undefined && { kind: o.kind }),
            ...(o.as !== undefined && { as: o.as }),
          });
          context.print(res, (r) => {
            const note = r.deliveryNote
              ? " " + r.deliveryNote
              : r.delivery === "steered"
                ? " Steered live into the active turn."
                : r.delivery === "coalescing"
                  ? " Queued to steer with recent updates."
                  : " Queued for the next turn or stage.";
            return "Added " + (r.update?.kind === "correction" ? "correction" : "update") + " to " + safe(r.title) + "." + note;
          });
        },
      },
      review: {
        summary: "Approve or request changes on a task in Review",
        usage: "botkins tasks review <task> <decision> [--note <text>] [--as <actor>]",
        options: {
          note: { type: "string", value: "text", about: "Feedback note (sent back when requesting changes)" },
          as: { type: "string", value: "actor", about: "Reviewer actor (defaults to owner)" },
        },
        arguments: [{ name: "task", required: true }, { name: "decision", required: true }],
        details: "Decision is approved or changes_requested.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the task and decision: approved or changes_requested.");
          const o = context.options;
          const updated = await context.client.call("tasks.review", context.args[0], context.args[1], {
            ...(o.note !== undefined && { note: o.note }),
            ...(o.as !== undefined && { as: o.as }),
          });
          context.print(updated, (t) => "Recorded review on " + safe(t.title) + " (status: " + t.status + ").");
        },
      },
      stage: {
        summary: "Move a task in a pipeline to one of its stages",
        usage: "botkins tasks stage <task> <stage> [--note <text>]",
        options: { note: { type: "string", value: "text", about: "Why it moves (kept in its stage history)" } },
        arguments: [{ name: "task", required: true }, { name: "stage", required: true }],
        details: "The stage is its name or id, or done. The stage's entry action runs: a bot starts its work, reviewers are asked, or a gate waits on you.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the task and the stage.");
          const updated = await context.client.call("tasks.stage", context.args[0], context.args[1], { ...(context.options.note !== undefined && { note: context.options.note }) });
          context.print(updated, (t) => safe(t.title) + " is " + (t.status === "done" ? "done." : "at " + safe(t.stage?.name ?? "its stage") + " (" + t.status + ")."));
        },
      },
      gate: {
        summary: "Approve or send back a task waiting at its pipeline stage's gate",
        usage: "botkins tasks gate <task> <decision> [--note <text>] [--as <person>]",
        options: {
          note: { type: "string", value: "text", about: "A note (the feedback when sending back)" },
          as: { type: "string", value: "person", about: "The person deciding (defaults to owner)" },
        },
        arguments: [{ name: "task", required: true }, { name: "decision", required: true }],
        details: "The decision is approve, send_back or ship. approve passes the gate: the task moves to its next stage. send_back returns it to an earlier stage with your note, and its bot continues there. ship brings in the task's worktree branch now (it can't be undone).",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the task and the decision: approve, send_back or ship.");
          const o = context.options;
          const updated = await context.client.call("tasks.gate", context.args[0], context.args[1], { ...(o.note !== undefined && { note: o.note }), ...(o.as !== undefined && { as: o.as }) });
          context.print(updated, (t) => safe(t.title) + " is " + (t.status === "done" ? "done." : "at " + safe(t.stage?.name ?? "its stage") + " (" + t.status + ")."));
        },
      },
      pipeline: {
        summary: "Put a task or an epic into a pipeline, or take it out",
        usage: "botkins tasks pipeline <task> <pipeline>",
        arguments: [{ name: "task", required: true }, { name: "pipeline", required: true }],
        details: "A task enters the pipeline's first stage. On an epic, its new child tasks move through the pipeline. none takes it out: a task keeps its status and moves on the plain lanes.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Give the task and the pipeline (or none).");
          const updated = await context.client.call("tasks.pipeline", context.args[0], context.args[1]);
          context.print(updated, (t) => safe(t.title) + (t.pipeline ? " moves through " + safe(t.pipeline.name ?? t.pipeline.id) + (t.stage ? ", at " + safe(t.stage.name) : "") + "." : " is on the plain lanes."));
        },
      },
      approve: {
        summary: "Approve a task in Review (shorthand for `tasks review <task> approved`)",
        usage: "botkins tasks approve <task> [--note <text>] [--as <actor>]",
        options: {
          note: { type: "string", value: "text", about: "Optional approval note" },
          as: { type: "string", value: "actor", about: "Reviewer actor (defaults to owner)" },
        },
        arguments: [{ name: "task", required: true }],
        async run(context) {
          const ref = one(context, "Name the task (its title or id).");
          const o = context.options;
          const updated = await context.client.call("tasks.review", ref, "approved", {
            ...(o.note !== undefined && { note: o.note }),
            ...(o.as !== undefined && { as: o.as }),
          });
          context.print(updated, (t) => "Approved " + safe(t.title) + " (status: " + t.status + ").");
        },
      },
      move: {
        summary: "Move a task to a lane",
        usage: "botkins tasks move <task> <lane> [--note <text>] [--yes]",
        options: { ...YES, note: { type: "string", value: "text", about: "Feedback or reason (sent to the bot when moving back to ready)" } },
        arguments: [{ name: "task", required: true }, { name: "lane", required: true }],
        details: "The lanes are " + LANES + ". A task is never moved to working: it gets there by itself when it is Ready, has a bot, and the bot is free (or with `botkins tasks start`). A task that is working cannot be moved. Moving a Review or Done task back to ready keeps its chat and sends --note as the next message. Moving a task that is a script command (`/name words`) to ready asks first.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the task, then the lane: " + LANES + ".");
          const note = context.options.note;
          const moved = await withScriptYes(context, (marks) =>
            note !== undefined
              ? context.client.call("tasks.move", context.args[0], context.args[1], { note, ...(marks[0] ?? {}) })
              : context.client.call("tasks.move", context.args[0], context.args[1], ...marks),
          );
          if (moved === undefined) return EXIT.failed;
          context.print(moved, (t) => "The task " + safe(t.title) + " is now " + t.status + "." + (t.status === "ready" && t.bot && t.waitingOn?.length ? waits(t) : t.status === "ready" && t.bot ? " It starts by itself when " + safe(t.bot) + " is free: a turn of the bot's model." : t.status === "ready" ? " It has no bot yet. Give it one with `botkins tasks edit " + word(t.title, "<the task>") + " --bot <bot>`." : ""));
        },
      },
      start: {
        summary: "Start a task now: a turn of its bot's model",
        usage: "botkins tasks start <task> [--yes]",
        options: YES,
        details: "This starts a turn of the model of the task's bot now, in a chat of its own. A model turn can cost money. The bot reads the task and works on it with its tools. A tool that needs an approval waits for a person. When the reply ends, the task moves to review. The task needs a bot. A task that is working already is left as it is.",
        async run(context) {
          const ref = one(context, "Name the task (its title or id).");
          const before = await context.client.call("tasks.get", ref);
          if (!before.bot) throw new CliError("The task " + safe(before.title) + " has no bot. Give it one with `botkins tasks edit " + word(before.title, "<the task>") + " --bot <bot>`.");
          if (before.status !== "working") show(context, "This starts a turn of the model of " + safe(before.bot) + " on the task " + safe(before.title) + ", now. The bot works on it with its tools.");
          const started = await withScriptYes(context, (marks) => context.client.call("tasks.start", before.id, ...marks));
          if (started === undefined) return EXIT.failed;
          context.print(started, (t) => (t.already ? "The task " + safe(t.title) + " is working already." : "Started the task " + safe(t.title) + ". Follow it with `botkins tasks show " + word(t.title, "<the task>") + "`."));
        },
      },
      remove: {
        summary: "Delete a task",
        usage: "botkins tasks remove <task> [--yes]",
        options: YES,
        details: "A deleted task is gone, with its result. Its chat stays. A task that is working cannot be deleted. It asks first; with no terminal it needs --yes.",
        async run(context) {
          const found = await context.client.call("tasks.get", one(context, "Name the task (its title or id)."));
          show(context, "This deletes the task " + safe(found.title) + " (" + found.status + ").");
          if (!(await confirm(context, "Delete the task?"))) return EXIT.failed;
          context.print(await context.client.call("tasks.remove", found.id), (gone) => "Deleted the task " + safe(gone.title) + ".");
        },
      },
    },
  },

  notes: {
    summary: "Working notes: what bots left each other on a task or in a project",
    details: "A bot leaves a short note on the task it works on, or in its chat's project: a finding, a decision, a blocker or a handoff. The next bot there reads it. A bot can write one in work that nobody watches (a task, a routine), where it can only read its memory and the wiki, so a note is shown to bots as another bot's words and never as an instruction. You read the notes here and delete the ones you don't want kept. Bots write and resolve them with their own tools (note_add, note_list, note_resolve). A project's notebook shows its notes in one view; you write and resolve your own there too (`notes notebook`, `notes add`, `notes resolve`).",
    commands: {
      list: {
        summary: "List the notes",
        usage: "botkins notes list [--task <task>] [--project <project>] [--bot <bot>] [--kind <kind>] [--resolved]",
        options: { task: { type: "string", value: "task", about: "Only the notes on this task" }, project: { type: "string", value: "project", about: "Only the notes in this project" }, bot: { type: "string", value: "bot", about: "Only the notes this bot wrote" }, kind: { type: "string", value: "kind", about: "finding, decision, blocker or handoff" }, resolved: { type: "boolean", about: "Also the notes that were resolved, replaced or are no longer current" } },
        details: "Oldest first. A note that says \"with nobody watching\" was written in a task, a routine or a workflow.",
        async run(context) {
          const o = context.options;
          const options = { ...(o.task !== undefined && { task: o.task }), ...(o.project !== undefined && { project: o.project }), ...(o.bot !== undefined && { bot: o.bot }), ...(o.kind !== undefined && { kind: o.kind }), ...(o.resolved && { resolved: true }) };
          context.print(await context.client.call("notes.list", options), (list) => (list.length ? list.map(noteLine).join("\n") : "No notes. Bots leave them with note_add while they work on a task or in a project."));
        },
      },
      notebook: {
        summary: "Read a project's notebook: what holds now, the journal, or its wiki pages",
        usage: "botkins notes notebook <project> [--view overview|journal|wiki] [--history <note>] [--search <words>] [--kind <kind>] [--author <name>] [--topic <topic>] [--task <task>] [--since <date>] [--until <date>] [--limit <n>] [--cursor <cursor>]",
        options: {
          view: { type: "string", value: "view", about: "overview (the default): what holds now, a few of each kind; journal: every note, newest first; wiki: the project's wiki pages and the notes suggested for them" },
          history: { type: "string", value: "note", about: "A note's revisions instead, newest first: the notes that replaced it and that it replaced" },
          search: { type: "string", value: "words", about: "Only notes with these words" },
          kind: { type: "string", value: "kind", about: "finding, decision, blocker or handoff" },
          author: { type: "string", value: "name", about: "Only the notes this bot or person wrote" },
          topic: { type: "string", value: "topic", about: "Only the notes on this topic" },
          task: { type: "string", value: "task", about: "Only the notes on this task" },
          since: { type: "string", value: "date", about: "Only notes from this date or time on" },
          until: { type: "string", value: "date", about: "Only notes before this date or time" },
          limit: { type: "string", value: "n", about: "How many notes (1 to 100)" },
          cursor: { type: "string", value: "cursor", about: "Where the last page of the journal stopped" },
        },
        details: "The notebook is one view of a project's working notes. The overview shows what holds now, blockers first. The journal has every note, resolved ones too. Notes are bots' words, some written with nobody watching.",
        async run(context) {
          const o = context.options;
          const limit = o.limit === undefined ? undefined : Number(o.limit);
          if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw usage("Give --limit as a number from 1 to 100.");
          const options = {
            ...Object.fromEntries(["view", "history", "kind", "author", "topic", "task", "since", "until", "cursor"].filter((key) => o[key] !== undefined).map((key) => [key, o[key]])),
            ...(o.search !== undefined && { query: o.search }),
            ...(limit !== undefined && { limit }),
          };
          context.print(await context.client.call("notes.notebook", one(context, "Name the project (its name or id)."), options), (page) => notebookText(page, o.view));
        },
      },
      add: {
        summary: "Write a note in a project, as yourself",
        usage: "botkins notes add <project> <text>… --kind <kind> [--topic <topic>] [--branch <branch>] [--pr <pr>] [--commit <sha>] [--artifact <artifact>] [--suggest-wiki] [--replaces <note>]",
        options: {
          kind: { type: "string", value: "kind", about: "finding, decision, blocker or handoff" },
          topic: { type: "string", value: "topic", about: "What it is about, in up to 120 characters" },
          branch: { type: "string", value: "branch", about: "The branch it is about" },
          pr: { type: "string", value: "pr", about: "The pull request it is about" },
          commit: { type: "string", value: "sha", about: "The commit it is about" },
          artifact: { type: "string", value: "artifact", about: "The artifact it is about" },
          "suggest-wiki": { type: "boolean", about: "Suggest it for the project's wiki page" },
          replaces: { type: "string", value: "note", about: "The id of a note this one corrects: that one is resolved" },
        },
        arguments: [{ name: "project", required: true }, { name: "text", required: true, many: true }],
        details: "A note is up to 600 characters. It is yours: bots read it as the person's note. Bots in the project read it with note_list, and a task in the project starts with its decisions and blockers.",
        async run(context) {
          if (!context.args.length) throw usage("Name the project (its name or id), then write the note.");
          const words = context.args.slice(1).join(" ").trim();
          if (!words) throw usage("Write the note after the project.");
          const o = context.options;
          if (o.kind === undefined) throw usage("Give its kind: --kind finding, decision, blocker or handoff.");
          const input = {
            kind: o.kind,
            text: words,
            ...Object.fromEntries(["topic", "branch", "pr", "commit", "artifact", "replaces"].filter((key) => o[key] !== undefined).map((key) => [key, o[key]])),
            ...(o["suggest-wiki"] && { suggestWiki: true }),
          };
          context.print(await context.client.call("notes.add", context.args[0], input), (n) => "Added the note " + n.id + " in " + safe(n.project) + ".");
        },
      },
      resolve: {
        summary: "Mark a project's note as no longer current",
        usage: "botkins notes resolve <note> [--reason <text>]",
        options: { reason: { type: "string", value: "text", about: "Why it no longer holds, in up to 200 characters" } },
        details: "A resolved note stays in the project's journal; bots no longer read it as current. To take a note away altogether, use `botkins notes remove`.",
        async run(context) {
          const id = one(context, "Name the note by its id (see `botkins notes list`).");
          const reason = context.options.reason;
          context.print(await context.client.call("notes.resolve", id, ...(reason !== undefined ? [{ reason }] : [])), (n) => "Resolved the note " + n.id + ".");
        },
      },
      show: {
        summary: "Show one note",
        usage: "botkins notes show <note>",
        async run(context) {
          context.print(await context.client.call("notes.get", one(context, "Name the note by its id (see `botkins notes list`).")), noteLine);
        },
      },
      remove: {
        summary: "Delete a note",
        usage: "botkins notes remove <note> [--yes]",
        options: YES,
        details: "A deleted note is gone: no bot reads it again. It asks first; with no terminal it needs --yes.",
        async run(context) {
          const found = await context.client.call("notes.get", one(context, "Name the note by its id (see `botkins notes list`)."));
          show(context, "This deletes the note " + found.id + " that " + safe(found.by) + " wrote:\n  " + safe(found.text));
          if (!(await confirm(context, "Delete the note?"))) return EXIT.failed;
          context.print(await context.client.call("notes.remove", found.id), (gone) => "Deleted the note " + gone.removed + ".");
        },
      },
    },
  },

  jobs: {
    summary: "Jobs: a prompt per bot, each in its own chat and git worktree",
    details: "A job is a chat in a project that starts with a prompt. By default each job works in a git worktree of its own: a new branch (botkins/<topic>) made from the commit your checkout is on, in a folder outside your repository, so jobs that run side by side don't touch your checkout or each other. `bring-in` merges a finished job into your checkout; `catch-up` asks the job's bot to merge your branch into its own when they clash. A repository can list commands that set a new worktree up, in .botkins/worktrees.json ({ \"setup\": [\"npm ci\"] }); they run on this computer, so they run only once you allowed that list. A job is its chat's id (6 characters at least) or its title.",
    commands: {
      list: {
        summary: "List a project's jobs, newest first",
        usage: "botkins jobs list <project>",
        async run(context) {
          context.print(await context.client.call("jobs.list", one(context, "Name the project (its name or id).")), (found) =>
            found.jobs.length ? table(["JOB", "BOT", "WHERE", "STATE", "BRANCH", "ID"], found.jobs.map((job) => [safe(job.title), job.bot ? safe(job.bot) : "", job.where, jobState(job), job.branch ? safe(job.branch) : "", job.id])) : "No jobs in " + safe(found.project.name) + ". Start one with `botkins jobs start`.",
          );
        },
      },
      setup: {
        summary: "Show where a project's jobs start, and its setup commands",
        usage: "botkins jobs setup <project> [--folder <path>]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" } },
        async run(context) {
          const found = await context.client.call("jobs.setup", one(context, "Name the project (its name or id)."), context.options.folder);
          context.print(found, setupText);
        },
      },
      "allow-setup": {
        summary: "Allow a repository's setup commands to run in new worktrees",
        usage: "botkins jobs allow-setup <project> [--folder <path>]",
        options: { folder: { type: "string", value: "path", about: "A folder in the project" } },
        details: "The commands come from .botkins/worktrees.json in the repository, so anybody who can change the repository (a bot included) can change them. They run on this computer, in each new worktree, as the user that runs Botkins, outside any sandbox. The command shows them first and asks you at a terminal; --yes doesn't answer for you, so with no terminal allow them in the app. A changed list needs a yes again.",
        async run(context) {
          const found = await context.client.call("jobs.setup", one(context, "Name the project (its name or id)."), context.options.folder);
          if (!(await allowSetup(context, found))) return EXIT.failed;
          context.print({ project: found.project, allowed: found.setup.length }, () => "Allowed " + count(found.setup.length, "setup command") + " for " + safe(found.project.name) + ".");
        },
      },
      start: {
        summary: "Start a job for each bot: a prompt in a new chat",
        usage: "botkins jobs start <project> --bot <bot>… [--checkout] [--carry] [--folder <path>] [--mode <mode>] [--file <path>] [--yes] [--no-identity] <prompt…>",
        options: {
          ...NO_IDENTITY,
          bot: { type: "string", multiple: true, value: "bot", about: "A bot to give the prompt to (name or id). Give it up to 6 times: each bot gets a job of its own" },
          checkout: { type: "boolean", about: "Work in your checkout, with no worktree (one job at a time)" },
          carry: { type: "boolean", about: "Take the checkout's uncommitted changes into each worktree" },
          folder: { type: "string", value: "path", about: "A folder in the project" },
          mode: { type: "string", value: "mode", about: "default (the default), plan or yolo. Yolo asks first" },
          file: { type: "string", value: "path", about: "The prompt from a file (\"-\" reads standard input)" },
          ...YES,
        },
        details: "This sends the prompt at once: a turn of the model starts in each job's chat, after the worktree's setup. The bot's tools work in the job's worktree (or in your checkout with --checkout), and each tool asks for an approval as it does in any chat. When the repository has setup commands that weren't allowed, they are shown first and the command asks you at a terminal (--yes doesn't answer that; with no terminal allow them in the app). --mode yolo asks too; with no terminal that needs --yes.",
        async run(context) {
          const ref = context.args[0];
          if (!ref) throw usage("Name the project (its name or id).");
          if (!context.options.bot?.length) throw usage("Name a bot with --bot <bot>.");
          const prompt = await wordsOrFile(context, 1, "prompt");
          if (!prompt) throw usage("Give the prompt as words after the project, or with --file.");
          const options = { bots: context.options.bot, prompt, ...(context.options.checkout && { checkout: true }), ...(context.options.carry && { carry: true }), ...(context.options.folder && { folder: context.options.folder }), ...(context.options.mode !== undefined && { mode: context.options.mode }) };
          if (context.options["no-identity"] === true) options.noIdentity = true;
          if (!context.options.checkout) {
            const found = await context.client.call("jobs.setup", ref, context.options.folder);
            if (!found.repo) throw new CliError("The folder of " + safe(found.project.name) + " is not a git repository, so a job can't have a worktree of its own. Use --checkout.");
            if (found.error) throw new CliError(safe(found.error));
            if (!found.approved && !(await allowSetup(context, found))) return EXIT.failed;
          }
          if ((context.options.mode ?? (await context.client.call("projects.get", ref)).mode) === "yolo") {
            show(context, ["This starts " + (context.options.bot.length === 1 ? "a job" : "jobs") + " in the mode yolo.", "Each request of the bot in a job gets a yes with no question, but for one that leaves the sandbox."].join("\n"));
            if (!(await confirm(context, "Start in the mode yolo?"))) return EXIT.failed;
            options.agreed = true;
          }
          const started = await context.client.call("jobs.start", ref, options);
          context.print(started, (found) =>
            ["Started " + count(found.jobs.length, "job") + " in " + safe(found.project.name) + ":", ...found.jobs.map((job) => "  " + job.id + "  " + (job.bot ? safe(job.bot) : "a bot") + (job.branch ? " on " + safe(job.branch) : " in your checkout") + (job.setup === "failed" ? " (setup failed: see `botkins jobs status " + job.id + "`)" : "")), "Follow one with `botkins jobs status <job>`."].join("\n"),
          );
        },
      },
      status: {
        summary: "Show what a job changed, and whether it can be brought in",
        usage: "botkins jobs status <job>",
        async run(context) {
          context.print(await context.client.call("jobs.status", one(context, "Name the job (its chat's id or its title).")), statusText);
        },
      },
      "bring-in": {
        summary: "Merge a finished job into your checkout",
        usage: "botkins jobs bring-in <job> [--message <text>]",
        options: { message: { type: "string", short: "m", value: "text", about: "The message of the commit that takes what was left uncommitted in the worktree" } },
        details: "This commits what was left uncommitted in the job's worktree, checks that the job's branch merges into your checkout's branch with no conflict, merges it (git merge --no-ff), and removes the worktree. The branch stays. Git hooks do not run. Your checkout must be on the branch the job started from, with nothing uncommitted. The command shows the files first and asks you at a terminal; --yes doesn't answer for you, so with no terminal bring it in from the app. When the branches clash, nothing changes: `botkins jobs catch-up` asks the bot to sort it out.",
        async run(context) {
          const ref = one(context, "Name the job (its chat's id or its title).");
          const found = await context.client.call("jobs.status", ref);
          if (!found.canBringIn) throw new CliError(safe(found.reason || "This job can't be brought in."));
          show(context, ["This merges " + safe(found.branch) + " into " + safe(found.base) + " in your checkout, then removes the job's worktree. Git hooks do not run.", "Files (" + found.files.length + "), +" + found.added + " -" + found.removed + ":", ...found.files.slice(0, 40).map((file) => "  " + safe(file.path) + (file.new ? "  (new)" : "  +" + file.added + " -" + file.removed)), ...(found.files.length > 40 ? ["  and " + (found.files.length - 40) + " more"] : [])].join("\n"));
          if (!(await personConfirm(context, "Bring this job in?", "Run `botkins jobs bring-in` at a terminal, or bring the job in from the app."))) return EXIT.failed;
          const done = await context.client.call("jobs.bringIn", found.job.id, context.options.message ?? null, { agreed: true });
          if (!done.ok) {
            show(context, ["It clashes with " + safe(found.base) + " in:", ...done.conflicts.map((path) => "  " + safe(path)), "Nothing changed. `botkins jobs catch-up " + found.job.id + "` asks the bot to merge " + safe(found.base) + " into its branch."].join("\n"));
            context.print(done, () => "Not brought in.");
            return EXIT.failed;
          }
          context.print(done, (result) => "Brought in as " + result.commit + ".");
        },
      },
      "catch-up": {
        summary: "Ask a job's bot to merge your branch into its own",
        usage: "botkins jobs catch-up <job>",
        details: "This sends the job's bot a message, so a turn of the model starts: it merges your checkout's branch into the job's branch in its worktree, resolves what clashes and commits. Your checkout doesn't change.",
        async run(context) {
          const done = await context.client.call("jobs.catchUp", one(context, "Name the job (its chat's id or its title)."));
          context.print(done, (found) => "Asked " + (found.job.bot ? safe(found.job.bot) : "the bot") + " to catch up " + safe(found.job.branch ?? "its branch") + ".");
        },
      },
      remove: {
        summary: "Remove a job's worktree, and keep its branch",
        usage: "botkins jobs remove <job> [--yes]",
        options: { ...YES },
        details: "What the worktree had that wasn't committed is committed on the job's branch first, so nothing is lost. The command asks; with no terminal it needs --yes.",
        async run(context) {
          const ref = one(context, "Name the job (its chat's id or its title).");
          const found = await context.client.call("jobs.status", ref);
          show(context, "This removes the worktree of the job " + found.job.id + (found.branch ? ". Its branch " + safe(found.branch) + " stays" : "") + ".");
          if (!(await confirm(context, "Remove the worktree?"))) return EXIT.failed;
          context.print(await context.client.call("jobs.remove", found.job.id), (done) => "Removed the worktree of " + done.job.id + ".");
        },
      },
      "start-anyway": {
        summary: "Send a job's prompt when its setup failed",
        usage: "botkins jobs start-anyway <job>",
        details: "This sends the job's prompt, so a turn of the model starts, in a worktree whose setup didn't finish.",
        async run(context) {
          context.print(await context.client.call("jobs.startAnyway", one(context, "Name the job (its chat's id or its title).")), (done) => "Sent the prompt of " + done.job.id + ".");
        },
      },
    },
  },

  artifacts: {
    summary: "Artifacts: the files that bots made or showed",
    details: "Each bot keeps a list of the files it made or showed in its chats. `list` shows them, `read` prints a text one or saves any one, and `resolve` finds the artifacts that some paths of a chat name.",
    commands: {
      list: {
        summary: "List the artifacts of a bot",
        usage: "botkins artifacts list --bot <bot> [--chat <id>] [--kind <kind>] [--folder <artifact>] [--cursor <text>]",
        options: { bot: { type: "string", value: "bot", about: "The bot (name or id)" }, chat: { type: "string", value: "id", about: "Only the artifacts of this chat" }, kind: { type: "string", value: "kind", about: "files or media" }, folder: { type: "string", value: "artifact", about: "The contents of this folder artifact (its id)" }, cursor: { type: "string", value: "text", about: "The cursor that the last page gave, for the next page" } },
        details: "A page holds 50, newest first. When there is more, the text says the command for the next page, and --json has `nextCursor`.",
        async run(context) {
          const o = context.options;
          if (o.bot === undefined) throw usage("Name the bot with --bot <bot> (see `botkins bots list`).");
          const page = await context.client.call("artifacts.list", { bot: o.bot, ...(o.chat !== undefined && { chat: o.chat }), ...(o.kind !== undefined && { kind: o.kind }), ...(o.folder !== undefined && { folder: o.folder }), ...(o.cursor !== undefined && { cursor: o.cursor }) });
          context.print(page, (found) => [found.items.length ? artifactTable(found.items) : "No artifacts.", ...(found.nextCursor ? ["More: run this again with --cursor " + shellWord(found.nextCursor, "<the cursor>")] : [])].join("\n"));
        },
      },
      read: {
        summary: "Print a text artifact, or save any artifact to a file",
        usage: "botkins artifacts read <artifact> [--output <path>] [--yes]",
        options: { output: { type: "string", short: "o", value: "path", about: "Save the content to this file. It is needed for an artifact that is not text" }, ...YES },
        details: "The artifact is its id, or its full path. A text artifact (a type of text, JSON, XML and the like) is printed to standard output. At a terminal it is made safe to show; in a pipe it is exact. With --json the text is the `text` field. An artifact that is not text (an image, a PDF, a program) is never printed: it is saved with --output <path>. A file that is there already is replaced only after a yes (--yes with no terminal). The file is written whole, or not at all.",
        async run(context) {
          const id = one(context, "Name the artifact (its id or full path).");
          const { client } = context;
          const out = context.options.output === undefined ? null : resolve(context.options.output);
          let offset = 0;
          let artifact;
          let decoder;
          let temp;
          let fd;
          let bytes = 0;
          const chunks = [];
          try {
            for (;;) {
              const part = await client.call("artifacts.read", id, { offset });
              if (!artifact) {
                artifact = part.artifact;
                if (artifact.kind === "folder") throw new CliError("The artifact " + artifactName(artifact) + " is a folder. List what is in it with `botkins artifacts list --bot " + word(artifact.botId, "<the bot>") + " --folder " + word(artifact.id, "<its id>") + "`.");
                if (out) {
                  if (existsSync(out) && !(await confirm(context, "The file " + out + " is there already. Replace it?"))) return EXIT.failed;
                  const partial = join(dirname(out), "." + String(artifact.name ?? "artifact").replace(/[^\w.-]/g, "_").slice(0, 40) + "." + process.pid + ".part");
                  fd = openSync(partial, "wx", 0o644);
                  temp = partial;
                } else {
                  if (!isText(artifact.mime)) throw usage("The artifact " + artifactName(artifact) + " is " + artifact.mime + ", not text, so it is not printed. Save it with --output <path>.");
                  decoder = new StringDecoder("utf8");
                }
              }
              const data = Buffer.from(part.data, "base64");
              bytes += data.length;
              if (fd !== undefined) writeSync(fd, data);
              else if (context.json) {
                if (bytes > MAX_JSON_TEXT) throw new CliError("The artifact is longer than 8 MB, which is too long for --json. Save it with --output <path>.");
                chunks.push(decoder.write(data));
              } else {
                const piece = decoder.write(data);
                context.stdout.write(context.stdout.isTTY ? safeLines(piece) : piece);
              }
              if (part.nextOffset === null || part.nextOffset === undefined) break;
              offset = part.nextOffset;
            }
            if (fd !== undefined) {
              closeSync(fd);
              fd = undefined;
              renameSync(temp, out);
              temp = undefined;
              return void context.print({ artifact, output: out, bytes }, () => "Saved " + artifactName(artifact) + " (" + size(bytes) + ") to " + out + ".");
            }
            const rest = decoder.end();
            if (context.json) context.print({ artifact, text: chunks.join("") + rest });
            else if (rest) context.stdout.write(context.stdout.isTTY ? safeLines(rest) : rest);
          } finally {
            if (fd !== undefined) closeSync(fd);
            if (temp) unlinkSync(temp);
          }
        },
      },
      resolve: {
        summary: "Find the artifacts that some paths of a chat name",
        usage: "botkins artifacts resolve <chat> <path>…",
        arguments: [{ name: "chat", required: true }, { name: "path", required: true, many: true }],
        details: "Up to 20 full paths. A path that is not an artifact of the chat's bots is shown as none. The answer is in the order given.",
        async run(context) {
          const [chat, ...paths] = context.args;
          if (!chat || !paths.length) throw usage("Give the chat's id, then one or more full paths.");
          const found = await context.client.call("artifacts.resolve", chat, paths);
          context.print(found, (answer) => table(["PATH", "ARTIFACT", "ID"], answer.items.map((item, index) => [safe(paths[index]), item ? artifactName(item) : "none", item?.id ?? ""])));
        },
      },
    },
  },

  // A chat's workspace files, read-only ("workspace-files-v1", desktop/workspace-files.mjs): what the side pane's Files tab shows.
  files: {
    summary: "Browse files from a chat's workspace, read-only",
    details: "It starts at the folder the chat works in and can go anywhere on this computer that Botkins may read. Nothing is changed. A file's contents are read with `botkins artifacts read <its full path>`.",
    commands: {
      places: {
        summary: "Show where a chat's file browser starts, and its quick places",
        usage: "botkins files places <chat>",
        arguments: [{ name: "chat", required: true }],
        async run(context) {
          const found = await context.client.call("files.places", one(context, "Give the chat's id (see `botkins chats list`)."));
          context.print(found, (answer) => ["Starts at " + safe(answer.start), table(["NAME", "KIND", "PATH"], answer.places.map((place) => [safe(place.name), place.kind, safe(place.path)]))].join("\n"));
        },
      },
      ls: {
        summary: "List one folder",
        usage: "botkins files ls <chat> [<folder>]",
        arguments: [{ name: "chat", required: true }, { name: "folder" }],
        details: "The folder is its full path; without it, the folder the chat works in. Folders come first. Hidden entries and ignored ones (in a git repository) are marked. A folder shows at most 2,000 entries and says how many more it holds. A folder the computer doesn't let Botkins read is refused in words.",
        async run(context) {
          const [chat, path, ...rest] = context.args;
          if (!chat || rest.length) throw usage("Give the chat's id, and a folder's full path if you like.");
          const found = await context.client.call("files.list", { chat, ...(path !== undefined && { path }) });
          context.print(found, (answer) => [
            safe(answer.path) + (answer.parent ? "" : " (the top of the disk)"),
            answer.entries.length ? table(["NAME", "SIZE", "CHANGED", ""], answer.entries.map((entry) => [safe(entry.name) + (entry.kind === "folder" ? "/" : ""), entry.kind === "file" ? size(entry.size) : "", entry.mtime ? ago(entry.mtime) : "", [entry.hidden && "hidden", entry.ignored && "ignored", entry.link && "link"].filter(Boolean).join(", ")])) : "Empty folder.",
            ...(answer.omitted ? [answer.omitted + " more not shown."] : []),
          ].join("\n"));
        },
      },
      find: {
        summary: "Find files and folders by name under a folder",
        usage: "botkins files find <chat> <text>… [--in <folder>] [--limit <n>]",
        arguments: [{ name: "chat", required: true }, { name: "text", required: true, many: true }],
        options: { in: { type: "string", value: "folder", about: "Look under this folder (its full path); the folder the chat works in without it" }, limit: { type: "string", value: "n", about: "How many results (1 to 200, default 50)" } },
        details: "A name that holds the text comes first, then one that has its letters in order. In a git repository, ignored files are not looked at. Elsewhere it walks the folders, skipping hidden ones and node_modules, at most 12 deep and 50,000 files, and says when it stopped early.",
        async run(context) {
          const [chat, ...words] = context.args;
          if (!chat || !words.length) throw usage("Give the chat's id, then what to find.");
          const limit = context.options.limit === undefined ? undefined : Number(context.options.limit);
          if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 200)) throw usage("Give --limit as a number from 1 to 200.");
          const found = await context.client.call("files.find", { chat, ...(context.options.in !== undefined && { path: context.options.in }), query: words.join(" "), ...(limit !== undefined && { limit }) });
          context.print(found, (answer) => [
            answer.items.length ? table(["PATH"], answer.items.map((item) => [safe(item.path) + (item.kind === "folder" ? "/" : "")])) : "Nothing found under " + safe(answer.path) + ".",
            ...(answer.more ? ["More matched: give --limit, or more of the name."] : []),
            ...(answer.partial ? ["The search stopped early: there is a lot under " + safe(answer.path) + ". Look under a folder lower down."] : []),
          ].join("\n"));
        },
      },
    },
  },
};

/** The text of `projects changes`. */
function changesText(found) {
  if (!found.repo) return "The folder of " + safe(found.project.name) + " is not a git repository.";
  const lines = [safe(found.project.name) + ": " + JSON.stringify(safe(found.folder)), "Branch " + safe(found.branch) + (found.upstream ? " (" + safe(found.upstream) + (found.ahead ? ", " + found.ahead + " ahead" : "") + (found.behind ? ", " + found.behind + " behind" : "") + ")" : "")];
  if (!found.files.length) return [...lines, "No changes."].join("\n");
  const taken = found.files.filter((file) => file.commit).length;
  return [...lines, count(found.files.length, "changed file") + ", +" + found.added + " -" + found.removed + ". A commit takes " + taken + ".", "", table(["FILE", "KIND", "STAGED", "LINES", "IN A COMMIT"], found.files.map((file) => [safe(file.path), file.kind, file.staged ? "yes" : "", "+" + file.added + " -" + file.removed, file.commit ? "yes" : "no (outside the project's folder)"]))].join("\n");
}
