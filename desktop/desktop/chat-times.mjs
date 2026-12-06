// When a chat was made (`createdAt`, set once) and when its last turn ended (`completedAt`, set
// only as a turn ends): the Threads list's order on the desktop app and the phone
// (src/shared/threadsOrder.ts). Chats saved before these fields get them once, at load, from what
// the workspace already holds.

/**
 * Fills `createdAt` and `completedAt` on chats that lack them. `createdAt` is the earliest of the
 * chat's message times, its runs' start times and its `time`. `completedAt` is the latest finish
 * of its runs, else its `time`. A chat that has them is left as it is.
 */
export function backfillChatTimes(chats, runs = []) {
  const started = new Map();
  const finished = new Map();
  for (const run of runs ?? []) {
    if (!run || typeof run.chatId !== "string") continue;
    if (Number.isFinite(run.time)) started.set(run.chatId, Math.min(started.get(run.chatId) ?? Infinity, run.time));
    if (Number.isFinite(run.finished)) finished.set(run.chatId, Math.max(finished.get(run.chatId) ?? -Infinity, run.finished));
  }
  for (const chat of chats ?? []) {
    if (!chat || typeof chat !== "object") continue;
    const time = Number.isFinite(chat.time) ? chat.time : 0;
    if (!Number.isFinite(chat.createdAt)) {
      let first = started.get(chat.id) ?? Infinity;
      for (const message of chat.messages ?? []) if (Number.isFinite(message?.time) && message.time < first) first = message.time;
      // A main chat keeps time 0 until its first turn; its own earliest record stands in then.
      const created = Math.min(first, time || Infinity);
      chat.createdAt = Number.isFinite(created) ? created : time;
    }
    if (!Number.isFinite(chat.completedAt)) {
      const done = finished.get(chat.id);
      chat.completedAt = Number.isFinite(done) ? Math.max(done, 0) : time;
    }
  }
}
