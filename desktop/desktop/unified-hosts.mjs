// Unified multi-host view: scoped IDs, state composition across local + remote hosts,
// transparent IPC/Link call routing, and remote event diffing for notifications.
//
// Local entities keep their raw IDs (so local drafts, history, and existing single-host state stay
// unchanged). Remote entities are given reversible, URL-safe scoped IDs of the form:
//   rh~<encodedHostId>~<rawId>
// Every entity in a unified snapshot also carries `hostId` and `hostName` so every surface
// (bots, chats, approvals, notifications, tasks, routines, spaces) can show which computer owns it
// and route actions directly to that host without switching computers.

import { OWNER_CALLS, ownerRoute } from "./owner-calls.mjs";
import { CHANNEL_WORK_METHODS, PERSONALITY_METHODS, SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS } from "./link/methods.mjs";
import { isComputerUseSettingsCall } from "./link/settings-sync.mjs";

/**
 * The bots and chats in a channel's own fields ("channel-work-v1"), each id through `s`. Goals, people and guests keep
 * theirs: they are named with their channel.
 */
const channelAuthor = (author, s) => (author?.kind === "bot" && author.id ? { ...author, id: s(author.id) } : author);
export function channelBots(part, s) {
  if (!part || typeof part !== "object") return part;
  return { ...part, ...(Array.isArray(part.botIds) && { botIds: part.botIds.map(s) }), ...(part.leadId && { leadId: s(part.leadId) }) };
}
export function scopeRepo(repo, s) {
  if (!repo || typeof repo !== "object" || !Array.isArray(repo.branches)) return repo;
  return { ...repo, branches: repo.branches.map((b) => (b && typeof b === "object" ? { ...b, chatId: s(b.chatId), ...(b.botId && { botId: s(b.botId) }) } : b)) };
}
const scopeGoal = (goal, s) => ({ ...goal, author: channelAuthor(goal.author, s), ...(goal.updatedBy && { updatedBy: channelAuthor(goal.updatedBy, s) }) });
export function scopeProjectChannel(p, s) {
  return {
    ...(p.channel && { channel: { ...p.channel, ...(p.channel.chatId && { chatId: s(p.channel.chatId) }), ...(p.channel.botIds && { botIds: p.channel.botIds.map(s) }) } }),
    ...(p.goals && { goals: p.goals.map((g) => scopeGoal(g, s)) }),
    ...(p.repo && { repo: scopeRepo(p.repo, s) }),
  };
}
/** What a channel call answers, with its computer's bots and chats scoped. */
export function scopeChannelAnswer(method, result, s) {
  // The names of repositories are no ids of that computer.
  if (method === "channelWork.repositories") return result;
  if (typeof result === "string") return s(result);
  if (Array.isArray(result)) return result.map((e) => ({ ...e, author: channelAuthor(e.author, s), ...(e.what === "details" && { before: channelBots(e.before, s), after: channelBots(e.after, s) }) }));
  if (!result || typeof result !== "object") return result;
  if (result.conflict) return { conflict: { current: scopeChannelAnswer(method, result.conflict.current, s) } };
  if (method === "channelWork.update") return channelBots(result, s);
  if (method === "channelWork.saveGoal" || method === "channelWork.removeGoal") return scopeGoal(result, s);
  return scopeRepo(result, s);
}


// Private Wallet forms and shop grants follow the Settings computer only. Their values never pick a computer.
/** Host-wide learning follows Settings. A bot's own switch follows its scoped ID instead. */
export const LEARNING_POLICY_METHODS = ["learningPolicy", "setLearningPolicy"];
const SETTINGS_WALLET_CALLS = new Set([...WALLET_PROFILE_METHODS, ...SHOP_WALLET_METHODS, ...LEARNING_POLICY_METHODS]);

export const LOCAL_HOST_ID = "local";
export const SCOPED_PREFIX = "rh~";

/**
 * The computer Settings applies to in the unified view: the chosen remote while it is still in the view
 * (`remotes` are `unifiedEntries()` rows, each `{ host: { id }, snapshot }`), else this computer.
 */
export function activeSettingsHostId(chosen, remotes = []) {
  if (typeof chosen !== "string" || !chosen || chosen === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  return remotes.some((entry) => entry?.host?.id === chosen) ? chosen : LOCAL_HOST_ID;
}

// Only Settings follows the selector. The merged chat surface keeps its own local defaults.
export function settingsViewFor(chosen, remotes) {
  const entry = remotes.find(({ host }) => host.id === chosen);
  if (!entry) return undefined;
  const { settings, team, adminMode, mcpServers, plugins, skills, providers, remotePhones, macTools, proactive, hooks } = entry.snapshot;
  return { host: entry.host, settings, team, adminMode, mcpServers, plugins, skills, providers, remotePhones, macTools, ...(hooks && { hooks }),
    ...(proactive && { proactive: { enabled: proactive.enabled, chatMode: proactive.chatMode } }) };
}

// A host selection or setting may have changed while a dialog or snapshot was pending.
// A guard can veto a write, never redirect it. Only the original arguments reach the Link.
export function checkSettingsTarget(guard, host, settings, member = false) {
  if (guard.host !== host) throw new Error("The selected computer changed. Reopen this setting and try again.");
  if (!guard.area) return;
  if (member) throw new Error("You no longer have permission to undo this change.");
  const current = guard.area === "quietHours" ? settings?.notifications?.quietHours : guard.area === "general" ? settings : settings?.[guard.area];
  if (!current || !Object.hasOwn(current, guard.key) || current[guard.key] !== guard.after) {
    throw new Error("This setting changed elsewhere. Nothing was undone.");
  }
}
/**
 * Bind writes to the bot's computer or, for host-wide changes, the Settings computer.
 * Never redirect a retry after switching computers.
 */
export function checkLearningTarget(args, target, unified = false) {
  if (args.length !== 2) throw new Error("Name the computer this learning change is for.");
  const expected = args.pop();
  if (unified && args[0]?.agent) {
    if (args[0].learn !== undefined || args[0].showUpdates !== undefined) throw new Error("Change the bot's learning switch separately.");
    target = hostOfId(args[0].agent.botId);
  }
  if (expected !== target) throw new Error("The selected computer changed. Nothing was saved there.");
}
export const MERGED_BUILTIN_PREFIX = "unified~builtin~";
const MERGEABLE_BUILTINS = new Set(["today", "feed", "ideas", "goals"]);

/** Virtual space id for a merged built-in space across hosts in unified mode. */
export function mergedBuiltinSpaceId(builtin) {
  return MERGED_BUILTIN_PREFIX + builtin;
}

/** Parses `unified~builtin~<kind>` back into the builtin kind, or null. */
export function parseMergedBuiltinSpaceId(id) {
  if (typeof id !== "string" || !id.startsWith(MERGED_BUILTIN_PREFIX)) return null;
  const kind = id.slice(MERGED_BUILTIN_PREFIX.length);
  return MERGEABLE_BUILTINS.has(kind) ? kind : null;
}

export function isMergedBuiltinSpaceId(id) {
  return parseMergedBuiltinSpaceId(id) !== null;
}

/** Only built-in today/feed/ideas/goals spaces with `mine: true` merge across hosts. Never merge by name. */
export function isMergeableBuiltinSpace(space) {
  return !!space && space.mine === true && typeof space.builtin === "string" && MERGEABLE_BUILTINS.has(space.builtin);
}

/** Whether `value` is a non-empty string. */
const hasText = (value) => typeof value === "string" && value.length > 0;

/**
 * Prefixes `rawId` with `hostId` when `hostId` is a remote host.
 * Idempotent: an already-scoped ID or a local ID is returned unchanged.
 */
export function scopeId(hostId, rawId) {
  if (!hasText(rawId)) return rawId;
  if (!hasText(hostId) || hostId === LOCAL_HOST_ID) return rawId;
  if (rawId.startsWith(SCOPED_PREFIX)) return rawId;
  return SCOPED_PREFIX + encodeURIComponent(hostId).replace(/~/g, "%7E") + "~" + rawId;
}

/** Parses a scoped ID back into `{ hostId, rawId }`, or returns null for a local/unscoped ID. */
export function parseScopedId(id) {
  if (typeof id !== "string" || !id.startsWith(SCOPED_PREFIX)) return null;
  const sep = id.indexOf("~", SCOPED_PREFIX.length);
  if (sep <= SCOPED_PREFIX.length || sep >= id.length - 1) return null;
  try {
    const hostId = decodeURIComponent(id.slice(SCOPED_PREFIX.length, sep));
    const rawId = id.slice(sep + 1);
    if (!hostId || !rawId) return null;
    return { hostId, rawId };
  } catch {
    return null;
  }
}

/** Strips the host prefix if present, returning the raw entity ID on its owning host. */
export function unscopeId(id) {
  const parsed = parseScopedId(id);
  return parsed ? parsed.rawId : id;
}

/** Returns the owning host ID of an entity ID (`"local"` when unscoped). */
export function hostOfId(id) {
  return parseScopedId(id)?.hostId ?? LOCAL_HOST_ID;
}

/** Returns true when `id` belongs to a remote host in unified mode. */
export function isScopedId(id) {
  return parseScopedId(id) !== null;
}

function mapKeys(record, mapKey, mapValue) {
  if (!record || typeof record !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    out[mapKey(key)] = mapValue ? mapValue(value, key) : value;
  }
  return out;
}

// Live snapshots, older pages and queued cards all name the same computer's bots.
// An external principal's ID and a cross-device sender's own IDs are not local bot IDs.
function scopeChatMessage(msg, s) {
  if (!msg || typeof msg !== "object") return msg;
  const sender = from => ({ ...from, botId: s(from.botId), ...(hasText(from.chatId) && { chatId: s(from.chatId) }) });
  return {
    ...msg,
    ...(hasText(msg.botId) && { botId: s(msg.botId) }),
    ...(hasText(msg.runId) && { runId: s(msg.runId) }),
    ...(hasText(msg.steeredRunId) && { steeredRunId: s(msg.steeredRunId) }),
    ...(hasText(msg.agent?.botId) && { agent: { ...msg.agent, botId: s(msg.agent.botId) } }),
    ...(msg.handoffFrom?.via === "thread" && { handoffFrom: sender(msg.handoffFrom) }),
    ...(msg.from?.kind === "bot" && msg.from.via !== "remote" && !msg.from.hostId && { from: sender(msg.from) }),
    ...(msg.actionCard && { actionCard: scopeActionCard(msg.actionCard, s) }),
    ...(msg.projectCard && { projectCard: {
      ...msg.projectCard,
      ...(hasText(msg.projectCard.chatId) && { chatId: s(msg.projectCard.chatId) }),
      ...(hasText(msg.projectCard.taskId) && { taskId: s(msg.projectCard.taskId) }),
      ...(hasText(msg.projectCard.botId) && { botId: s(msg.projectCard.botId) }),
    } }),
  };
}

function scopeActionCard(card, s) {
  if (!card || typeof card !== "object") return card;
  return {
    ...card,
    ...(hasText(card.dispatchedChatId) && { dispatchedChatId: s(card.dispatchedChatId) }),
    ...(hasText(card.dispatchedBotId) && { dispatchedBotId: s(card.dispatchedBotId) }),
    ...(card.dispatch && typeof card.dispatch === "object" && {
      dispatch: {
        ...card.dispatch,
        ...(hasText(card.dispatch.botId) && { botId: s(card.dispatch.botId) }),
      },
    }),
  };
}

function scopeChannel(conn, s, meta) {
  if (!conn || typeof conn !== "object") return conn;
  return {
    ...conn,
    id: s(conn.id),
    ...(hasText(conn.botId) && !hasText(conn.botHostId) && { botId: s(conn.botId) }),
    ...(Array.isArray(conn.pendingPairings) && {
      pendingPairings: conn.pendingPairings.map((p) =>
        p && typeof p === "object"
          ? { ...p, ...(hasText(p.connectionId) && { connectionId: s(p.connectionId) }) }
          : p,
      ),
    }),
    ...(meta ?? {}),
  };
}

/** A pipeline's id on another host: a built-in pipeline ("builtin:…") is the same on every host, a workflow's is scoped. */
const scopePipelineId = (id, s) => (String(id).startsWith("builtin:") ? id : s(id));

function scopeWorkflow(wf, s, meta) {
  if (!wf || typeof wf !== "object") return wf;
  return {
    ...wf,
    id: s(wf.id),
    ...(hasText(wf.projectId) && { projectId: s(wf.projectId) }),
    ...(Array.isArray(wf.nodes) && {
      nodes: wf.nodes.map((node) => {
        if (!node || typeof node !== "object" || !node.config || typeof node.config !== "object") return node;
        const cfg = { ...node.config };
        if (hasText(cfg.botId)) cfg.botId = s(cfg.botId);
        if (hasText(cfg.chatId)) cfg.chatId = s(cfg.chatId);
        if (hasText(cfg.routineChatId)) cfg.routineChatId = s(cfg.routineChatId);
        if (hasText(cfg.taskId)) cfg.taskId = s(cfg.taskId);
        return { ...node, config: cfg };
      }),
    }),
    ...(meta ?? {}),
  };
}

function scopeWorkflowRun(run, s, meta) {
  if (!run || typeof run !== "object") return run;
  return {
    ...run,
    id: s(run.id),
    ...(hasText(run.workflowId) && { workflowId: s(run.workflowId) }),
    ...(meta ?? {}),
  };
}

/** Tags local entities with `hostId: "local"` and `hostName` without altering any IDs. */
export function tagLocalSnapshot(snap, { hostName = "This computer", hostId = LOCAL_HOST_ID } = {}) {
  if (!snap || typeof snap !== "object") return snap;
  const tag = { hostId, hostName };
  const addTag = (list) => (Array.isArray(list) ? list.map((item) => (item && typeof item === "object" ? { ...item, ...tag } : item)) : list);
  return {
    ...snap,
    bots: addTag(snap.bots ?? []),
    sections: addTag(snap.sections ?? []),
    ...(Array.isArray(snap.chatSections) && { chatSections: addTag(snap.chatSections) }),
    chats: addTag(snap.chats ?? []),
    runs: addTag(snap.runs ?? []),
    requests: addTag(snap.requests ?? []),
    ...(Array.isArray(snap.childWork) && { childWork: addTag(snap.childWork) }),
    tasks: addTag(snap.tasks ?? []),
    ...(Array.isArray(snap.workflows) && { workflows: addTag(snap.workflows) }),
    ...(Array.isArray(snap.workflowRuns) && { workflowRuns: addTag(snap.workflowRuns) }),
    ...(Array.isArray(snap.channels) && { channels: addTag(snap.channels) }),
    projects: addTag(snap.projects ?? []),
    panels: addTag(snap.panels ?? []),
    board: addTag(snap.board ?? []),
    ...(Array.isArray(snap.spaces) && { spaces: addTag(snap.spaces) }),
    ...(Array.isArray(snap.templates) && { templates: addTag(snap.templates) }),
  };
}

/**
 * Rewrites all entity IDs and cross-references in a remote host's snapshot so they can be merged
 * into a unified multi-host state without colliding with local or other remote hosts.
 */
export function scopeRemoteSnapshot(snap, { hostId, hostName, member = false, team = "" } = {}) {
  if (!snap || typeof snap !== "object" || !hasText(hostId) || hostId === LOCAL_HOST_ID) return snap;
  const s = (id) => (hasText(id) ? scopeId(hostId, id) : id);
  const meta = {
    hostId,
    hostName: hostName || "Computer",
    ...(member && { hostMember: true }),
    ...(team && { hostTeam: team }),
  };

  const bots = (Array.isArray(snap.bots) ? snap.bots : []).map((bot) => ({
    ...bot,
    id: s(bot.id),
    hostAllBots: snap.settings?.access?.allBots !== false,
    ...(bot.access?.projects?.length && { access: { ...bot.access, projects: bot.access.projects.map(s) } }),
    ...(hasText(bot.sectionId) && { sectionId: s(bot.sectionId) }),
    primary: false,
    ...meta,
  }));

  const sections = (Array.isArray(snap.sections) ? snap.sections : []).map((section) => ({
    ...section,
    id: s(section.id),
    ...meta,
  }));

  const chatSections = Array.isArray(snap.chatSections)
    ? snap.chatSections.map((section) => ({
        ...section,
        id: s(section.id),
        // A section's agent rule names that computer's bots, scoped like the bots themselves.
        ...(Array.isArray(section.filters?.botIds) && { filters: { ...section.filters, botIds: section.filters.botIds.map(s) } }),
        ...meta,
      }))
    : undefined;

  const chats = (Array.isArray(snap.chats) ? snap.chats : []).map((chat) => ({
    ...chat,
    id: s(chat.id),
    botId: s(chat.botId),
    ...(Array.isArray(chat.botIds) && { botIds: chat.botIds.map(s) }),
    ...(hasText(chat.projectId) && { projectId: s(chat.projectId) }),
    ...(hasText(chat.sectionId) && { sectionId: s(chat.sectionId) }),
    ...(Array.isArray(chat.matchedSectionIds) && { matchedSectionIds: chat.matchedSectionIds.map(s) }),
    ...(hasText(chat.forkedFrom) && { forkedFrom: s(chat.forkedFrom) }),
    ...(Array.isArray(chat.schedules) && {
      schedules: chat.schedules.map((sched) => ({
        ...sched,
        ...(sched?.deliver?.chatId && { deliver: { ...sched.deliver, chatId: s(sched.deliver.chatId) } }),
      })),
    }),
    ...(Array.isArray(chat.messages) && {
      messages: chat.messages.map(msg => scopeChatMessage(msg, s)),
    }),
    ...meta,
  }));

  const runs = (Array.isArray(snap.runs) ? snap.runs : []).map((run) => ({
    ...run,
    id: s(run.id),
    ...(hasText(run.chatId) && { chatId: s(run.chatId) }),
    ...(hasText(run.botId) && { botId: s(run.botId) }),
    ...(run.delivery?.chatId && { delivery: { ...run.delivery, chatId: s(run.delivery.chatId) } }),
    ...meta,
  }));

  const requests = (Array.isArray(snap.requests) ? snap.requests : []).map((req) => ({
    ...req,
    id: s(req.id),
    ...(hasText(req.chatId) && { chatId: s(req.chatId) }),
    ...(hasText(req.botId) && { botId: s(req.botId) }),
    ...meta,
  }));

  // A child keeps its own id: stopHelper and childWorkDetail scope it by its chat.
  const childWork = Array.isArray(snap.childWork)
    ? snap.childWork.map((child) => ({ ...child, chatId: s(child.chatId), runId: s(child.runId), ...(hasText(child.botId) && { botId: s(child.botId) }), ...(hasText(child.workerBotId) && { workerBotId: s(child.workerBotId) }), ...meta }))
    : undefined;
  const tasks = (Array.isArray(snap.tasks) ? snap.tasks : []).map((task) => ({
    ...task,
    id: s(task.id),
    ...(hasText(task.botId) && { botId: s(task.botId) }),
    ...(hasText(task.chatId) && { chatId: s(task.chatId) }),
    ...(hasText(task.orchestratorBotId) && { orchestratorBotId: s(task.orchestratorBotId) }),
    ...(hasText(task.reviewerBotId) && { reviewerBotId: s(task.reviewerBotId) }),
    ...(hasText(task.orchestrationChatId) && { orchestrationChatId: s(task.orchestrationChatId) }),
    ...(hasText(task.reviewChatId) && { reviewChatId: s(task.reviewChatId) }),
    ...(hasText(task.projectId) && { projectId: s(task.projectId) }),
    // What a task is tied to names other tasks of the same host (desktop/tasks.mjs, `links`).
    ...(hasText(task.parentId) && { parentId: s(task.parentId) }),
    ...(Array.isArray(task.dependsOn) && { dependsOn: task.dependsOn.map(s) }),
    // Its pipeline (a workflow of the same host; a built-in one is the same everywhere) and worktree thread ("task-pipelines-v1").
    ...(hasText(task.pipelineId) && { pipelineId: scopePipelineId(task.pipelineId, s) }),
    ...(hasText(task.threadChatId) && { threadChatId: s(task.threadChatId) }),
    ...meta,
  }));

  const workflows = Array.isArray(snap.workflows)
    ? snap.workflows.map((wf) => scopeWorkflow(wf, s, meta))
    : undefined;

  const workflowRuns = Array.isArray(snap.workflowRuns)
    ? snap.workflowRuns.map((run) => scopeWorkflowRun(run, s, meta))
    : undefined;

  const channels = Array.isArray(snap.channels)
    ? snap.channels.map((conn) => scopeChannel(conn, s, meta))
    : undefined;

  const projects = (Array.isArray(snap.projects) ? snap.projects : []).map((project) => ({
    ...project,
    id: s(project.id),
    ...(project.coordinator && typeof project.coordinator === "object" && hasText(project.coordinator.botId) && {
      coordinator: { ...project.coordinator, botId: s(project.coordinator.botId) },
    }),
    ...(hasText(project.defaultPipelineId) && { defaultPipelineId: scopePipelineId(project.defaultPipelineId, s) }),
    ...scopeProjectChannel(project, s),
    ...(project.brief && typeof project.brief === "object" && hasText(project.brief.updatedBy) && project.brief.updatedBy !== "person" && {
      brief: { ...project.brief, updatedBy: s(project.brief.updatedBy) },
    }),
    ...(Array.isArray(project.todos) && {
      todos: project.todos.map((todo) => ({ ...todo, ...(hasText(todo?.id) && { id: s(todo.id) }) })),
    }),
    ...meta,
  }));

  const panels = (Array.isArray(snap.panels) ? snap.panels : []).map((panel) => ({
    ...panel,
    ...(hasText(panel.id) && { id: s(panel.id) }),
    ...(hasText(panel.botId) && { botId: s(panel.botId) }),
    ...(hasText(panel.chatId) && { chatId: s(panel.chatId) }),
    ...(hasText(panel.projectId) && { projectId: s(panel.projectId) }),
    ...meta,
  }));

  const board = (Array.isArray(snap.board) ? snap.board : []).map((item) => ({
    ...item,
    id: s(item.id),
    ...(hasText(item.botId) && { botId: s(item.botId) }),
    ...(hasText(item.chatId) && { chatId: s(item.chatId) }),
    ...(hasText(item.parentGoalId) && { parentGoalId: s(item.parentGoalId) }),
    ...(Array.isArray(item.linkedRoutineIds) && { linkedRoutineIds: item.linkedRoutineIds.map((id) => s(id)) }),
    ...meta,
  }));

  const spaces = Array.isArray(snap.spaces)
    ? snap.spaces.map((space) => ({
        ...space,
        id: s(space.id),
        ...(Array.isArray(space.apps) && { apps: space.apps.map(app => ({ ...app, id: s(app.id) })) }),
        ...(hasText(space.projectId) && { projectId: s(space.projectId) }),
        ...meta,
      }))
    : undefined;

  const templates = Array.isArray(snap.templates)
    ? snap.templates.map((tpl) => ({ ...tpl, id: s(tpl.id), ...meta }))
    : undefined;

  let proactive;
  if (snap.proactive && typeof snap.proactive === "object") {
    const mappedBots = {};
    for (const [botId, entry] of Object.entries(snap.proactive.bots ?? {})) {
      mappedBots[s(botId)] = entry && typeof entry === "object" && hasText(entry.chatId)
        ? { ...entry, chatId: s(entry.chatId) }
        : entry;
    }
    proactive = { ...snap.proactive, bots: mappedBots };
  }

  return {
    ...snap,
    bots,
    sections,
    ...(chatSections && { chatSections }),
    chats,
    runs,
    requests,
    ...(childWork && { childWork }),
    streams: mapKeys(snap.streams, s),
    thinking: mapKeys(snap.thinking, s),
    intents: mapKeys(snap.intents, s),
    speakers: mapKeys(snap.speakers, s, (botId) => (hasText(botId) ? s(botId) : botId)),
    emotes: mapKeys(snap.emotes, s, (e) => (e && typeof e === "object" ? { ...e, ...(hasText(e.botId) ? { botId: s(e.botId) } : {}) } : e)),
    ...(snap.compactions && { compactions: mapKeys(snap.compactions, s) }),
    typing: mapKeys(snap.typing, s),
    queued: mapKeys(snap.queued, s, items => Array.isArray(items) ? items.map(msg => scopeChatMessage(msg, s)) : items),
    ...(snap.steerable && { steerable: mapKeys(snap.steerable, s) }),
    tasks,
    ...(workflows && { workflows }),
    ...(workflowRuns && { workflowRuns }),
    ...(channels && { channels }),
    projects,
    panels,
    board,
    ...(spaces && { spaces }),
    ...(templates && { templates }),
    ...(proactive && { proactive }),
  };
}

/**
 * Composes the local host snapshot and all included remote host snapshots into one unified State.
 * Local entities stay first for primary-bot semantics; chats and runs are merged chronologically.
 */
export function composeUnifiedDesktopState(localSnap, { localName = "This computer", remotes = [] } = {}) {
  const local = tagLocalSnapshot(localSnap, { hostId: LOCAL_HOST_ID, hostName: localName });
  const scopedRemotes = remotes.map((entry) =>
    scopeRemoteSnapshot(entry.snapshot, {
      hostId: entry.host.id,
      hostName: entry.host.name,
      member: entry.host.member === true,
      team: entry.host.team ?? "",
    }),
  );

  const bots = [...(local.bots ?? [])];
  const sections = [...(local.sections ?? [])];
  let chatSections = Array.isArray(local.chatSections) ? [...local.chatSections] : undefined;
  const chats = [...(local.chats ?? [])];
  const runs = [...(local.runs ?? [])];
  const requests = [...(local.requests ?? [])];
  let childWork = Array.isArray(local.childWork) ? [...local.childWork] : undefined;
  const streams = { ...(local.streams ?? {}) };
  const thinking = { ...(local.thinking ?? {}) };
  const intents = { ...(local.intents ?? {}) };
  const speakers = { ...(local.speakers ?? {}) };
  const emotes = { ...(local.emotes ?? {}) };
  const compactions = { ...(local.compactions ?? {}) };
  const typing = { ...(local.typing ?? {}) };
  const queued = { ...(local.queued ?? {}) };
  const steerable = local.steerable ? { ...local.steerable } : {};
  const tasks = [...(local.tasks ?? [])];
  let workflows = Array.isArray(local.workflows) ? [...local.workflows] : undefined;
  let workflowRuns = Array.isArray(local.workflowRuns) ? [...local.workflowRuns] : undefined;
  let channels = Array.isArray(local.channels) ? [...local.channels] : undefined;
  const projects = [...(local.projects ?? [])];
  const panels = [...(local.panels ?? [])];
  const board = [...(local.board ?? [])];
  const localSpaces = Array.isArray(local.spaces) ? local.spaces : null;
  const remoteSpaceEntries = remotes.map((entry, idx) => ({
    hostId: entry.host.id,
    hostName: entry.host.name,
    online: entry.host.state === "online",
    spaces: Array.isArray(scopedRemotes[idx]?.spaces) ? scopedRemotes[idx].spaces : null,
  }));
  const anySpaces = localSpaces !== null || remoteSpaceEntries.some((r) => r.spaces !== null);
  const offlineCount = remotes.filter((entry) => entry.host.state !== "online").length;
  const spaces = anySpaces
    ? mergeUnifiedDesktopSpaces(
        [
          ...(localSpaces !== null ? [{ hostId: LOCAL_HOST_ID, hostName: localName, online: true, spaces: localSpaces }] : []),
          ...remoteSpaceEntries.filter((r) => r.spaces !== null),
        ],
        { primaryHostId: LOCAL_HOST_ID, offlineCount },
      )
    : undefined;
  const templates = [...(local.templates ?? [])];
  const proactiveBots = { ...(local.proactive?.bots ?? {}) };
  let hasProactive = !!local.proactive;
  // As on the phone, a send on any included host refreshes the visible artifact paths.
  let artifactRevision = local.artifacts?.revision ?? 0;

  for (const remote of scopedRemotes) {
    if (!remote) continue;
    if (Number.isFinite(remote.artifacts?.revision)) artifactRevision += remote.artifacts.revision;
    bots.push(...(remote.bots ?? []));
    sections.push(...(remote.sections ?? []));
    if (Array.isArray(remote.chatSections)) {
      chatSections = [...(chatSections ?? []), ...remote.chatSections];
    }
    chats.push(...(remote.chats ?? []));
    runs.push(...(remote.runs ?? []));
    requests.push(...(remote.requests ?? []));
    if (Array.isArray(remote.childWork)) childWork = [...(childWork ?? []), ...remote.childWork];
    Object.assign(streams, remote.streams ?? {});
    Object.assign(thinking, remote.thinking ?? {});
    Object.assign(intents, remote.intents ?? {});
    Object.assign(speakers, remote.speakers ?? {});
    Object.assign(emotes, remote.emotes ?? {});
    Object.assign(compactions, remote.compactions ?? {});
    Object.assign(typing, remote.typing ?? {});
    Object.assign(queued, remote.queued ?? {});
    if (remote.steerable) Object.assign(steerable, remote.steerable);
    tasks.push(...(remote.tasks ?? []));
    if (Array.isArray(remote.workflows)) {
      workflows = [...(workflows ?? []), ...remote.workflows];
    }
    if (Array.isArray(remote.workflowRuns)) {
      workflowRuns = [...(workflowRuns ?? []), ...remote.workflowRuns];
    }
    if (Array.isArray(remote.channels)) {
      channels = [...(channels ?? []), ...remote.channels];
    }
    projects.push(...(remote.projects ?? []));
    panels.push(...(remote.panels ?? []));
    board.push(...(remote.board ?? []));
    templates.push(...(remote.templates ?? []));
    if (remote.proactive) {
      hasProactive = true;
      Object.assign(proactiveBots, remote.proactive.bots ?? {});
    }
  }

  // Keep newest chats & runs at the top across all hosts.
  chats.sort((a, b) => (Number(b?.updated ?? b?.created ?? 0) - Number(a?.updated ?? a?.created ?? 0)));
  runs.sort((a, b) => (Number(b?.time ?? 0) - Number(a?.time ?? 0)));
  requests.sort((a, b) => (Number(a?.time ?? 0) - Number(b?.time ?? 0)));
  if (workflowRuns) {
    workflowRuns.sort((a, b) => Number(b?.startedAt ?? b?.createdAt ?? 0) - Number(a?.startedAt ?? a?.createdAt ?? 0));
  }

  return {
    ...local,
    // A private store belongs to one computer, not to every chat in this view.
    improvement: undefined,
    artifacts: { revision: artifactRevision },
    // Only the grants used by Inbox. Never substitute the local owner's role for a member.
    inboxMembers: Object.fromEntries(remotes.flatMap(({ host, snapshot }) => {
      const me = snapshot?.team?.me;
      if (!me?.memberId || !me.role?.perms) return [];
      const { agents, chats, today, tasks, projects, workflows } = me.role.perms;
      return [[host.id, { memberId: me.memberId, perms: { agents, chats, today, tasks, projects, workflows } }]];
    })),
    // The merged settings and role belong to this computer. Pickers need just the model
    // defaults and grants of the computer whose catalog they are showing.
    modelPickerHosts: Object.fromEntries(remotes.map(({ host, snapshot }) => {
      const me = snapshot?.team?.me;
      const keys = ["model", "fastMode", "backupModel", "routineModel", "subagentModel", "computerUseModel", "avatarModel", "compactionModel", "upkeepModel"];
      const defaults = Object.fromEntries(keys.filter((key) => snapshot?.settings?.[key] !== undefined).map((key) => [key, snapshot.settings[key]]));
      return [host.id, { defaults, ...(me && { memberId: me.memberId, agents: me.role?.perms?.agents, today: me.role?.perms?.today }) }];
    })),
    bots,
    sections,
    ...(chatSections && { chatSections }),
    chats,
    runs,
    requests,
    ...(childWork && { childWork }),
    streams,
    thinking,
    intents,
    speakers,
    emotes,
    compactions,
    typing,
    queued,
    ...(Object.keys(steerable).length > 0 && { steerable }),
    tasks,
    ...(workflows && { workflows }),
    ...(workflowRuns && { workflowRuns }),
    ...(channels && { channels }),
    projects,
    panels,
    board,
    ...(spaces && { spaces }),
    templates,
    ...(hasProactive && { proactive: { ...(local.proactive ?? { enabled: false, chatMode: "main" }), bots: proactiveBots } }),
  };
}

/**
 * Merges `builtin` (today/feed/ideas/goals) + `mine: true` spaces across hosts into one virtual
 * space per builtin (`unified~builtin~<kind>`). Custom spaces and other people's built-ins stay
 * separate per host. Offline hosts drop out of the merge and are tracked via `merged.offlineCount`.
 */
export function mergeUnifiedDesktopSpaces(hostSpaces, { primaryHostId = LOCAL_HOST_ID, offlineCount } = {}) {
  const computedOffline = offlineCount ?? hostSpaces.filter((h) => !h.online).length;
  const builtinGroups = new Map();
  const firstSlot = new Map();
  const out = [];

  for (const h of hostSpaces) {
    const list = Array.isArray(h.spaces) ? h.spaces : [];
    for (const sp of list) {
      if (isMergeableBuiltinSpace(sp)) {
        if (!h.online) continue;
        const builtin = sp.builtin;
        if (!firstSlot.has(builtin)) {
          firstSlot.set(builtin, out.length);
          out.push({ __mergedSlot: builtin });
        }
        const source = {
          hostId: h.hostId,
          hostName: h.hostName,
          spaceId: sp.id,
          rawSpaceId: unscopeId(sp.id),
          rev: sp.rev ?? 0,
          online: true,
        };
        const arr = builtinGroups.get(builtin) ?? [];
        arr.push({ entry: sp, source });
        builtinGroups.set(builtin, arr);
      } else {
        out.push(sp);
      }
    }
  }

  const result = [];
  for (const item of out) {
    if (item && typeof item === "object" && "__mergedSlot" in item) {
      const builtin = item.__mergedSlot;
      const group = builtinGroups.get(builtin);
      if (!group?.length) continue;
      const base = group.find((g) => g.source.hostId === primaryHostId)?.entry ?? group[0].entry;
      const seenHere = new Set();
      const here = [];
      for (const g of group) {
        for (const p of g.entry.here ?? []) {
          const key = `${p.id}:${p.panelId ?? ""}`;
          if (!seenHere.has(key)) {
            seenHere.add(key);
            here.push(p);
          }
        }
      }
      const totalCount = group.reduce((sum, g) => sum + (g.entry.count ?? 0), 0);
      const totalChanged = Math.min(99, group.reduce((sum, g) => sum + (g.entry.changed ?? 0), 0));
      const totalRev = group.reduce((sum, g) => sum + (g.entry.rev ?? 0), 0);
      const updatedAt = Math.max(0, ...group.map((g) => g.entry.updatedAt ?? 0));
      const primaryGroup = group.find((g) => g.source.hostId === primaryHostId);
      const pinned = primaryGroup ? Boolean(primaryGroup.entry.pinned) : group.some((g) => g.entry.pinned);
      const ranks = group.map((g) => g.entry.pinRank).filter((r) => typeof r === "number");
      const pinRank = typeof primaryGroup?.entry?.pinRank === "number" ? primaryGroup.entry.pinRank : ranks.length ? Math.min(...ranks) : undefined;
      const { hostId: _hid, hostName: _hname, ...restBase } = base;
      result.push({
        ...restBase,
        id: mergedBuiltinSpaceId(builtin),
        apps: group.every(g => Array.isArray(g.entry.apps)) ? group.flatMap(g => g.entry.apps) : undefined,
        builtin,
        mine: true,
        count: totalCount,
        changed: totalChanged,
        pinned,
        ...(pinned && pinRank !== undefined ? { pinRank } : { pinRank: undefined }),
        here,
        rev: totalRev,
        updatedAt,
        merged: {
          sources: group.map((g) => g.source),
          offlineCount: computedOffline,
        },
      });
    } else {
      result.push(item);
    }
  }
  return result
    .map((space, index) => ({ space, index }))
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.space.pinned)) - Number(Boolean(a.space.pinned));
      if (pinDiff !== 0) return pinDiff;
      if (a.space.pinned && b.space.pinned) {
        const ra = typeof a.space.pinRank === "number" ? a.space.pinRank : Infinity;
        const rb = typeof b.space.pinRank === "number" ? b.space.pinRank : Infinity;
        if (ra !== rb) return ra - rb;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.space);
}

/**
 * Combines `spaces.read` answers from multiple hosts for a merged built-in space.
 * - Panels from all hosts are kept in order and tagged with `hostId`/`hostName`.
 * - Cards are interleaved newest first (`createdAt` desc, tie-break `updatedAt` desc), tagged with host.
 * - Failed/offline hosts are excluded quietly and folded into `offlineCount`.
 */
export function combineMergedDesktopSpaceContent(mergedId, rev, responses, baseOfflineCount = 0) {
  const panels = [];
  const cards = [];
  const seenItems = {};
  let hasSeenItems = false;
  let seenAt = 0;
  let failedReads = 0;
  const contributing = new Set();

  for (const res of responses) {
    if (res.failed || !res.content) {
      failedReads += 1;
      continue;
    }
    const c = res.content;
    if ((c.seenAt ?? 0) > seenAt) seenAt = c.seenAt;
    if (c.seenItems && typeof c.seenItems === "object") {
      hasSeenItems = true;
      for (const [itemId, at] of Object.entries(c.seenItems)) {
        seenItems[itemId] = Math.max(seenItems[itemId] ?? 0, at);
      }
    }
    const hostPanels = (Array.isArray(c.panels) ? c.panels : []).map((p) => ({
      ...p,
      hostId: p.hostId ?? res.hostId,
      hostName: p.hostName ?? res.hostName,
    }));
    const hostCards = (Array.isArray(c.cards) ? c.cards : []).map((card) => ({
      ...card,
      hostId: card.hostId ?? res.hostId,
      hostName: card.hostName ?? res.hostName,
    }));
    if (hostPanels.length > 0 || hostCards.length > 0) contributing.add(res.hostId);
    panels.push(...hostPanels);
    cards.push(...hostCards);
  }

  cards.sort((a, b) => Number(b?.createdAt ?? 0) - Number(a?.createdAt ?? 0) || Number(b?.updatedAt ?? 0) - Number(a?.updatedAt ?? 0));

  return {
    id: mergedId,
    rev,
    seenAt,
    ...(hasSeenItems && { seenItems }),
    panels,
    cards,
    offlineCount: baseOfflineCount + failedReads,
    contributingHosts: contributing.size,
  };
}

/** Recursively replaces any scoped ID belonging to `hostId` with its raw ID (leaving unrelated strings intact). */
export function unscopeValueForHost(value, hostId) {
  if (typeof value === "string") {
    const parsed = parseScopedId(value);
    return parsed && parsed.hostId === hostId ? parsed.rawId : value;
  }
  if (Array.isArray(value)) return value.map((item) => unscopeValueForHost(item, hostId));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = unscopeValueForHost(v, hostId);
    return out;
  }
  return value;
}

/** Finds the first remote hostId referenced in `value` (shallow or nested plain objects/arrays). */
export function findHostInValue(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return null;
  if (typeof value === "string") return parseScopedId(value)?.hostId ?? null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHostInValue(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    if (hasText(value.hostId) && value.hostId !== LOCAL_HOST_ID) return value.hostId;
    for (const key of ["chatId", "botId", "id", "requestId", "spaceId", "projectId", "sectionId", "taskId", "parentId", "goalId", "parentGoalId", "orchestratorBotId", "reviewerBotId", "routineId", "botIds", "workflowId", "runId", "connectionId", "routineChatId", "nodes"]) {
      if (key in value) {
        const found = findHostInValue(value[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

// Calls whose return value is a single entity ID string that must be re-scoped for the owning host.
const RETURNS_SCOPED_ID = new Set([
  "createChat",
  "mainChat",
  "createGroupChat",
  "createTopicChannel",
  "updateTopicChannel",
  "addBot",
  "duplicateBot",
  "addSection",
  "link.chats.addSection",
  "createRoutine",
  "duplicateRoutine",
  "createProject",
  "addProject",
  "startProjectChat",
  "projectChat",
  "spaces.create",
  "spaces.ask",
  "addTodo",
]);

/** Re-scopes return values from remote calls so the renderer keeps working with unified scoped IDs. */
export function rescopeResult(name, hostId, result) {
  if (!hasText(hostId) || hostId === LOCAL_HOST_ID || result === null || result === undefined) return result;
  const s = (id) => (hasText(id) ? scopeId(hostId, id) : id);
  if (name === "market.recipeDraftPreview" && Array.isArray(result.existingPreferences?.botIds)) {
    return { ...result, existingPreferences: { ...result.existingPreferences, botIds: result.existingPreferences.botIds.map(s) } };
  }
  if (RETURNS_SCOPED_ID.has(name)) {
    if (typeof result === "string") return s(result);
    if (result && typeof result === "object") {
      return {
        ...result,
        ...(hasText(result.id) && { id: s(result.id) }),
        ...(hasText(result.chatId) && { chatId: s(result.chatId) }),
        ...(hasText(result.botId) && { botId: s(result.botId) }),
        ...(hasText(result.spaceId) && { spaceId: s(result.spaceId) }),
        ...(hasText(result.projectId) && { projectId: s(result.projectId) }),
      };
    }
  }
  if (name === "saveTask" && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.id) && { id: s(result.id) }),
      ...(hasText(result.botId) && { botId: s(result.botId) }),
      ...(hasText(result.chatId) && { chatId: s(result.chatId) }),
      ...(hasText(result.projectId) && { projectId: s(result.projectId) }),
    };
  }
  if (name === "interjectTask" && result && typeof result === "object" && hasText(result.id)) {
    return { ...result, id: s(result.id) };
  }
  // A notebook's notes keep their own ids (a note is named with its project); their bot and task are scoped.
  const scopeNote = (note) => note && typeof note === "object" ? {
    ...note,
    ...(hasText(note.botId) && { botId: s(note.botId) }),
    ...(hasText(note.task?.id) && { task: { ...note.task, id: s(note.task.id) } }),
  } : note;
  if (name === "projectNotebook" && result && typeof result === "object" && Array.isArray(result.notes)) {
    return { ...result, notes: result.notes.map(scopeNote), ...(Array.isArray(result.related) && { related: result.related.map(scopeNote) }) };
  }
  if (CHANNEL_WORK_METHODS.includes(name)) return scopeChannelAnswer(name, result, s);
  if (name === "saveProjectNote" || name === "resolveProjectNote") return scopeNote(result);
  if (name === "forkChat" && typeof result === "string") return s(result);
  // Artifacts keep their host's IDs scoped, so a later read, thumbnail or copy goes back to it.
  const scopeArtifact = (item) => item && typeof item === "object" ? {
    ...item,
    ...(hasText(item.id) && { id: s(item.id) }),
    ...(hasText(item.botId) && { botId: s(item.botId) }),
    ...(hasText(item.chatId) && { chatId: s(item.chatId) }),
  } : item;
  if ((name === "artifacts.list" || name === "artifacts.resolve" || name === "projectArtifacts") && result && typeof result === "object" && Array.isArray(result.items)) {
    return { ...result, items: result.items.map(scopeArtifact) };
  }
  if (name === "artifacts.read" && result && typeof result === "object" && result.artifact) {
    return { ...result, artifact: scopeArtifact(result.artifact) };
  }
  if ((name === "addProjectArtifact" || name === "removeProjectArtifact") && Array.isArray(result)) {
    return result.map((item) => (hasText(item) ? s(item) : item));
  }
  if (name === "chat.cardAction" && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.chatId) && { chatId: s(result.chatId) }),
      ...(hasText(result.botId) && { botId: s(result.botId) }),
      ...(result.card && { card: scopeActionCard(result.card, s) }),
    };
  }
  if (name === "channelsList" && Array.isArray(result)) {
    return result.map((conn) => scopeChannel(conn, s, { hostId }));
  }
  if ((name === "channelAdd" || name === "channelUpdate" || name === "channelBind" || name === "channelSetPolicy" || name === "channelPause" || name === "channelResume") && result && typeof result === "object") {
    return scopeChannel(result, s, { hostId });
  }
  if (name === "channelRemove" && result && typeof result === "object") {
    return { ...result, ...(hasText(result.id) && { id: s(result.id) }) };
  }
  if (name === "channelPairList" && Array.isArray(result)) {
    return result.map((p) => (p && typeof p === "object" ? { ...p, ...(hasText(p.connectionId) && { connectionId: s(p.connectionId) }), hostId } : p));
  }
  if ((name === "channelPairApprove" || name === "channelPairDeny") && result && typeof result === "object") {
    return { ...result, ...(hasText(result.connectionId) && { connectionId: s(result.connectionId) }) };
  }
  if (name === "channelNotifyDestinations" && Array.isArray(result)) {
    return result.map((d) => (d && typeof d === "object" ? { ...d, ...(hasText(d.connectionId) && { connectionId: s(d.connectionId) }), hostId } : d));
  }
  if (name === "channelLogs" && Array.isArray(result)) {
    return result.map((entry) =>
      entry && typeof entry === "object"
        ? {
            ...entry,
            ...(hasText(entry.connectionId) && { connectionId: s(entry.connectionId) }),
            ...(hasText(entry.turnId) && { turnId: s(entry.turnId) }),
            hostId,
          }
        : entry,
    );
  }
  if (name === "workflowsList" && result && typeof result === "object") {
    return {
      ...result,
      ...(Array.isArray(result.workflows) && { workflows: result.workflows.map((wf) => scopeWorkflow(wf, s, { hostId })) }),
      ...(Array.isArray(result.runs) && { runs: result.runs.map((r) => scopeWorkflowRun(r, s, { hostId })) }),
    };
  }
  if ((name === "workflowCreate" || name === "workflowUpdate" || name === "workflowPause" || name === "workflowResume") && result && typeof result === "object") {
    return scopeWorkflow(result, s, { hostId });
  }
  if ((name === "workflowRun" || name === "workflowRetryRun" || name === "workflowRespondApproval" || name === "workflowCancelRun") && result && typeof result === "object") {
    return scopeWorkflowRun(result, s, { hostId });
  }
  if (name === "workflowImportText" && result && typeof result === "object" && result.workflow) {
    return { ...result, workflow: scopeWorkflow(result.workflow, s, { hostId }) };
  }
  if (name === "startProjectThread" && result && typeof result === "object" && hasText(result.chatId)) return { ...result, chatId: s(result.chatId) };
  if ((name === "setTaskPipeline" || name === "moveTaskStage" || name === "taskStageGate") && hasText(result)) return s(result);
  if (name === "setProjectPipeline" && hasText(result)) return scopePipelineId(result, s);
  if (name === "taskPipelines" && Array.isArray(result)) return result.map((p) => (p && typeof p === "object" && hasText(p.id) ? { ...p, id: scopePipelineId(p.id, s), ...(hasText(p.projectId) && { projectId: s(p.projectId) }) } : p));
  if (name === "saveTaskPipeline" && result && typeof result === "object" && hasText(result.id)) return { ...result, id: scopePipelineId(result.id, s), ...(hasText(result.projectId) && { projectId: s(result.projectId) }) };
  if (name === "setProjectCoordinator" && result && typeof result === "object" && hasText(result.botId)) return { ...result, botId: s(result.botId) };
  // Test routing ("decision-routing-v1"): the chosen bot and each option name bots of that computer.
  if (name === "testProjectRouting" && result && typeof result === "object" && hasText(result.botId))
    return { ...result, botId: s(result.botId), ...(Array.isArray(result.options) && { options: result.options.map((o) => (o && hasText(o.botId) ? { ...o, botId: s(o.botId) } : o)) }) };
  if (name === "projectThreadStatus" && result && typeof result === "object") {
    return {
      ...result,
      ...(result.project && { project: { ...result.project, id: s(result.project.id) } }),
      ...(result.coordinator && { coordinator: { ...result.coordinator, botId: s(result.coordinator.botId) } }),
      threads: (result.threads ?? []).map((t) => ({ ...t, chatId: s(t.chatId), ...(hasText(t.botId) && { botId: s(t.botId) }), ...(hasText(t.taskId) && { taskId: s(t.taskId) }), ...(hasText(t.epicId) && { epicId: s(t.epicId) }) })),
      tasks: (result.tasks ?? []).map((t) => ({ ...t, id: s(t.id), ...(hasText(t.chatId) && { chatId: s(t.chatId) }), ...(hasText(t.parentId) && { parentId: s(t.parentId) }) })),
    };
  }
  if (name === "startProjectJob" && Array.isArray(result)) {
    return result.map((id) => (typeof id === "string" ? s(id) : id));
  }
  if ((name === "claudeArtifacts.status" || name === "claudeArtifacts.setModel" || name === "claudeArtifacts.setBotApproval" || name === "claudeArtifacts.revokeBotApproval") && result && typeof result === "object") {
    return {
      ...result,
      ...(Array.isArray(result.grants) && {
        grants: result.grants.map((g) => (g && typeof g === "object" && hasText(g.botId) ? { ...g, botId: s(g.botId) } : g)),
      }),
    };
  }
  if (name === "proactiveAct" && result && typeof result === "object" && hasText(result.chatId)) {
    return { ...result, chatId: s(result.chatId) };
  }
  if ((name === "link.messages" || name === "artifactMessagePage") && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.chatId) && { chatId: s(result.chatId) }),
      ...(Array.isArray(result.messages) && {
        messages: result.messages.map(msg => scopeChatMessage(msg, s)),
      }),
      ...(Array.isArray(result.runs) && {
        runs: result.runs.map((r) => ({
          ...r,
          ...(hasText(r?.id) && { id: s(r.id) }),
          ...(hasText(r?.chatId) && { chatId: s(r.chatId) }),
          ...(hasText(r?.botId) && { botId: s(r.botId) }),
        })),
      }),
    };
  }
  if (name === "spaces.movePanel" && hasText(result?.id)) return { ...result, id: s(result.id) };
  if (name === "spaces.read" && result && typeof result === "object") {
    const seenItems = result.seenItems && typeof result.seenItems === "object"
      ? Object.fromEntries(Object.entries(result.seenItems).map(([k, v]) => [s(k), v]))
      : undefined;
    return {
      ...result,
      ...(hasText(result.id) && { id: s(result.id) }),
      ...(hasText(result.projectId) && { projectId: s(result.projectId) }),
      ...(seenItems && { seenItems }),
      ...(Array.isArray(result.panels) && {
        panels: result.panels.map((p) => ({
          ...p,
          ...(hasText(p?.id) && { id: s(p.id) }),
          ...(hasText(p?.botId) && { botId: s(p.botId) }),
          ...(hasText(p?.chatId) && { chatId: s(p.chatId) }),
          ...(hasText(p?.projectId) && { projectId: s(p.projectId) }),
          ...(hasText(p?.refreshChatId) && { refreshChatId: s(p.refreshChatId) }),
          ...(hasText(p?.spaceId) && { spaceId: s(p.spaceId) }),
          hostId,
        })),
      }),
      ...(Array.isArray(result.cards) && {
        cards: result.cards.map((c) => ({
          ...c,
          ...(hasText(c?.id) && { id: s(c.id) }),
          ...(hasText(c?.botId) && { botId: s(c.botId) }),
          ...(hasText(c?.spaceId) && { spaceId: s(c.spaceId) }),
          ...(hasText(c?.parentGoalId) && { parentGoalId: s(c.parentGoalId) }),
          ...(Array.isArray(c?.linkedRoutineIds) && { linkedRoutineIds: c.linkedRoutineIds.map((id) => s(id)) }),
          hostId,
        })),
      }),
    };
  }
  if (name === "goalLeads" && Array.isArray(result)) {
    return result.map((lead) =>
      lead && typeof lead === "object"
        ? {
            ...lead,
            ...(hasText(lead.botId) && { botId: s(lead.botId) }),
            ...(hasText(lead.convertedGoalId) && { convertedGoalId: s(lead.convertedGoalId) }),
          }
        : lead,
    );
  }
  if ((name === "goalCreate" || name === "goalLeadRespond") && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.id) && { id: s(result.id) }),
      ...(hasText(result.goalId) && { goalId: s(result.goalId) }),
      ...(hasText(result.botId) && { botId: s(result.botId) }),
      ...(hasText(result.spaceId) && { spaceId: s(result.spaceId) }),
      ...(hasText(result.parentGoalId) && { parentGoalId: s(result.parentGoalId) }),
      ...(result.lead && typeof result.lead === "object" && {
        lead: {
          ...result.lead,
          ...(hasText(result.lead.botId) && { botId: s(result.lead.botId) }),
          ...(hasText(result.lead.convertedGoalId) && { convertedGoalId: s(result.lead.convertedGoalId) }),
        },
      }),
      ...(result.goal && typeof result.goal === "object" && {
        goal: {
          ...result.goal,
          ...(hasText(result.goal.id) && { id: s(result.goal.id) }),
          ...(hasText(result.goal.botId) && { botId: s(result.goal.botId) }),
          ...(hasText(result.goal.spaceId) && { spaceId: s(result.goal.spaceId) }),
          ...(hasText(result.goal.parentGoalId) && { parentGoalId: s(result.goal.parentGoalId) }),
        },
      }),
    };
  }
  if (name === "goalRead" && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.goalId) && { goalId: s(result.goalId) }),
      ...(result.goal && typeof result.goal === "object" && {
        goal: {
          ...result.goal,
          ...(hasText(result.goal.id) && { id: s(result.goal.id) }),
          ...(hasText(result.goal.botId) && { botId: s(result.goal.botId) }),
          ...(hasText(result.goal.spaceId) && { spaceId: s(result.goal.spaceId) }),
          ...(hasText(result.goal.parentGoalId) && { parentGoalId: s(result.goal.parentGoalId) }),
        },
      }),
      ...(Array.isArray(result.subgoals) && {
        subgoals: result.subgoals.map((sub) => ({
          ...sub,
          ...(hasText(sub?.id) && { id: s(sub.id) }),
          ...(hasText(sub?.botId) && { botId: s(sub.botId) }),
          ...(hasText(sub?.spaceId) && { spaceId: s(sub.spaceId) }),
          ...(hasText(sub?.parentGoalId) && { parentGoalId: s(sub.parentGoalId) }),
        })),
      }),
    };
  }
  if ((name === "goalProgressAdd" || name === "goalDocSave" || name === "goalNoteSave" || name === "goalLetterRead") && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.goalId) && { goalId: s(result.goalId) }),
    };
  }
  if (name === "routine" && result && typeof result === "object") {
    return {
      ...result,
      ...(hasText(result.id) && { id: s(result.id) }),
      ...(hasText(result.botId) && { botId: s(result.botId) }),
      ...(hasText(result.chatId) && { chatId: s(result.chatId) }),
    };
  }
  if (name === "mentionables" && result && typeof result === "object" && !Array.isArray(result)) {
    return {
      ...result,
      ...(Array.isArray(result.projects) && {
        projects: result.projects.map((p) => (p && typeof p === "object" && hasText(p.id) ? { ...p, id: s(p.id) } : p)),
      }),
      ...(Array.isArray(result.tasks) && {
        tasks: result.tasks.map((t) => (t && typeof t === "object" && hasText(t.id) ? { ...t, id: s(t.id), ...(hasText(t.projectId) && { projectId: s(t.projectId) }) } : t)),
      }),
      ...(Array.isArray(result.bots) && {
        bots: result.bots.map((b) => (b && typeof b === "object" && hasText(b.id) ? { ...b, id: s(b.id) } : b)),
      }),
    };
  }
  if (name === "mentionables" && Array.isArray(result)) {
    return result.map((item) => (item && typeof item === "object" && hasText(item.id) && item.kind === "bot" ? { ...item, id: s(item.id) } : item));
  }
  return result;
}

// Host-level calls that don't carry an entity ID and therefore target `settingsHost` when in unified mode.
const PEOPLE_GRAPH_CALLS = new Set([
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
]);

const HOST_SCOPED_CALLS = new Set([
  "hostResources",
  "providers",
  "setProviderEnabled",
  "providerConfigure",
  // Botkins Router ("model-router-v1"): the settings computer's own pool and providers.
  "routerStatus",
  "setRouter",
  "decisionModels",
  "providerServices",
  "providerSignInStart",
  "providerSignInRead",
  "providerSignInInput",
  "providerSignInCancel",
  "signIn",
  "cancelSignIn",
  "signOut",
  "installProvider",
  "providerCliSetup",
  "updateProviderCli",
  "providerUseToken",
  "connectProviderService",
  "finishProviderService",
  "cancelProviderService",
  "disconnectProviderService",
  "auth",
  "models",
  "providerUsage",
  "consumeProviderResetCredit",
  "usage",
  "usageTurns",
  "chatUsage",
  "chatCache",
  "usagePrices",
  "harnesses",
  "setPhoneLink",
  "setRelay",
  "setRelayUrl",
  "setRelayKey",
  "setHostName",
  "startPairing",
  "stopPairing",
  "removeDevice",
  "renameDevice",
  "setDeviceScreen",
  "setScreenControl",
  "setPreferences",
  "peopleList",
  "peopleRead",
  "peopleSearch",
  "peopleSave",
  "peopleMerge",
  "peopleForgetFact",
  "peopleDelete",
  "peopleErase",
  "peopleExplain",
  "setProactiveChatMode",
  "skills",
  "readSkill",
  "saveSkill",
  "removeSkill",
  "setSkillEnabled",
  "addSkillFolder",
  "addSkillFolderAt",
  "removeSkillFolder",
  "skills.upload",
  "skills.saveScript",
  "skills.readScript",
  "simulators.status",
  "simulators.install",
  "simulators.hosts",
  "simulators.list",
  "skillsCatalog.search",
  "skillsCatalog.preview",
  "skillsCatalog.install",
  "skillsCatalog.featured",
  "mcpCatalog.list",
  "mcpCatalog.add",
  "mcpCatalog.addMail",
  "mcpCatalog.removeAccount",
  "saveMcpServer",
  "setMcpServerEnabled",
  "removeMcpServer",
  "testMcpServer",
  "signInMcpServer",
  "cancelMcpSignIn",
  "signOutMcpServer",
  "importMcpServers",
  "importMcpServerFile",
  "plugins.marketplaces",
  "plugins.addMarketplace",
  "plugins.removeMarketplace",
  "plugins.browse",
  "plugins.preview",
  "plugins.install",
  "plugins.addFolder",
  "plugins.configure",
  "plugins.setBots",
  "plugins.setEnabled",
  "plugins.update",
  "plugins.uninstall",
  "plugins.refresh",
  "piPackages.browse",
  "piPackages.preview",
  "piPackages.list",
  "piPackages.install",
  "piPackages.setEnabled",
  "piPackages.remove",
  "agents.browse",
  "agents.template",
  "composio.catalog",
  "composio.connected",
  "composio.accounts",
  "composio.connect",
  "composio.removeAccount",
  "wikiTree",
  "wikiPage",
  "saveWikiPage",
  "createWikiPage",
  "createWikiPageFor",
  "createWikiFolder",
  "moveWiki",
  "deleteWiki",
  "searchWiki",
  "wikiHistory",
  "wikiVersion",
  "restoreWikiVersion",
  "wikiExportPlan",
  "wikiExportPages",
  "exportWiki",
  "exportWikiFile",
  "team",
  "saveTeamRole",
  "deleteTeamRole",
  "saveTeamGroup",
  "deleteTeamGroup",
  "createTeamInvite",
  "revokeTeamInvite",
  "approveTeamRequest",
  "denyTeamRequest",
  "moveTeamMember",
  "removeTeamMember",
  "renameTeam",
  "renameTeamMember",
  "setMyAvatar",
  "link.team.setLinkSharing",
  "credentials",
  "removeCredential",
  "savedCredentials",
  "saveVoiceSettings",
  "listFolders",
  "addProjectFolder",
  "importableAgents",
  "importAgents",
  "addBot",
  "addSection",
  "link.chats.addSection",
  "createProject",
  "addProject",
  "spaces.create",
  "saveTask",
  "channelsList",
  "channelRemoteBots",
  "channelAdd",
  "channelPairList",
  "channelPairApprove",
  "channelPairDeny",
  "channelLogs",
  "workflowsList",
  "workflowCreate",
  "workflowCredentialChoices",
  "workflowImportText",
  "workflowGithubStatus",
  "workflowGithubSignInStart",
  "workflowGithubSignInCancel",
  "workflowGithubCatalog",
  "githubAgentStatus",
  "githubAgentInstallUrl",
  "githubAgentRefresh",
  "githubAgentSetRepo",
  "githubAgentSetSettings",
  "githubAgentUnbind",
  "claudeArtifacts.status",
  "claudeArtifacts.setModel",
  // Image generation's settings are the settings computer's own ("image-gen-v1"); "Try again" goes by its chat.
  "images.settings",
  "images.set",
  "images.setKey",
  "images.test",
  "market.catalog",
  "market.skillImage",
  "market.skillPreview",
  "market.skillInstall",
  "market.packPreview",
  "market.packInstall",
  "market.templatePreview",
  "market.templateInstall",
  // Standalone hooks are each computer's own ("hooks-v1", "hooks-market-v1").
  "market.hookPreview",
  "market.hookInstall",
  "hooks.list",
  "hooks.create",
  "hooks.update",
  "hooks.setEnabled",
  "hooks.remove",
  "hooks.test",
  "hooks.runs",
  "market.recipeList",
  "market.recipePreview",
  "market.recipeInstall",
  "market.recipeUninstall",
  "credentialGrants",
  "revokeCredentialGrant",
  "credentialAudit",
  "setCredentialGrant",
  "recipientGrants",
  "setRecipientGrant",
  "revokeRecipientGrant",
  "recipientAudit",
  "otpHandles",
  "revokeOtpHandle",
  "permissionsOverview",
  "routineToolScopes",
  "setRoutineToolScope",
  "spaceToolScopes",
  "setSpaceToolScope",
  "externalAgentsOverview",
  "externalAgentDetail",
  "externalAgentCreateInvitation",
  "externalAgentRevokeInvitation",
  "externalAgentSetRole",
  "externalAgentSetOverrides",
  "externalAgentSetSetup",
  "externalAgentRevoke",
  "externalAgentSaveRole",
  "externalAgentDeleteRole",
  "externalAgentIssueCredential",
  "externalAgentRotateCredential",
  "externalAgentRevokeCredential",
  "externalAgentAudit",
]);

// Host-level settings route before scanning arguments. Names and form values are never routes.
const SETTINGS_ONLY = new Set([
  "saveSkill", "addSkillFolder", "addSkillFolderAt", "skills.upload", "skillsCatalog.install", "market.skillInstall", "market.packInstall",
  "saveMcpServer", "importMcpServers", "importMcpServerFile", "mcpCatalog.add", "mcpCatalog.addMail", "mcpCatalog.removeAccount",
  "market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport",
  "externalAgentsOverview", "externalAgentDetail", "externalAgentCreateInvitation", "externalAgentRevokeInvitation",
  "externalAgentSetRole", "externalAgentSetOverrides", "externalAgentSetSetup", "externalAgentRevoke",
  "externalAgentSaveRole", "externalAgentDeleteRole", "externalAgentIssueCredential", "externalAgentRotateCredential",
  "externalAgentRevokeCredential", "externalAgentAudit",
  ...OWNER_CALLS.filter((name) => {
    const { capability } = ownerRoute(name);
    // Grants and audit can name scoped entities, unlike host-level vault forms.
    return capability === "node-remote-v1" || (capability === "credentials-v1" && !HOST_SCOPED_CALLS.has(name));
  }),
  "clearApprovals", "setSourceRecordTypes", "setBackgroundSync",
  "workspaceStats", "workspacePrune", "cacheInfo", "clearCache", "clearNativeBrowserProfile", "testNotification", "modelHolds", "clearModelHold", "previewOrchestration",
  "voiceSettings", "voiceOptions", "setVoice", "setVoiceKey", "localVoiceModels", "installLocalVoiceModel",
  "removeLocalVoiceModel", "cancelLocalVoiceModel", "previewLocalVoiceModel",
  "phoneLink", "startPhonePairing", "cancelPhonePairing", "setPhonePerson", "removePhone", "renamePhone",
  "setPhoneRelay", "resetPhoneRelay", "setPhoneScreen", "configureGadget", "gadgetWifi", "restartGadget",
  "link.team.setAdminMode",
]);

/**
 * Resolves how an IPC call should be routed when unified multi-host mode is active.
 * Returns one of:
 *   - `{ kind: "local", args }`
 *   - `{ kind: "remote", hostId, name, args }`
 *   - `{ kind: "fanout", calls: [{ hostId, name, args }] }` (for multi-host batches like `markChatsRead` / `reorderBots`)
 */
const FIRST_ID_ONLY_ROUTED_METHODS = new Set([
  "botProfile", "setBotProfile", ...PERSONALITY_METHODS,
  "changeChatGoal",
  "chat.saveWidget",
  "chat.confirmRecipeWorkflow",
  "respond", "chat.cardAction", "chat.a2uiAction", "chat.a2uiPatchData", "composio.cardOpen", "composio.cardCheck", "composio.cardDismiss",
  "workflowRespondApproval", "reviewTask", "taskStageGate", "moveTask",
  "spaces.dbQuery",
  "spaces.dbExec",
  "spaces.versions",
  "spaces.rollback",
  "spaces.exportSnapshot",
  "spaces.patchState",
  "spaces.note",
  "spaces.removeNote",
  // A project's notebook ("project-notebook-v1"): the project picks the computer, never a note's words.
  "projectNotebook", "saveProjectNote", "resolveProjectNote",
  // A channel's shared work ("channel-work-v1"): the channel picks the computer, never its words.
  ...CHANNEL_WORK_METHODS,
  // A channel's guest links ("channel-guests-v1"): the channel picks the computer.
  "guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests",
]);

/**
 * A host's model lists, asked for one computer by name: `models({ hostId })`, `providers(refresh, { hostId })`,
 * `providerUsage({ refresh, hostId })`. A picker for a bot, chat, routine or task lists the models of the
 * computer that runs it, whichever computer Settings applies to. Where the option sits in each call's arguments.
 */
const HOST_LIST_CALLS = new Map([
  ["models", 0],
  ["providers", 1],
  ["providerUsage", 0],
  ["consumeProviderResetCredit", 0],
]);

/**
 * `{ hostId, args }` when a model-list call names its computer, else null. The host option is taken
 * out of the arguments: a computer is never sent another computer's id.
 */
export function hostListRoute(name, args = []) {
  // A composer can edit its computer's default without switching the Settings computer.
  // The id slot is null on the wire for defaults. Entity writes still route by their id.
  if (name === "setModel" && !["bot", "chat", "botBackup"].includes(args[0]) && hasText(args[1]?.hostId)) {
    return { hostId: args[1].hostId, args: [args[0], null, ...args.slice(2)] };
  }
  const at = HOST_LIST_CALLS.get(name);
  if (at === undefined) return null;
  const option = args[at];
  if (!option || typeof option !== "object" || Array.isArray(option) || !hasText(option.hostId)) return null;
  const { hostId, ...rest } = option;
  const next = [...args];
  if (name === "providerUsage" || name === "consumeProviderResetCredit" || name === "models") next[at] = Object.keys(rest).length ? rest : undefined;
  else next.length = at;
  while (next.length && next[next.length - 1] === undefined) next.pop();
  return { hostId, args: next };
}

function agentPolicyRoute(name, args) {
  if (name === "learningPolicy" && hasText(args[0])) return { hostId: hostOfId(args[0]), args: [] };
  if (name !== "setLearningPolicy" || !args[0]?.agent) return null;
  const { agent } = args[0];
  return { hostId: hostOfId(agent.botId), args: [{ ...args[0], agent: { ...agent, botId: unscopeId(agent.botId) } }] };
}

export function routeUnifiedCall(name, args = [], { settingsHost = LOCAL_HOST_ID, availableHostIds = null } = {}) {
  // Only remoteWindow's guarded, bound route may carry personal titles.
  if (name === "inboxTodos") return { kind: "unavailable", hostId: settingsHost, error: "Reopen My to-dos on that computer." };
  if (name === "improvementRead" || name === "improvementMutate") {
    return { kind: "unavailable", hostId: settingsHost, error: "Open one computer to use Following up." };
  }
  // Route by the channel (the Lead on creation). Names and descriptions are private text, even when they look like IDs.
  if (name === "createTopicChannel" || name === "updateTopicChannel") {
    const edit = name === "updateTopicChannel";
    const bots = args[edit ? 1 : 0];
    const target = edit ? args[0] : Array.isArray(bots) ? bots[0] : undefined;
    const hostId = hostOfId(target);
    if (hostId !== LOCAL_HOST_ID && Array.isArray(availableHostIds) && !availableHostIds.includes(hostId)) {
      return { kind: "unavailable", hostId, error: "That computer is not connected." };
    }
    if (typeof target !== "string" || !target || !Array.isArray(bots) || !bots.length ||
        bots.some((id) => typeof id !== "string" || !id || hostOfId(id) !== hostId)) {
      return { kind: "unavailable", hostId, error: "Choose agents on the same computer as the channel." };
    }
    const next = edit ? [unscopeId(target), bots.map(unscopeId), ...args.slice(2)] : [bots.map(unscopeId), ...args.slice(1)];
    if (hostId === LOCAL_HOST_ID) return { kind: "local", args: next };
    return { kind: "remote", hostId, name, args: next };
  }
  // Wallet form values never select a computer. Model lists can explicitly name theirs.
  const libraryOnly = PERSONALITY_METHODS.includes(name) && args[0] === null;
  const avatarSetting = name === "setModel" && args[0] === "avatar";
  const target = agentPolicyRoute(name, args) ?? hostListRoute(name, args) ?? (libraryOnly || avatarSetting || SETTINGS_WALLET_CALLS.has(name) || isComputerUseSettingsCall(name, args) ? { hostId: settingsHost, args } : null);
  if (target) {
    if (target.hostId === LOCAL_HOST_ID) return { kind: "local", args: target.args };
    if (Array.isArray(availableHostIds) && !availableHostIds.includes(target.hostId)) {
      return { kind: "unavailable", hostId: target.hostId, error: "That computer is not connected." };
    }
    return { kind: "remote", hostId: target.hostId, name, args: target.args };
  }

  // Only the panel or decision target determines the computer. Don't inspect or rewrite
  // answers, notes, SQL or form data. A missing computer must not fall back to the primary.
  if (FIRST_ID_ONLY_ROUTED_METHODS.has(name)) {
    const parsed = typeof args[0] === "string" ? parseScopedId(args[0]) : null;
    if (parsed) {
      if (Array.isArray(availableHostIds) && !availableHostIds.includes(parsed.hostId)) {
        return { kind: "unavailable", hostId: parsed.hostId, error: "Computer is not connected." };
      }
      if (name === "changeChatGoal" && args[1]?.agent) {
        args = [args[0], { ...args[1], agent: unscopeValueForHost(args[1].agent, parsed.hostId) }];
      }
      if (name === "channelWork.update") args = [args[0], ...args.slice(1).map((part) => channelBots(part, (id) => unscopeValueForHost(id, parsed.hostId)))];
      if (name === "channelWork.resolveConflict") args = [args[0], unscopeId(args[1])];
      // A notebook's task filter is a task of the same computer.
      if (name === "projectNotebook" && hasText(args[1]?.task) && parseScopedId(args[1].task)?.hostId === parsed.hostId) {
        args = [args[0], { ...args[1], task: unscopeId(args[1].task) }];
      }
      return { kind: "remote", hostId: parsed.hostId, name, args: [parsed.rawId, ...args.slice(1)] };
    }
    return { kind: "local", args };
  }

  // Multi-host batch calls: partition IDs by owning host.
  if (name === "markChatsRead" && Array.isArray(args[0])) {
    const groups = new Map();
    for (const id of args[0]) {
      if (!hasText(id)) continue;
      const hostId = hostOfId(id);
      const list = groups.get(hostId) ?? [];
      list.push(unscopeId(id));
      groups.set(hostId, list);
    }
    return {
      kind: "fanout",
      calls: [...groups.entries()].map(([hostId, ids]) => ({ hostId, name, args: [ids] })),
    };
  }
  if (name === "reorderBots" && Array.isArray(args[0])) {
    const groups = new Map();
    for (const id of args[0]) {
      if (!hasText(id)) continue;
      const hostId = hostOfId(id);
      const list = groups.get(hostId) ?? [];
      list.push(unscopeId(id));
      groups.set(hostId, list);
    }
    return {
      kind: "fanout",
      calls: [...groups.entries()].map(([hostId, ids]) => ({ hostId, name, args: [ids] })),
    };
  }
  if (name === "link.chats.orderSections" && Array.isArray(args[0])) {
    const groups = new Map();
    for (const id of args[0]) {
      if (!hasText(id)) continue;
      const hostId = hostOfId(id);
      const list = groups.get(hostId) ?? [];
      list.push(unscopeId(id));
      groups.set(hostId, list);
    }
    return {
      kind: "fanout",
      calls: [...groups.entries()].map(([hostId, ids]) => ({ hostId, name, args: [ids] })),
    };
  }

  if (name === "channelRemoteBots") {
    const firstArg = args[0];
    let targetHost = settingsHost || LOCAL_HOST_ID;
    if (firstArg && typeof firstArg === "object" && !Array.isArray(firstArg) && hasText(firstArg.hostId)) {
      targetHost = firstArg.hostId;
    } else if (hasText(firstArg)) {
      const parsed = parseScopedId(firstArg);
      targetHost = parsed ? parsed.hostId : LOCAL_HOST_ID;
    }
    if (targetHost === LOCAL_HOST_ID) return { kind: "local", args: [] };
    return { kind: "remote", hostId: targetHost, name, args: [] };
  }
  if (name === "channelBind" && args.length >= 2) {
    const connHost = hostOfId(args[0]);
    const rawOpts = args[2];
    const remoteBotHost =
      typeof rawOpts === "string"
        ? rawOpts.trim()
        : rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) && hasText(rawOpts.botHostId)
          ? rawOpts.botHostId.trim()
          : "";
    if (remoteBotHost) {
      const rawBotId = hasText(args[1]) ? unscopeId(args[1]) : "";
      const nextArgs =
        remoteBotHost === connHost
          ? [unscopeId(args[0]), rawBotId]
          : [
              unscopeId(args[0]),
              rawBotId,
              typeof rawOpts === "string" ? { botHostId: remoteBotHost } : { ...rawOpts, botHostId: remoteBotHost },
            ];
      if (connHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
      return { kind: "remote", hostId: connHost, name, args: nextArgs };
    }
    if (hasText(args[1]) && hostOfId(args[1]) !== connHost) {
      throw new Error("A channel can only be bound to a bot on the same computer.");
    }
  }
  if (name === "channelUpdate" && args[1] && typeof args[1] === "object" && !Array.isArray(args[1])) {
    const connHost = hostOfId(args[0]);
    const patch = args[1];
    if (hasText(patch.botHostId)) {
      const remoteBotHost = patch.botHostId.trim();
      const nextPatch = {
        ...patch,
        ...(hasText(patch.botId) && { botId: unscopeId(patch.botId) }),
      };
      if (remoteBotHost === connHost) {
        delete nextPatch.botHostId;
        delete nextPatch.botName;
        delete nextPatch.botHostName;
      }
      const nextArgs = [unscopeId(args[0]), nextPatch, ...args.slice(2)];
      if (connHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
      return { kind: "remote", hostId: connHost, name, args: nextArgs };
    }
    if (hasText(patch.botId) && hostOfId(patch.botId) !== connHost) {
      throw new Error("A channel can only be bound to a bot on the same computer.");
    }
  }
  if (name === "channelAdd" && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const input = args[0];
    const isRemoteImessage = String(input.kind ?? "").toLowerCase() === "imessage" && hasText(input.botHostId);
    if (isRemoteImessage) {
      const targetHost = hasText(input.hostId) ? input.hostId : settingsHost || LOCAL_HOST_ID;
      const { hostId: _strip, ...rest } = input;
      const nextInput = {
        ...rest,
        ...(hasText(rest.botId) && { botId: unscopeId(rest.botId) }),
      };
      if (String(nextInput.botHostId).trim() === targetHost) {
        delete nextInput.botHostId;
        delete nextInput.botName;
        delete nextInput.botHostName;
      }
      const nextArgs = [nextInput, ...args.slice(1)];
      if (targetHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
      return { kind: "remote", hostId: targetHost, name, args: nextArgs };
    }
    const targetHost = hasText(input.hostId)
      ? input.hostId
      : hasText(input.botId)
        ? hostOfId(input.botId)
        : settingsHost || LOCAL_HOST_ID;
    if (hasText(input.hostId) && hasText(input.botId) && hostOfId(input.botId) !== targetHost) {
      throw new Error("A channel can only be bound to a bot on the same computer.");
    }
    const { hostId: _strip, ...rest } = input;
    const nextArgs = [rest, ...args.slice(1)];
    if (targetHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
    return { kind: "remote", hostId: targetHost, name, args: unscopeValueForHost(nextArgs, targetHost) };
  }
  if (name === "channelsList" || (name === "channelPairList" && !hasText(args[0])) || (name === "channelLogs" && !hasText(args[0]))) {
    // Host-scoped reads without a connection id go to settingsHost (never broadcast secrets).
    if (hasText(settingsHost) && settingsHost !== LOCAL_HOST_ID) {
      return { kind: "remote", hostId: settingsHost, name, args };
    }
    return { kind: "local", args };
  }

  // Device simulator calls: `args[0].hostId` is the simulator target host ON the chat's computer
  // ("local", "all", or a paired Node Host ID), NOT the Botkins host receiving this RPC.
  // Route by `args[0].chatId` when present (else `settingsHost`) and preserve `args[0].hostId` untouched.
  if (name.startsWith("simulators.")) {
    const first = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : null;
    const chatId = first && hasText(first.chatId) ? first.chatId : null;
    const targetHost = chatId ? hostOfId(chatId) : hasText(settingsHost) ? settingsHost : LOCAL_HOST_ID;
    let nextArgs;
    if (name === "simulators.open" && first) {
      const nextChatId = targetHost === LOCAL_HOST_ID ? first.chatId : unscopeId(first.chatId);
      nextArgs = [{ ...first, ...(chatId ? { chatId: nextChatId } : {}) }, ...args.slice(1)];
    } else if (name === "simulators.hosts" || name === "simulators.install") {
      nextArgs = [];
    } else if (first && chatId) {
      const { chatId: _stripChat, ...rest } = first;
      nextArgs = [rest, ...args.slice(1)];
    } else {
      nextArgs = args;
    }
    if (targetHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
    return { kind: "remote", hostId: targetHost, name, args: nextArgs };
  }

  // Owner relationships graph calls route strictly by `settingsHost` BEFORE any argument inspection,
  // so free-text facts or scoped-looking tokens can never redirect or mutate the call.
  if (PEOPLE_GRAPH_CALLS.has(name)) {
    if (hasText(settingsHost) && settingsHost !== LOCAL_HOST_ID) {
      return { kind: "remote", hostId: settingsHost, name, args };
    }
    return { kind: "local", args };
  }

  // Explicit `hostId` on creation payloads (`addBot({ ..., hostId })`, `createProject({ ..., hostId })`, etc.).
  const first = args[0];
  if (first && typeof first === "object" && !Array.isArray(first) && hasText(first.hostId)) {
    const targetHost = first.hostId;
    const { hostId: _strip, ...rest } = first;
    const nextArgs = [rest, ...args.slice(1)];
    if (targetHost === LOCAL_HOST_ID) return { kind: "local", args: nextArgs };
    return { kind: "remote", hostId: targetHost, name, args: unscopeValueForHost(nextArgs, targetHost) };
  }

  // `testProjectRouting(projectId, message, model?)` -> route solely by projectId, never inspecting free-text `message`.
  if (name === "testProjectRouting") {
    const [projectId, message, model] = args;
    const targetHost = hasText(projectId) ? hostOfId(projectId) : LOCAL_HOST_ID;
    if (targetHost === LOCAL_HOST_ID) return { kind: "local", args };
    return { kind: "remote", hostId: targetHost, name, args: [unscopeId(projectId), message, ...(model !== undefined ? [model] : [])] };
  }

  // `setModel(scope, id, ...)` -> when scope is "bot", "botBackup" (a bot's own backup model) or "chat", route by
  // `id`; host-wide defaults route to settingsHost.
  if (name === "setModel") {
    const [scope, id] = args;
    if ((scope === "bot" || scope === "botBackup" || scope === "chat") && hasText(id)) {
      const targetHost = hostOfId(id);
      if (targetHost === LOCAL_HOST_ID) return { kind: "local", args };
      return { kind: "remote", hostId: targetHost, name, args: unscopeValueForHost(args, targetHost) };
    }
    if (settingsHost && settingsHost !== LOCAL_HOST_ID) {
      return { kind: "remote", hostId: settingsHost, name, args };
    }
    return { kind: "local", args };
  }

  // Only explicit entity fields can override the selection, never arbitrary form text.
  if (name === "consumeProviderResetCredit" || name === "previewLiveVoice" || name === "speak" || SETTINGS_ONLY.has(name)) {
    let hostId = settingsHost;
    if (name === "speak") {
      // Chat speech follows the bot, Settings samples pin a host, and plain text stays local.
      const { hostId: sampleHost, ...options } = args[1] ?? {};
      hostId = options.botId ? hostOfId(options.botId) : sampleHost ?? LOCAL_HOST_ID;
      if (options.botId) options.botId = unscopeId(options.botId);
      if (args[1]) args = [args[0], options];
    } else if (name === "previewLiveVoice" && args[0]?.botId) {
      hostId = hostOfId(args[0].botId);
      args = [{ ...args[0], botId: unscopeId(args[0].botId) }];
    } else if (name === "market.recipeDraftInstall" && Array.isArray(args[1]?.botIds)) {
      if (args[1].botIds.some(id => hostOfId(id) !== hostId)) return { kind: "unavailable", hostId, error: "Choose bots on this computer." };
      args = [args[0], { ...args[1], botIds: args[1].botIds.map(unscopeId) }];
    } else if (name === "nodeShareProject") {
      const project = parseScopedId(args[0]);
      if (project && project.hostId !== hostId) return { kind: "unavailable", hostId, error: "The project is on another computer." };
      if (project) args = [project.rawId, args[1]];
    }
    if (hasText(hostId) && hostId !== LOCAL_HOST_ID) {
      if (Array.isArray(availableHostIds) && !availableHostIds.includes(hostId)) {
        return { kind: "unavailable", hostId, error: "That computer is not connected." };
      }
      return { kind: "remote", hostId, name, args };
    }
    return { kind: "local", args };
  }
  if (name === "routerStatus" || name === "setRouter" || name === "decisionModels" || name === "providerConfigure") {
    if (hasText(settingsHost) && settingsHost !== LOCAL_HOST_ID) {
      return { kind: "remote", hostId: settingsHost, name, args };
    }
    return { kind: "local", args };
  }

  // Inspect arguments for any scoped entity ID.
  for (const arg of args) {
    const found = findHostInValue(arg);
    if (found) {
      return { kind: "remote", hostId: found, name, args: unscopeValueForHost(args, found) };
    }
  }

  // Host-scoped calls without an entity ID follow the selected settings host (default: local).
  if (HOST_SCOPED_CALLS.has(name) && hasText(settingsHost) && settingsHost !== LOCAL_HOST_ID) {
    return { kind: "remote", hostId: settingsHost, name, args };
  }

  return { kind: "local", args };
}

/**
 * Diffs a remote host's previous and next parts to extract newly arrived requests (approvals,
 * questions, secure inputs) and newly completed/failed runs so desktop notifications can alert
 * the user across all connected hosts without switching hosts.
 */
export function diffRemoteNotifications(prev, next, { hostId, hostName }) {
  const events = [];
  if (!next || typeof next !== "object") return events;
  const s = (id) => (hasText(id) ? scopeId(hostId, id) : id);
  const bots = Array.isArray(next.bots) ? next.bots : [];
  const chats = Array.isArray(next.chats) ? next.chats : [];
  const botById = new Map(bots.map((b) => [b.id, b]));
  const chatById = new Map(chats.map((c) => [c.id, c]));

  // Only emit deltas after we have received an initial snapshot from this host,
  // so connecting to a host doesn't flood desktop notifications with old history.
  if (!prev) return events;

  const remoteNotifications = next.settings?.notifications;
  const prevReqIds = new Set((prev.live?.requests ?? []).map((r) => r.id));
  for (const req of next.live?.requests ?? []) {
    if (!req?.id || prevReqIds.has(req.id)) continue;
    const bot = botById.get(req.botId);
    const chat = chatById.get(req.chatId);
    events.push({
      type: "request",
      hostId,
      hostName,
      remoteNotifications,
      bot: bot ? { ...bot, id: s(bot.id) } : { id: s(req.botId), name: hostName || "Botkins" },
      chat: chat ? { ...chat, id: s(chat.id), botId: s(chat.botId) } : undefined,
      request: {
        ...req,
        id: s(req.id),
        chatId: s(req.chatId),
        botId: s(req.botId),
      },
    });
  }

  const prevRuns = new Map((prev.runs ?? []).map((r) => [r.id, r]));
  for (const run of next.runs ?? []) {
    if (!run?.id || run.status === "Working" || run.status === "Stopped") continue;
    const before = prevRuns.get(run.id);
    // Emit when a previously Working run finishes, or a brand-new finished run arrives.
    if (before && before.status !== "Working") continue;
    const chat = chatById.get(run.chatId);
    const bot = botById.get(run.botId ?? chat?.botId);
    const syntheticChat = chat
      ? {
          ...chat,
          id: s(chat.id),
          botId: s(chat.botId),
          messages: chat.last
            ? [{ role: chat.last.role, text: chat.last.text, runId: run.id }]
            : [],
        }
      : { id: s(run.chatId), botId: s(run.botId), title: run.title, messages: [] };
    events.push({
      type: "turn",
      hostId,
      hostName,
      remoteNotifications,
      // Host preference lists use the original ID, not the desktop's scoped route.
      remoteBotId: run.botId ?? chat?.botId,
      bot: bot ? { ...bot, id: s(bot.id) } : { id: s(run.botId), name: hostName || "Botkins" },
      chat: syntheticChat,
      run: {
        ...run,
        id: s(run.id),
        chatId: s(run.chatId),
        botId: s(run.botId),
        ...(run.delivery?.chatId && { delivery: { ...run.delivery, chatId: s(run.delivery.chatId) } }),
      },
    });
  }

  return events;
}
