// Evidence is rebuilt from the bot's current, permitted sources at each wake. Only
// the bounded packet for a running check and fingerprints for deduplication are saved.
import { canUseProject } from "./access.mjs";
import { isShowing } from "./board.mjs";
import { memberCanSpaces } from "./team-turn.mjs";
import { readProfile } from "./bot-profile-files.mjs";
import { isPreciseLocationText } from "./continuity-guard.mjs";
import { digest } from "./proactive-learning.mjs";

/** How long after a conversation's last message the check leaves it alone. */
export const LIVE_CHAT = 30 * 60_000;

export function fact(kind, origin, value, at, source) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 550);
  const id = kind + "-" + digest(origin + "\n" + text);
  return { id, kind, key: id, text, ...(Number.isFinite(at) && Math.abs(at) <= 8.64e15 && { at }), ...(source && { source }) };
}

export function personalEvidence(ws, botId, person) {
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
    if (now - (chat.messages.at(-1)?.time ?? 0) < LIVE_CHAT) continue;
    const baseOffset = Math.max(0, chat.messages.length - 24);
    const tail = chat.messages.slice(-24);
    const recent = tail
      .map((m, i) => ({ m, index: baseOffset + i }))
      .filter(({ m }) => {
        // A marked message is a bot's or an outside agent's, never this person's own interactive turn.
        if (m.role !== "user" || m.from || m.answer || !m.text?.trim() || (m.author?.memberId ?? "owner") !== person) return false;
        const id = m.runId ?? m.steeredRunId;
        const run = runs.get(id);
        return !id || (run?.status === "Completed" && !run.proactive && run.scheduleId == null && !run.taskId && !run.panelId);
      });
    if (!recent.length) continue;
    for (const { m: message, index } of recent.slice(-2)) {
      const id = message.runId ?? message.steeredRunId;
      const reply = id && tail.findLast((m) => m.runId === id && m.role === "assistant" && !m.interim);
      const text = reply?.text ? "Person: " + message.text.slice(0, 280) + " / Earlier bot reply: " + reply.text.slice(0, 220) : message.text;
      const source = Number.isFinite(message.time) && message.time > 0
        ? { type: "chat", chatId: chat.id, message: index, messageTime: message.time, botId, ...(id && { runId: id }) }
        : undefined;
      pushFact(fact("chat", chat.id, text, message.time, source));
    }
    if (++used === 6) break;
  }
  return [...new Map(facts.map((e) => [e.id, e])).values()];
}
