// Bot and chat management: primary bot, pins, hiding, sections, duplication and deletion.
// How a bot looks is in desktop/looks.mjs.
import { randomUUID } from "node:crypto";
import { removeChatPlans } from "./chat-plan.mjs";
import { cpSync, existsSync, lstatSync, rmSync } from "node:fs";
import { conversations, makeMainChat, retireMainChat } from "./link/main-chat.mjs";
import { isQuietRoutineChat } from "./link/routine-chat.mjs";
import { forgetBotSwitches } from "./link/install-bots.mjs";
import { textField } from "./panels.mjs";
import { nextLook } from "./looks.mjs";
import { holderSessions } from "./providers/sessions.mjs";
import { groupMinimum, isGroup, memberSessionId } from "./groups.mjs";
import { helperSessionId } from "./teamwork.mjs";

/** A bot's instructions hold as much as a Copilot agent's prompt, so an existing agent fits as it is. */
export const INSTRUCTIONS_MAX = 30000;
export function instructionsField(value) {
  if (typeof value === "string" && value.length > INSTRUCTIONS_MAX)
    throw new Error("Use up to 30,000 characters for instructions.");
  return textField(value, INSTRUCTIONS_MAX, "instructions");
}

const clip = (text, max) => (text.length <= max ? text : text.slice(0, max - 1).replace(/\s+\S*$/, "") + "…");

/** A short role from an agent's description: its first clause. */
export function roleFrom(description, fallback) {
  const sentence = String(description ?? "")
    .split(/(?<=[.!?])\s/)[0]
    .replace(/[.!?]$/, "")
    .trim();
  if (!sentence) return fallback;
  if (sentence.length <= 60) return sentence;
  const cut = sentence.search(/\s(?:for|that|who|which|to)\s|[,:;(]|\s[-–—]\s/);
  const clause = cut > 2 ? sentence.slice(0, cut).trim() : "";
  return clause.length >= 3 && clause.length <= 90 ? clause : clip(sentence, 90);
}

export function summaryField(value) {
  if (typeof value !== "string" || value.length > 240) throw new Error("Use up to 240 characters for About.");
  return value.trim();
}

export function bubbleColorField(value) {
  if (value === null || value === "") return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  }
  throw new Error("Choose a bubble color as #rrggbb, or leave it empty for default.");
}

/** Brings older workspace files up to the agent-management model. Runs on every load. */
export function migrateAgents(state) {
  state.sections ??= [];
  for (const bot of state.bots) {
    if (bot.sectionId && !state.sections.some((s) => s.id === bot.sectionId)) bot.sectionId = null;
  }
  // The primary bot always shows.
  if (state.bots[0]) state.bots[0].hidden = false;
}

export class Agents {
  constructor(ws) {
    this.ws = ws;
  }
  get state() {
    return this.ws.state;
  }
  section(id) {
    const section = this.state.sections.find((s) => s.id === id);
    if (!section) throw new Error("Unknown section");
    return section;
  }
  botChats(botId) {
    return this.state.chats.filter((c) => c.botId === botId);
  }
  assertIdle(chats, what) {
    if (chats.some((c) => this.ws.active.has(c.id) || this.ws.isCompacting?.(c.id)))
      throw new Error("Stop the running reply before deleting this " + what + ".");
  }
  /**
   * Agents the person already has with a model provider (for Copilot, ~/.copilot/agents), as the
   * bots Botkins would make of them. `added` marks one that is a bot already.
   */
  async importable() {
    const agents = await this.ws.providers.agents();
    return agents.map((a) => ({
      key: a.provider + ":" + a.name,
      provider: a.provider,
      providerName: a.providerName,
      agent: a.name,
      name: clip(a.title, 48),
      role: roleFrom(a.description, a.providerName + " agent"),
      summary: clip(a.description ?? "", 240),
      instructions: a.instructions,
      ...(a.model && { model: a.model, modelName: a.modelName ?? a.model.model }),
      ...(a.missingModel && { missingModel: String(a.missingModel).slice(0, 80) }),
      ...(a.file && { file: a.file }),
      ownTools: !!a.ownTools,
      added: this.state.bots.some((b) => b.origin?.provider === a.provider && b.origin.agent === a.name),
      ...(a.instructions.length > INSTRUCTIONS_MAX && { problem: "Its instructions are longer than 30,000 characters." }),
    }));
  }
  /** Where a bot made from an agent came from. The bot is a copy: later changes to the agent don't reach it. */
  origin(agent) {
    return { provider: agent.provider, agent: agent.agent, ...(agent.file && { file: agent.file }) };
  }
  /** Makes a bot of each chosen agent, in the order given. Agents that are bots already are skipped. */
  async importAgents(keys, person = "owner") {
    if (!Array.isArray(keys) || !keys.length || keys.length > 100 || keys.some((k) => typeof k !== "string"))
      throw new Error("Choose at least one agent.");
    const offered = await this.importable();
    const chosen = [...new Set(keys)].map((key) => {
      const agent = offered.find((a) => a.key === key);
      if (!agent) throw new Error("One of those agents is no longer available. Check the list and try again.");
      if (agent.problem) throw new Error(agent.name + " can't be added. " + agent.problem);
      return agent;
    });
    // Every bot is made before any is added, so a problem with one agent adds none.
    const made = [];
    for (const agent of chosen) {
      if (agent.added) continue;
      const id = randomUUID();
      const bot = {
        id,
        name: textField(agent.name, 48, "name"),
        role: textField(agent.role, 90, "role"),
        instructions: instructionsField(agent.instructions),
        face: "idle",
        ...(agent.summary && { summary: summaryField(agent.summary) }),
        ...(agent.model && { model: agent.model }),
        look: nextLook(id, [...this.state.bots, ...made].map((b) => b.look)),
        origin: this.origin(agent),
        ...(person !== "owner" && { createdBy: person }),
      };
      made.push(bot);
    }
    this.ws.integrations.initializeBots(made);
    // The learning policy's projection is in place before the first save (desktop/learning-policy.mjs).
    for (const bot of made) this.ws.learningPolicy?.projectBot(bot);
    this.state.bots.push(...made);
    this.state.chats.push(...made.map(bot => makeMainChat(bot.id, person)));
    const ids = made.map((bot) => bot.id);
    if (ids.length) {
      this.ws.clearCatalogs();
      this.ws.save();
    }
    return ids;
  }
  /** Creates a bot from the Create a bot form. `data.agent` names the existing agent the form started from. */
  async create(data, person = "owner") {
    if (data?.agent == null) return this.ws.addBot(data, person);
    const agent = (await this.importable()).find((a) => a.key === data.agent);
    if (!agent) throw new Error("That agent is no longer available. Choose it again.");
    const id = this.ws.addBot(data, person);
    const bot = this.ws.bot(id);
    bot.origin = this.origin(agent);
    if (agent.model) bot.model = agent.model;
    this.ws.save();
    return id;
  }
  setBotFlags(id, patch) {
    const bot = this.ws.bot(id);
    const next = {};
    for (const [key, value] of Object.entries(patch ?? {})) {
      // teamwork: false keeps a bot out of bot-to-bot help (desktop/teamwork.mjs).
      if (key === "pinned" || key === "hidden" || key === "teamwork") {
        if (typeof value !== "boolean") throw new Error("Invalid bot flag");
        next[key] = value;
      } else if (key === "sectionId") {
        if (value !== null) this.section(value);
        next.sectionId = value;
      } else throw new Error("Unknown bot flag");
    }
    if (next.hidden && this.state.bots[0] === bot) throw new Error("The primary bot can't be hidden.");
    Object.assign(bot, next);
    this.ws.save();
  }
  makePrimary(id) {
    const bot = this.ws.bot(id);
    this.state.bots.splice(this.state.bots.indexOf(bot), 1);
    this.state.bots.unshift(bot);
    bot.hidden = false;
    this.ws.save();
  }
  reorderBots(ids) {
    const bots = this.state.bots;
    if (!Array.isArray(ids) || ids.length !== bots.length || new Set(ids).size !== ids.length)
      throw new Error("List every bot once to reorder.");
    this.state.bots = ids.map((id) => this.ws.bot(id));
    if (this.state.bots[0]) this.state.bots[0].hidden = false;
    this.ws.save();
  }
  duplicateBot(id, person = "owner") {
    const source = this.ws.bot(id);
    const copy = structuredClone(source);
    Object.assign(copy, {
      id: randomUUID(),
      name: (source.name + " copy").slice(0, 48),
      pinned: false,
      hidden: false,
    });
    // A copy belongs to whoever copied it: the mark of who made the first one is not carried over.
    delete copy.createdBy;
    if (person !== "owner") copy.createdBy = person;
    // The copy gets its own copy of the source's marketplace skills.
    const from = source.catalogSkills?.length ? this.ws.integrations.botCatalogDirectory(source) : null;
    if (!from || !existsSync(from)) delete copy.catalogSkills;
    // What a bot learned on its own stays with it: a copy starts without its learned skills and their settings.
    delete copy.learnedSkills;
    delete copy.learning;
    const copyId = this.ws.installBot(copy, this.ws.bundleForBot(source, person), this.state.bots.indexOf(source) + 1);
    if (copy.catalogSkills) cpSync(from, this.ws.integrations.botCatalogDirectory(copy), { recursive: true, filter: (path) => !lstatSync(path).isSymbolicLink() });
    this.ws.copyBotToolPolicies?.(source.id, copyId);
    return copyId;
  }
  async deleteBot(id) {
    const bot = this.ws.bot(id);
    if (this.state.bots.length === 1) throw new Error("Keep at least one bot.");
    const led = this.ws.channelWork?.leads(id);
    if (led) throw new Error(bot.name + " leads the channel “" + led + "”. Choose a new Lead there first.");
    // Topic channels can carry on with one agent. Other groups need two.
    const groups = this.state.chats.filter((c) => isGroup(c) && c.botIds.includes(id));
    const chats = this.botChats(id).filter((c) => !isGroup(c));
    this.assertIdle([...chats, ...groups], "bot");
    this.ws.plugins.forgetBot(id);
    const ended = groups.filter((g) => g.botIds.length - 1 < groupMinimum(g));
    chats.push(...ended);
    const memberSessions = [];
    const def = this.ws.providers.default.id;
    for (const group of groups) {
      if (ended.includes(group)) continue;
      if (group.members?.[id]) memberSessions.push(...holderSessions(group.members[id], memberSessionId(group, id), def));
      group.botIds = group.botIds.filter((b) => b !== id);
      delete group.members?.[id];
      if (group.botId === id) group.botId = group.botIds[0];
    }
    // Sessions this bot kept as a helping teammate in other bots' chats (desktop/teamwork.mjs).
    for (const chat of this.state.chats.flatMap(conversations)) {
      if (!chat.helpers?.[id]) continue;
      if (!chats.includes(chat)) memberSessions.push(...holderSessions(chat.helpers[id], helperSessionId(chat, id), def));
      delete chat.helpers[id];
    }
    const chatIds = new Set(chats.map((c) => c.id));
    // The views of MCP Apps in those chats are kept by their turns: removed before the turns are (desktop/mcp-apps.mjs).
    this.ws.mcpApps?.removeChats([...chatIds]);
    this.ws.inbox?.removeChats([...chatIds]);
    this.ws.panels?.widgets?.removeChats(chatIds);
    this.ws.deleteBotToolPolicies?.(id);
    this.state.bots = this.state.bots.filter((b) => b !== bot);
    forgetBotSwitches(this.state, id);
    this.state.chats = this.state.chats.filter((c) => !chatIds.has(c.id));
    this.state.runs = this.state.runs.filter((r) => !chatIds.has(r.chatId));
    for (const panel of this.state.panels) {
      if (panel.botId !== id) continue;
      this.ws.frames?.removeOwner("panel:" + panel.id);
      // The space lost a panel: its count goes up, so whoever shows it (a link's copy too) reads it again.
      this.ws.spaces?.touch(panel.spaceId);
    }
    for (const chatId of chatIds) this.ws.frames?.removeOwner("chat:" + chatId);
    this.state.panels = this.state.panels.filter((p) => p.botId !== id);
    this.ws.board?.removeBot(id);
    this.ws.apps?.removeChats([...chatIds]);
    this.ws.tasks?.removeBot(id);
    this.ws.teamwork?.forgetScoped({ botId: id });
    this.ws.memory?.remove(id);
    this.ws.hillClimber?.removeBot(id);
    this.ws.voiceContext?.removeBot(id);
    this.ws.upkeep?.removeBot(id);
    if (bot.learnedSkills) rmSync(this.ws.integrations.learnedSkillDirectory(bot), { recursive: true, force: true });
    // What its sessions began with (its memory among it) goes with it (desktop/session-prompts.mjs).
    this.ws.sessionPrompts?.forget((record) => record.botId === id || chatIds.has(record.chatId));
    // The bot's Proactive agent goes with it (desktop/proactive.mjs).
    this.ws.proactive?.sync();
    this.state.bots[0].hidden = false;
    this.ws.clearCatalogs();
    this.ws.save();
    this.ws.inbox?.recheckAccess();
    if (bot.bundle?.skills) this.ws.integrations.removeBotSkills(bot);
    if (bot.catalogSkills) this.ws.integrations.removeBotCatalogSkills(bot);
    await this.deleteSessions(chats, memberSessions);
  }
  addSection(name) {
    const section = { id: randomUUID(), name: textField(name, 40, "section name") };
    this.state.sections.push(section);
    this.ws.save();
    return section.id;
  }
  renameSection(id, name) {
    this.section(id).name = textField(name, 40, "section name");
    this.ws.save();
  }
  /** Puts the sections in the order of `ids`. Sections it doesn't name keep their order after the named ones. */
  orderSections(ids) {
    if (!Array.isArray(ids)) throw new Error("Give the section ids in their new order.");
    const named = [...new Set(ids)].map((id) => this.section(id));
    this.state.sections = [...named, ...this.state.sections.filter((section) => !named.includes(section))];
    this.ws.save();
  }
  deleteSection(id) {
    this.section(id);
    this.state.sections = this.state.sections.filter((s) => s.id !== id);
    for (const bot of this.state.bots) if (bot.sectionId === id) bot.sectionId = null;
    this.ws.save();
  }
  setChatFlags(id, patch) {
    const chat = this.ws.chat(id);
    const next = {};
    for (const [key, value] of Object.entries(patch ?? {})) {
      // How far the person has seen the chat's updates ("chat-updates-v1"): a time, which only moves forward.
      if (key === "updatesSeenAt") {
        if (!Number.isFinite(value) || value < 0) throw new Error("Invalid chat flag");
        next[key] = Math.max(value, chat.updatesSeenAt ?? 0);
        continue;
      }
      if (!["pinned", "archived", "unread"].includes(key)) throw new Error("Unknown chat flag");
      if (typeof value !== "boolean") throw new Error("Invalid chat flag");
      next[key] = value;
    }
    // Archiving a Main chat retires it: it stays as an ordinary chat, and the next visit to the bot makes a new Main chat.
    if (chat.main && next.archived) {
      this.assertIdle([chat], "chat");
      retireMainChat(chat);
    }
    if (isQuietRoutineChat(chat) && next.unread) next.unread = false;
    Object.assign(chat, next);
    if (next.unread === false) delete chat.unreadFor;
    this.ws.save();
    if (next.archived === false) this.ws.inbox?.recover();
  }
  markChatsRead(ids) {
    if (!Array.isArray(ids)) throw new Error("Expected a list of chat ids");
    const unique = new Set();
    for (const id of ids) {
      if (typeof id !== "string" || !id || id.length > 200 || id.includes("\0")) throw new Error("Invalid chat id");
      unique.add(id);
    }
    if (!unique.size) return;
    const byId = new Map(this.state.chats.map((chat) => [chat.id, chat]));
    let changed = false;
    for (const id of unique) {
      const chat = byId.get(id);
      if (chat && chat.unread) {
        chat.unread = false;
        delete chat.unreadFor;
        changed = true;
      }
    }
    if (changed) this.ws.save();
  }
  /** A title the person gave. It stays: auto-summarize no longer renames the chat (desktop/summaries.mjs). */
  renameChat(id, title) {
    const chat = this.ws.chat(id);
    if (chat.main) throw new Error("Main chat keeps its name.");
    if (chat.topicChannel) throw new Error("Use Edit channel to change this channel's name.");
    Object.assign(chat, { title: textField(title, 120, "chat title"), titleSet: true });
    this.ws.save();
  }
  async deleteChat(id) {
    const chat = this.ws.chat(id);
    // Deleting a Main chat is allowed: the next visit to the bot makes a new one (workspace.mainChat).
    this.assertIdle([chat], "chat");
    // Not while a job's setup, bring-in or removal is under way (desktop/jobs.mjs).
    if (chat.job) this.ws.jobs?.idle(chat);
    this.ws.inbox?.removeChats([id]);
    this.ws.panels?.widgets?.removeChats(new Set([id]));
    for (const item of chat.childWork ?? []) this.ws.childWork.stop(chat.id, item.id);
    this.state.chats = this.state.chats.filter((c) => c !== chat);
    if (chat.topicChannel) this.ws.channelWork?.forgetChat(chat.id);
    // A job's worktree goes with it; its branch stays (desktop/jobs.mjs).
    this.ws.jobs?.forget(chat);
    // A question left waiting in the chat goes with it.
    this.ws.interactions.cancel(id, { detached: true });
    this.ws.clearCompaction?.(id, { notify: false });
    this.ws.mcpApps?.removeChats([id]);
    this.state.runs = this.state.runs.filter((r) => r.chatId !== id);
    for (const panel of this.state.panels) if (panel.refreshChatId === id) delete panel.refreshChatId;
    this.ws.catalogs.delete(id);
    this.ws.frames?.removeOwner("chat:" + id);
    this.ws.apps?.removeChats([id]);
    // What the chat's sessions began with goes with it (desktop/session-prompts.mjs).
    this.ws.sessionPrompts?.forget((record) => record.chatId === id);
    this.ws.save();
    await this.deleteSessions([chat]);
  }
  /** Removes the provider session history behind deleted chats. Missing sessions are fine. */
  async deleteSessions(chats, extra = []) {
    for (const chat of chats) removeChatPlans(this.ws, chat);
    // A group chat has one session per member (desktop/groups.mjs); any chat may hold teammates' sessions.
    const def = this.ws.providers.default.id;
    const sessions = chats.flatMap(conversations).flatMap((c) => [
      ...(isGroup(c)
        ? Object.entries(c.members ?? {}).flatMap(([botId, m]) => holderSessions(m, memberSessionId(c, botId), def))
        : holderSessions(c, c.sessionId ?? c.id, def)),
      ...Object.entries(c.helpers ?? {}).flatMap(([botId, h]) => holderSessions(h, helperSessionId(c, botId), def)),
    ]);
    sessions.push(...extra.map((item) => (Array.isArray(item) ? item : [item, undefined])));
    if (!sessions.length) return;
    const results = await Promise.allSettled(sessions.map(([id, provider]) => this.ws.providers.get(provider).deleteSession(id)));
    const failed = results.find((r) => r.status === "rejected" && !/not found/i.test(String(r.reason?.message)));
    if (failed) console.error("Session cleanup:", failed.reason?.message);
  }
}
