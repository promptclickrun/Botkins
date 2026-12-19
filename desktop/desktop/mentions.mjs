// Mentions in a message: "#" names a project, a wiki page or a file in the bot's workspace; "@" addresses a group chat's bots.
// A message can also carry an item from Today (kind "board"), which Today's Discuss button and a phone send.
// The composer lists what can be mentioned (candidates) and sends the chosen records with the
// message. Before the turn starts, resolve() checks each one against the chat's bots and turns it
// into text for the model, plus the files to attach. The message keeps the mentions for display.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { canUseProject } from "./access.mjs";
import { memberSeesBot, turnGrants } from "./team-turn.mjs";
import { isGroup } from "./groups.mjs";

export const MAX_MENTIONS = 12;
/** The name a phone asks about before it sends a Today item with a message ({ kind: "board", id }). */
export const BOARD_MENTIONS = "board-mentions-v1";
const BOARD_NAMES = { feed: "Feed", idea: "Ideas", goal: "Goals" };
const MAX_FILES = 300;
const MAX_DEPTH = 4;
const SKIP = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "__pycache__"]);

const inside = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Files under a folder, newest first. Hidden entries and dependency folders are left out; links are not followed. */
export function listFiles(root, where, limit = MAX_FILES) {
  const found = [];
  const queue = [[root, 0]];
  let visited = 0;
  while (queue.length && visited < 4000) {
    const [dir, depth] = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP.has(entry.name)) queue.push([path, depth + 1]);
      } else if (entry.isFile()) {
        try {
          const info = statSync(path);
          found.push({ path, name: entry.name, folder: relative(root, dir), where, modified: info.mtimeMs, size: info.size });
        } catch {
          // The file went away while listing.
        }
      }
    }
  }
  return found.sort((a, b) => b.modified - a.modified).slice(0, limit);
}

export class Mentions {
  constructor(ws) {
    this.ws = ws;
  }
  bots(chat) {
    return this.ws.projects.botsOf(chat);
  }
  /** The folders whose files a chat may mention: each bot's own folder, and a coding chat's project folder. */
  roots(chat) {
    if (isGroup(chat) && !chat.projectChat) return [];
    const seen = new Set();
    const roots = [];
    const add = (path, where) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      roots.push({ path, where });
    };
    if (chat.projectChat) {
      for (const botId of chat.botIds ?? [chat.botId]) add(join(this.ws.dir, "files", botId), "Bot files");
      const project = this.ws.projects.projectOf(chat);
      for (const folder of project?.folders ?? (project?.folder ? [project.folder] : [])) add(folder, "Project folder");
      return roots;
    }
    add(join(this.ws.dir, "files", chat.botId), "Bot files");
    const folder = this.ws.projects.folderFor(chat);
    if (folder) add(folder, "Project folder");
    return roots;
  }
  /**
   * A test for the files a team member may mention: (path) => boolean. The bot's folder holds
   * every chat's files, so a member gets only those that are artifacts of a chat they are in
   * (a file a bot made or was given there, or one inside a folder shared there).
   */
  memberFiles(memberId) {
    const artifacts = this.ws.artifacts;
    const inChat = artifacts.memberAccess(memberId);
    const allowed = (row) => inChat(row.chatId);
    // The index keeps real paths, so a path that reaches the file through a link is made real first.
    return (path) => {
      let real;
      try {
        real = realpathSync(path);
      } catch {
        return false;
      }
      return !!artifacts.entry(real, allowed);
    };
  }
  /**
   * What the composer's "@" and "#" menus offer in this chat, or for a bot before its chat exists.
   * Members can reference shared records and files already shared in a chat.
   */
  /** Whether a member can open the space a card is in. A card in no space, or in one that is gone, is the owner's alone. */
  opens(card, memberId) {
    const space = this.ws.spaces.all.find((item) => item.id === card.spaceId);
    return !!space && !!this.ws.spaces.can(space, memberId);
  }
  candidates(chatId, botId, memberId) {
    const chat = chatId ? this.ws.chat(chatId) : { botId: this.ws.bot(botId).id };
    const bots = this.bots(chat);
    const state = this.ws.state;
    const usable = (check) => bots.every(check);
    if (memberId) {
      const access = turnGrants(this.ws, chat, { author: { memberId }, also: [] });
      const mine = this.memberFiles(memberId);
      const projects = (state.projects ?? []).filter((p) => access.project(p.id) && usable((b) => canUseProject(state, b, p)));
      const ids = new Set(projects.map((p) => p.id));
      const files = this.roots(chat).flatMap((root) => listFiles(root.path, root.where)).filter((file) => mine(file.path));
      return {
        projects: projects.map(({ id, name }) => ({ id, name, hint: "Shared project", current: id === chat.projectId })),
        tasks: (state.tasks ?? []).filter((t) => ids.has(t.projectId) && access.task(t) && t.status !== "archived").slice(0, 60)
          .map(({ id, title, kind, status, priority, projectId }) => ({ id, title, kind: kind ?? "task", status, priority, projectId, hint: status })),
        wiki: access.can("wiki", "view") ? this.ws.wiki.mentionables(bots).filter(p => access.page(p.path)) : [],
        files: !access.can("chats", "upload") ? [] : files.sort((a, b) => b.modified - a.modified).slice(0, MAX_FILES),
        bots: isGroup(chat) ? bots.map((b) => ({ id: b.id, name: b.name, hint: b.role })) : [],
      };
    }
    const projects = (state.projects ?? [])
      .filter((p) => usable((b) => canUseProject(state, b, p)))
      .map((p) => ({
        id: p.id,
        name: p.name,
        // A coding project shows its folder's name.
        hint: p.folder ? basename(p.folder) : "",
        current: p.id === chat.projectId,
      }))
      // The chat's own project leads the list.
      .sort((a, b) => Number(b.current) - Number(a.current));
    const STATUS_NAMES = { later: "Later", ready: "Ready", working: "Working", review: "Review", blocked: "Blocked", done: "Done" };
    const projectNames = new Map((state.projects ?? []).map((p) => [p.id, p.name]));
    const botNames = new Map((state.bots ?? []).map((b) => [b.id, b.name]));
    const allTasks = (state.tasks ?? []).filter((t) => t.status !== "archived");
    const openTasks = allTasks.filter((t) => t.status !== "done");
    const doneTasks = allTasks.filter((t) => t.status === "done").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 15);
    const taskList = [...openTasks, ...doneTasks]
      .sort((a, b) => Number(b.kind === "epic") - Number(a.kind === "epic") || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, 60)
      .map((t) => {
        const isEpic = t.kind === "epic";
        const progress = isEpic && this.ws.tasks?.epicProgress ? this.ws.tasks.epicProgress(t) : null;
        const proj = t.projectId ? projectNames.get(t.projectId) : undefined;
        const assignee = t.botId ? botNames.get(t.botId) : undefined;
        const orch = t.orchestratorBotId ? botNames.get(t.orchestratorBotId) : undefined;
        const hint = [
          isEpic ? (progress && progress.total ? `Epic · ${progress.done}/${progress.total} done` : "Epic") : (STATUS_NAMES[t.status] ?? t.status),
          isEpic ? (orch ? `Orchestrator: ${orch}` : undefined) : assignee,
          proj,
        ].filter(Boolean).join(" · ");
        return {
          id: t.id,
          title: t.title,
          kind: isEpic ? "epic" : "task",
          status: t.status,
          priority: t.priority,
          ...(t.projectId && { projectId: t.projectId }),
          hint,
        };
      });
    const files = this.roots(chat).flatMap((root) => listFiles(root.path, root.where));
    const externalNames = this.ws.teamwork.externalNames(chat, bots);
    return {
      ...(externalNames.length && { externalNames }),
      projects,
      tasks: taskList,
      // Wiki pages every bot in the chat may use (desktop/wiki.mjs).
      wiki: this.ws.wiki.mentionables(bots),
      files: files.sort((a, b) => b.modified - a.modified).slice(0, MAX_FILES),
      // A group chat's "@" also addresses its members.
      bots: isGroup(chat) ? bots.map((b) => ({ id: b.id, name: b.name, hint: b.role })) : [],
    };
  }
  /**
   * Checks the mentions sent with a message. Returns what the message keeps (`list`), the text
   * the model reads after the message (`context`) and the files to attach (`files`).
   *
   * Check the same grants when the person sends, in case sharing changed since the menu opened. Anything
   * else is left out before it can reach the prompt, whatever the device sent.
   */
  resolve(chat, mentions, author) {
    if (mentions == null) return { list: [], context: "", files: [] };
    if (!Array.isArray(mentions) || mentions.length > MAX_MENTIONS) throw new Error("Mention up to " + MAX_MENTIONS + " records in one message.");
    const state = this.ws.state;
    if (author?.memberId) {
      const access = turnGrants(this.ws, chat, { author, also: [] });
      const mine = this.memberFiles(author.memberId);
      const team = this.ws.teamOf();
      mentions = mentions.filter((m) => {
        if (m?.kind === "file") return access.can("chats", "upload") && mine(String(m.path));
        if (m?.kind === "project") return access.project(m.id);
        if (m?.kind === "wiki") return access.page(m.path);
        if (m?.kind === "task") return access.task(state.tasks?.find((t) => t.id === m.id));
        // A card of a space the member cannot open is not there for them, as an unknown id is not.
        if (m?.kind === "board") {
          const card = (state.board ?? []).find((item) => item.id === m.id);
          return !!card && memberSeesBot(author.memberId, team, card.botId) && this.opens(card, author.memberId);
        }
        return false;
      });
    }
    const bots = this.bots(chat);
    const refuse = (kind, name) => {
      throw new Error(bots.length > 1 ? "Not every bot in this chat has access to the " + kind + " “" + name + "”." : bots[0].name + " doesn't have access to the " + kind + " “" + name + "”.");
    };
    const roots = this.roots(chat).flatMap((r) => {
      try {
        return [realpathSync(r.path)];
      } catch {
        return [];
      }
    });
    const list = [];
    const parts = [];
    const files = [];
    const seen = new Set();
    for (const m of mentions) {
      const key = m?.kind + ":" + (m?.id ?? m?.path);
      if (seen.has(key)) continue;
      seen.add(key);
      if (m?.kind === "project") {
        const p = state.projects?.find((p) => p.id === m.id);
        if (!p) throw new Error("A mentioned project no longer exists.");
        if (!bots.every((b) => canUseProject(state, b, p))) refuse("project", p.name);
        const open = p.todos.filter((t) => !t.done);
        list.push({ kind: "project", id: p.id, label: p.name });
        parts.push(
          "#" + p.name + " is a project." +
            (p.description ? "\nDescription: " + p.description : "") +
            (!author?.memberId && p.folder ? "\nFolder: " + p.folder : "") +
            "\nOpen to-dos (" + open.length + "): " + (open.length ? open.slice(0, 30).map((t) => t.text).join("; ") : "none"),
        );
      } else if (m?.kind === "wiki") {
        // The page's text goes to the model with the message, so it also works in a group chat.
        const page = this.ws.wiki.mention(bots, m.path);
        list.push({ kind: "wiki", path: page.path, label: page.label });
        parts.push(page.text);
      } else if (m?.kind === "file") {
        if (isGroup(chat) && !chat.projectChat) throw new Error("Group chats take text only. Mention files in a chat with one bot.");
        let real;
        try {
          real = realpathSync(String(m.path));
          if (!statSync(real).isFile()) throw new Error("not a file");
        } catch {
          throw new Error("A mentioned file no longer exists: " + basename(String(m?.path ?? "")));
        }
        // Only files inside the chat's own folders, wherever a link points.
        if (!roots.some((root) => inside(root, real))) throw new Error("Only files in this bot's workspace can be mentioned.");
        list.push({ kind: "file", path: real, label: basename(real) });
        parts.push("#" + basename(real) + " is a file at " + real + " (attached).");
        files.push({ name: basename(real), path: real, kind: "file" });
      } else if (m?.kind === "task") {
        const task = (state.tasks ?? []).find((item) => item.id === m.id);
        if (!task) throw new Error("A mentioned task no longer exists.");
        const isEpic = task.kind === "epic";
        const project = task.projectId ? (state.projects ?? []).find((p) => p.id === task.projectId) : null;
        if (project && !bots.every((b) => canUseProject(state, b, project))) refuse("project", project.name);
        const assignee = task.botId ? state.bots.find((b) => b.id === task.botId)?.name : null;
        const orchestrator = task.orchestratorBotId ? state.bots.find((b) => b.id === task.orchestratorBotId)?.name : null;
        const reviewer = task.reviewerBotId ? state.bots.find((b) => b.id === task.reviewerBotId)?.name : null;
        const parent = !author?.memberId && task.parentId ? (state.tasks ?? []).find((other) => other.id === task.parentId) : null;
        const children = author?.memberId ? [] : (state.tasks ?? []).filter((other) => other.parentId === task.id && other.status !== "archived");
        const progress = !author?.memberId && isEpic && this.ws.tasks?.epicProgress ? this.ws.tasks.epicProgress(task) : null;
        list.push({ kind: "task", id: task.id, label: task.title, taskKind: isEpic ? "epic" : "task", status: task.status });
        parts.push(
          "#" + task.title + " is a " + (isEpic ? "Task Board Epic" : "Task Board task") + " (id: " + task.id + ")." +
            "\nStatus: " + task.status + " · Priority: " + task.priority +
            (assignee ? " · Assignee: " + assignee : "") +
            (orchestrator ? " · Orchestrator: " + orchestrator : "") +
            (reviewer ? " · Active reviewer: " + reviewer : "") +
            (project ? "\nProject: " + project.name + " (id: " + project.id + ")" : "") +
            (parent ? "\nParent " + (parent.kind === "epic" ? "Epic" : "task") + ": " + parent.title + " (id: " + parent.id + ")" : "") +
            (progress ? "\nProgress: " + progress.done + "/" + progress.total + " child tasks done" : "") +
            (children.length ? "\nChild tasks:\n" + children.slice(0, 20).map((c) => "- " + c.title + " (id: " + c.id + ", " + c.status + (c.botId ? ", " + (state.bots.find((b) => b.id === c.botId)?.name ?? c.botId) : "") + ")").join("\n") : "") +
            (task.body ? "\nDetails:\n" + task.body.slice(0, 4000) : "") +
            (!author?.memberId && task.attachments?.length ? "\nAttached files: " + task.attachments.map((a) => a.name + " (" + a.path + ")").join(", ") : "") +
            (task.result ? "\nResult:\n" + task.result.slice(0, 1000) : "") +
            (!author?.memberId && task.problem ? "\nProblem:\n" + task.problem.slice(0, 800) : ""),
        );
      } else if (m?.kind === "board") {
        // An item from Today's Feed, Ideas or Goals that the person wants to talk about. Today is
        // the person's own, so any chat may be told of an item, whichever bot posted it. The
        // message keeps enough to show a card for it after the item itself is cleared.
        const item = (state.board ?? []).find((i) => i.id === m.id);
        if (!item) throw new Error("A mentioned Today item no longer exists.");
        const from = state.bots.find((b) => b.id === item.botId)?.name;
        const links = (item.links ?? []).filter((link) => typeof link?.url === "string").slice(0, 10);
        list.push({ kind: "board", id: item.id, label: item.title, board: item.kind, ...(item.body && { body: item.body.slice(0, 600) }), ...(links.length && { links: links.map((link) => ({ url: link.url, ...(link.title && { title: link.title }) })) }) });
        parts.push(
          "#" + item.title + " is an item from the person's Today page (" + (BOARD_NAMES[item.kind] ?? item.kind) + (item.category ? ", " + item.category : "") + ")" +
            (from ? ", posted by " + from : "") + (item.source ? " from the routine “" + item.source + "”" : "") + "." +
            (item.body ? "\n" + item.body : "") +
            (links.length ? "\nLinks: " + links.map((link) => (link.title ? link.title + " " : "") + link.url).join("; ") : "") +
            "\nIts id is " + item.id + ", for the board tools.",
        );
      } else throw new Error("Unknown mention");
    }
    return {
      list,
      context: parts.length ? "\n\n[Records the person mentioned]\n" + parts.join("\n\n") : "",
      files,
    };
  }
}
