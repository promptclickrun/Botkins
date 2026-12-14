export const clearExplanation = "Hide earlier messages on all your devices? Your bot keeps its context. You can show the messages again.";

/** Only the renderer reads this suffix. Never change the store, provider transcript or search indices. */
export function canvasPage<T>(messages: T[], from: number, before = 0) {
  const skip = Math.min(messages.length, Math.max(0, before - from));
  return { messages: skip ? messages.slice(skip) : messages, from: from + skip, skip };
}

export function clearedLabel(at: number) {
  return "Cleared · " + new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
