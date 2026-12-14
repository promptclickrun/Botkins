import { createHash, randomUUID } from "node:crypto";
import { canUseProject } from "./access.mjs";
import { agentOriginOf } from "./child-work.mjs";
import { isGroup } from "./groups.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";
import { MAX_TASK_UPDATE_CHARS } from "./link/task-roles.mjs";
import { defineTool } from "./providers/provider.mjs";
import { agentText, turnGrants } from "./team-turn.mjs";
import { toolKind } from "./tool-kind.mjs";

const unavailable = "This work is no longer available to you. Check active_work again.";
const on = setting => setting === "always" || setting === "deferred";

// Share only a fixed category. A step's display label can contain a filename or query.
const topics = {
  command: "Command", read: "File review", write: "File creation", edit: "File editing",
  "search-files": "File search", web: "Web research", "web-page": "Web research", plan: "Planning",
};

// Only the window and paired devices mark a person's send (asPerson). An absence of
// automation flags alone isn't evidence: internal continuations also have no author.
function participant(ws, chat, active, board = false) {
  const run = active?.run;
  if (!run?.id || ws.closing || ws.active.get(chat.id) !== active || run.chatId !== chat.id || run.status !== "Working") return null;
  if (active.readOnlyWorker || chat.readOnlyWorker ||
      active.stopped || active.ended || active.signal?.aborted || active.childId || active.subagent || active.routerSandbox ||
      active.summarizing || active.script || active.also?.length || agentOriginOf(active) || agentOriginOf(run) ||
      chat.archived || chat.channel || chat.temporary || chat.helper || chat.hostDispatch || chat.subagent || chat.isolated || chat.invited?.length ||
      chat.group || isGroup(chat) || chat.panelId || chat.scheduleId || chat.workflowId || isRoutineChat(chat) ||
      run.scheduleId != null || run.routineId || run.workflowId || run.workflowRunId || run.panelId || run.reaction || run.childOf || run.proactive ||
      run.recovery?.proactiveCheck || run.taskReviewId || run.internal || run.stopRequested) return null;
  if (!board && (run.allowScript !== true || active.from || active.unattended || run.unattended || run.taskId || run.chatTaskId || chat.taskId || chat.job)) return null;
  const person = active.author?.memberId ?? "owner";
  if (person !== (chat.createdBy ?? "owner") || (board && person !== "owner")) return null;
  if (ws.peopleOf) {
    let people;
    try { people = ws.peopleOf(chat.id); }
    catch (error) {
      console.warn("Could not check private Teamwork access:", error.message);
      return null;
    }
    if (!Array.isArray(people?.invited) || people.invited.length || (people.createdBy && people.createdBy !== person)) return null;
  }
  const bot = ws.state.bots.find(b => b.id === chat.botId);
  if (!bot || bot.teamwork === false || bot.hidden || (bot.createdBy && bot.createdBy !== "owner" && bot.createdBy !== person)) return null;
  const grants = turnGrants(ws, chat, active);
  if (grants.isolated || !grants.bot(bot.id) || !grants.can("agents", "chat") || !grants.can("chats", "view") ||
      (chat.projectId && (!grants.can("projects", "view") || !grants.project(chat.projectId) || !canUseProject(ws.state, bot, chat.projectId)))) return null;
  if (ws.getBotToolPolicy(bot.id).families.teamwork === "off") return null;
  return { person, bot, grants };
}

function filterText(value, field) {
  if (value == null) return "";
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error(`Use a short ${field} name.`);
  return value.trim().toLowerCase();
}

// Neither handles nor retry receipts live in the workspace snapshot. A replaced turn
// loses both, even when recovery reuses its run ID. A handle belongs to one caller.
export class ActiveWork {
  turns = new WeakMap();

  constructor(teamwork) {
    this.teamwork = teamwork;
    this.ws = teamwork.ws;
  }

  source(bot, chat, run, task) {
    const ws = this.ws;
    if (!this.teamwork.enabled || !task || task.run !== run || chat.botId !== bot.id || !ws.state.chats.includes(chat)) return null;
    const allows = name => on(ws.policyFor(bot, chat, run, task, name));
    if (!allows("active_work")) return null;
    const sender = participant(ws, chat, task);
    if (!sender) return null;
    const team = this.teamwork.roster(sender.bot, chat, task);
    return { ...sender, task, team, allows, send: sender.grants.can("chats", "control") && allows("work_interject") };
  }

  *targets(source) {
    const ws = this.ws;
    for (const [id, active] of ws.active) {
      if (active === source.task) continue;
      const chat = ws.state.chats.find(c => c.id === id);
      if (!chat || !source.team.some(b => b.id === chat.botId)) continue;
      const run = active.run;
      const taskId = run?.taskId ?? run?.chatTaskId;
      const target = participant(ws, chat, active, !!taskId);
      if (!target || target.person !== source.person) continue;
      let board;
      if (taskId) {
        board = ws.tasks.all.find(t => t.id === taskId);
        if (!board || board.runId !== run.id || ws.tasks.activeTaskChat(board)?.active !== active || !source.grants.task(board) ||
            !source.allows("task_list") || !ws.tasks.canInterject({ kind: "bot", id: source.bot.id }, board)) continue;
      }
      const projectId = board?.projectId ?? chat.projectId;
      const project = projectId && ws.state.projects.find(p => p.id === projectId);
      if (chat.projectId && chat.projectId !== projectId) continue;
      if (projectId && (!project || !source.grants.can("projects", "view") || !source.grants.project(projectId) || !canUseProject(ws.state, source.bot, project) || !canUseProject(ws.state, target.bot, project))) continue;
      const canSend = source.send && (!board || source.allows("task_interject"));
      const harness = active.route?.via ?? active.route?.runner ?? run.model?.harness;
      const kind = board ? "Board task" : "Private chat";
      const topic = topics[toolKind(run.steps?.at(-1)?.name)];
      const row = {
        bot: agentText(target.bot.name, 60), label: topic ? `${kind}: ${topic}` : kind,
        ...(project && { project: agentText(project.name, 100) }),
        status: "working", steerable: canSend && !!harness && !active.session?.interruptsForSteering && ws.canSteerTaskTurn(active),
      };
      let entry = this.turns.get(active);
      if (!entry || entry.run !== run || entry.id !== run.id || entry.bot !== target.bot.id || entry.project !== projectId ||
          entry.board !== board || entry.deliver !== active.deliverSteer || entry.session !== active.session) {
        entry = { run, id: run.id, bot: target.bot.id, project: projectId, board, deliver: active.deliverSteer, session: active.session, handles: new WeakMap(), receipts: new Map() };
        this.turns.set(active, entry);
      }
      yield { active, board, chat, row, canSend, bot: target.bot, entry };
    }
  }

  hint(bot, chat, run, task) {
    const source = this.source(bot, chat, run, task);
    if (!source) return "";
    const names = new Set();
    for (const { row } of this.targets(source)) names.add(row.bot);
    if (!names.size) return "";
    return `[Botkins: Active teammates: ${[...names].join(", ")}. Check active_work for current matches.` +
      (source.send ? " When asked, use work_interject for one clear match. Clarify ambiguous targets. If you notice related work yourself, only suggest combining it." : "") + "]";
  }

  tools(bot, chat, run, task, catalog) {
    const current = () => this.source(bot, chat, run, task);
    const source = !catalog && current();
    if (!catalog && !source) return [];
    const lookup = defineTool("active_work", {
      family: "teamwork", readOnly: true,
      shortDescription: "See teammates' active work labels on this computer. Off by default.",
      description: "See eligible teammates' live work on this computer. Filter by bot, project or topic (work type, role or project name). Only labels are shared. Ask which match if ambiguous.",
      parameters: { type: "object", properties: { bot: { type: "string" }, project: { type: "string" }, topic: { type: "string" } }, additionalProperties: false },
      handler: (args = {}) => {
        const sender = current();
        if (!sender) throw new Error(unavailable);
        const name = filterText(args.bot, "bot").replace(/^@/, "");
        if (args.bot != null && !name) throw new Error("Use a teammate's name.");
        const project = filterText(args.project, "project");
        const topic = filterText(args.topic, "topic");
        const work = [];
        for (const match of this.targets(sender)) {
          const { row, entry } = match;
          if (name && row.bot.toLowerCase() !== name) continue;
          if (project && row.project?.toLowerCase() !== project) continue;
          if (topic && ![row.label, row.project, agentText(match.bot.role, 80)].some(label => label?.toLowerCase().includes(topic))) continue;
          if (!entry.handles.has(task)) entry.handles.set(task, randomUUID());
          work.push({ ...row, handle: entry.handles.get(task) });
        }
        return JSON.stringify({ work });
      },
    });
    if (!catalog && !source.send) return [lookup];
    return [lookup, defineTool("work_interject", {
      family: "teamwork", readOnly: false,
      shortDescription: "Send live updates as this bot. Requires active_work. Off by default.",
      description: "Send a live update as this bot to one exact run. On explicit instructions act on one clear active_work match. Clarify ambiguous targets. Suggest unsolicited bundling only. Accepted means admitted for the next safe boundary, not read. Never wakes idle work.",
      parameters: { type: "object", properties: { handle: { type: "string" }, message: { type: "string", maxLength: MAX_TASK_UPDATE_CHARS } }, required: ["handle", "message"], additionalProperties: false },
      handler: args => this.interject(current, args),
    })];
  }

  async interject(current, { handle, message } = {}) {
    const text = typeof message === "string" && message.trim();
    if (!text || text.length > MAX_TASK_UPDATE_CHARS) throw new Error(`Write an update of up to ${MAX_TASK_UPDATE_CHARS} characters.`);
    const resolve = () => {
      const sender = current();
      if (!sender?.send || !handle) return null;
      for (const match of this.targets(sender)) {
        if (match.canSend && match.entry.handles.get(sender.task) === handle) return { ...match, sender: sender.bot };
      }
    };
    const match = resolve();
    if (!match) throw new Error(unavailable);
    const { active, chat, board, sender, entry } = match;
    const key = sender.id + ":" + createHash("sha256").update(text).digest("hex");
    if (entry.receipts.has(key)) return entry.receipts.get(key);
    if (!match.row.steerable) throw new Error("This turn does not support live updates right now. Nothing was queued.");
    const allowed = () => {
      const fresh = resolve();
      return fresh?.entry === entry && fresh.row.steerable;
    };
    const from = { kind: "bot", botId: sender.id, name: agentText(sender.name, 60), via: board ? "task" : "teamwork" };
    const sending = this.ws.steerLiveUpdate(chat.id, text, { expectedActive: active, allowed, from, board }).then(result => {
      if (result.reason === "error") throw new Error("The harness did not confirm acceptance. Do not assume this update was read.");
      if (!result.steered) {
        entry.receipts.delete(key);
        throw new Error(result.reason === "rejected" ? "The harness did not accept this update." : unavailable);
      }
      return JSON.stringify({ status: "accepted", note: "Accepted for the next safe boundary. Reading is not confirmed." });
    });
    entry.receipts.set(key, sending);
    return sending;
  }
}
