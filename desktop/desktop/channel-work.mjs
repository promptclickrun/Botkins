// What a channel holds beyond its conversation ("channel-work-v1", Face spec pages 32 and 33).
//
// A channel is one of two records that already exist, and nothing is copied between them:
//   - a project. Its channel id is the project's id and its conversation is the project's own chat.
//   - a topic channel (desktop/groups.mjs), a chat. Its id is the chat's.
// A topic channel that takes on shared work grows: it gets a project that points back at it (`project.channel.chatId`),
// and with it the chats, folders, tasks, notebook and wiki a project has. Removing that project leaves the topic
// channel as it was, and a build from before channels reads both records as it always did.
//
// Added to a project, all optional: `channel` { chatId?, botIds? }, `goals`, `channelHistory`, and `repo`
// (desktop/channel-repo.mjs). The Lead is the project's coordinator, or a topic channel's first bot.
//
// Two people can edit at once. A change says what it started from (`base`). When that is no longer what is there,
// nothing is written and the answer is `{ conflict: { current } }`, for the person to choose. What a change replaced
// stays in the history, with who changed it.
import { randomUUID } from "node:crypto";
import { assertProject, botAccess, canUseProject, globalAccess } from "./access.mjs";
import { ChannelRepos } from "./channel-repo.mjs";
import { turnLive } from "./child-work.mjs";
import { coordinatorBotId, MAX_BRIEF } from "./coordinator.mjs";
import { memberSessionId } from "./groups.mjs";
import { validateTopicChannel } from "./link/topic-channels.mjs";
import { restartChat } from "./projects.mjs";
import { holderSessions } from "./providers/sessions.mjs";
import { defineTool } from "./providers/provider.mjs";

export const MAX_GOALS = 100;
const MAX_MEMBERS = 32;
const HISTORY = 100;
const BRIEFS_KEPT = 20;

const words = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new Error("Give " + what + " of up to " + max + " characters.");
  return value.trim();
};
/** A time later than the one before it, so two changes in one millisecond still differ. */
const after = (time) => Math.max(Date.now(), (time ?? 0) + 1);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export class ChannelWork {
  constructor(ws) {
    this.ws = ws;
    this.repos = ws.channelRepos = new ChannelRepos(ws);
  }
  close() {
    this.repos.close();
  }

  // ── Which records a channel is ─────────────────────────────────────────────────────────────

  /** The conversation of a project's channel: the topic channel it grew from, else the project's own chat. */
  chatOf(project) {
    const id = project.channel?.chatId;
    const chats = this.ws.state.chats;
    return (id && chats.find((c) => c.id === id && c.topicChannel)) || chats.find((c) => c.projectChat && c.projectId === project.id) || null;
  }
  /** `{ project, chat }` for a channel's id: a project's, a topic channel's or a project chat's. */
  find(ref) {
    const project = this.ws.state.projects.find((p) => p.id === ref);
    if (project) return { project, chat: this.chatOf(project) };
    const chat = this.ws.state.chats.find((c) => c.id === ref && (c.topicChannel || c.projectChat));
    if (!chat) throw new Error("This channel no longer exists.");
    const own = this.ws.projects.projectOf(chat);
    return { project: own && this.chatOf(own) === chat ? own : null, chat };
  }
  /** A channel's name, description, bots and Lead, wherever they are kept. */
  view(ref) {
    const { project, chat } = this.find(ref);
    if (chat?.topicChannel) return { title: chat.title, purpose: chat.topicChannel.purpose, botIds: [...chat.botIds], leadId: chat.botIds[0] };
    const botIds = this.members(project);
    const lead = coordinatorBotId(project);
    return { title: project.name, purpose: project.description ?? "", botIds, leadId: botIds.includes(lead) ? lead : botIds[0] ?? null };
  }
  /** A project's bots: the ones chosen for its channel, else its coordinator and every bot that has worked in it. */
  members(project) {
    const usable = new Set(this.ws.state.bots.filter((b) => !b.hidden && canUseProject(this.ws.state, b, project)).map((b) => b.id));
    const chats = this.ws.state.chats.filter((c) => c.projectId === project.id);
    const own = chats.filter((c) => c.projectChat);
    const ids = project.channel?.botIds ?? [coordinatorBotId(project), ...[...own, ...chats].flatMap((c) => (c.botIds?.length ? c.botIds : [c.botId]))];
    return [...new Set(ids)].filter((id) => usable.has(id));
  }
  person(id = "owner") {
    const name = id === "owner" ? "You" : this.ws.memberAuthor?.(id)?.name;
    return { kind: "person", id, name: name || "A teammate" };
  }

  /**
   * Gives a topic channel its project, once, and returns the project's id. The channel's bots get access to it:
   * it is new and holds only what this channel puts there.
   */
  grow(chatId) {
    const { project, chat } = this.find(chatId);
    if (project) return project.id;
    if (!chat.topicChannel) throw new Error("This channel no longer exists.");
    const id = this.ws.projects.create({ name: chat.title.slice(0, 60), description: chat.topicChannel.purpose });
    const made = this.ws.projects.get(id);
    made.name = chat.title;
    made.channel = { chatId: chat.id };
    this.grant(made, chat.botIds);
    chat.projectId = id;
    restartChat(chat);
    this.ws.save();
    return id;
  }
  grant(project, botIds) {
    if (globalAccess(this.ws.state)) return;
    for (const id of botIds) {
      const bot = this.ws.bot(id);
      if (!canUseProject(this.ws.state, bot, project)) bot.access = { ...botAccess(bot), projects: [...botAccess(bot).projects, project.id] };
    }
  }
  projectFor(ref) {
    return this.ws.projects.get(this.find(ref).project?.id ?? this.grow(ref));
  }
  /** A topic channel was edited by any route: the project it grew into keeps the same name and description. */
  synced(chat) {
    const project = this.ws.state.projects.find((p) => p.channel?.chatId === chat.id);
    if (project) Object.assign(project, { name: chat.title, description: chat.topicChannel.purpose });
  }
  /** The conversation was deleted. What the channel holds stays, and its next chat is a new one. */
  forgetChat(chatId) {
    const project = this.ws.state.projects.find((p) => p.channel?.chatId === chatId);
    if (project) delete project.channel.chatId;
  }
  /** Why a bot can't be deleted yet, or "". A channel's Lead is replaced by choice, never by whoever is next. */
  leads(botId) {
    const chat = this.ws.state.chats.find((c) => c.topicChannel && c.botIds.length > 1 && c.botIds[0] === botId);
    if (chat) return chat.title;
    const project = this.ws.state.projects.find((p) => coordinatorBotId(p) === botId && this.members(p).length > 1);
    return project?.name ?? "";
  }

  // ── Name, description, bots and Lead ───────────────────────────────────────────────────────

  /** `patch`: any of title, purpose, botIds, leadId. `base` holds the same keys as they were when the edit began. */
  update(ref, patch = {}, base, person = "owner") {
    const { project, chat } = this.find(ref);
    const now = this.view(ref);
    const next = { ...now };
    for (const key of ["title", "purpose", "botIds", "leadId"]) if (patch[key] !== undefined) next[key] = patch[key];
    const changed = Object.keys(next).filter((key) => !same(next[key], now[key]));
    if (!changed.length) return this.view(ref);
    // Bots and a Lead that nobody chose yet are worked out from who took part, and an app may count that a little
    // differently. That is no one else's edit. The order the bots are named in is none either.
    const chosen = { botIds: !!chat?.topicChannel || !!project?.channel?.botIds, leadId: !!chat?.topicChannel || !!project?.coordinator };
    const as = (key, value) => (key === "botIds" && Array.isArray(value) ? [...value].sort() : value);
    if (base && changed.some((key) => key in base && chosen[key] !== false && !same(as(key, base[key]), as(key, now[key])))) return { conflict: { current: now } };
    if (!Array.isArray(next.botIds) || !next.botIds.length || next.botIds.some((id) => typeof id !== "string") || new Set(next.botIds).size !== next.botIds.length)
      throw new Error("Choose at least one bot for this channel.");
    if (now.leadId && !next.botIds.includes(now.leadId) && (patch.leadId === undefined || patch.leadId === now.leadId))
      throw new Error("Choose a new Lead before you remove " + this.ws.bot(now.leadId).name + ".");
    if (next.leadId && !next.botIds.includes(next.leadId)) throw new Error("The Lead has to be one of the channel's bots.");
    if (chat?.topicChannel) {
      const ordered = [next.leadId, ...next.botIds.filter((id) => id !== next.leadId)];
      validateTopicChannel(ordered, next.title, next.purpose);
      if (project && person === "owner") this.grant(project, ordered);
      this.ws.updateTopicChannel(chat.id, ordered, next.title, next.purpose);
    } else this.updateProject(project, chat, now, next, changed);
    this.record(project ?? chat, { what: "details", author: this.person(person), before: Object.fromEntries(changed.map((k) => [k, now[k]])), after: Object.fromEntries(changed.map((k) => [k, next[k]])) });
    this.ws.save();
    return this.view(ref);
  }
  updateProject(project, chat, now, next, changed) {
    if (next.botIds.length > MAX_MEMBERS) throw new Error("A channel holds up to " + MAX_MEMBERS + " bots.");
    const title = words(next.title, 120, "the channel a name");
    if (typeof next.purpose !== "string" || next.purpose.length > 2000) throw new Error("Keep the description to 2,000 characters or fewer.");
    for (const id of next.botIds) {
      const bot = this.ws.bot(id);
      if (bot.hidden) throw new Error("Choose one of your bots.");
      assertProject(this.ws.state, bot, project);
    }
    const removed = now.botIds.filter((id) => !next.botIds.includes(id));
    if (removed.length && chat && this.ws.active.has(chat.id)) throw new Error("Finish the reply before removing a bot from this channel.");
    if (changed.includes("title")) {
      project.name = title;
      if (chat) chat.title = title;
    }
    if (changed.includes("purpose")) project.description = next.purpose.trim();
    if (changed.includes("botIds")) {
      project.channel = { ...project.channel, botIds: [...next.botIds] };
      if (chat && removed.length) {
        const sessions = removed.flatMap((id) => (chat.members?.[id] ? holderSessions(chat.members[id], memberSessionId(chat, id), this.ws.providers.default.id) : []));
        for (const id of removed) delete chat.members?.[id];
        chat.botIds = (chat.botIds ?? []).filter((id) => !removed.includes(id));
        if (removed.includes(chat.botId)) chat.botId = next.leadId ?? next.botIds[0];
        if (removed.includes(chat.lastAgent)) delete chat.lastAgent;
        this.ws.sessionPrompts?.forget((record) => record.chatId === chat.id && removed.includes(record.botId));
        void this.ws.agents.deleteSessions([], sessions);
      }
    }
    if (changed.includes("leadId") && next.leadId) this.ws.coordinator.set(project.id, { ...project.coordinator, botId: next.leadId });
  }

  // ── Goals, the Brief and what they were before ─────────────────────────────────────────────

  /** Adds a goal, or changes the one with `id`. `base` is the `updatedAt` the edit started from. */
  saveGoal(ref, { id, text, done, base } = {}, author = "owner") {
    const by = typeof author === "object" ? author : this.person(author);
    const project = this.projectFor(ref);
    const goals = (project.goals ??= []);
    if (!id) {
      if (goals.length >= MAX_GOALS) throw new Error("A channel holds up to " + MAX_GOALS + " goals.");
      const goal = { id: randomUUID(), text: words(text, 500, "a goal"), done: done === true, author: by, createdAt: Date.now(), updatedAt: Date.now() };
      goals.push(goal);
      this.record(project, { what: "goal", key: goal.id, author: by, before: null, after: { text: goal.text, done: goal.done } });
      this.ws.save();
      return goal;
    }
    const goal = goals.find((g) => g.id === id);
    if (!goal) return { conflict: { current: null } };
    const next = { text: text === undefined ? goal.text : words(text, 500, "a goal"), done: done === undefined ? goal.done : done === true };
    const before = { text: goal.text, done: goal.done };
    if (same(next, before)) return goal;
    if (base !== undefined && base !== goal.updatedAt) return { conflict: { current: goal } };
    Object.assign(goal, next, { updatedAt: after(goal.updatedAt), updatedBy: by });
    this.record(project, { what: "goal", key: id, author: by, before, after: next });
    this.ws.save();
    return goal;
  }
  removeGoal(ref, id, base, person = "owner") {
    const { project } = this.find(ref);
    const goal = project?.goals?.find((g) => g.id === id);
    if (!goal) return null;
    if (base !== undefined && base !== goal.updatedAt) return { conflict: { current: goal } };
    project.goals = project.goals.filter((g) => g !== goal);
    if (!project.goals.length) delete project.goals;
    this.record(project, { what: "goal", key: id, author: this.person(person), before: { text: goal.text, done: goal.done, author: goal.author, createdAt: goal.createdAt }, after: null });
    this.ws.save();
    return null;
  }
  /** The Brief, from a person who had it open: `base` is the `updatedAt` they read, or null for none. */
  saveBrief(ref, text, base) {
    const project = this.projectFor(ref);
    if (typeof text !== "string" || text.length > MAX_BRIEF) throw new Error("A brief holds up to " + MAX_BRIEF.toLocaleString("en-US") + " characters.");
    if (base !== undefined && (base ?? null) !== (project.brief?.updatedAt ?? null)) return { conflict: { current: this.ws.coordinator.brief(project.id) } };
    return this.ws.coordinator.setBrief(project.id, text, "person");
  }
  record(holder, entry) {
    if (same(entry.before, entry.after)) return;
    const kept = [{ id: randomUUID(), at: Date.now(), ...entry }, ...(holder.channelHistory ?? [])].slice(0, HISTORY);
    let briefs = 0;
    holder.channelHistory = kept.filter((e) => e.what !== "brief" || ++briefs <= BRIEFS_KEPT);
  }
  /** Earlier states, newest first. A topic channel's from before it grew are included. */
  history(ref) {
    const { project, chat } = this.find(ref);
    return [...(project?.channelHistory ?? []), ...(chat?.channelHistory ?? [])].sort((a, b) => b.at - a.at);
  }
  /** Puts back what an entry replaced. That is a change of its own, so it can be undone too. */
  restore(ref, entryId) {
    const entry = this.history(ref).find((e) => e.id === entryId);
    if (!entry) throw new Error("That version is no longer kept.");
    if (entry.what === "details") return this.update(ref, entry.before);
    const project = this.projectFor(ref);
    if (entry.what === "brief") return this.ws.coordinator.setBrief(project.id, entry.before ?? "", "person");
    const goal = project.goals?.find((g) => g.id === entry.key);
    if (!entry.before) return this.removeGoal(ref, entry.key);
    if (goal) return this.saveGoal(ref, { id: goal.id, text: entry.before.text, done: entry.before.done });
    if ((project.goals?.length ?? 0) >= MAX_GOALS) throw new Error("A channel holds up to " + MAX_GOALS + " goals.");
    const { text, done, author, createdAt } = entry.before;
    const back = { id: entry.key, text, done, author: author ?? entry.author, createdAt: createdAt ?? entry.at, updatedAt: Date.now(), updatedBy: this.person() };
    (project.goals ??= []).push(back);
    this.record(project, { what: "goal", key: back.id, author: this.person(), before: null, after: { text, done } });
    this.ws.save();
    return back;
  }

  // ── The repository ─────────────────────────────────────────────────────────────────────────

  attachRepo(ref, input) {
    return this.repos.attach(this.projectFor(ref), input, { wait: false });
  }
  detachRepo(ref) {
    return this.repos.detach(this.projectFor(ref));
  }
  syncRepo(ref, accept = false) {
    const project = this.projectFor(ref);
    if (!project.repo) throw new Error("This channel has no repository.");
    // The channel shows how it goes: a fetch can take longer than a phone waits for an answer.
    this.repos.sync(project, { accept: accept === true }).catch((error) => console.error("Channel sync:", error?.message ?? error));
    return this.repos.view(project);
  }
  resolveConflict(ref, chatId) {
    const project = this.projectFor(ref);
    const { leadId } = this.view(ref);
    if (!leadId) throw new Error("Choose a Lead for this channel first.");
    return this.repos.askLead(project, chatId, leadId);
  }

  // ── Bots, by asking ────────────────────────────────────────────────────────────────────────

  /** channel_goals and channel_goal, for a bot in a channel or one of its threads. A member's turn has none. */
  tools(bot, chat, run, task, { catalog = false } = {}) {
    const real = () => this.ws.state.chats.find((c) => c.id === chat?.id) ?? chat;
    if (!catalog && (!(real()?.topicChannel || this.ws.projects.projectOf(chat)) || this.ws.accessForTurn(chat, task).member)) return [];
    const ref = () => {
      const here = real();
      const project = this.ws.projects.projectOf(here);
      if (project) assertProject(this.ws.state, bot, project);
      return project?.id ?? here.id;
    };
    const tool = (name, description, properties, required, handler) =>
      defineTool(name, {
        family: "projects",
        description,
        parameters: { type: "object", properties, required, additionalProperties: false },
        skipPermission: true,
        defer: "never",
        handler: (args) => {
          if (task.stopped || this.ws.closing || !run || !turnLive(this.ws, chat, task)) throw new Error("This turn is no longer active");
          return JSON.stringify(handler(args ?? {}));
        },
      });
    const shown = (g) => ({ id: g.id, text: g.text, done: g.done, by: g.author?.name, updatedAt: g.updatedAt });
    let changes = 0;
    return [
      tool("channel_goals", "List this channel's goals: what it is for, and which are reached.", {}, [], () => (this.find(ref()).project?.goals ?? []).map(shown)),
      tool(
        "channel_goal",
        "Add a goal to this channel, or change one by its id from channel_goals. Give the updatedAt you read, so a change someone else made meanwhile is not lost.",
        { id: { type: "string" }, text: { type: "string" }, done: { type: "boolean" }, updatedAt: { type: "number" } },
        [],
        ({ id, text, done, updatedAt }) => {
          if (++changes > 20) throw new Error("Change at most 20 goals per reply.");
          const saved = this.saveGoal(ref(), { id, text, done, base: updatedAt }, { kind: "bot", id: bot.id, name: bot.name });
          return saved.conflict ? { changed: false, reason: "Someone changed this goal meanwhile. Read it and decide again.", current: saved.conflict.current && shown(saved.conflict.current) } : shown(saved);
        },
      ),
    ];
  }
}
