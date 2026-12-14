export const clearExplanation = "Hide earlier messages on all your devices? The bot keeps its context. You can show the messages again.";
export const resetExplanation = "The bot will start a new session without the current conversation. Your messages stay here. You can’t undo this.";
export const archiveExplanation = (main: boolean) => main
  ? "This chat moves to Archived. Your next Main chat will be new. You can still open the archived chat."
  : "This chat moves to Archived. You can still open the archived chat.";

/** Only the renderer reads this suffix. Never change the store, provider transcript or search indices. */
export function canvasPage<T>(messages: T[], from: number, before = 0) {
  const skip = Math.min(messages.length, Math.max(0, before - from));
  return { messages: skip ? messages.slice(skip) : messages, from: from + skip, skip };
}

export function clearedLabel(at: number) {
  return "Cleared · " + new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
