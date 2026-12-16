// A person's Main chat has one public chat id for the life of the bot. Its provider
// conversations can come and go independently. Ordinary chats never acquire this mark.
import { randomUUID } from "node:crypto";

export function makeMainChat(botId, person = "owner") {
  return {
    id: randomUUID(), botId, ...(person !== "owner" && { createdBy: person }),
    main: true, title: "Main chat", time: 0, createdAt: Date.now(), messages: [], established: false,
  };
}

/** Preserve every existing thread and add a private Main chat for each bot's creator and previous correspondents. */
export function migrateMainChats(bots, chats) {
  const missing = new Map(bots.map(bot => [bot.id, new Set([bot.createdBy ?? "owner"])]));
  for (const chat of chats) {
    if (!chat.botIds && !chat.temporary && !chat.helper)
      missing.get(chat.botId)?.add(chat.createdBy ?? "owner");
  }
  for (const chat of chats) if (chat.main) missing.get(chat.botId)?.delete(chat.createdBy ?? "owner");
  for (const [botId, people] of missing) for (const person of people) chats.push(makeMainChat(botId, person));
}

export function findMainChat(chats, botId, person) {
  return chats.find(c => c.main && c.botId === botId && (c.createdBy ?? "owner") === person);
}

// These belong to the conversation the bot is continuing. The address, recipient,
// model choice, chat flags, schedules and work history remain attached to the chat.
const forkFields = ["messages", "sessionId", "sessionProvider", "sessionFolder", "sessions", "established", "forkContext", "restartSession",
  "context", "compacted", "posted", "helpers", "todos", "chatGoal", "planApplied", "planModel", "planning", "acceptedPlan", "canvasClear"];

// Keep a contiguous suffix so paging, search hits and reactions use their original indices.
export function changeCanvas(chat, action, runs, requests, decisions = []) {
  if (!chat.main) throw new Error("Choose a Main chat.");
  if (action === "show") {
    delete chat.canvasClear;
    return;
  }
  const open = new Set(runs.filter(r => r.chatId === chat.id && r.status === "Working").map(r => r.id));
  for (const request of requests) if (request.chatId === chat.id && request.runId) open.add(request.runId);
  const first = chat.messages.findIndex(m => m.voicePartial || open.has(m.runId ?? m.steeredRunId ?? m.answer?.runId));
  let before = first < 0 ? chat.messages.length : first;
  // A finished turn can still hold an approval. Keep the card and its surrounding turn.
  for (const decision of decisions) if (Number.isInteger(decision.at)) before = Math.min(before, decision.at);
  const owner = chat.messages[before]?.runId;
  if (owner) while (before && chat.messages[before - 1].runId === owner) before--;
  if (before) chat.canvasClear = { before, at: Date.now() };
}

/** What a Main chat shows where its context was cleared. */
export const CONTEXT_CLEARED = "Context cleared. The bot starts fresh from here; the messages above stay for you.";

/**
 * Clears what the bot carries into its next turn and keeps the conversation on screen, in the same
 * chat: the next turn opens a new provider session that starts after this point (mainTranscript reads
 * from `compacted.through`). A Main chat never looks new because of it.
 */
function clearMainContext(chat) {
  if (chat.messages.length) chat.messages.push({ role: "command", plain: true, time: Date.now(), text: CONTEXT_CLEARED });
  chat.compacted = { text: "", through: chat.messages.length };
  chat.restartSession = true;
  for (const key of ["forkContext", "context", "posted", "todos", "chatGoal", "planApplied", "planModel", "planning", "acceptedPlan"]) delete chat[key];
  chat.time = Date.now();
}

/**
 * Archiving or deleting is the only way a person's Main chat changes. An archived one becomes an
 * ordinary chat with its messages, so it can never compete with the Main chat made next.
 */
export function retireMainChat(chat) {
  delete chat.canvasClear;
  delete chat.main;
  delete chat.activeFork;
  delete chat.forks;
  if (!chat.titleSet) chat.title = "Earlier Main chat";
}

/**
 * Changes a Main chat's context in place. Only "reset" is left: a fork is a new chat (Workspace.forkChat),
 * never a second conversation kept inside the Main chat. A Main chat that holds forks from before can
 * still "switch" back to one of them, so nothing it kept is lost.
 */
export function changeMainContext(chat, action, value) {
  if (!chat.main) throw new Error("Choose a Main chat.");
  if (action === "reset") return clearMainContext(chat);
  if (action === "fork") throw new Error("A fork is a new chat now: fork from the message instead.");
  if (action !== "switch") throw new Error("Choose reset.");
  if (!chat.forks?.some(fork => fork.id === value)) throw new Error("Choose a fork of this Main chat.");
  if (value === chat.activeFork) return;
  const next = chat.savedForks?.[value];
  if (!next) throw new Error("This fork is no longer available.");
  const held = {};
  for (const key of forkFields) {
    if (Object.hasOwn(chat, key)) held[key] = chat[key];
    delete chat[key];
  }
  (chat.savedForks ??= {})[chat.activeFork] = held;
  delete chat.savedForks[value];
  Object.assign(chat, next, { activeFork: value, time: Date.now() });
}

/** Inactive transcripts stay in the workspace file. Clients get the fork picker and the active conversation. */
export function visibleChat(chat) {
  if (!chat.main && !chat.sessions && !chat.savedForks) return chat;
  if (!chat.main) {
    // An earlier Main chat keeps its other forks' transcripts for its sessions' cleanup only.
    const { sessions: _sessions, savedForks: _forks, ...active } = chat;
    return active;
  }
  if (!(chat.savedForks || chat.compacted || chat.forkContext || chat.sessions)) return chat;
  const { savedForks, compacted, forkContext, sessions, ...active } = chat;
  return active;
}

/** All conversations for provider session adoption, release and deletion. */
export function conversations(chat) {
  return [chat, ...Object.values(chat.savedForks ?? {}).map(fork => ({ id: chat.id, botId: chat.botId, ...fork }))];
}
