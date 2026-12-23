// Chats: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// A call is `"<area>.<verb>"([...args], context)`. `handlers` are the app's own calls.
//
// What the Chats page of the window does to a chat, and the sections of that page. A chat is named by
// its id, or by its title: exactly, or by the start of it when only one chat starts so. Talking in a
// chat is `chat.*` (desktop/terminal/control.mjs); the calls here keep the chat, they do not talk.
//
// The sections are a person's own way to group chats. The phone link keeps them (desktop/link/chat-sections.mjs),
// and the app's calls for them are `link.chats.*` (desktop/chat-sections-ipc.mjs). They are read from the
// window's snapshot, which holds the list and the section of each chat.
import { randomUUID } from "node:crypto";
import { ControlError } from "./socket.mjs";
import { isRoutineChat } from "../link/routine-chat.mjs";
import { supportsGoal } from "../chat-goals.mjs";
import { isSilentMessage } from "../link/silent-reply.mjs";
import { withoutProactiveAlerts } from "../link/team.mjs";
import { toolKind } from "../tool-kind.mjs";
import { exportChatFor } from "../chat-transcripts.mjs";
import { parseScopedId, rescopeResult, scopeId } from "../unified-hosts.mjs";
import { isRemoteChatWorking, remoteChatCount } from "./control-remote.mjs";

const MODES = ["default", "plan", "yolo"];
const FLAGS = ["pinned", "archived", "unread"];
const SECTIONS = "link.chats.";

const text = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ControlError("Give " + what + ".", "BAD_ARGUMENT");
  return value.trim();
};
/** A short form of a title for a sentence that says which chats match. */
const brief = (value) => JSON.stringify(String(value ?? "").slice(0, 50));
/** One of a list by its id, or by its name exactly, or by the start of its name when only one has it. */
function pick(list, ref, { what, see, name = (entry) => entry.name }) {
  const wanted = text(ref, 300, "a " + what + "'s name or id");
  const byId = list.find((entry) => entry.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const named = (entry) => String(name(entry) ?? "").toLowerCase();
  const exact = list.filter((entry) => named(entry) === lower);
  const found = exact.length ? exact : list.filter((entry) => named(entry).startsWith(lower));
  if (found.length > 1) throw new ControlError("More than one " + what + " matches " + brief(wanted) + ": " + found.slice(0, 5).map((entry) => brief(name(entry)) + " (" + entry.id + ")").join(", ") + (found.length > 5 ? " and " + (found.length - 5) + " more" : "") + ". Use its id" + (see ? " (see `" + see + "`)" : "") + ".", "AMBIGUOUS");
  if (!found.length) throw new ControlError("There is no " + what + " called " + brief(wanted) + "." + (see ? " See `" + see + "`." : ""), "NOT_FOUND");
  return found[0];
}

/**
 * @param workspace  The app's workspace.
 * @param handlers   `runtime.handlers`.
 * @param bot        (ref) → a bot, by id or by a name only one bot has (desktop/terminal/control.mjs).
 * @param remote     Remote host view helper (desktop/terminal/control-remote.mjs).
 */
export function chatsApi({ workspace, handlers, bot, remote, sentFrom }) {
  const reactionSession = randomUUID();
  let reactionSequence = 0;
  const state = () => workspace.state;
  const isUnified = () => remote?.isUnified?.() === true;
  const focusedHost = () => remote?.focusedHost?.() ?? null;
  const localHostName = () => remote?.localHostName?.() ?? "This computer";
  const remoteEntries = () => remote?.remoteEntries?.() ?? [];
  const callRemote = (hostId, method, args) => remote.remote().callHost(hostId, method, args);

  const chat = (ref) => {
    const wanted = typeof ref === "string" ? ref.trim() : "";
    // A chat that is only a scratch space (a temporary chat) is found by its id and not by its title.
    const byId = state().chats.find((entry) => entry.id === wanted);
    return byId ?? pick(state().chats.filter((entry) => !entry.temporary), ref, { what: "chat", see: "botkins chats list", name: (entry) => entry.title });
  };
  const lookup = (ref) => pick(state().projects ?? [], ref, { what: "project" });
  /** A worker by its id, or the start of it when only one id starts so (`botkins workers list` shows them). */
  const worker = (ref) => {
    const wanted = typeof ref === "string" ? ref.trim() : "";
    const list = workspace.snapshot().childWork ?? [];
    const found = list.filter((child) => child.id === wanted);
    const matches = found.length ? found : wanted ? list.filter((child) => child.id.startsWith(wanted)) : [];
    if (matches.length === 1) return matches[0];
    throw new ControlError(matches.length ? "More than one worker starts with " + JSON.stringify(wanted) + ". Give more of its id." : "No subagent or teammate worker has that id. `botkins workers list` shows them.", "NOT_FOUND");
  };
  /** The project and the mode that a `chats.project` call asks for, checked: `{ project, mode }`. */
  const aimOf = (found, options) => {
    if (found.topicChannel) throw new ControlError("A topic channel can't move into a project.", "BAD_ARGUMENT");
    const { project: to, none, mode } = options && typeof options === "object" && !Array.isArray(options) ? options : {};
    if (to === undefined && none !== true && mode === undefined && options?.folder === undefined) throw new ControlError("Give a project, none, or a mode.", "BAD_ARGUMENT");
    if (to !== undefined && none === true) throw new ControlError("Give a project, or none, not both.", "BAD_ARGUMENT");
    if (mode !== undefined && !MODES.includes(mode)) throw new ControlError("A mode is one of " + MODES.join(", ") + ".", "BAD_ARGUMENT");
    const project = none === true ? null : to === undefined ? (state().projects ?? []).find((entry) => entry.id === found.projectId) ?? null : lookup(to);
    return { project, mode: mode ?? (project && project.id !== found.projectId ? project.mode : found.mode) ?? "default" };
  };
  /** The owner's sections, `{ list: [{ id, name }], of: { chatId: sectionId } }`, or null when the phone link keeps none (it is still opening, or too old). */
  const held = () => {
    let snapshot;
    try {
      snapshot = handlers.snapshot();
    } catch {
      return null;
    }
    if (!Array.isArray(snapshot?.chatSections)) return null;
    return { list: snapshot.chatSections, of: Object.fromEntries((snapshot.chats ?? []).filter((entry) => entry.sectionId).map((entry) => [entry.id, entry.sectionId])) };
  };
  const sections = () => {
    const found = held();
    if (!found) throw new ControlError("The sections are kept by the phone link, and it is not ready on this computer yet (it is still opening, or it is too old). Try again in a moment.", "UNSUPPORTED");
    return found;
  };
  const section = (ref) => pick(sections().list, ref, { what: "section", see: "botkins chats sections" });
  /** The newest turn of a chat whose message the chat still holds (runs are kept newest first). */
  const latestTurn = (found) => state().runs.find((entry) => entry.chatId === found.id && found.messages.some((message) => message.role === "user" && message.runId === entry.id));
  const latestRemoteTurn = (snapshot, entry, host, scoped) => {
    const run = (snapshot.runs ?? []).find((item) => item?.chatId === entry.id && (!entry.main || item.forkId === entry.activeFork));
    if (!run) return null;
    return {
      id: scoped ? scopeId(host.id, run.id) : run.id,
      status: run.status ?? null,
      ...(run.time && { time: new Date(run.time).toISOString() }),
    };
  };
  const queued = (id) => workspace.snapshot().queued?.[id] ?? [];
  /** A local chat as the command line shows it. `of` is the owner's sections, when the call has them. */
  const view = (entry, of, { hostMeta = false } = {}) => {
    const members = Array.isArray(entry.botIds) && (entry.topicChannel || entry.botIds.length >= 2) ? entry.botIds : null;
    const botOf = (id) => state().bots.find((candidate) => candidate.id === id)?.name ?? null;
    const sectionId = of?.of?.[entry.id] ?? null;
    return {
      id: entry.id,
      title: entry.title,
      ...(entry.main && { main: true, activeFork: entry.activeFork, forks: entry.forks }),
      botId: entry.botId,
      bot: botOf(entry.botId),
      ...(members && { group: true, bots: members.map(botOf) }),
      ...(entry.topicChannel && { topicChannel: entry.topicChannel }),
      messages: entry.messages.length,
      working: workspace.active.has(entry.id),
      pinned: entry.pinned === true,
      archived: entry.archived === true,
      unread: entry.unread === true,
      projectId: entry.projectId ?? null,
      ...(entry.projectId && { folder: workspace.projects.folderFor(entry) }),
      project: (state().projects ?? []).find((candidate) => candidate.id === entry.projectId)?.name ?? null,
      mode: entry.mode ?? "default",
      ...(of && { sectionId, section: of.list.find((candidate) => candidate.id === sectionId)?.name ?? null }),
      time: entry.time ? new Date(entry.time).toISOString() : null,
      ...(hostMeta && { hostId: "local", hostName: localHostName() }),
    };
  };
  /** A remote chat as the command line shows it (in unified mode with scoped ids, or in focused mode with raw ids). */
  const remoteView = (entry, host, snapshot, scoped) => {
    const members = Array.isArray(entry.botIds) && (entry.topicChannel || entry.botIds.length >= 2) ? entry.botIds : null;
    const idOf = (raw) => (scoped ? scopeId(host.id, raw) : raw);
    const botOf = (id) => (snapshot.bots ?? []).find((candidate) => candidate.id === id)?.name ?? null;
    const remoteSections = Array.isArray(snapshot.chatSections) ? snapshot.chatSections : null;
    const sectionId = entry.sectionId ?? null;
    return {
      id: idOf(entry.id),
      title: entry.title,
      ...(entry.main && { main: true, activeFork: entry.activeFork, forks: entry.forks }),
      botId: idOf(entry.botId),
      bot: botOf(entry.botId),
      ...(members && { group: true, bots: members.map(botOf) }),
      ...(entry.topicChannel && { topicChannel: entry.topicChannel }),
      messages: remoteChatCount(entry),
      working: isRemoteChatWorking(snapshot, entry.id),
      pinned: entry.pinned === true,
      archived: entry.archived === true,
      unread: entry.unread === true,
      projectId: entry.projectId ? idOf(entry.projectId) : null,
      ...(entry.projectId && entry.folder && { folder: entry.folder }),
      project: (snapshot.projects ?? []).find((candidate) => candidate.id === entry.projectId)?.name ?? null,
      mode: entry.mode ?? "default",
      ...(remoteSections && {
        sectionId: sectionId ? idOf(sectionId) : null,
        section: remoteSections.find((candidate) => candidate.id === sectionId)?.name ?? null,
      }),
      time: entry.time ? new Date(entry.time).toISOString() : null,
      hostId: host.id,
      hostName: host.name,
    };
  };

  /**
   * Resolves a chat reference across local, unified remote, or focused remote hosts.
   * Returns `{ kind: "local", chat }` or `{ kind: "remote", host, snapshot, chat, rawId, id, scoped }`.
   */
  const resolveChat = async (ref, signal) => {
    const wanted = typeof ref === "string" ? ref.trim() : "";
    const parsed = parseScopedId(wanted);
    // This computer's own chat by its exact id stays local while focused (a local routine's own chat).
    if (focusedHost() && !parsed) {
      const localById = state().chats.find((entry) => entry.id === wanted);
      if (localById) return { kind: "local", chat: localById };
    }
    if (focusedHost()) {
      if (parsed && parsed.hostId !== focusedHost().id) remote.refuseInactiveScopedId(wanted, "chat");
      const { host, snapshot } = await remote.ensureFocusedReady(signal);
      const lookupRef = parsed ? parsed.rawId : ref;
      const lookupWanted = typeof lookupRef === "string" ? lookupRef.trim() : "";
      const list = snapshot.chats ?? [];
      const byId = list.find((entry) => entry.id === lookupWanted);
      const found = byId ?? pick(list.filter((entry) => !entry.temporary), lookupRef, { what: "chat", see: "botkins chats list", name: (entry) => entry.title });
      return { kind: "remote", host, snapshot, chat: found, rawId: found.id, id: found.id, scoped: false };
    }
    if (isUnified()) {
      if (parsed) {
        const entry = remote.hostEntryFor(parsed.hostId);
        if (!entry) {
          const known = remote.remote()?.list().find((h) => h.id === parsed.hostId);
          if (known && known.included === false) {
            throw new ControlError(known.name + " is excluded from unified view. Include it with `botkins hosts include " + JSON.stringify(known.name) + " on`.", "UNAVAILABLE");
          }
          throw new ControlError("There is no chat called " + brief(wanted) + ". See `botkins chats list`.", "NOT_FOUND");
        }
        remote.assertHostReachable(entry.host);
        const found = (entry.snapshot.chats ?? []).find((item) => item.id === parsed.rawId);
        if (!found) throw new ControlError("There is no chat called " + brief(wanted) + ". See `botkins chats list`.", "NOT_FOUND");
        return { kind: "remote", host: entry.host, snapshot: entry.snapshot, chat: found, rawId: found.id, id: scopeId(entry.host.id, found.id), scoped: true };
      }
      const localById = state().chats.find((entry) => entry.id === wanted);
      if (localById) return { kind: "local", chat: localById };
      const candidates = [
        ...state().chats
          .filter((entry) => !entry.temporary)
          .map((entry) => ({ id: entry.id, title: entry.title, _target: { kind: "local", chat: entry } })),
        ...remoteEntries().flatMap(({ host, snapshot }) =>
          (snapshot.chats ?? [])
            .filter((entry) => !entry.temporary)
            .map((entry) => ({
              id: scopeId(host.id, entry.id),
              title: entry.title,
              _target: { kind: "remote", host, snapshot, chat: entry, rawId: entry.id, id: scopeId(host.id, entry.id), scoped: true },
            })),
        ),
      ];
      const chosen = pick(candidates, ref, { what: "chat", see: "botkins chats list", name: (entry) => entry.title });
      return chosen._target;
    }
    remote?.refuseInactiveScopedId?.(ref, "chat");
    return { kind: "local", chat: chat(ref) };
  };

  const goalView = (resolved) => {
    const { host, chat } = resolved;
    if (host ? host.member : !workspace.inChat(chat.id, "owner")) throw new ControlError("Only the owner can manage goals in their own chats.", "FORBIDDEN");
    if (host && !host.capabilities?.includes("chat-goal-v1")) throw new ControlError("Update " + host.name + " to do this from here.", "UNSUPPORTED");
    const goal = chat.chatGoal;
    return {
      id: resolved.id ?? chat.id, title: chat.title, hostId: host?.id ?? "local",
      canGoal: host ? chat.canGoal === true : workspace.goalsAvailable() && supportsGoal(chat),
      chatGoal: goal ? { id: goal.id, revision: goal.revision, title: goal.title, description: goal.description, links: goal.links, status: goal.status, reason: goal.reason } : null,
    };
  };

  /** Re-reads a remote chat's view after a mutation (or overlays known changes when sync has not pushed yet). */
  const refreshRemoteView = (resolved, patch = {}) => {
    const latest = remote.hostEntryFor(resolved.host.id);
    const snap = latest?.snapshot ?? resolved.snapshot;
    const found = (snap.chats ?? []).find((item) => item.id === resolved.rawId) ?? resolved.chat;
    return remoteView({ ...found, ...patch }, latest?.host ?? resolved.host, snap, resolved.scoped);
  };

  const refuseRemoteOnly = (what, hostName) => {
    throw new ControlError(what + " on " + hostName + " isn't supported from this terminal yet.", "UNSUPPORTED");
  };

  const refuseFocused = (what) => {
    const focused = focusedHost();
    if (focused) refuseRemoteOnly(what, focused.name);
  };

  const channelBots = (refs) => {
    if (!Array.isArray(refs) || !refs.length || refs.length > 6) throw new ControlError("Name 1 to 6 bots, Lead first.", "BAD_ARGUMENT");
    if (refs.some((ref) => parseScopedId(String(ref ?? "").trim()))) refuseRemoteOnly("Choosing channel bots", "another computer");
    return refs.map((ref) => bot(ref).id);
  };

  /** A waiting message of a chat, by its id or by its place in the line (1 is the first). */
  const waitingIn = (list, chatId, ref) => {
    const wanted = String(ref ?? "").trim();
    const item = list.find((entry) => entry.id === wanted) ?? (/^[1-9]\d{0,2}$/.test(wanted) ? list[Number(wanted) - 1] : undefined);
    if (!item) throw new ControlError("This chat has no waiting message " + brief(wanted) + ". See `botkins chats queue " + chatId + "`.", "NOT_FOUND");
    return item;
  };
  const waiting = (found, ref) => waitingIn(queued(found.id), found.id, ref);

  return {
    // ── The chats ──
    /** Every chat that is not a scratch space, newest first, with its sections. `{ bot }` keeps one bot's chats. */
    "chats.list": async ([options = {}] = [], { signal } = {}) => {
      if (focusedHost()) {
        const { host, snapshot } = await remote.ensureFocusedReady(signal);
        let onlyBot = null;
        if (options?.bot) {
          const parsed = parseScopedId(String(options.bot).trim());
          if (parsed && parsed.hostId !== host.id) remote.refuseInactiveScopedId(options.bot, "bot");
          const found = remote.findRemoteBot(options.bot, [{ host, snapshot }]);
          if (!found) throw new ControlError("There is no bot called " + options.bot + ". See `botkins bots list`.", "NOT_FOUND");
          onlyBot = found.bot.id;
        }
        return (snapshot.chats ?? [])
          .filter((entry) => !entry.temporary && (!onlyBot || entry.botId === onlyBot || entry.botIds?.includes(onlyBot)))
          .map((entry) => remoteView(entry, host, snapshot, false))
          .sort((a, b) => Date.parse(b.time || 0) - Date.parse(a.time || 0));
      }
      if (!isUnified()) {
        if (options?.bot) remote?.refuseInactiveScopedId?.(options.bot, "bot");
        const only = options?.bot ? bot(options.bot).id : null;
        const of = held();
        return state().chats.filter((entry) => !entry.temporary && (!only || entry.botId === only || entry.botIds?.includes(only))).map((entry) => view(entry, of));
      }
      let onlyLocal = null;
      let onlyRemote = null;
      if (options?.bot) {
        const parsed = parseScopedId(String(options.bot).trim());
        if (parsed) {
          const found = remote.findRemoteBot(options.bot);
          if (!found) throw new ControlError("There is no bot called " + options.bot + ". See `botkins bots list`.", "NOT_FOUND");
          onlyRemote = { hostId: found.host.id, botId: found.bot.id };
        } else {
          try {
            onlyLocal = bot(options.bot).id;
          } catch (error) {
            if (error?.code !== "NOT_FOUND") throw error;
            const found = remote.findRemoteBot(options.bot);
            if (!found) throw error;
            onlyRemote = { hostId: found.host.id, botId: found.bot.id };
          }
        }
      }
      const of = held();
      const rows = onlyRemote
        ? []
        : state().chats
            .filter((entry) => !entry.temporary && (!onlyLocal || entry.botId === onlyLocal || entry.botIds?.includes(onlyLocal)))
            .map((entry) => view(entry, of, { hostMeta: true }));
      if (!onlyLocal) {
        for (const { host, snapshot } of remoteEntries()) {
          if (onlyRemote && onlyRemote.hostId !== host.id) continue;
          for (const entry of snapshot.chats ?? []) {
            if (entry.temporary) continue;
            if (onlyRemote && entry.botId !== onlyRemote.botId && !entry.botIds?.includes(onlyRemote.botId)) continue;
            rows.push(remoteView(entry, host, snapshot, true));
          }
        }
      }
      return rows.sort((a, b) => Date.parse(b.time || 0) - Date.parse(a.time || 0));
    },
    /** Messages of every chat that hold the words, best first (desktop/session-search.mjs), as the owner sees them. */
    "chats.search": ([query, options = {}] = []) => {
      refuseFocused("Searching chat messages");
      const o = options && typeof options === "object" && !Array.isArray(options) ? options : {};
      if (o.chat && parseScopedId(String(o.chat).trim())) refuseRemoteOnly("Searching chat messages", "another computer");
      if (o.bot && parseScopedId(String(o.bot).trim())) refuseRemoteOnly("Searching chat messages", "another computer");
      try {
        return workspace.sessionSearch.search(text(query, 500, "some words to search for"), {
          ...(o.bot && { bot: bot(o.bot) }),
          ...(o.chat && { chatId: chat(o.chat).id }),
          ...(Number.isInteger(o.limit) && { limit: o.limit }),
          ...(o.since && { since: o.since }),
          ...(o.before && { before: o.before }),
          ...(o.role && { role: o.role }),
        });
      } catch (error) {
        if (error instanceof ControlError) throw error;
        throw new ControlError(error.message, "BAD_ARGUMENT");
      }
    },
    /** One chat, with the turn that `chats.retry` would send again. */
    "chats.get": async ([ref], { signal } = {}) => {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const latest = latestRemoteTurn(resolved.snapshot, resolved.chat, resolved.host, resolved.scoped);
        return { ...remoteView(resolved.chat, resolved.host, resolved.snapshot, resolved.scoped), ...(latest && { latestTurn: latest }) };
      }
      const found = resolved.chat;
      const latest = latestTurn(found);
      return { ...view(found, held(), { hostMeta: isUnified() }), ...(latest && { latestTurn: { id: latest.id, status: latest.status ?? null, ...(latest.time && { time: new Date(latest.time).toISOString() }) } }) };
    },
    /**
     * A chat's latest messages, oldest first: { chatId, title, working, count, messages: [{ index, role, text, time, tools? }] }. `options`:
     * { last?: 1 to 100 (10), role?: "user" | "assistant" }. What a routine's script reads to see whether the person answered.
     */
    async "chats.messages"([ref, options = {}], { signal } = {}) {
      const last = Math.max(1, Math.min(100, Math.floor(Number(options?.last)) || 10));
      const role = options?.role;
      if (role !== undefined && role !== "user" && role !== "assistant") throw new ControlError("A role is user or assistant.", "BAD_ARGUMENT");
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const { count, messages } = await remote.fetchRemoteMessages(resolved.host.id, resolved.rawId, { last, role });
        return {
          chatId: resolved.id,
          hostId: resolved.host.id,
          hostName: resolved.host.name,
          title: resolved.chat.title,
          working: isRemoteChatWorking(resolved.snapshot, resolved.rawId),
          count,
          messages,
        };
      }
      const found = resolved.chat;
      const shown = workspace.inChat(found.id, "owner") ? found : withoutProactiveAlerts(found);
      const runById = new Map((state().runs ?? []).filter((run) => run?.chatId === found.id).map((run) => [run.id, run]));
      const toolsOf = (runId) => {
        if (!runId) return [];
        const run = runById.get(runId);
        if (!run) return [];
        const seen = new Set();
        const names = [];
        for (const step of run.steps ?? []) {
          const name = String(step?.name ?? "").trim();
          if (!name || toolKind(name) === null || seen.has(name)) continue;
          seen.add(name);
          names.push(name);
        }
        if (!names.length && Array.isArray(run.usedTools)) {
          for (const raw of run.usedTools) {
            const name = String(raw ?? "").trim();
            if (!name || toolKind(name) === null || seen.has(name)) continue;
            seen.add(name);
            names.push(name);
          }
        }
        return names;
      };
      const messages = shown.messages
        .map((message, index) => {
          const tools = message.role === "assistant" ? toolsOf(message.runId) : [];
          return {
            index,
            role: message.role,
            text: message.text ?? "",
            ...(message.time && { time: new Date(message.time).toISOString() }),
            ...(tools.length && { tools }),
            // Botkins Router ("model-router-v1"): how the reply was made.
            ...(message.router && { router: message.router }),
            ...(message.from && { from: message.from }),
            ...(message.author && { author: message.author }),
            interim: message.interim,
          };
        })
        .filter((message) => !message.interim && !isSilentMessage(message) && (message.role === "user" || message.role === "assistant") && (!role || message.role === role))
        .slice(-last)
        .map(({ interim, ...message }) => message);
      return { chatId: found.id, title: found.title, working: workspace.active.has(found.id), count: found.messages.length, messages };
    },
    async "chats.goalLook"([ref], { signal } = {}) {
      return goalView(await resolveChat(ref, signal));
    },
    async "chats.goal"([id, hostId, change, mark], { signal } = {}) {
      const resolved = await resolveChat(id, signal);
      if (sentFrom()) throw new ControlError("An agent identity cannot change a chat goal.", "FORBIDDEN");
      const current = goalView(resolved);
      const goal = current.chatGoal;
      if (id !== current.id || hostId !== current.hostId || change?.expected !== goal?.revision || (goal && !goal.revision))
        throw new ControlError("The chat or goal changed. Check it and try again.", "STALE");
      if (!current.canGoal) throw new ControlError("This chat doesn't support goals.", "UNSUPPORTED");
      const action = change?.action;
      if (!["start", "edit", "pause", "resume", "stop"].includes(action)) throw new ControlError("Choose start, edit, pause, resume or stop.", "BAD_ARGUMENT");
      if (action === "start" && goal && goal.status !== "complete") throw new ControlError("This chat already has a goal. Edit or stop it first.", "BAD_ARGUMENT");
      if (action !== "start" && !goal) throw new ControlError("This chat has no goal.", "BAD_ARGUMENT");
      if (action === "stop" && mark?.agreed !== true) throw new ControlError("Stopping a chat goal needs a yes.", "NEEDS_YES");
      const request = { action, ...(goal && { expected: goal.revision }) };
      if (action === "start" || action === "edit") {
        const { title, description, links } = change;
        if (typeof title !== "string" || !title.trim() || typeof description !== "string" || !Array.isArray(links) || links.some(link => typeof link !== "string"))
          throw new ControlError("Give a goal title, description and list of links.", "BAD_ARGUMENT");
        for (const link of links) {
          const url = URL.canParse(link) && new URL(link);
          if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
            throw new ControlError("Use an HTTP or HTTPS link without credentials.", "BAD_ARGUMENT");
        }
        Object.assign(request, { title: title.trim(), description: description.trim(), links });
      }
      if (resolved.kind === "remote") await callRemote(hostId, "changeChatGoal", [resolved.rawId, request]);
      else await handlers.changeChatGoal(id, request);
      return { id, hostId, action, accepted: true };
    },
    async "chats.rename"([ref, title], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.chat.topicChannel) throw new ControlError("Change the channel title with `botkins chats channel edit <chat> --title <text>`.", "BAD_ARGUMENT");
      const clean = text(title, 120, "the chat a title (up to 120 characters)");
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "renameChat", [resolved.rawId, clean]);
        return refreshRemoteView(resolved, { title: clean });
      }
      await handlers.renameChat(resolved.chat.id, clean);
      return view(chat(resolved.chat.id));
    },
    async "chats.regenerateTitle"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.chat.topicChannel) throw new ControlError("Change the channel title with `botkins chats channel edit <chat> --title <text>`.", "BAD_ARGUMENT");
      if (resolved.kind === "remote") {
        const title = await callRemote(resolved.host.id, "regenerateChatTitle", [resolved.rawId]);
        return refreshRemoteView(resolved, typeof title === "string" && title ? { title } : {});
      }
      await handlers.regenerateChatTitle(resolved.chat.id);
      return view(chat(resolved.chat.id));
    },
    /**
     * A chat's transcript ("chat-export-v1"): `{ name, format, text, transcript }`. `options`: { format?: "md" | "txt" | "csv",
     * fork?: a Main chat's fork by id or name, includeTools?: boolean, timeZone?: an IANA name }. The command line is the owner.
     */
    async "chats.export"([ref, options = {}], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        try {
          const file = await callRemote(resolved.host.id, "exportChatText", [resolved.rawId, options]);
          const format = options?.format ?? "md";
          const botName = (resolved.snapshot.bots ?? []).find((b) => b.id === resolved.chat.botId)?.name ?? "";
          const transcript = {
            id: resolved.id,
            title: resolved.chat.title,
            bot: botName,
            hostId: resolved.host.id,
            hostName: resolved.host.name,
            count: remoteChatCount(resolved.chat),
            format,
            text: file.text,
          };
          return { name: file.name, format, text: file.text, transcript };
        } catch (error) {
          if (error instanceof ControlError) throw error;
          const message = String(error?.message ?? error);
          const unavailable = /not connected|can't be reached|offline|no longer knows|doesn't support/i.test(message);
          throw new ControlError(message, unavailable ? "UNAVAILABLE" : "BAD_ARGUMENT");
        }
      }
      try {
        const file = exportChatFor(workspace, resolved.chat.id, options, "owner");
        return { name: file.name, format: file.format, text: file.text, transcript: file.transcript };
      } catch (error) {
        throw new ControlError(error.message, "BAD_ARGUMENT");
      }
    },
    /** Removes the chat with its messages and its runs. It cannot be undone, and a chat that works is refused. */
    async "chats.delete"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "deleteChat", [resolved.rawId]);
        return { removed: resolved.id, id: resolved.id, title: resolved.chat.title };
      }
      await handlers.deleteChat(resolved.chat.id);
      return { removed: resolved.chat.id, id: resolved.chat.id, title: resolved.chat.title };
    },
    async "chats.react"([ref, index, emoji], { signal } = {}) {
      const writeId = `${reactionSession}:${++reactionSequence}`;
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        let messageTime = null;
        const loaded = resolved.chat.loaded;
        const loadedMessages = Array.isArray(resolved.chat.messages) ? resolved.chat.messages : [];
        if (loaded && Number.isInteger(index) && index >= loaded.from && index < loaded.from + loadedMessages.length) {
          messageTime = loadedMessages[index - loaded.from]?.time ?? null;
        } else if (Number.isInteger(index) && index >= 0) {
          const page = await callRemote(resolved.host.id, "link.messages", [resolved.rawId, index + 1, 1]);
          if (page && page.from === index && Array.isArray(page.messages) && page.messages.length > 0) {
            messageTime = page.messages[0]?.time ?? null;
          }
        }
        await callRemote(resolved.host.id, "reactToMessage", [resolved.rawId, index, messageTime, emoji, writeId]);
        return { id: resolved.id, index, emoji };
      }
      await handlers.reactToMessage(resolved.chat.id, index, resolved.chat.messages[index]?.time ?? null, emoji, writeId);
      return { id: resolved.chat.id, index, emoji };
    },
    async "chats.card"([ref, target, action], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const rawRes = await callRemote(resolved.host.id, "chat.cardAction", [resolved.rawId, target, action]);
        const res = resolved.scoped ? rescopeResult("chat.cardAction", resolved.host.id, rawRes) : rawRes;
        return { id: resolved.id, ...res };
      }
      const res = await handlers["chat.cardAction"](resolved.chat.id, target, action);
      return { id: resolved.chat.id, ...res };
    },
    /** A new chat of the same bot with the conversation up to a message (`at`: its place in the chat, 0 is the first; the last without it). */
    async "chats.fork"([ref, at], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const total = remoteChatCount(resolved.chat);
        if (!total) throw new ControlError("This chat has no message to fork from.", "BAD_ARGUMENT");
        const index = at === undefined || at === null ? total - 1 : at;
        if (!Number.isInteger(index) || index < 0 || index >= total) throw new ControlError("Choose a message from 0 to " + (total - 1) + ".", "BAD_ARGUMENT");
        const rawNewId = await callRemote(resolved.host.id, "forkChat", [resolved.rawId, index]);
        const newId = resolved.scoped ? scopeId(resolved.host.id, rawNewId) : rawNewId;
        const latest = remote.hostEntryFor(resolved.host.id);
        const snap = latest?.snapshot ?? resolved.snapshot;
        const created = (snap.chats ?? []).find((item) => item.id === rawNewId);
        return {
          ...(created ? remoteView(created, latest?.host ?? resolved.host, snap, resolved.scoped) : { id: newId, title: resolved.chat.title, botId: resolved.scoped ? scopeId(resolved.host.id, resolved.chat.botId) : resolved.chat.botId, hostId: resolved.host.id, hostName: resolved.host.name }),
          from: resolved.id,
          at: index,
        };
      }
      const found = resolved.chat;
      if (!found.messages.length) throw new ControlError("This chat has no message to fork from.", "BAD_ARGUMENT");
      const index = at === undefined || at === null ? found.messages.length - 1 : at;
      if (!Number.isInteger(index) || index < 0 || index >= found.messages.length) throw new ControlError("Choose a message from 0 to " + (found.messages.length - 1) + ".", "BAD_ARGUMENT");
      const id = await handlers.forkChat(found.id, index);
      return { ...view(chat(id)), from: found.id, at: index };
    },
    /** Starts a turn of the chat's model that summarizes the conversation (the runtime's own /compact). It answers when the turn has started. */
    async "chats.reset"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "changeMainFork", [resolved.rawId, "reset"]);
        return refreshRemoteView(resolved);
      }
      await handlers.changeMainFork(resolved.chat.id, "reset");
      return view(resolved.chat);
    },
    async "chats.switchFork"([ref, fork], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "changeMainFork", [resolved.rawId, "switch", fork]);
        return refreshRemoteView(resolved);
      }
      await handlers.changeMainFork(resolved.chat.id, "switch", fork);
      return view(resolved.chat);
    },
    async "chats.compact"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "compact", [resolved.rawId]);
        return { ...refreshRemoteView(resolved), started: true };
      }
      handlers.compact(resolved.chat.id);
      return { ...view(resolved.chat), started: true };
    },
    /** `patch` holds the flags to set: pinned, archived, unread, each true or false. */
    async "chats.flags"([ref, patch], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length) throw new ControlError("Give a flag to set: " + FLAGS.join(", ") + ".", "BAD_ARGUMENT");
      for (const [key, value] of Object.entries(patch)) if (!FLAGS.includes(key) || typeof value !== "boolean") throw new ControlError("A chat's flags are " + FLAGS.join(", ") + ", each true or false.", "BAD_ARGUMENT");
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "setChatFlags", [resolved.rawId, patch]);
        return refreshRemoteView(resolved, patch);
      }
      await handlers.setChatFlags(resolved.chat.id, patch);
      return view(chat(resolved.chat.id));
    },
    /** Marks one or more chats as read in one save: explicit chat refs, `--bot`, or `--all`. */
    async "chats.read"([refs, options = {}], { signal } = {}) {
      const list = Array.isArray(refs) ? refs : [];
      const { bot: botRef, all } = options && typeof options === "object" && !Array.isArray(options) ? options : {};
      const modes = Number(list.length > 0) + Number(botRef !== undefined) + Number(all === true);
      if (modes !== 1) throw new ControlError("Give one or more chats, --bot <bot>, or --all.", "BAD_ARGUMENT");
      if (list.length) {
        const localIds = [];
        const byHost = new Map();
        const outIds = [];
        for (const ref of list) {
          const resolved = await resolveChat(ref, signal);
          if (resolved.kind === "remote") {
            const set = byHost.get(resolved.host.id) ?? new Set();
            set.add(resolved.rawId);
            byHost.set(resolved.host.id, set);
            outIds.push(resolved.id);
          } else {
            localIds.push(resolved.chat.id);
            outIds.push(resolved.chat.id);
          }
        }
        const uniqueLocal = [...new Set(localIds)];
        if (uniqueLocal.length) await handlers.markChatsRead(uniqueLocal);
        for (const [hostId, rawIds] of byHost) await callRemote(hostId, "markChatsRead", [[...rawIds]]);
        const ids = [...new Set(outIds)];
        return { ids, count: ids.length };
      }
      if (focusedHost()) {
        const { host, snapshot } = await remote.ensureFocusedReady(signal);
        let onlyBot = null;
        if (botRef !== undefined) {
          const parsed = parseScopedId(String(botRef).trim());
          if (parsed && parsed.hostId !== host.id) remote.refuseInactiveScopedId(botRef, "bot");
          const found = remote.findRemoteBot(botRef, [{ host, snapshot }]);
          if (!found) throw new ControlError("There is no bot called " + botRef + ". See `botkins bots list`.", "NOT_FOUND");
          onlyBot = found.bot.id;
        }
        const ids = (snapshot.chats ?? [])
          .filter((entry) => !entry.archived && !entry.panelId && !isRoutineChat(entry) && entry.unread && (!onlyBot || entry.botId === onlyBot))
          .map((entry) => entry.id);
        if (ids.length) await callRemote(host.id, "markChatsRead", [ids]);
        return { ids, count: ids.length };
      }
      let ids;
      if (botRef !== undefined) {
        if (isUnified()) {
          const parsed = parseScopedId(String(botRef).trim());
          const markRemoteBot = async (found) => {
            const entry = remote.hostEntryFor(found.host.id);
            const rawIds = (entry?.snapshot.chats ?? [])
              .filter((item) => !item.archived && !item.panelId && !isRoutineChat(item) && item.unread && item.botId === found.bot.id)
              .map((item) => item.id);
            if (rawIds.length) await callRemote(found.host.id, "markChatsRead", [rawIds]);
            const scopedIds = rawIds.map((raw) => scopeId(found.host.id, raw));
            return { ids: scopedIds, count: scopedIds.length };
          };
          if (parsed) {
            const found = remote.findRemoteBot(botRef);
            if (!found) throw new ControlError("There is no bot called " + botRef + ". See `botkins bots list`.", "NOT_FOUND");
            return markRemoteBot(found);
          }
          try {
            const who = bot(botRef);
            ids = state().chats.filter((entry) => !entry.archived && !entry.panelId && !isRoutineChat(entry) && entry.unread && entry.botId === who.id).map((entry) => entry.id);
          } catch (error) {
            if (error?.code !== "NOT_FOUND") throw error;
            const found = remote.findRemoteBot(botRef);
            if (!found) throw error;
            return markRemoteBot(found);
          }
        } else {
          remote?.refuseInactiveScopedId?.(botRef, "bot");
          const who = bot(botRef);
          ids = state().chats.filter((entry) => !entry.archived && !entry.panelId && !isRoutineChat(entry) && entry.unread && entry.botId === who.id).map((entry) => entry.id);
        }
      } else {
        ids = state().chats.filter((entry) => !entry.archived && !isRoutineChat(entry) && entry.unread).map((entry) => entry.id);
        if (isUnified()) {
          if (ids.length) await handlers.markChatsRead(ids);
          const allIds = [...ids];
          for (const { host, snapshot } of remoteEntries()) {
            const rawIds = (snapshot.chats ?? [])
              .filter((entry) => !entry.archived && !isRoutineChat(entry) && entry.unread)
              .map((entry) => entry.id);
            if (rawIds.length) {
              await callRemote(host.id, "markChatsRead", [rawIds]);
              allIds.push(...rawIds.map((raw) => scopeId(host.id, raw)));
            }
          }
          return { ids: allIds, count: allIds.length };
        }
      }
      if (ids.length) await handlers.markChatsRead(ids);
      return { ids, count: ids.length };
    },
    /**
     * What `chats.project` would do, and nothing of it done: the chat, the project it would be in (with its folder) and the mode
     * that is asked for. The command shows this before it asks for the yes that yolo needs.
     */
    async "chats.projectLook"([ref, options], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") refuseRemoteOnly("Changing a chat's project", resolved.host.name);
      const found = resolved.chat;
      const aim = aimOf(found, options);
      const project = aim.project;
      return { id: found.id, title: found.title, projectId: project?.id ?? null, project: project?.name ?? null, folder: options.folder ?? (found.projectId === project?.id && found.folder || project?.folder) ?? null, mode: aim.mode };
    },
    /**
     * The project of a chat and the way it works there. `options` holds `project` (a project's name or id) or
     * `none: true`, and `mode` (default, plan or yolo). What it leaves out stays as it is.
     * Yolo gives each request of the bot in the chat a yes with no question (but for one that leaves the sandbox), so it
     * needs `agreed: true`: the mark of a caller that showed this to the person, or that is the person (`--yes` of the command).
     */
    async "chats.project"([ref, options], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") refuseRemoteOnly("Changing a chat's project", resolved.host.name);
      const found = resolved.chat;
      const aim = aimOf(found, options);
      if (aim.mode === "yolo" && options.agreed !== true) throw new ControlError("Yolo mode gives each request of the bot in this chat a yes with no question, but for one that leaves the sandbox. Give agreed: true. `botkins chats project <chat> --mode yolo --yes` does so after it shows what the mode gives.", "BAD_ARGUMENT");
      await handlers.setChatProject(found.id, aim.project?.id ?? null, aim.mode, options.folder);
      return view(chat(found.id));
    },
    async "chats.channel.create"([bots, title, purpose = ""]) {
      refuseFocused("Starting a channel");
      const id = await handlers.createTopicChannel(channelBots(bots), title, purpose);
      return view(chat(id));
    },
    async "chats.channel.edit"([ref, edits = {}], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") refuseRemoteOnly("Changing a channel", resolved.host.name);
      const found = resolved.chat;
      if (!found.topicChannel) throw new ControlError("Choose a topic channel.", "BAD_ARGUMENT");
      if (edits.bots !== undefined && edits.agreed !== true) throw new ControlError("Confirm replacing the channel team first.", "BAD_ARGUMENT");
      const id = await handlers.updateTopicChannel(
        found.id,
        edits.bots === undefined ? found.botIds ?? [found.botId] : channelBots(edits.bots),
        edits.title ?? found.title,
        edits.purpose ?? found.topicChannel.purpose,
      );
      return view(chat(id));
    },
    /**
     * A channel's shared work ("channel-work-v1"). `ref` is a topic channel or a project, by name or id. `action`: goals, goal,
     * goal-remove, lead, brief, history, restore, repo, repo-attach, repo-detach, repo-sync or repo-resolve.
     */
    async "chats.channel.work"([ref, action, input = {}]) {
      const wanted = String(ref ?? "").trim();
      const projects = workspace.projects.all;
      const found = projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
      const id = found?.id ?? chat(wanted).id;
      const work = workspace.channelWork;
      const { project } = work.find(id);
      const goalId = () => {
        const goal = project?.goals?.find((g) => g.id === input.goal || g.text.toLowerCase() === String(input.goal ?? "").toLowerCase());
        if (!goal) throw new ControlError("There is no goal like that in this channel.", "NOT_FOUND");
        return goal.id;
      };
      switch (action) {
        case "goals": return project?.goals ?? [];
        case "goal": return handlers["channelWork.saveGoal"](id, { ...(input.goal !== undefined && { id: goalId() }), text: input.text, done: input.done });
        case "goal-remove": return handlers["channelWork.removeGoal"](id, goalId());
        case "lead": return handlers["channelWork.update"](id, { leadId: bot(input.bot).id });
        case "brief": return handlers["channelWork.saveBrief"](id, input.text);
        case "history": return handlers["channelWork.history"](id);
        case "restore": return handlers["channelWork.restore"](id, input.version);
        case "repo": return project ? workspace.channelRepos.view(project) : null;
        case "repositories": return handlers["channelWork.repositories"](id);
        case "repo-attach": return handlers["channelWork.attachRepo"](id, { repository: input.repository, ...(input.base !== undefined && { base: input.base }) });
        case "repo-detach": return handlers["channelWork.detachRepo"](id);
        case "repo-sync": return handlers["channelWork.syncRepo"](id, input.accept === true);
        case "repo-resolve": return { chat: await handlers["channelWork.resolveConflict"](id, input.thread) };
        default: throw new ControlError("Choose goals, goal, goal-remove, lead, brief, history, restore, repo, repo-attach, repo-detach, repo-sync, repo-resolve or repositories.", "BAD_ARGUMENT");
      }
    },
    /** A group chat of 2 to 6 bots, each named once. */
    async "chats.group"([bots, title]) {
      refuseFocused("Starting a group chat");
      if (!Array.isArray(bots) || !bots.length) throw new ControlError("Give the bots of the group chat.", "BAD_ARGUMENT");
      if (bots.some((ref) => parseScopedId(String(ref ?? "").trim()))) refuseRemoteOnly("Starting a group chat", "another computer");
      const id = await handlers.createGroupChat(bots.map((ref) => bot(ref).id), title === undefined || title === null ? undefined : text(title, 120, "the chat a title (up to 120 characters)"));
      return view(chat(id));
    },
    /** Sends the message of a stopped or failed turn again, which starts a turn of the model. `ref` is the turn's id (`runs.list`), or a chat, for its latest turn. */
    async "chats.retry"([ref], { signal } = {}) {
      const wanted = typeof ref === "string" ? ref.trim() : "";
      const parsed = parseScopedId(wanted);
      if (focusedHost()) {
        const { host, snapshot } = await remote.ensureFocusedReady(signal);
        const lookupId = parsed && parsed.hostId === host.id ? parsed.rawId : wanted;
        const runById = (snapshot.runs ?? []).find((entry) => entry.id === lookupId);
        if (runById) {
          const chatEntry = (snapshot.chats ?? []).find((c) => c.id === runById.chatId);
          if (!chatEntry) throw new ControlError("This chat is no longer available.", "NOT_FOUND");
          if (isRemoteChatWorking(snapshot, chatEntry.id)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
          await callRemote(host.id, "retry", [runById.id]);
          return { ...remoteView(chatEntry, host, snapshot, false), runId: runById.id, started: true };
        }
        const resolved = await resolveChat(ref, signal);
        const own = (resolved.snapshot.runs ?? []).find((entry) => entry.chatId === resolved.rawId && (!resolved.chat.main || entry.forkId === resolved.chat.activeFork));
        if (!own) throw new ControlError("This chat has no turn to send again.", "NOT_FOUND");
        if (isRemoteChatWorking(resolved.snapshot, resolved.rawId)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
        await callRemote(resolved.host.id, "retry", [own.id]);
        return { ...remoteView(resolved.chat, resolved.host, resolved.snapshot, false), runId: own.id, started: true };
      }
      if (isUnified() && parsed) {
        const entry = remote.hostEntryFor(parsed.hostId);
        if (entry) {
          const runById = (entry.snapshot.runs ?? []).find((item) => item.id === parsed.rawId);
          if (runById) {
            const chatEntry = (entry.snapshot.chats ?? []).find((c) => c.id === runById.chatId);
            if (!chatEntry) throw new ControlError("This chat is no longer available.", "NOT_FOUND");
            if (isRemoteChatWorking(entry.snapshot, chatEntry.id)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
            await callRemote(entry.host.id, "retry", [runById.id]);
            return { ...remoteView(chatEntry, entry.host, entry.snapshot, true), runId: scopeId(entry.host.id, runById.id), started: true };
          }
        }
      }
      const localRun = state().runs.find((entry) => entry.id === wanted);
      if (localRun) {
        const found = chat(localRun.chatId);
        if (workspace.active.has(found.id)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
        handlers.retry(localRun.id);
        return { ...view(found), runId: localRun.id, started: true };
      }
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const own = (resolved.snapshot.runs ?? []).find((entry) => entry.chatId === resolved.rawId && (!resolved.chat.main || entry.forkId === resolved.chat.activeFork));
        if (!own) throw new ControlError("This chat has no turn to send again.", "NOT_FOUND");
        if (isRemoteChatWorking(resolved.snapshot, resolved.rawId)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
        await callRemote(resolved.host.id, "retry", [own.id]);
        return { ...remoteView(resolved.chat, resolved.host, resolved.snapshot, resolved.scoped), runId: resolved.scoped ? scopeId(resolved.host.id, own.id) : own.id, started: true };
      }
      const own = latestTurn(resolved.chat);
      if (!own) throw new ControlError("This chat has no turn to send again.", "NOT_FOUND");
      if (workspace.active.has(resolved.chat.id)) throw new ControlError("This chat is working. Wait for it to finish, or stop it, before you send a turn again.", "BAD_ARGUMENT");
      handlers.retry(own.id);
      return { ...view(resolved.chat), runId: own.id, started: true };
    },
    /** The messages that wait for the chat to be free, in order: { position, id, text }. */
    "chats.queue": async ([ref], { signal } = {}) => {
      const resolved = await resolveChat(ref, signal);
      const list = resolved.kind === "remote" ? (resolved.snapshot.queued?.[resolved.rawId] ?? []) : queued(resolved.chat.id);
      return list.map((entry, index) => ({ position: index + 1, id: entry.id, text: String(entry.text ?? "").slice(0, 500), attachments: entry.attachments?.length ?? 0 }));
    },
    /** Takes a waiting message out of the line. `item` is its id or its position. */
    async "chats.unqueue"([ref, item], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const list = resolved.snapshot.queued?.[resolved.rawId] ?? [];
        const message = waitingIn(list, resolved.id, item);
        await callRemote(resolved.host.id, "unqueue", [resolved.rawId, message.id]);
        return { id: resolved.id, title: resolved.chat.title, item: message.id, removed: true };
      }
      const found = resolved.chat;
      const message = waiting(found, item);
      await handlers.unqueue(found.id, message.id);
      return { id: found.id, title: found.title, item: message.id, removed: true };
    },
    /** The helpers and background commands of the chat's turn that work now: { id, kind, name, stoppable }. Empty when the chat is not working. */
    async "chats.helpers"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      const briefLabel = (value) => String(value ?? "").replace(/\s+/g, " ").slice(0, 120);
      if (resolved.kind === "remote") {
        const run = (resolved.snapshot.runs ?? []).find((entry) => entry.chatId === resolved.rawId && entry.status === "Working");
        return [
          ...(run?.agents ?? []).filter((agent) => agent.status === "Running").map((agent) => ({ id: agent.id, kind: "helper", name: briefLabel(agent.name), stoppable: agent.stoppable === true })),
          ...(run?.steps ?? []).filter((step) => step.background && step.status === "Running").map((step) => ({ id: step.id, kind: "command", name: briefLabel(step.label), stoppable: step.stoppable === true })),
        ];
      }
      const found = resolved.chat;
      const run = workspace.active.get(found.id)?.run;
      return [
        ...(run?.agents ?? []).filter((agent) => agent.status === "Running").map((agent) => ({ id: agent.id, kind: "helper", name: briefLabel(agent.name), stoppable: agent.stoppable === true })),
        ...(run?.steps ?? []).filter((step) => step.background && step.status === "Running").map((step) => ({ id: step.id, kind: "command", name: briefLabel(step.label), stoppable: step.stoppable === true })),
      ];
    },
    /** Stops a chat's active turn (if any), leaving the service and other chats running. */
    async "chats.stop"([ref], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const request = resolved.chat.externalTaskRequestId;
        const working = isRemoteChatWorking(resolved.snapshot, resolved.rawId);
        if (working || request) await callRemote(resolved.host.id, "stop", working ? [resolved.rawId] : [resolved.rawId, request]);
        return { id: resolved.id, title: resolved.chat.title, stopped: working || !!request };
      }
      const found = resolved.chat;
      const working = workspace.active.has(found.id) || workspace.tasks.activeExternalTasks().has(found.id);
      if (working) await handlers.stop(found.id);
      return { id: found.id, title: found.title, stopped: working };
    },
    /** Stops one helper or background command of the chat's turn (`chats.helpers` names them) and leaves the turn working. */
    async "chats.stopHelper"([ref, id], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      const chatId = resolved.kind === "remote" ? resolved.id : resolved.chat.id;
      const item = text(id, 1024, "the id of a helper or command (`botkins chats stop-helper " + chatId + "` lists them)");
      if (resolved.kind === "remote") {
        await callRemote(resolved.host.id, "stopHelper", [resolved.rawId, item]);
        return { id: resolved.id, title: resolved.chat.title, item, stopped: true };
      }
      await handlers.stopHelper(resolved.chat.id, item);
      return { id: resolved.chat.id, title: resolved.chat.title, item, stopped: true };
    },
    /** Every subagent and teammate worker that runs now or ended lately ("child-work-v1"), newest first. `chat` keeps one chat's. */
    async "workers.list"([ref] = [], { signal } = {}) {
      refuseFocused("Listing workers");
      if (ref !== undefined && ref !== null) {
        const resolved = await resolveChat(ref, signal);
        if (resolved.kind === "remote") refuseRemoteOnly("Listing workers", resolved.host.name);
        const list = workspace.snapshot().childWork ?? [];
        return list.filter((child) => child.chatId === resolved.chat.id);
      }
      return workspace.snapshot().childWork ?? [];
    },
    /** One worker in full: its task, its steps and its result. */
    "workers.show"([id]) {
      refuseFocused("Inspecting workers");
      const found = worker(id);
      return handlers.childWorkDetail(found.chatId, found.id);
    },
    /** Stops one worker that runs. The chat it came from goes on. */
    async "workers.stop"([id]) {
      refuseFocused("Stopping workers");
      const found = worker(id);
      if (found.status !== "running" && found.status !== "waiting") throw new ControlError("That worker has already ended.", "BAD_ARGUMENT");
      await handlers.stopHelper(found.chatId, found.id);
      if (found.kind === 'mcp') return { id: found.id, label: found.label, chatId: found.chatId, stopRequested: true };
      return { id: found.id, label: found.label, chatId: found.chatId, stopped: true };
    },
    /** Writes to a subagent ("worker-message-v1"): it steers one that works and continues one that finished. */
    async "workers.message"([id, text]) {
      refuseFocused("Writing to workers");
      const found = worker(id);
      if (!found.messageable) throw new ControlError("That worker can't take messages.", "BAD_ARGUMENT");
      const sent = await handlers.messageWorker(found.chatId, found.id, String(text ?? ""));
      return { id: found.id, label: found.label, chatId: found.chatId, delivery: sent.delivery };
    },
    /** Moves a waiting message to the front and sends it now: into the turn that works, when the model takes it, or as the next turn. */
    async "chats.sendNow"([ref, item], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") {
        const list = resolved.snapshot.queued?.[resolved.rawId] ?? [];
        const message = waitingIn(list, resolved.id, item);
        await callRemote(resolved.host.id, "sendNow", [resolved.rawId, message.id]);
        return { id: resolved.id, title: resolved.chat.title, item: message.id, sent: true };
      }
      const found = resolved.chat;
      const message = waiting(found, item);
      await handlers.sendNow(found.id, message.id);
      return { id: found.id, title: found.title, item: message.id, sent: true };
    },
    /** What "@" and "#" offer in a chat's message box: its projects, wiki pages, files and bots. For a chat not yet made, give a bot instead. */
    async "chats.mentions"([ref, botRef], { signal } = {}) {
      refuseFocused("Listing chat mentions");
      if ((ref === undefined || ref === null) === (botRef === undefined || botRef === null)) throw new ControlError("Give a chat, or a bot, not both.", "BAD_ARGUMENT");
      if (ref === undefined || ref === null) {
        if (parseScopedId(String(botRef).trim())) refuseRemoteOnly("Listing chat mentions", "another computer");
        return handlers.mentionables(null, bot(botRef).id);
      }
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") refuseRemoteOnly("Listing chat mentions", resolved.host.name);
      return handlers.mentionables(resolved.chat.id, undefined);
    },
    /** A side question: the chat's model answers it from the conversation, and the answer is not added to the chat. It starts a turn of the model. */
    async "chats.aside"([ref, question], { signal } = {}) {
      const resolved = await resolveChat(ref, signal);
      const q = text(question, 32000, "a question");
      if (resolved.kind === "remote") {
        const answer = await callRemote(resolved.host.id, "sideQuestion", [resolved.rawId, q]);
        return { id: resolved.id, title: resolved.chat.title, answer };
      }
      const answer = await handlers.sideQuestion(resolved.chat.id, q);
      return { id: resolved.chat.id, title: resolved.chat.title, answer };
    },

    // ── The sections of the Chats page ──
    /** The owner's sections in their order, each with how many chats are in it. */
    "chats.sections": () => {
      refuseFocused("Managing chat sections");
      const { list, of } = sections();
      const inside = new Set(state().chats.filter((entry) => !entry.temporary).map((entry) => entry.id));
      const chats = Object.entries(of).filter(([id]) => inside.has(id));
      return { sections: list.map((entry) => ({ id: entry.id, name: entry.name, chats: chats.filter(([, sectionId]) => sectionId === entry.id).length })), without: inside.size - chats.length };
    },
    async "chats.sections.add"([name]) {
      refuseFocused("Managing chat sections");
      const given = text(name, 200, "the section a name");
      const id = await handlers[SECTIONS + "addSection"](given);
      return { id, name: sections().list.find((entry) => entry.id === id)?.name ?? given };
    },
    async "chats.sections.rename"([ref, name]) {
      refuseFocused("Managing chat sections");
      const found = section(ref);
      await handlers[SECTIONS + "renameSection"](found.id, text(name, 200, "the section a name"));
      return { id: found.id, name: sections().list.find((entry) => entry.id === found.id)?.name };
    },
    /** The section goes. Its chats stay, in no section. */
    async "chats.sections.delete"([ref]) {
      refuseFocused("Managing chat sections");
      const found = section(ref);
      await handlers[SECTIONS + "deleteSection"](found.id);
      return { removed: found.id, id: found.id, name: found.name };
    },
    /** The order of the sections, by name or id. Sections not named keep their place after the named ones. */
    async "chats.sections.order"([refs]) {
      refuseFocused("Managing chat sections");
      if (!Array.isArray(refs) || !refs.length) throw new ControlError("Give the sections in the order you want.", "BAD_ARGUMENT");
      const ids = refs.map((ref) => section(ref).id);
      await handlers[SECTIONS + "orderSections"](ids);
      return sections().list.map((entry) => ({ id: entry.id, name: entry.name }));
    },
    /** Puts a chat in a section, or in none (`null`). */
    async "chats.sections.set"([ref, to], { signal } = {}) {
      refuseFocused("Managing chat sections");
      const resolved = await resolveChat(ref, signal);
      if (resolved.kind === "remote") refuseRemoteOnly("Setting a chat section", resolved.host.name);
      const found = resolved.chat;
      const target = to === undefined || to === null ? null : section(to);
      await handlers[SECTIONS + "setSection"](found.id, target?.id ?? null);
      return { id: found.id, title: found.title, sectionId: target?.id ?? null, section: target?.name ?? null };
    },
  };
}
