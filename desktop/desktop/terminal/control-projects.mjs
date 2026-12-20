// Projects, to-dos, tasks, working notes and artifacts: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// A call is `"<area>.<verb>"([...args], context)`. `handlers` are the app's own calls.
//
// Each call is thin: it finds a project, a to-do, a task or a bot by the name a person typed, and hands the
// work to the app's own call, which checks what it is given (names, lengths, the folder rule, the lanes).
// Three of them have a rule of their own:
//  - A project's folder is chosen with the app's own folder check (`handlers.listFolders`, the one a paired phone
//    meets): the home folder of the service's user, or a plugged-in disk. There is no second check here.
//  - `projects.commit` makes a git commit in the project's folder, so it takes the list of files that the caller
//    was shown and refuses when the changes are not those files any more.
//  - `projects.chat` opens a chat in YOLO mode only when the caller marks that it agreed (see the call).
import { existsSync, realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { KINDS, LANES, PRIORITIES, REVIEW_MODES, REVIEW_RULES } from "../tasks.mjs";
import { taskAssignee, taskNeedsSpecificPerson, taskOrchestrator, taskReviewRule, taskReviewers } from "../link/task-roles.mjs";
import { NOTE_KINDS } from "../notes.mjs";
import { BUILTIN_TASK_FILTERS, MAX_FILTER_NAME, MAX_SAVED_FILTERS, NO_LANE, cleanSavedFilters, cleanTaskFilter, factoryStats, matchesTaskFilter } from "../link/task-factory.mjs";
import { PROJECT_COLORS } from "../projects.mjs";
import { ControlError } from "./socket.mjs";
import { PROJECT_SENDER } from "./identity.mjs";
import { needsScriptYes } from "./script-yes.mjs";

const text = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ControlError("Give " + what + ".", "BAD_ARGUMENT");
  return value.trim();
};
const iso = (time) => (time ? new Date(time).toISOString() : null);
const shortList = (entries, label) => entries.slice(0, 5).map((entry) => label(entry) + " (" + entry.id + ")").join(", ") + (entries.length > 5 ? " and " + (entries.length - 5) + " more" : "");
/**
 * One of a list by its id, or by its label: the exact label first, then the start of a label, then the start of an id (6
 * characters at least). When more than one matches, the answer says which ones.
 */
function pick(list, ref, what, see, label = (entry) => entry.name) {
  const wanted = text(ref, 200, "a " + what + "'s name or id");
  const byId = list.find((entry) => entry.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  for (const match of [(entry) => String(label(entry) ?? "").toLowerCase() === lower, (entry) => String(label(entry) ?? "").toLowerCase().startsWith(lower), (entry) => wanted.length >= 6 && entry.id.startsWith(wanted)]) {
    const found = list.filter(match);
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new ControlError("More than one " + what + " matches " + wanted + ": " + shortList(found, label) + ". Use its id" + (see ? " (see `" + see + "`)" : "") + ".", "AMBIGUOUS");
  }
  throw new ControlError("There is no " + what + " called " + wanted + "." + (see ? " See `" + see + "`." : ""), "NOT_FOUND");
}

/**
 * @param workspace  The app's workspace.
 * @param handlers   `runtime.handlers`.
 * @param bot        (ref) → a bot, by id or by a name only one bot has (desktop/terminal/control.mjs).
 */
/** The mark of a caller that showed the person what happens and got their yes at a terminal or in the app. */
const personAgreed = (mark) => mark !== null && typeof mark === "object" && !Array.isArray(mark) && mark.agreed === true;

export function projectsApi({ workspace, handlers, bot, sentFrom = () => null }) {
  const state = () => workspace.state;
  const projects = () => state().projects ?? [];
  const project = (ref) => pick(projects(), ref, "project", "botkins projects list");
  const projectView = (p) => ({
    id: p.id,
    name: p.name,
    description: p.description ?? "",
    color: p.color ?? null,
    folder: p.folder ?? null,
    folders: p.folders,
    ...(p.mode && { mode: p.mode }),
    ...(p.shipBypassRules && { shipBypassRules: true }),
    ...(p.folder && !existsSync(p.folder) && { folderMissing: true }),
    todos: { open: p.todos.filter((todo) => !todo.done).length, done: p.todos.filter((todo) => todo.done).length },
    artifacts: workspace.projects.attached(p).length,
    chats: workspace.projects.chats(p.id).length,
    createdAt: iso(p.createdAt),
    lastUsed: iso(p.lastUsed),
  });
  const named = (p) => ({ id: p.id, name: p.name });
  const todoView = (todo, index) => ({ id: todo.id, position: index + 1, text: todo.text, done: todo.done, createdAt: iso(todo.createdAt), ...(todo.doneAt && { doneAt: iso(todo.doneAt) }) });
  /** A to-do by its id, its words, the start of its id or words, or its place in the list (1 is the first). */
  const todo = (p, ref) => {
    const todos = p.todos.map(todoView);
    const number = typeof ref === "number" ? String(ref) : typeof ref === "string" && /^[1-9][0-9]{0,3}$/.test(ref.trim()) ? ref.trim() : null;
    if (number) {
      // A to-do whose words are that number is that one: words come before places.
      const sameWords = todos.filter((entry) => entry.text === number);
      if (sameWords.length === 1) return sameWords[0];
      if (!sameWords.length) {
        if (todos[Number(number) - 1]) return todos[Number(number) - 1];
        throw new ControlError("The project " + p.name + " has no to-do number " + number + ".", "NOT_FOUND");
      }
    }
    return pick(todos, ref, "to-do", "botkins todos list <project>", (entry) => entry.text);
  };
  const todosOf = (p) => ({ project: named(p), todos: p.todos.map(todoView) });
  const jobChats = () => state().chats.filter((chat) => chat.job);
  /** A job by its chat's id (6 characters at least) or its title. */
  const jobChat = (ref) => pick(jobChats(), ref, "job", "botkins jobs list <project>", (chat) => chat.title);
  const jobView = (chat) => ({
    id: chat.id,
    title: chat.title,
    bot: botName(chat.botId),
    where: chat.job.where,
    state: chat.job.state,
    working: workspace.active.has(chat.id),
    ...(chat.job.branch && { branch: chat.job.branch, base: chat.job.base }),
    ...(chat.job.setup && { setup: chat.job.setup }),
    ...(chat.job.setupError && { setupError: chat.job.setupError }),
    ...(chat.job.mergedSha && { mergedSha: chat.job.mergedSha }),
    createdAt: iso(chat.job.createdAt),
  });

  // ── Changes in a project's folder ──
  const needFolder = (p) => {
    if (!p.folder) throw new ControlError("The project " + p.name + " has no folder. Give it one with `botkins projects edit` (--folder).", "NO_FOLDER");
  };
  /**
   * What `git status` says of the project's folder, with which files a commit would take. The commit stages the project's
   * folder (`git add -A -- .`), and `git commit` takes what is staged: so a file of the folder, and a file that is staged already.
   */
  const changesOf = async (p, folder = p.folder) => {
    needFolder(p);
    const changes = await handlers.projectChanges(p.id, folder);
    if (!changes.repo) return { project: named(p), folder, repo: false, files: [] };
    const inside = relative(realpathSync(changes.root), realpathSync(folder)).split(sep).join("/");
    return { project: named(p), folder, ...changes, files: changes.files.map((file) => ({ ...file, commit: file.staged || inside === "" || file.path.startsWith(inside + "/") })) };
  };

  // ── Tasks ──
  const tasks = () => state().tasks ?? [];
  const task = (ref) => pick(tasks(), ref, "task", "botkins tasks list", (entry) => entry.title);
  const botName = (id) => state().bots.find((entry) => entry.id === id)?.name ?? null;
  const resolveActor = (ref, what = "actor") => {
    if (ref === undefined) return undefined;
    if (ref === null || ref === "") return null;
    if (ref?.kind === "external" || (typeof ref === "string" && ref.startsWith("external:"))) {
      if (!["assignee", "reviewer", "actor"].includes(what)) throw new ControlError("External agents cannot orchestrate or verify a pipeline.", "BAD_ARGUMENT");
      const id = text(typeof ref === "string" ? ref.slice(9) : ref.id, 200, "an external agent ID");
      return workspace.tasks.checkActor({ kind: "external", id }, what);
    }
    if (typeof ref === "object" && !Array.isArray(ref)) {
      if (ref.kind === "bot") return { kind: "bot", id: bot(ref.id).id };
      if (ref.kind === "person") {
        const raw = String(ref.id ?? "").trim();
        if (!raw || raw.toLowerCase() === "owner" || raw.toLowerCase() === "person") return { kind: "person", id: "owner" };
        const matched = workspace.tasks.people().find((p) => p.id === raw || p.name.toLowerCase() === raw.toLowerCase());
        if (matched) return { kind: "person", id: matched.id };
        throw new ControlError("Unknown person " + raw + ".", "NOT_FOUND");
      }
      throw new ControlError("Invalid " + what + ".", "BAD_ARGUMENT");
    }
    const raw = String(ref).trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    if (lower === "owner" || lower === "person") return { kind: "person", id: "owner" };
    if (lower.startsWith("bot:")) return { kind: "bot", id: bot(raw.slice(4)).id };
    if (lower.startsWith("person:")) {
      const pRef = raw.slice(7).trim();
      if (!pRef || pRef.toLowerCase() === "owner" || pRef.toLowerCase() === "person") return { kind: "person", id: "owner" };
      const matched = workspace.tasks.people().find((p) => p.id === pRef || p.name.toLowerCase() === pRef.toLowerCase());
      if (matched) return { kind: "person", id: matched.id };
      throw new ControlError("Unknown person " + pRef + ".", "NOT_FOUND");
    }
    const botMatch = state().bots.find((b) => b.id === raw || b.name.toLowerCase() === lower);
    if (botMatch) return { kind: "bot", id: botMatch.id };
    const personMatch = workspace.tasks.people().find((p) => p.id === raw || p.name.toLowerCase() === lower);
    if (personMatch) return { kind: "person", id: personMatch.id };
    // Fall back to bot prefix matcher for friendly CLI error/prefix matching.
    return { kind: "bot", id: bot(raw).id };
  };
  const actorView = (actor) => (actor ? { kind: actor.kind, id: actor.id, name: workspace.tasks.actorLabel(actor) ?? actor.id } : null);
  const tied = (t) => ({ id: t.id, title: t.title, status: t.status });
  const note = (id) => {
    const found = workspace.notes.find(text(id, 80, "a note's id"));
    if (!found) throw new ControlError("There is no note with the id " + id + ". See `botkins notes list`.", "NOT_FOUND");
    return found;
  };
  /** What ties a task, from what a caller gave: `project` and `parent` by name or id (null for none), `after` as a list of tasks to wait on (an empty list for none). */
  const ties = (data) => {
    if (data.after !== undefined && data.after !== null && !Array.isArray(data.after)) throw new ControlError("Give the tasks to wait on as a list.", "BAD_ARGUMENT");
    return {
      ...(data.project !== undefined && { projectId: data.project === null ? null : project(data.project).id }),
      ...(data.parent !== undefined && { parentId: data.parent === null ? null : task(data.parent).id }),
      ...(data.after !== undefined && { dependsOn: (data.after ?? []).map((ref) => task(ref).id) }),
    };
  };
  const taskView = (t) => {
    const epic = workspace.tasks.ancestorEpic(t);
    const proj = t.projectId ? projects().find((p) => p.id === t.projectId) ?? null : null;
    const assigneeActor = taskAssignee(t);
    const orchActor = taskOrchestrator(t);
    const reviewerActors = taskReviewers(t, { epic, project: proj, isBot: (id) => state().bots.some((b) => b.id === id) });
    return {
      id: t.id,
      kind: t.kind === "epic" ? "epic" : "task",
      title: t.title,
      details: t.body ?? "",
      status: t.status,
      priority: t.priority,
      bot: botName(t.botId),
      botId: t.botId ?? null,
      ...(assigneeActor && { assignee: actorView(assigneeActor) }),
      createdBy: t.createdBy === "person" ? "person" : (botName(t.createdBy) ?? "a bot"),
      ...(t.review && { review: t.review }),
      ...(orchActor && { orchestratorActor: actorView(orchActor), orchestrator: workspace.tasks.actorLabel(orchActor) ?? orchActor.id }),
      ...(t.orchestratorBotId && { orchestratorBotId: t.orchestratorBotId }),
      ...(reviewerActors.length > 0 && { reviewers: reviewerActors.map(actorView), ...(t.reviewRule && { reviewRule: taskReviewRule(t) }) }),
      ...(t.reviewDecisions && Object.keys(t.reviewDecisions).length > 0 && { reviewDecisions: t.reviewDecisions }),
      ...(t.reviewerBotId && { reviewerBotId: t.reviewerBotId, reviewer: botName(t.reviewerBotId) ?? "a bot" }),
      ...(t.targetDate && { targetDate: t.targetDate }),
      ...(t.kind === "epic" && { progress: workspace.tasks.epicProgress(t) }),
      // What the task is tied to (desktop/tasks.mjs, `links`): its project, the task it is a part of, and the tasks it waits on.
      ...(proj && { project: named(proj) }),
      ...(tasks().some((other) => other.id === t.parentId) && { parent: tied(tasks().find((other) => other.id === t.parentId)) }),
      ...(t.dependsOn?.length && { dependsOn: t.dependsOn.map((id) => tasks().find((other) => other.id === id)).filter(Boolean).map(tied) }),
      ...(workspace.tasks.waitingOn(t).length && { waitingOn: workspace.tasks.waitingOn(t).map(tied) }),
      ...(workspace.tasks.subtasks(t).length && { subtasks: workspace.tasks.subtasks(t).map(tied) }),
      ...(t.problem && { problem: t.problem }),
      ...(t.attachments?.length && { attachments: t.attachments }),
      ...(t.result && { result: t.result }),
      ...(t.chatId && { chatId: t.chatId }),
      ...(t.orchestrationChatId && { orchestrationChatId: t.orchestrationChatId }),
      ...(t.reviewChatId && { reviewChatId: t.reviewChatId }),
      ...(t.updates?.length && { updates: t.updates }),
      ...(t.seenUpdateId && { seenUpdateId: t.seenUpdateId }),
      ...(t.history?.length && { history: t.history }),
      // Its pipeline ("task-pipelines-v1"): the stage it is in, what its gate waits on, its history of stages and its worktree branch.
      ...(t.pipelineId && { pipeline: { id: t.pipelineId, name: workspace.pipelines?.find(t.pipelineId)?.name ?? null } }),
      ...(workspace.pipelines?.stageOfTask(t) && { stage: { id: t.stageId, name: workspace.pipelines.stageName(t) } }),
      ...(t.gate && { gate: { kind: t.gate.kind, ...(t.gate.reason && { reason: t.gate.reason }), waitingOn: t.gate.waitingOn.map(actorView) } }),
      ...(t.stageHistory?.length && { stageHistory: t.stageHistory.map((h) => ({ ...h, enteredAt: iso(h.enteredAt), ...(h.exitedAt && { exitedAt: iso(h.exitedAt) }) })) }),
      ...(t.branch && { branch: t.branch }),
      ...(t.threadChatId && { threadChatId: t.threadChatId }),
      ...(t.prUrl && { prUrl: t.prUrl }),
      ...(t.mergeCommit && { mergeCommit: t.mergeCommit }),
      ...(t.mergedSha && { mergedSha: t.mergedSha }),
      ...(t.verifier && { verifier: actorView(t.verifier) }),
      ...(typeof t.shipBypassRules === "boolean" && { shipBypassRules: t.shipBypassRules }),
      createdAt: iso(t.createdAt),
      updatedAt: iso(t.updatedAt),
    };
  };
  const safeName = (value) => String(value ?? "").slice(0, 160);
  const shipBypassField = (value) => {
    if (value === undefined) return undefined;
    if (value === null || value === "inherit") return null;
    if (value === true || value === "on") return true;
    if (value === false || value === "off") return false;
    throw new ControlError("Use inherit, on or off for shipBypassRules.", "BAD_ARGUMENT");
  };
  /** A pipeline by name or id ("none" or null for none). */
  const pipelineRef = (ref, projectId = null) => {
    if (ref === null || ref === undefined) return null;
    try {
      return workspace.pipelines.byRef(ref, projectId);
    } catch (error) {
      throw new ControlError(error.message, "NOT_FOUND");
    }
  };
  // Saved task filters ("task-factory-v1"): the owner's, in settings.taskFilters; the built-in ones can't be changed.
  const savedFilters = () => cleanSavedFilters(state().settings?.taskFilters);
  const allSavedFilters = () => [...BUILTIN_TASK_FILTERS, ...savedFilters()];
  const savedFilter = (ref, own = false) => {
    const list = own ? savedFilters() : allSavedFilters();
    const found = pick(list, ref, "saved filter", "botkins tasks filters");
    if (own && found.builtin) throw new ControlError(found.name + " is built in.", "BAD_ARGUMENT");
    return found;
  };
  /** A filter's actor: me, none, or a bot or person by name or id. */
  const filterActor = (ref) => {
    const raw = String(ref ?? "").trim().toLowerCase();
    if (raw === "me" || raw === "none") return raw;
    const actor = resolveActor(ref);
    if (!actor) throw new ControlError("Name a bot or a person, me, or none.", "BAD_ARGUMENT");
    return actor.kind + ":" + actor.id;
  };
  const oneOf = (list, value, what) => {
    if (!list.includes(value)) throw new ControlError(what + " is one of " + list.join(", ") + ".", "BAD_ARGUMENT");
    return value;
  };

  return {
    // ── Projects ──
    "projects.list": () => projects().map(projectView),
    /** One project, with its to-do list. */
    "projects.get": ([ref]) => {
      const found = project(ref);
      return { ...projectView(found), todoItems: found.todos.map(todoView) };
    },
    /**
     * A new project: { name?, description?, color?, folder? }. With a folder it is the app's "add folder": a project
     * that has this folder already is not made twice (`created: false`), and then nothing else may be given.
     */
    async "projects.add"([data = {}]) {
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ControlError("Give the project's name or folder.", "BAD_ARGUMENT");
      const extra = {};
      for (const key of ["name", "description", "color"]) if (data[key] !== undefined) extra[key] = data[key];
      // (The app's own create leaves an unknown color out without a word; here it is said.)
      if (extra.color !== undefined && !PROJECT_COLORS.includes(extra.color)) throw new ControlError("A color is one of " + PROJECT_COLORS.join(", ") + ".", "BAD_ARGUMENT");
      if (data.folder === undefined || data.folder === null) {
        if (extra.name === undefined) throw new ControlError("Give the project a name, or a folder.", "BAD_ARGUMENT");
        const id = await handlers.createProject(extra);
        return { ...projectView(project(id)), created: true };
      }
      const before = new Set(projects().map((p) => p.id));
      // The app's own call checks the folder (its home folder rule) and reuses the project that has it.
      const id = await handlers.addProjectFolder(text(data.folder, 4000, "a folder's full path"));
      const created = !before.has(id);
      if (Object.keys(extra).length) {
        if (!created) throw new ControlError("The project " + project(id).name + " has this folder already. Change it with `botkins projects edit`.", "EXISTS");
        try {
          await handlers.updateProject(id, extra);
        } catch (error) {
          // A project that was made for this call and is not as it was asked for is not kept.
          await handlers.removeProject(id);
          throw error;
        }
      }
      return { ...projectView(project(id)), created };
    },
    async "projects.rename"([ref, name]) {
      const found = project(ref);
      await handlers.renameProject(found.id, name);
      return projectView(project(found.id));
    },
    async "projects.folder"([ref, action, path]) {
      const id = project(ref).id;
      if (action === "add") path = (await handlers.listFolders(path)).path;
      await handlers.editProjectFolder(id, action, path);
      return projectView(project(id));
    },
    async "projects.clone"([repo, parent, ref]) {
      const path = parent && (await handlers.listFolders(parent)).path;
      const id = await handlers.cloneProjectRepository(repo, path, ref && project(ref).id);
      return projectView(project(id));
    },
    async "projects.edit"([ref, patch = {}]) {
      const found = project(ref);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      const update = {};
      for (const key of ["name", "description", "color", "mode", "shipBypassRules"]) if (patch[key] !== undefined) update[key] = patch[key];
      // The folder is chosen by the app's own rule, as a phone chooses one; what comes back is the real path.
      if (patch.folder !== undefined) update.folder = patch.folder === null ? null : (await handlers.listFolders(text(patch.folder, 4000, "a folder's full path"))).path;
      if (!Object.keys(update).length) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      await handlers.updateProject(found.id, update);
      return projectView(project(found.id));
    },
    /** Takes the project out of Botkins. Its folder's files are not touched. The answer says what went with it. */
    async "projects.remove"([ref]) {
      const found = project(ref);
      const view = projectView(found);
      await handlers.removeProject(found.id);
      return { removed: found.id, name: found.name, folder: view.folder, todos: found.todos.length, chats: view.chats };
    },
    /** The artifacts attached to a project, newest first. */
    "projects.artifacts": async ([ref]) => {
      const found = project(ref);
      return { project: named(found), items: (await handlers.projectArtifacts(found.id)).items };
    },
    async "projects.addArtifact"([ref, artifact]) {
      const found = project(ref);
      await handlers.addProjectArtifact(found.id, text(artifact, 4096, "an artifact's id or path"));
      return { project: named(found), items: (await handlers.projectArtifacts(found.id)).items };
    },
    async "projects.removeArtifact"([ref, artifact]) {
      const found = project(ref);
      await handlers.removeProjectArtifact(found.id, text(artifact, 4096, "an artifact's id"));
      return { project: named(found), items: (await handlers.projectArtifacts(found.id)).items };
    },
    /** What changed in the project's folder (git), and which files a commit would take: each file has `commit: true` or `false`. */
    "projects.changes": ([ref, folder]) => changesOf(project(ref), folder ?? undefined),
    async "projects.diff"([ref, file, folder]) {
      const found = project(ref);
      needFolder(found);
      return { project: named(found), file: text(file, 4096, "a file's path in the repository"), ...(await handlers.projectDiff(found.id, file, folder)) };
    },
    /**
     * Commits the changes of the project's folder with the message. `expected` is the list of paths that the caller was shown
     * (`projects.changes`, the files with `commit: true`): when the changes are others now, nothing is committed.
     */
    async "projects.commit"([ref, message, expected, folder]) {
      const found = project(ref);
      const words = text(message, 2000, "a commit message (up to 2000 characters)");
      const view = await changesOf(found, folder ?? undefined);
      if (!view.repo) throw new ControlError("The folder of " + found.name + " is not a git repository, so there is nothing to commit.", "NO_REPOSITORY");
      const files = view.files.filter((file) => file.commit);
      if (!files.length) throw new ControlError("There is nothing to commit in " + found.name + ".", "NOTHING_TO_COMMIT");
      if (expected !== undefined) {
        if (!Array.isArray(expected) || expected.some((path) => typeof path !== "string")) throw new ControlError("The files that were shown are a list of paths.", "BAD_ARGUMENT");
        const now = files.map((file) => file.path);
        if (now.length !== expected.length || now.some((path) => !expected.includes(path))) throw new ControlError("The changes are not the files that were shown. Look at them again with `botkins projects changes`.", "CHANGED");
      }
      const commit = await handlers.projectCommit(found.id, words, view.folder);
      return { project: named(found), name: found.name, commit, files: files.length };
    },
    /**
     * Opens a chat in the project for one bot, or for 2 to 6 (a group). It sends no message: no turn of a model starts.
     * `options`: { bots: [name or id…], mode?: "default" | "plan" | "yolo", agreed?: true }.
     * In YOLO mode each request of the bot in the chat gets a yes with no question, but a request that leaves the sandbox
     * (the app's own rule: desktop/interactions.mjs). This takes the caller's word: `agreed: true` says that the caller showed
     * the person what the mode gives and got a yes. The command line does that (`--yes`, or the question at a terminal).
     * The other modes need no word.
     */
    async "projects.chat"([ref, options = {}]) {
      const found = project(ref);
      const refs = Array.isArray(options?.bots) ? options.bots : [];
      if (!refs.length) throw new ControlError("Give at least one bot.", "BAD_ARGUMENT");
      const bots = [...new Map(refs.map((entry) => bot(entry)).map((entry) => [entry.id, entry])).values()];
      const mode = oneOf(["default", "plan", "yolo"], options.mode ?? found.mode ?? "default", "A mode");
      if (mode === "yolo" && options.agreed !== true) throw new ControlError("A chat in the mode yolo needs a yes: each request of the bot in it gets a yes with no question. Show that to the person, and give `agreed: true` (on the command line, `--yes`).", "NEEDS_YES");
      const chatId = await handlers.startProjectChat(bots.map((entry) => entry.id), found.id, mode, options.folder);
      return { chatId, project: named(found), bots: bots.map((entry) => ({ id: entry.id, name: entry.name })), mode: workspace.chat(chatId).mode, ...(found.folder && { folder: workspace.chat(chatId).folder ?? found.folder }) };
    },

    /**
     * The project's own chat ("project-chat-v1"), made the first time. With `message`, sends it to one agent:
     * `options` { bot?: name or id (else the agent of the last message there), message?: text, model?: model id }.
     * A message here is plain text: it is never a script command. With an agent identity set here
     * (`botkins identity`) it carries that identity, as `chat.send` does, unless `noIdentity: true`.
     */
    async "projects.talk"([ref, options = {}]) {
      const found = project(ref);
      const chosen = options.bot ? bot(options.bot) : null;
      const from = options.message !== undefined ? sentFrom(options) : null;
      const chatId = handlers.projectChat(found.id, chosen?.id);
      const chat = workspace.chat(chatId);
      const before = chat.messages.length;
      if (options.message !== undefined) {
        const words = text(options.message, 32000, "the message");
        if (workspace.scriptCommandIn(words)) throw new ControlError("A project chat takes plain messages, not script commands.", "BAD_ARGUMENT");
        const agentId = chosen?.id ?? chat.lastAgent ?? chat.botId;
        const model = options.model !== undefined ? { model: text(options.model, 200, "the model") } : undefined;
        handlers.send(chatId, words, { delivery: "queue", agent: { botId: agentId, ...(model && { model }) }, ...(from && { from }) });
      }
      const agentId = chat.lastAgent ?? chat.botId;
      const agent = state().bots.find((entry) => entry.id === agentId);
      return { chatId, project: named(found), after: before, ...(agent && { agent: { id: agent.id, name: agent.name } }) };
    },

    // ── The Coordinator (desktop/coordinator.mjs): a bot wearing the role, the Brief, and threads ──
    /** A project's coordinator: { bot?, model?, thinking? }. With `options` { bot: name or id, model?, thinking? } it sets it; { clear: true } takes it away. */
    "projects.coordinator"([ref, options]) {
      const found = project(ref);
      if (options?.clear) handlers.setProjectCoordinator(found.id, null);
      else if (options?.bot !== undefined) {
        const chosen = bot(options.bot);
        const model = options.model !== undefined ? { model: text(options.model, 200, "the model") } : undefined;
        handlers.setProjectCoordinator(found.id, { botId: chosen.id, ...(model && { model }), ...(options.thinking !== undefined && { thinking: oneOf(["low", "medium", "high", "xhigh"], options.thinking, "A thinking level") }), ...(project(found.id).coordinator?.routing && { routing: project(found.id).coordinator.routing }) });
      }
      // Decision-model routing ("decision-routing-v1"): --decision provider/model|inherit|off, --sensitivity, --gate-wakes on|off.
      if (options?.decision !== undefined || options?.sensitivity !== undefined || options?.gateWakes !== undefined) {
        const current = project(found.id).coordinator;
        if (!current) throw new ControlError("Set this project's coordinator first, with --bot.", "BAD_ARGUMENT");
        const routing = { ...current.routing };
        if (options.decision !== undefined) {
          const ref = String(options.decision);
          if (ref === "inherit") delete routing.model;
          else if (ref === "off") routing.model = "off";
          else {
            const at = ref.indexOf("/");
            if (at < 1) throw new ControlError("Name the decision model as provider/model, or inherit or off.", "BAD_ARGUMENT");
            routing.model = { provider: ref.slice(0, at), model: ref.slice(at + 1) };
          }
        }
        if (options.sensitivity !== undefined) routing.sensitivity = oneOf(["conservative", "balanced"], options.sensitivity, "A sensitivity");
        if (options.gateWakes !== undefined) {
          const on = oneOf(["on", "off"], options.gateWakes, "Wake gating");
          if (on === "on") routing.gateWakes = true;
          else delete routing.gateWakes;
        }
        const { routing: _old, ...rest } = current;
        handlers.setProjectCoordinator(found.id, { ...rest, ...(Object.keys(routing).length && { routing }) });
      }
      const c = project(found.id).coordinator;
      const who = c && state().bots.find((entry) => entry.id === c.botId);
      return { project: named(found), coordinator: c ? { bot: who ? { id: who.id, name: who.name } : { id: c.botId, name: null }, ...(c.model && { model: c.model.model }), ...(c.thinking && { thinking: c.thinking }), ...(c.routing && { routing: c.routing }) } : null };
    },
    /** Test routing: what the project's decision model would do with a sample message. Sends nothing. */
    async "projects.route"([ref, message, model]) {
      const found = project(ref);
      let choice;
      if (model) {
        const at = String(model).indexOf("/");
        if (at < 1) throw new ControlError("Name the decision model as provider/model.", "BAD_ARGUMENT");
        choice = { provider: String(model).slice(0, at), model: String(model).slice(at + 1) };
      }
      return handlers.testProjectRouting(found.id, text(message, 4000, "the sample message"), choice);
    },
    /** A project's Brief. With `options.text` it replaces it ("" clears it). */
    "projects.brief"([ref, options]) {
      const found = project(ref);
      const brief = options?.text !== undefined ? handlers.setProjectBrief(found.id, typeof options.text === "string" && options.text.length <= 20000 ? options.text : (() => { throw new ControlError("Give the brief as text of up to 20,000 characters.", "BAD_ARGUMENT"); })()) : handlers.projectBrief(found.id);
      return { project: named(found), ...brief };
    },
    /** Where every thread and task of a project stands. */
    "projects.threadStatus"([ref]) {
      return handlers.projectThreadStatus(project(ref).id);
    },
    /**
     * Opens a thread in a project: `options` { bot, prompt, where?: "worktree" | "checkout" | "chat", title? }. A worktree's setup
     * commands must be allowed first (`botkins jobs allow-setup`), as for a job.
     */
    async "projects.threadStart"([ref, options = {}]) {
      const found = project(ref);
      const chosen = bot(options.bot);
      const where = options.where === undefined ? undefined : oneOf(["worktree", "checkout", "chat"], options.where, "Where");
      const started = await handlers.startProjectThread(found.id, {
        botId: chosen.id, prompt: text(options.prompt, 32000, "the prompt"), ...(where && { where }),
        ...(options.title !== undefined && { title: text(options.title, 200, "the title") }),
        [PROJECT_SENDER]: sentFrom(options),
      });
      return { project: named(found), bot: { id: chosen.id, name: chosen.name }, ...started };
    },

    // ── Jobs (desktop/jobs.mjs): a prompt per bot, each in a chat and a git worktree of its own ──
    /** A project's jobs, newest first. */
    "jobs.list"([ref]) {
      const found = project(ref);
      const jobs = state().chats.filter((chat) => chat.projectId === found.id && chat.job).sort((a, b) => b.job.createdAt - a.job.createdAt);
      return { project: named(found), jobs: jobs.map(jobView) };
    },
    /** Where the project's jobs start, and the setup commands from .botkins/worktrees.json. */
    async "jobs.setup"([ref, folder]) {
      const found = project(ref);
      return { project: named(found), ...(await handlers.projectJobSetup(found.id, folder ?? undefined)) };
    },
    /**
     * Says yes to the setup commands the caller showed the person: `hash` is theirs, from `jobs.setup`. The commands
     * run outside any bot's sandbox, so this needs the mark `{ agreed: true }` of a person's yes: a bot's shell must
     * not allow commands it wrote by a quiet call (`botkins jobs allow-setup` asks at a terminal; no flag gives it).
     */
    async "jobs.allowSetup"([ref, hash, folder, mark]) {
      if (!personAgreed(mark)) throw new ControlError("Allowing a repository's setup commands needs a yes of the person: they run on this computer, outside any sandbox. Show them to the person and give `{ \"agreed\": true }` as the last argument (`botkins jobs allow-setup` asks at a terminal; no flag gives it), or allow them in the app.", "NEEDS_YES");
      const found = project(ref);
      await handlers.approveJobSetup(found.id, folder ?? undefined, text(hash, 64, "the setup's hash"));
      return { project: named(found) };
    },
    /** Starts a job for each bot: `options` { bots: [name or id…], prompt, checkout?: true, folder?, mode?, carry?: true, agreed?: true }. */
    async "jobs.start"([ref, options = {}]) {
      const found = project(ref);
      const refs = Array.isArray(options?.bots) ? options.bots : [];
      if (!refs.length) throw new ControlError("Give at least one bot.", "BAD_ARGUMENT");
      const bots = [...new Map(refs.map((entry) => bot(entry)).map((entry) => [entry.id, entry])).values()];
      const mode = oneOf(["default", "plan", "yolo"], options.mode ?? found.mode ?? "default", "A mode");
      if (mode === "yolo" && options.agreed !== true) throw new ControlError("A job in the mode yolo needs a yes: each request of the bot in it gets a yes with no question. Show that to the person, and give `agreed: true` (on the command line, `--yes`).", "NEEDS_YES");
      const ids = await handlers.startProjectJob(found.id, {
        botIds: bots.map((entry) => entry.id), prompt: text(options.prompt, 32000, "the prompt"),
        where: options.checkout ? "checkout" : "worktree", mode, ...(options.folder && { folder: options.folder }), ...(options.carry && { carry: true }),
        [PROJECT_SENDER]: sentFrom(options),
      });
      return { project: named(found), jobs: ids.map((id) => jobView(workspace.chat(id))) };
    },
    async "jobs.status"([ref]) {
      const chat = jobChat(ref);
      return { job: jobView(chat), ...(await handlers.projectJobStatus(chat.id)) };
    },
    /** Merges into the person's checkout, so it needs the mark `{ agreed: true }` of a person's yes, as `jobs.allowSetup` does. */
    async "jobs.bringIn"([ref, message, mark]) {
      if (!personAgreed(mark)) throw new ControlError("Bringing a job in changes your checkout, so it needs a yes of the person. Show the files to the person and give `{ \"agreed\": true }` as the last argument (`botkins jobs bring-in` asks at a terminal; no flag gives it), or bring it in from the app.", "NEEDS_YES");
      const chat = jobChat(ref);
      return { job: jobView(chat), ...(await handlers.bringInJob(chat.id, message ?? undefined)) };
    },
    async "jobs.catchUp"([ref]) {
      const chat = jobChat(ref);
      await handlers.catchUpJob(chat.id);
      return { job: jobView(chat) };
    },
    async "jobs.remove"([ref]) {
      const chat = jobChat(ref);
      await handlers.removeJobWorktree(chat.id);
      return { job: jobView(chat) };
    },
    async "jobs.startAnyway"([ref]) {
      const chat = jobChat(ref);
      await handlers.startJobTurn(chat.id);
      return { job: jobView(chat) };
    },

    // ── To-dos (each is a project's own) ──
    "todos.list": ([ref]) => todosOf(project(ref)),
    /** One to-do, by its id, its words or its number. */
    "todos.get": ([ref, which]) => {
      const found = project(ref);
      return { project: named(found), todo: todo(found, which) };
    },
    async "todos.add"([ref, words]) {
      const found = project(ref);
      const id = await handlers.addTodo(found.id, words);
      return { project: named(found), todo: todoView(found.todos.find((entry) => entry.id === id), found.todos.findIndex((entry) => entry.id === id)) };
    },
    /** Changes { text?, done? } of one to-do. */
    async "todos.edit"([ref, which, patch = {}]) {
      const found = project(ref);
      const target = todo(found, which);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      const update = {};
      for (const key of ["text", "done"]) if (patch[key] !== undefined) update[key] = patch[key];
      if (!Object.keys(update).length) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      await handlers.updateTodo(found.id, target.id, update);
      return { project: named(found), todo: todo(found, target.id) };
    },
    /** Moves a to-do one place up (-1) or down (1). */
    async "todos.move"([ref, which, delta]) {
      const found = project(ref);
      const target = todo(found, which);
      await handlers.moveTodo(found.id, target.id, delta);
      return { ...todosOf(found), moved: target.id };
    },
    async "todos.remove"([ref, which]) {
      const found = project(ref);
      const target = todo(found, which);
      await handlers.deleteTodo(found.id, target.id);
      return { project: named(found), removed: target.id, text: target.text };
    },

    // ── Tasks (the board is the whole app's, not a project's) ──
    /** The board, newest first. `options`: { status?, bot?, assignee?, kind?, project?, parent? }. */
    "tasks.list"([options = {}]) {
      const only = options?.bot ? bot(options.bot).id : null;
      const assigneeActor = options?.assignee ? resolveActor(options.assignee, "assignee") : null;
      const lane = options?.status === undefined ? null : oneOf([...LANES, "archived"], options.status, "A status");
      const kind = options?.kind === undefined ? null : oneOf(KINDS, options.kind, "A kind");
      const proj = options?.project === undefined ? null : project(options.project).id;
      const parent = options?.parent === undefined ? null : task(options.parent).id;
      return tasks()
        .filter((entry) => {
          if (only && entry.botId !== only) return false;
          if (assigneeActor) {
            const current = taskAssignee(entry);
            if (!current || current.kind !== assigneeActor.kind || current.id !== assigneeActor.id) return false;
          }
          if (lane && entry.status !== lane) return false;
          if (kind && (entry.kind ?? "task") !== kind) return false;
          if (proj && entry.projectId !== proj) return false;
          if (parent && entry.parentId !== parent) return false;
          return true;
        })
        .map(taskView);
    },
    "tasks.inbox"([options = {}]) {
      const personRef = options?.person ? resolveActor(options.person, "person") : { kind: "person", id: "owner" };
      if (!personRef || personRef.kind !== "person") throw new ControlError("Give a person id or name for --person.", "BAD_ARGUMENT");
      const proj = options?.project === undefined ? null : project(options.project).id;
      const isBot = (id) => state().bots.some((b) => b.id === id);
      return tasks()
        .filter((entry) => {
          if (proj && entry.projectId !== proj) return false;
          const epic = workspace.tasks.ancestorEpic(entry);
          const p = entry.projectId ? projects().find((item) => item.id === entry.projectId) ?? null : null;
          return taskNeedsSpecificPerson(entry, personRef.id, { epic, project: p, isBot });
        })
        .map(taskView);
    },
    // ── Factory polish ("task-factory-v1", link/task-factory.mjs): throughput, cycle time and stuck tasks; saved filters ──
    /** Throughput, cycle time per stage, lead time and stuck tasks: { project?, pipeline?, stuckHours? }. */
    "tasks.stats"([options = {}]) {
      const proj = options?.project === undefined ? null : project(options.project);
      const pipeId = options?.pipeline === undefined ? null : pipelineRef(options.pipeline, proj?.id ?? null);
      const pipe = pipeId ? workspace.pipelines.find(pipeId) : null;
      const hours = options?.stuckHours === undefined ? null : Number(options.stuckHours);
      if (hours !== null && (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90)) throw new ControlError("--stuck-hours is a number of hours from 1 to 2160.", "BAD_ARGUMENT");
      const list = tasks().filter((t) => (!proj || t.projectId === proj.id) && (!pipe || t.pipelineId === pipe.id));
      const stats = factoryStats(list, { ...(hours && { stuckMs: hours * 3_600_000 }), stageOrder: pipe?.stages ?? [] });
      return {
        ...(proj && { project: named(proj) }),
        ...(pipe && { pipeline: { id: pipe.id, name: pipe.name } }),
        open: stats.open,
        throughput: { ...stats.throughput, days: Math.round(stats.throughput.windowMs / 86_400_000) },
        leadMedianHours: stats.leadMedianMs === null ? null : Math.round(stats.leadMedianMs / 360_000) / 10,
        stages: stats.stages.map((s) => ({ ...s, medianHours: Math.round(s.medianMs / 360_000) / 10, averageHours: Math.round(s.averageMs / 360_000) / 10 })),
        stuck: stats.stuck.map((s) => ({ id: s.task.id, title: s.task.title, reason: s.reason, hours: Math.round(s.forMs / 360_000) / 10, ...(s.stageName && { stage: s.stageName }) })),
      };
    },
    /** The built-in task filters and the owner's saved ones. */
    "tasks.filters"() {
      return allSavedFilters().map((f) => ({ ...f, builtin: !!f.builtin }));
    },
    /** The tasks a saved filter (name or id) shows, as the owner. */
    "tasks.filterApply"([ref]) {
      const f = savedFilter(ref);
      return tasks().filter((t) => matchesTaskFilter(t, f.filter, { me: "owner", reviewersOf: (entry) => taskReviewers(entry, { epic: workspace.tasks.ancestorEpic(entry), project: projects().find((p) => p.id === entry.projectId) ?? null }) })).map(taskView);
    },
    /** Saves a filter by name (a saved one of the same name is replaced): { name, filter }. */
    async "tasks.filterSave"([data = {}]) {
      const name = text(data?.name, MAX_FILTER_NAME, "the filter's name");
      const raw = data?.filter && typeof data.filter === "object" ? data.filter : {};
      const filter = cleanTaskFilter({
        ...raw,
        ...(raw.project !== undefined && { project: raw.project === "none" ? NO_LANE : project(raw.project).id }),
        ...(raw.epic !== undefined && { epic: raw.epic === "none" ? NO_LANE : task(raw.epic).id }),
        ...(raw.assignee !== undefined && { assignee: filterActor(raw.assignee) }),
        ...(raw.reviewer !== undefined && { reviewer: filterActor(raw.reviewer) }),
      });
      if (!Object.keys(filter).length) throw new ControlError("Give the filter at least one condition.", "BAD_ARGUMENT");
      const saved = savedFilters();
      const same = saved.find((f) => f.name.toLowerCase() === name.toLowerCase());
      const entry = { id: same?.id ?? "tf_" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36), name, filter };
      if (!same && saved.length >= MAX_SAVED_FILTERS) throw new ControlError("You can keep at most " + MAX_SAVED_FILTERS + " saved filters.", "BAD_ARGUMENT");
      await handlers.setPreferences({ taskFilters: same ? saved.map((f) => (f.id === same.id ? entry : f)) : [...saved, entry] });
      return entry;
    },
    async "tasks.filterRename"([ref, name]) {
      const f = savedFilter(ref, true);
      const label = text(name, MAX_FILTER_NAME, "the new name");
      await handlers.setPreferences({ taskFilters: savedFilters().map((entry) => (entry.id === f.id ? { ...entry, name: label } : entry)) });
      return { ...f, name: label };
    },
    async "tasks.filterRemove"([ref]) {
      const f = savedFilter(ref, true);
      await handlers.setPreferences({ taskFilters: savedFilters().filter((entry) => entry.id !== f.id) });
      return f;
    },
    "tasks.get": ([ref]) => taskView(task(ref)),
    /** A new task or epic: { title, kind?, details?, bot?, assignee?, orchestrator?, reviewers?, reviewRule?, review?, targetDate?, priority?, status?, project?, parent?, after? }. */
    async "tasks.add"([data = {}, mark]) {
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ControlError("Give the task a title.", "BAD_ARGUMENT");
      // A task that is a script command runs that script with no model (desktop/script-commands.mjs): the person agrees first.
      needsScriptYes(workspace, (typeof data.details === "string" && data.details.trim()) || data.title, mark, "This task");
      const assigneeActor = data.assignee !== undefined ? resolveActor(data.assignee, "assignee") : (data.bot ? { kind: "bot", id: bot(data.bot).id } : null);
      const orchRef = data.orchestrator !== undefined ? data.orchestrator : (data.reviewers === undefined ? data.reviewer : undefined);
      const orchActor = orchRef !== undefined ? resolveActor(orchRef, "orchestrator") : undefined;
      const reviewerActors = data.reviewers !== undefined
        ? (Array.isArray(data.reviewers) ? data.reviewers : [data.reviewers]).map((r) => resolveActor(r, "reviewer")).filter(Boolean)
        : undefined;
      const id = await handlers.saveTask({
        title: data.title,
        ...(data.kind !== undefined && { kind: oneOf(KINDS, data.kind, "A kind") }),
        body: data.details,
        botId: assigneeActor?.kind === "bot" ? assigneeActor.id : null,
        ...(assigneeActor && { assignee: assigneeActor }),
        ...(orchActor !== undefined && { orchestrator: orchActor }),
        ...(reviewerActors !== undefined && { reviewers: reviewerActors }),
        ...(data.reviewRule !== undefined && { reviewRule: oneOf(REVIEW_RULES, data.reviewRule, "A review rule") }),
        ...(data.targetDate !== undefined && { targetDate: data.targetDate }),
        ...(data.review !== undefined && { review: oneOf(REVIEW_MODES, data.review, "A review mode") }),
        ...(data.priority !== undefined && { priority: oneOf(PRIORITIES, data.priority, "A priority") }),
        ...(data.status !== undefined && { status: oneOf(LANES, data.status, "A status") }),
        ...(data.attachments !== undefined && { attachments: data.attachments }),
        ...(data.pipeline !== undefined && { pipelineId: pipelineRef(data.pipeline) }),
        ...(data.verifier !== undefined && { verifier: resolveActor(data.verifier, "verifier") }),
        ...(data.shipBypassRules !== undefined && { shipBypassRules: shipBypassField(data.shipBypassRules) }),
        ...ties(data),
      });
      return taskView(task(id));
    },
    /** Changes { title?, kind?, details?, bot?, assignee?, orchestrator?, reviewers?, reviewRule?, review?, targetDate?, priority?, project?, parent?, after?, shipBypassRules? }. */
    async "tasks.edit"([ref, patch = {}, mark]) {
      const found = task(ref);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      if (!["title", "kind", "details", "bot", "assignee", "orchestrator", "reviewer", "reviewers", "reviewRule", "review", "targetDate", "priority", "project", "parent", "after", "attachments", "shipBypassRules"].some((key) => patch[key] !== undefined)) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      const after = { title: patch.title ?? found.title, body: patch.details ?? found.body };
      needsScriptYes(workspace, (typeof after.body === "string" && after.body.trim()) || after.title, mark, "This task");
      const assigneeProvided = patch.assignee !== undefined || patch.bot !== undefined;
      const assigneeActor = patch.assignee !== undefined
        ? resolveActor(patch.assignee, "assignee")
        : patch.bot !== undefined
          ? (patch.bot === null ? null : { kind: "bot", id: bot(patch.bot).id })
          : undefined;
      const orchProvided = patch.orchestrator !== undefined || (patch.reviewer !== undefined && patch.reviewers === undefined);
      const orchRef = patch.orchestrator !== undefined ? patch.orchestrator : patch.reviewer;
      const orchActor = orchProvided ? resolveActor(orchRef, "orchestrator") : undefined;
      const reviewerActors = patch.reviewers !== undefined
        ? (patch.reviewers === null ? [] : (Array.isArray(patch.reviewers) ? patch.reviewers : [patch.reviewers]).map((r) => resolveActor(r, "reviewer")).filter(Boolean))
        : undefined;
      await handlers.saveTask({
        id: found.id,
        kind: patch.kind === undefined ? (found.kind ?? "task") : oneOf(KINDS, patch.kind, "A kind"),
        title: patch.title ?? found.title,
        body: patch.details ?? found.body,
        ...(assigneeProvided
          ? { assignee: assigneeActor, botId: assigneeActor?.kind === "bot" ? assigneeActor.id : null }
          : (found.assignee ? { assignee: found.assignee } : { botId: found.botId })),
        ...(orchProvided && { orchestrator: orchActor }),
        ...(reviewerActors !== undefined && { reviewers: reviewerActors }),
        ...(patch.reviewRule !== undefined && { reviewRule: oneOf(REVIEW_RULES, patch.reviewRule, "A review rule") }),
        ...(patch.targetDate !== undefined && { targetDate: patch.targetDate }),
        ...(patch.review !== undefined && { review: oneOf(REVIEW_MODES, patch.review, "A review mode") }),
        priority: patch.priority === undefined ? found.priority : oneOf(PRIORITIES, patch.priority, "A priority"),
        ...(patch.attachments !== undefined && { attachments: patch.attachments }),
        ...(patch.shipBypassRules !== undefined && { shipBypassRules: shipBypassField(patch.shipBypassRules) }),
        ...ties(patch),
      });
      return taskView(task(found.id));
    },
    async "tasks.review"([ref, decision, options = {}]) {
      const found = task(ref);
      const checkedDecision = oneOf(["approved", "changes_requested"], decision, "A review decision");
      const actor = options?.as ? resolveActor(options.as, "reviewer") : { kind: "person", id: "owner" };
      const note = typeof options?.note === "string" ? options.note : "";
      if (actor.kind === "person") {
        await handlers.reviewTask(found.id, checkedDecision, note, actor.id);
      } else {
        workspace.tasks.review(found.id, checkedDecision, { actor, note });
      }
      return taskView(task(found.id));
    },
    /** Interjects a live update or correction into a task (`botkins tasks interject`). */
    async "tasks.interject"([ref, textArg, options = {}]) {
      const found = task(ref);
      const cleanText = text(textArg, 4000, "the update");
      const kind = options?.kind !== undefined ? oneOf(["update", "correction"], options.kind, "A kind") : "update";
      const actor = options?.as ? resolveActor(options.as, "actor") : { kind: "person", id: "owner" };
      let res;
      if (actor.kind === "person") {
        res = await handlers.interjectTask(found.id, cleanText, { kind }, actor.id);
      } else {
        const out = await workspace.tasks.interject(found.id, cleanText, { by: actor, kind });
        res = { id: out.task.id, update: out.update, delivery: out.delivery, ...(out.deliveryNote && { deliveryNote: out.deliveryNote }) };
      }
      return {
        ...taskView(task(found.id)),
        update: res.update,
        delivery: res.delivery,
        ...(res.deliveryNote && { deliveryNote: res.deliveryNote }),
      };
    },
    "tasks.notes": ([ref]) => handlers.taskNotes(task(ref).id),
    // ── Task pipelines ("task-pipelines-v1", desktop/pipelines.mjs) ──
    /** Moves a task in a pipeline to one of its stages (its name or id, or "done"). */
    "tasks.stage"([ref, stage, options = {}]) {
      const found = task(ref);
      const p = workspace.pipelines.pipelineOf(found);
      if (!p) throw new ControlError(safeName(found.title) + " isn't in a pipeline. Give it one with `botkins tasks pipeline`.", "BAD_ARGUMENT");
      const wanted = String(stage ?? "").trim().toLowerCase();
      const target = wanted === "done" ? "done" : p.stages.find((s) => s.id === wanted || s.name.toLowerCase() === wanted)?.id;
      if (!target) throw new ControlError("Its pipeline's stages are " + p.stages.map((s) => s.name).join(", ") + " and done.", "BAD_ARGUMENT");
      handlers.moveTaskStage(found.id, target, typeof options?.note === "string" ? options.note : "");
      return taskView(task(found.id));
    },
    /** Decides a task's open gate: approve, send_back (with a note), or ship (Bring in its worktree now). */
    async "tasks.gate"([ref, decision, options = {}]) {
      const found = task(ref);
      const checked = oneOf(["approve", "send_back", "ship"], decision, "A gate decision");
      const actor = options?.as ? resolveActor(options.as, "person") : { kind: "person", id: "owner" };
      const note = typeof options?.note === "string" ? options.note : "";
      if (actor.kind === "person") await handlers.taskStageGate(found.id, checked, note, actor.id);
      else await workspace.pipelines.decide(found.id, checked, { actor, note });
      return taskView(task(found.id));
    },
    /** Puts a task (or an Epic's new child tasks) into a pipeline, or takes it out with `null` / "none". */
    "tasks.pipeline"([ref, pipeline]) {
      const found = task(ref);
      handlers.setTaskPipeline(found.id, pipelineRef(pipeline));
      return taskView(task(found.id));
    },
    /** A project's default pipeline. With a pipeline it sets it; with "none" it clears it. */
    "projects.pipeline"([ref, pipeline]) {
      const found = project(ref);
      if (pipeline !== undefined) handlers.setProjectPipeline(found.id, pipelineRef(pipeline, found.id));
      const id = project(found.id).defaultPipelineId ?? null;
      const p = id ? workspace.pipelines.find(id) : null;
      return { project: named(found), pipeline: p ? { id: p.id, name: p.name, stages: p.stages.map((s) => s.name) } : null };
    },
    /** Show or set whether autonomous Ship may bypass branch rulesets after required checks pass (off by default). */
    async "projects.shipBypass"([ref, value]) {
      const found = project(ref);
      if (value !== undefined) {
        const flag = typeof value === "boolean" ? value : value === "on" || value === "true" ? true : value === "off" || value === "false" ? false : null;
        if (flag === null) throw new ControlError("Use on or off.", "BAD_ARGUMENT");
        await handlers.setProjectShipBypassRules(found.id, flag);
      }
      return { project: named(found), shipBypassRules: Boolean(project(found.id).shipBypassRules) };
    },
    async "tasks.move"([ref, status, markOrOpts, maybeMark]) {
      const found = task(ref);
      const hasNote = markOrOpts && typeof markOrOpts === "object" && Object.hasOwn(markOrOpts, "note");
      const opts = hasNote ? { note: markOrOpts.note } : {};
      const mark = hasNote ? (maybeMark ?? markOrOpts) : markOrOpts;
      if (status === "ready") needsScriptYes(workspace, found.body?.trim() || found.title, mark, "This task");
      await handlers.moveTask(found.id, oneOf([...LANES, "archived"], status, "A status"), opts);
      return taskView(task(found.id));
    },
    /** Starts the task now, in its own chat: a turn of its bot's model. A task that is working already is left as it is (`already: true`). */
    async "tasks.start"([ref, mark]) {
      const found = task(ref);
      const already = found.status === "working";
      if (!already) needsScriptYes(workspace, found.body?.trim() || found.title, mark, "This task");
      await handlers.startTask(found.id);
      return { ...taskView(task(found.id)), ...(already && { already: true }) };
    },
    async "tasks.remove"([ref]) {
      const found = task(ref);
      await handlers.deleteTask(found.id);
      return { removed: found.id, title: found.title };
    },

    // ── Working notes: what bots left each other on a task or in a project (desktop/notes.mjs) ──
    /** The notes, oldest first. `options`: { task?, project?, bot?, kind?, resolved? }. Only current notes unless `resolved` is true. */
    "notes.list"([options = {}]) {
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give a task, a project or a bot, or nothing for every note.", "BAD_ARGUMENT");
      const ofTask = options.task === undefined ? null : task(options.task).id;
      const ofProject = options.project === undefined ? null : project(options.project).id;
      const ofBot = options.bot === undefined ? null : bot(options.bot).id;
      const kind = options.kind === undefined ? null : oneOf(NOTE_KINDS, options.kind, "A kind");
      return workspace.notes.list
        .filter((note) => (options.resolved === true || workspace.notes.current(note)) && (!ofTask || note.taskId === ofTask) && (!ofProject || note.projectId === ofProject) && (!ofBot || note.botId === ofBot) && (!kind || note.kind === kind))
        .map((note) => workspace.notes.view(note));
    },
    // ── A project's notebook ("project-notebook-v1"): the app's own calls, so the window, a phone and the command line read and write the same ──
    /**
     * One view of a project's notebook: { project, notes, next?, pages? }. `options`: { view?: "overview" | "journal" | "wiki",
     * history?, query?, kind?, author?, topic?, task?, since?, until?, cursor?, limit? }. A task is named by its title or id;
     * `history` is a note's id, for its revisions.
     */
    async "notes.notebook"([ref, options = {}]) {
      const found = project(ref);
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give what the notebook shows, or nothing for its overview.", "BAD_ARGUMENT");
      const query = {
        ...(options.view !== undefined && { view: oneOf(["overview", "journal", "wiki"], options.view, "A view") }),
        ...(options.kind !== undefined && { kind: oneOf(NOTE_KINDS, options.kind, "A kind") }),
        ...(options.task !== undefined && { task: task(options.task).id }),
        ...(options.limit !== undefined && { limit: options.limit }),
      };
      for (const key of ["history", "query", "author", "topic", "since", "until", "cursor"]) if (options[key] !== undefined) query[key] = text(options[key], 200, "the notebook's " + key);
      return { project: named(found), ...(await handlers.projectNotebook(found.id, query)) };
    },
    /** Writes a note in a project as the person. `input`: { kind, text, topic?, branch?, pr?, commit?, artifact?, suggestWiki?, replaces? }. Who wrote it is the app's to say. */
    async "notes.add"([ref, input]) {
      const found = project(ref);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("Give the note: its kind and its text.", "BAD_ARGUMENT");
      const { kind, text: words, topic, branch, pr, commit, artifact, suggestWiki, replaces } = input;
      const note = await handlers.saveProjectNote(found.id, {
        kind: oneOf(NOTE_KINDS, kind, "A kind"),
        text: text(words, 4000, "the note"),
        ...Object.fromEntries(Object.entries({ topic, branch, pr, commit, artifact, replaces }).filter(([, value]) => value !== undefined)),
        ...(suggestWiki === true && { suggestWiki: true }),
      });
      return { ...note, project: found.name };
    },
    /** Marks a project's note as no longer current, as the person. `options`: { reason? }. */
    async "notes.resolve"([id, options = {}]) {
      const found = note(id);
      if (!found.projectId) throw new ControlError("This note is on a task with no project. Delete it with `botkins notes remove` instead.", "BAD_ARGUMENT");
      const reason = options?.reason === undefined ? undefined : text(options.reason, 200, "the reason, in up to 200 characters");
      return handlers.resolveProjectNote(found.projectId, found.id, reason);
    },
    "notes.get": ([id]) => workspace.notes.view(note(id)),
    /** The person's own delete: the note is gone. */
    async "notes.remove"([id]) {
      const found = note(id);
      await handlers.deleteNote(found.id);
      return { removed: found.id, kind: found.kind, by: found.by };
    },

    // ── Artifacts: the files that a bot made or showed, kept for each bot ──
    /** One page of a bot's artifacts. `options`: { bot, chat?, kind?: "files" | "media", folder?, cursor? }. */
    "artifacts.list"([options = {}]) {
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give the bot.", "BAD_ARGUMENT");
      return handlers["artifacts.list"]({ botId: bot(options.bot).id, chatId: options.chat, kind: options.kind, folder: options.folder, cursor: options.cursor });
    },
    /** One piece of an artifact (the app's read): { artifact, encoding: "base64", data, offset, nextOffset }. Up to 512 KB each time. */
    "artifacts.read": ([id, range]) => handlers["artifacts.read"](text(id, 4096, "an artifact's id or path"), range && typeof range === "object" ? { offset: range.offset, length: range.length } : undefined),
    /** The artifacts of a chat's bots that these paths name, in the order given (null for a path that is none). */
    "artifacts.resolve": ([chat, paths]) => handlers["artifacts.resolve"]({ chatId: text(chat, 200, "a chat's id"), paths }),

    // ── A chat's workspace files, read-only (desktop/workspace-files.mjs): `botkins files` ──
    /** Where a chat's file browser starts, and its quick places: { start, places: [{ path, name, kind }] }. */
    "files.places": ([chat]) => handlers["files.places"](text(chat, 200, "a chat's id")),
    /** One folder, by its whole path; the chat's start without one. `options`: { chat, path? }. */
    "files.list"([options = {}]) {
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give the chat, and a folder if you like.", "BAD_ARGUMENT");
      return handlers["files.list"]({ chatId: text(options.chat, 200, "a chat's id"), ...(options.path !== undefined && options.path !== "" && { path: text(options.path, 4096, "a folder's full path") }) });
    },
    /** Files and folders found by name under a folder (the chat's start without one). `options`: { chat, path?, query, limit? }. */
    "files.find"([options = {}]) {
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give the chat and what to find.", "BAD_ARGUMENT");
      return handlers["files.find"]({ chatId: text(options.chat, 200, "a chat's id"), ...(options.path !== undefined && options.path !== "" && { path: text(options.path, 4096, "a folder's full path") }), query: text(options.query, 200, "what to find"), ...(options.limit !== undefined && { limit: options.limit }) });
    },
  };
}
