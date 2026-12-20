// Evidence is rebuilt from the bot's current, permitted sources at each wake. Only
// the bounded packet for a running check and fingerprints for deduplication are saved.
import { canUseProject } from "./access.mjs";
import { isShowing } from "./board.mjs";
import { memberCanSpaces } from "./team-turn.mjs";
import { profileContext, readProfile } from "./bot-profile-files.mjs";
import { isPreciseLocationText } from "./continuity-guard.mjs";
import { canBotSeeEntry, isLiveEntry, readAllBankEntries } from "./memory-tier.mjs";
import { readOwnerProactiveContext } from "./continuity-context.mjs";
import { readFeedTaste } from "./feed-upkeep.mjs";
import { digest, skillCatalog } from "./proactive-learning.mjs";

/** How long after a conversation's last message the check leaves it alone. */
export const LIVE_CHAT = 30 * 60_000;

// Keep search hits off the recovery checkpoint. Only carry the snippets this
// turn actually retrieved, never a vault dump or an automatic remote query.
const recall = new WeakMap();
export function withRecall(tool, check) {
  if (tool.name !== "memory_search" && tool.name !== "wiki_search") return tool;
  return { ...tool, handler: async (...args) => {
    const output = await tool.handler(...args);
    let data;
    try { data = typeof output === "string" ? JSON.parse(output) : output; } catch { return output; }
    const hits = recall.get(check) ?? new Set();
    for (const hit of data?.results ?? data?.pages ?? []) {
      const text = hit.text ?? hit.snippet;
      if (typeof text === "string" && !isPreciseLocationText(text)) hits.add(text);
    }
    recall.set(check, hits);
    return output;
  } };
}

function workingNotes(ws, bot) {
  const active = ws.tasks.all.filter((t) => !["archived", "done"].includes(t.status) && ws.notes.own(bot, t));
  const tasks = new Set(active.map((t) => t.id));
  const projects = new Set(active.map((t) => t.projectId).filter(Boolean));
  for (const chat of ws.state.chats) if (chat.botId === bot.id && chat.projectId && !chat.archived && !chat.temporary &&
      !chat.createdBy && !ws.chatPeople(chat.id).invited.length) projects.add(chat.projectId);
  return ws.notes.list.filter((note) => !note.resolved && (note.taskId ? tasks.has(note.taskId) : projects.has(note.projectId)) &&
    ws.notes.reads(bot, note, {}) && !isPreciseLocationText(note.text)).map((note) => ws.notes.view(note)).reverse();
}

// A conversation can settle an issue even before it goes quiet enough to trigger a wake.
export function currentContext(ws, botId, person) {
  return personalEvidence(ws, botId, person, { includeActive: true });
}

export function decisionProfile(ws, bot) {
  return [bot.instructions, profileContext(ws, bot.id)].filter(Boolean).join("\n");
}

export function decisionContext(ws, bot, check, gate, { deciding = false, recommendations,
  learning = ws.learningPolicy?.enabled ? ws.proactive.learningFor(bot.id, check, gate) : gate.learning } = {}) {
  const owner = check.person === "owner";
  const training = !ws.learningPolicy?.enabled || ws.proactive.trainingAllowed(bot.id, check);
  const history = training ? learning?.history ?? [] : [];
  const recipes = skillCatalog(history).filter((r) => r.up || r.down).map(({ label, sources, up, down }) => ({
    label: ws.learningPolicy?.enabled ? sources.join(' + ') : label, up, down,
  }));
  const outcomes = gate.log.filter((l) => l.outcome === "alerted" || l.outcome === "held").map((l) => {
    const row = history.find((h) => h.runId === l.runId);
    const alert = gate.alerts?.find((a) => a.runId === l.runId);
    const item = alert?.itemId && ws.state.board.find((i) => i.id === alert.itemId);
    // In the rolling path the delivery projection owns the fact and outcome.
    // Keep distinct feedback and holds, never another window of first lines.
    if (recommendations && l.outcome === "alerted") {
      if (!row?.vote && !row?.method && !l.method) return null;
      return { at: l.at, outcome: l.outcome, method: ws.learningPolicy?.enabled ? undefined : row?.method ?? l.method, vote: row?.vote,
        ...(!ws.learningPolicy?.enabled && item?.reason && row?.vote && !isPreciseLocationText(item.reason) && { feedback: item.reason }) };
    }
    return { at: l.at, outcome: l.outcome, said: recommendations ? undefined : l.said, reason: l.outcome === "held" ? l.detailCode ?? l.reason : undefined,
      ...(alert?.result && { result: alert.result }), ...(item && { status: item.status }),
      ...(!ws.learningPolicy?.enabled && item?.reason && row?.vote && !isPreciseLocationText(item.reason) && { feedback: item.reason }),
      method: ws.learningPolicy?.enabled ? undefined : row?.method ?? l.method, vote: row?.vote,
      ...(row?.response && { response: row.response }), chosen: alert?.chosen, until: alert?.until };
  }).filter(Boolean);
  const personal = deciding && ws.proactive.config(bot.id).watch.includes("context") ? currentContext(ws, bot.id, check.person) : check.evidence.filter((e) => e.kind !== "signal");
  const context = { recipes, outcomes, personal: personal.map(({ kind, text }) => ({ kind, text })) };
  if (recommendations?.length) context.recent = recommendations;
  if (!owner) return context;
  const chat = ws.proactive.routine(bot.id, check.person)?.chat;
  const enabled = (name) => ["always", "deferred"].includes(ws.policyFor(bot, chat, { proactive: true }, null, name));
  const { preferences, partsOff, synthesis, people } = readOwnerProactiveContext(ws, bot.id);
  Object.assign(context, { preferences, partsOff, synthesis, people, feedTaste: training ? readFeedTaste(ws, bot.id).trim() : '', notes: enabled("note_list") ? workingNotes(ws, bot) : [] });
  if (deciding) {
    context.profile = decisionProfile(ws, bot);
    const memory = new Set(ws.memory.entries(bot.id).filter((line) => !isPreciseLocationText(line)));
    if (enabled("memory_search")) {
      // One scan for the entire batch, before ranking. The search UI's recent
      // results cap would drop an old standing rule before it could compete.
      for (const entry of readAllBankEntries(ws.dir)) {
        if (isLiveEntry(entry) && canBotSeeEntry(ws, bot.id, entry) && !isPreciseLocationText(entry.text)) memory.add(entry.text);
      }
    }
    context.memory = [...memory];
    context.recall = [...(recall.get(check) ?? [])];
  }
  return context;
}

export function fact(kind, origin, value, at, source) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 550);
  const id = kind + "-" + digest(origin + "\n" + text);
  return { id, kind, key: id, text, ...(Number.isFinite(at) && Math.abs(at) <= 8.64e15 && { at }), ...(source && { source }) };
}

export function personalEvidence(ws, botId, person, { includeActive = false } = {}) {
  const facts = [];
  const pushFact = (item) => {
    if (item && item.text && !isPreciseLocationText(item.text)) facts.push(item);
  };
  if (person === "owner") {
    // Both files are per bot on this computer and have no per-member provenance.
    const memEntries = ws.memory.entries(botId).slice(-24);
    memEntries.forEach((note, idx) => {
      pushFact(fact("memory", botId, note, undefined, { type: "legacy", file: "MEMORY.md", line: idx + 1, botId }));
    });
    try {
      const userLines = readProfile(ws, botId, "USER.md").split("\n");
      const kept = [];
      userLines.forEach((raw, idx) => {
        if (raw.trim() && !raw.startsWith("#") && !isPreciseLocationText(raw)) kept.push({ text: raw, line: idx + 1 });
      });
      for (const entry of kept.slice(-8)) {
        pushFact(fact("memory", botId, entry.text, undefined, { type: "legacy", file: "USER.md", line: entry.line, botId }));
      }
    } catch {
      // An unreadable optional profile must not prevent checks of other sources.
    }
  }
  const bot = ws.bot(botId);
  const now = Date.now();
  if (person === "owner" || memberCanSpaces(person, ws.teamOf(), "view")) {
    const goals = ws.state.spaces.find((s) => s.builtin === "goals" && (s.createdBy ?? "owner") === person);
    if (goals) {
      const open = ws.state.board.filter((i) => i.spaceId === goals.id && i.botId === botId && i.kind === "goal" && isShowing(i, now));
      open.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      for (const item of open.slice(0, 4)) {
        const due = Number.isFinite(item.deadlineAt) && Math.abs(item.deadlineAt) <= 8.64e15 ? `Due: ${new Date(item.deadlineAt).toISOString()}.` : "";
        const progress = item.progressCount ? `Progress entries: ${item.progressCount}.` : "";
        const text = [item.title, due, progress, item.body].filter(Boolean).join(" ");
        pushFact(fact("goal", item.id, text, item.updatedAt, { type: "derived", from: [item.id] }));
      }
    }
  }
  // A reply only travels with the person's own interactive turn. Assistant messages
  // posted by routines, including this agent's own delivered suggestions, have no such pair.
  const chats = ws.state.chats.filter((chat) => {
    if (chat.botId !== botId || (chat.createdBy ?? "owner") !== person) return false;
    if (chat.botIds || chat.temporary || chat.helper || chat.panelId || chat.forkedFrom || chat.schedules?.some((s) => s.routine)) return false;
    return !chat.projectId || canUseProject(ws.state, bot, chat.projectId);
  }).sort((a, b) => b.time - a.time);
  const runs = new Map(ws.state.runs.map((r) => [r.id, r]));
  let used = 0;
  for (const chat of chats) {
    if (ws.chatPeople(chat.id).invited.length) continue;
    // A conversation the person is still in belongs to that chat's turn: the check waits until it goes quiet.
    if (!includeActive && now - (chat.messages.findLast(m => !m.proactiveRunId)?.time ?? 0) < LIVE_CHAT) continue;
    const baseOffset = Math.max(0, chat.messages.length - 24);
    const tail = chat.messages.slice(-24);
    const recent = tail
      .map((m, i) => ({ m, index: baseOffset + i }))
      .filter(({ m }) => {
        // A marked message is a bot's or an outside agent's, never this person's own interactive turn.
        if (m.role !== "user" || m.from || m.answer || !m.text?.trim() || (m.author?.memberId ?? "owner") !== person) return false;
        const id = m.runId ?? m.steeredRunId;
        const run = runs.get(id);
        return !id || ((run?.status === "Completed" || (includeActive && run?.status === "Working")) && !run.proactive && run.scheduleId == null && !run.taskId && !run.panelId);
      });
    if (!recent.length) continue;
    for (const { m: message, index } of recent.slice(-2)) {
      const id = message.runId ?? message.steeredRunId;
      const reply = id && tail.findLast((m) => m.runId === id && m.role === "assistant" && !m.interim);
      const text = reply?.text ? "Person: " + message.text.slice(0, 280) + " / Earlier bot reply: " + reply.text.slice(0, 220) : message.text;
      if (ws.proactive?.recommendations?.unsafeReply(chat, person, index, text)) continue;
      const source = Number.isFinite(message.time) && message.time > 0
        ? { type: "chat", chatId: chat.id, message: index, messageTime: message.time, botId, ...(id && { runId: id }) }
        : undefined;
      pushFact(fact("chat", chat.id, text, message.time, source));
    }
    if (!includeActive && ++used === 6) break;
  }
  return [...new Map(facts.map((e) => [e.id, e])).values()];
}
