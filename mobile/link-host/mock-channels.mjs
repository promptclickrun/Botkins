// The demo computer's channels ("channel-work-v1"), made up: what desktop/desktop/channel-work.mjs and
// channel-repo.mjs answer, with no git and no GitHub. Its repositories show each state a phone has to draw:
//   demo/website  has main and syncs            demo/legacy   has no main, so the owner chooses a branch
//   demo/empty    has no branch at all          demo/offline  can't be reached, so a sync pauses
import { randomUUID } from "node:crypto";
import { repositoryName } from "./project-folders.mjs";
import { validateTopicChannel } from "./topic-channels.mjs";

const BRANCHES = { "demo/legacy": ["develop", "master"], "demo/empty": [] };
const SYNC_MS = 600;
const MIN = 60_000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const words = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new Error("Give " + what + " of up to " + max + " characters.");
  return value.trim();
};

/** What the demo's Website channel starts with: goals by a person and a bot, a Lead, and a repository with one conflict. */
export function demoChannel(at) {
  const mira = { kind: "bot", id: "bot-mira", name: "Mira" };
  return {
    channel: { botIds: ["bot-mira", "bot-patch"] },
    coordinator: { botId: "bot-mira" },
    goals: [
      { id: "g-launch", text: "Ship the pricing page before launch week", done: false, author: { kind: "person", id: "owner", name: "You" }, createdAt: at - 600 * MIN, updatedAt: at - 90 * MIN, updatedBy: mira },
      { id: "g-speed", text: "Score 90 or more on mobile Lighthouse", done: true, author: mira, createdAt: at - 500 * MIN, updatedAt: at - 60 * MIN },
    ],
    repo: {
      repository: "demo/website", base: "main", state: "paused", tip: "6bff0b4c2a1e9d8f7b6a5c4d3e2f1a0b9c8d7e6f", attachedAt: at - 900 * MIN, syncedAt: at - 45 * MIN, checkedAt: at,
      branches: [
        { chatId: "chat-job-plans", title: "Add tests for the pricing plans", botId: "bot-patch", branch: "botkins/add-tests-for-the-pricing", state: "synced", syncedAt: at - 45 * MIN, recheck: true },
        { chatId: "chat-job-lockfile", title: "Update the lockfile (clashes with main)", botId: "bot-mira", branch: "botkins/update-the-lockfile", state: "paused",
          pause: { reason: "conflict", message: "botkins/update-the-lockfile and origin/main changed the same lines.", fix: "Ask the Lead to resolve it, or resolve it yourself. Your branch is as it was.", at: at - 5 * MIN, files: ["package-lock.json"] } },
      ],
    },
  };
}

const projectOf = (mock, id) => mock.state.projects.find((p) => p.id === id);
const chatOf = (mock, project) => mock.state.chats.find((c) => c.id === project.channel?.chatId && c.topicChannel) ?? mock.state.chats.find((c) => c.projectChat && c.projectId === project.id);
function find(mock, ref) {
  const project = projectOf(mock, ref);
  if (project) return { project, chat: chatOf(mock, project) };
  const chat = mock.state.chats.find((c) => c.id === ref && (c.topicChannel || c.projectChat));
  if (!chat) throw new Error("This channel no longer exists.");
  const own = projectOf(mock, chat.projectId);
  return { project: own && chatOf(mock, own) === chat ? own : undefined, chat };
}
function view(mock, ref) {
  const { project, chat } = find(mock, ref);
  if (chat?.topicChannel) return { title: chat.title, purpose: chat.topicChannel.purpose, botIds: [...chat.botIds], leadId: chat.botIds[0] };
  const here = mock.state.chats.filter((c) => c.projectId === project.id).flatMap((c) => c.botIds ?? [c.botId]);
  const botIds = [...new Set(project.channel?.botIds ?? [project.coordinator?.botId, ...here])].filter((id) => mock.state.bots.some((b) => b.id === id && !b.hidden));
  const lead = project.coordinator?.botId;
  return { title: project.name, purpose: project.description ?? "", botIds, leadId: botIds.includes(lead) ? lead : botIds[0] ?? null };
}
function grow(mock, ref) {
  const { project, chat } = find(mock, ref);
  if (project) return project;
  const made = { id: randomUUID().slice(0, 8), name: chat.title, description: chat.topicChannel.purpose, folders: [], todos: [], channel: { chatId: chat.id }, createdAt: Date.now(), lastUsed: Date.now() };
  mock.state.projects.unshift(made);
  chat.projectId = made.id;
  return made;
}
const author = (mock) => ({ kind: "person", id: mock.caller?.id ?? "owner", name: !mock.caller || mock.caller.id === "owner" ? "You" : mock.caller.name });
/** The changes of each channel, newest first. They stay on the computer until asked for, as on a real one. */
const kept = (mock, id) => (mock.channelChanges ??= new Map()).get(id) ?? mock.channelChanges.set(id, []).get(id);
function record(mock, holder, entry) {
  if (!same(entry.before, entry.after)) kept(mock, holder.id).unshift({ id: randomUUID(), at: Date.now(), author: author(mock), ...entry });
}
function history(mock, ref) {
  const { project, chat } = find(mock, ref);
  return [...(project ? kept(mock, project.id) : []), ...(chat ? kept(mock, chat.id) : [])].sort((a, b) => b.at - a.at);
}

function update(mock, ref, patch = {}, base) {
  const { project, chat } = find(mock, ref);
  const now = view(mock, ref);
  const next = { ...now };
  for (const key of ["title", "purpose", "botIds", "leadId"]) if (patch[key] !== undefined) next[key] = patch[key];
  const changed = Object.keys(next).filter((key) => !same(next[key], now[key]));
  if (!changed.length) return now;
  if (base && changed.some((key) => key in base && !same(base[key], now[key]))) return { conflict: { current: now } };
  if (!Array.isArray(next.botIds) || !next.botIds.length || new Set(next.botIds).size !== next.botIds.length) throw new Error("Choose at least one bot for this channel.");
  if (now.leadId && !next.botIds.includes(now.leadId) && (patch.leadId === undefined || patch.leadId === now.leadId)) throw new Error("Choose a new Lead before you remove " + mock.bot(now.leadId).name + ".");
  if (next.leadId && !next.botIds.includes(next.leadId)) throw new Error("The Lead has to be one of the channel's bots.");
  if (next.botIds.some((id) => mock.bot(id).hidden)) throw new Error("Choose one of your bots.");
  if (chat?.topicChannel) {
    const ordered = [next.leadId, ...next.botIds.filter((id) => id !== next.leadId)];
    validateTopicChannel(ordered, next.title, next.purpose);
    mock.handlers.updateTopicChannel.call(mock, chat.id, ordered, next.title, next.purpose);
  } else {
    const title = words(next.title, 120, "the channel a name");
    if (typeof next.purpose !== "string" || next.purpose.length > 2000) throw new Error("Keep the description to 2,000 characters or fewer.");
    Object.assign(project, { name: title, description: next.purpose.trim() });
    if (chat) chat.title = title;
    if (changed.includes("botIds")) project.channel = { ...project.channel, botIds: [...next.botIds] };
    if (changed.includes("leadId") && next.leadId) project.coordinator = { ...project.coordinator, botId: next.leadId };
  }
  const pick = (from) => Object.fromEntries(changed.map((key) => [key, from[key]]));
  record(mock, project ?? chat, { what: "details", before: pick(now), after: pick(next) });
  return view(mock, ref);
}

function saveGoal(mock, ref, { id, text, done, base } = {}) {
  const project = mock.caller && mock.caller.id !== "owner" ? projectOf(mock, ref) : grow(mock, ref);
  if (!project) throw new Error("This channel no longer exists.");
  const goals = (project.goals ??= []);
  const by = author(mock);
  if (!id) {
    const goal = { id: randomUUID(), text: words(text, 500, "a goal"), done: done === true, author: by, createdAt: Date.now(), updatedAt: Date.now() };
    goals.push(goal);
    record(mock, project, { what: "goal", key: goal.id, before: null, after: { text: goal.text, done: goal.done } });
    return goal;
  }
  const goal = goals.find((g) => g.id === id);
  if (!goal) return { conflict: { current: null } };
  const before = { text: goal.text, done: goal.done };
  const next = { text: text === undefined ? goal.text : words(text, 500, "a goal"), done: done === undefined ? goal.done : done === true };
  if (same(before, next)) return goal;
  if (base !== undefined && base !== goal.updatedAt) return { conflict: { current: goal } };
  Object.assign(goal, next, { updatedAt: Math.max(Date.now(), goal.updatedAt + 1), updatedBy: by });
  record(mock, project, { what: "goal", key: id, before, after: next });
  return goal;
}
function removeGoal(mock, ref, id, base) {
  const { project } = find(mock, ref);
  const goal = project?.goals?.find((g) => g.id === id);
  if (!goal) return null;
  if (base !== undefined && base !== goal.updatedAt) return { conflict: { current: goal } };
  project.goals = project.goals.filter((g) => g !== goal);
  record(mock, project, { what: "goal", key: id, before: { text: goal.text, done: goal.done, author: goal.author, createdAt: goal.createdAt }, after: null });
  return null;
}
function setBrief(mock, project, text) {
  const before = project.brief?.text ?? "";
  const brief = mock.handlers.setProjectBrief.call(mock, project.id, text);
  record(mock, project, { what: "brief", before, after: brief.text });
  return brief;
}
function restore(mock, ref, entryId) {
  const entry = history(mock, ref).find((e) => e.id === entryId);
  if (!entry) throw new Error("That version is no longer kept.");
  if (entry.what === "details") return update(mock, ref, entry.before);
  const project = grow(mock, ref);
  if (entry.what === "brief") return setBrief(mock, project, entry.before ?? "");
  if (!entry.before) return removeGoal(mock, ref, entry.key);
  if (project.goals?.some((g) => g.id === entry.key)) return saveGoal(mock, ref, { id: entry.key, text: entry.before.text, done: entry.before.done });
  const { text, done } = entry.before;
  const back = { id: entry.key, text, done, author: entry.before.author ?? entry.author, createdAt: entry.before.createdAt ?? entry.at, updatedAt: Date.now(), updatedBy: author(mock) };
  (project.goals ??= []).push(back);
  record(mock, project, { what: "goal", key: back.id, before: null, after: { text, done } });
  return back;
}

/** A sync under way, then how it ended. The answer goes out first, as on a real computer. */
function sync(mock, project) {
  const { repo } = project;
  if (repo.state !== "syncing") {
    repo.state = "syncing";
    setTimeout(() => {
      if (project.repo !== repo) return;
      const at = Date.now();
      delete repo.pause;
      repo.checkedAt = at;
      if (repo.repository === "demo/offline")
        Object.assign(repo, { state: "paused", pause: { reason: "offline", message: "Couldn't reach GitHub.", fix: "Your work is safe here. Botkins tries again on its own, or choose Sync now.", at } });
      else {
        for (const branch of repo.branches) if (!branch.pause) Object.assign(branch, { state: "synced", syncedAt: at });
        Object.assign(repo, { tip: "0f1e2d3c4b5a69788796a5b4c3d2e1f001122334", syncedAt: at, state: repo.branches.some((b) => b.pause) ? "paused" : "synced" });
      }
      mock.changed();
    }, SYNC_MS * mock.speed).unref?.();
  }
  return structuredClone(repo);
}
const repoOf = (mock, ref) => {
  const project = grow(mock, ref);
  if (!project.repo) throw new Error("This channel has no repository.");
  return project;
};

/** The calls, run on the MockBackend as its other handlers are. */
export const channelHandlers = {
  "channelWork.repositories"() {
    return ["demo/website", "demo/legacy", "demo/offline", "demo/empty"];
  },
  "channelWork.grow"(ref) {
    return grow(this, ref).id;
  },
  "channelWork.update"(ref, patch, base) {
    return update(this, ref, patch, base);
  },
  "channelWork.saveGoal"(ref, input) {
    return saveGoal(this, ref, input);
  },
  "channelWork.removeGoal"(ref, id, base) {
    return removeGoal(this, ref, id, base);
  },
  "channelWork.saveBrief"(ref, text, base) {
    const project = grow(this, ref);
    if (base !== undefined && (base ?? null) !== (project.brief?.updatedAt ?? null)) return { conflict: { current: project.brief ?? { text: "" } } };
    return setBrief(this, project, text);
  },
  "channelWork.history"(ref) {
    return history(this, ref);
  },
  "channelWork.restore"(ref, entryId) {
    return restore(this, ref, entryId);
  },
  "channelWork.attachRepo"(ref, { repository, base } = {}) {
    const project = grow(this, ref);
    const name = repositoryName(repository);
    const branches = BRANCHES[name] ?? ["main"];
    if (!branches.includes(base ?? "main")) return { needsBase: true, branches };
    project.repo = { repository: name, base: base ?? "main", state: "waiting", attachedAt: Date.now(), branches: [] };
    return sync(this, project);
  },
  "channelWork.detachRepo"(ref) {
    const project = repoOf(this, ref);
    if (project.repo.state === "syncing") throw new Error("This channel is syncing. Try again in a moment.");
    delete project.repo;
    return null;
  },
  "channelWork.syncRepo"(ref) {
    return sync(this, repoOf(this, ref));
  },
  "channelWork.resolveConflict"(ref, chatId) {
    const project = repoOf(this, ref);
    const branch = project.repo.branches.find((b) => b.chatId === chatId);
    if (branch?.pause?.reason !== "conflict") throw new Error("This branch has no conflict to resolve.");
    const { leadId } = view(this, ref);
    if (!leadId) throw new Error("Choose a Lead for this channel first.");
    const id = "chat-" + randomUUID().slice(0, 8);
    this.state.chats.unshift({ id, botId: leadId, title: "Resolve " + branch.branch, projectId: project.id, time: Date.now(), createdAt: Date.now(), messages: [] });
    return id;
  },
};
