// Shared predicate for whether a chat is owned by a routine (desktop/routines.mjs).
// Matches routine chats, Proactive routine chats (proactive: true), and script routines.
// Never infers from title, and never matches ordinary chats a routine merely delivers into.
export function isRoutineChat(chat) {
  return !!chat?.schedules?.some((entry) => entry?.routine === true);
}

/**
 * Whether a chat has something new for the person. What a routine says lives with the routine, so its
 * own chat has something new only when a run of it was cut off (`unreadFor`).
 */
export function isUnread(chat) {
  return !!chat?.unread && (!isRoutineChat(chat) || chat.unreadFor === "interrupted");
}

/** Whether the lists leave a chat out until the person asks for routine chats. */
export function isQuietRoutineChat(chat) {
  return isRoutineChat(chat) && !isUnread(chat);
}
