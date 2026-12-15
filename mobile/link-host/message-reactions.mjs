export function setReaction(message, emoji, actor, writeId) {
  const clear = emoji === "" && !actor.startsWith("bot:");
  if (!clear && (typeof emoji !== "string" || emoji.length > 64 || !/^(?:\p{RGI_Emoji}|\p{Extended_Pictographic})$/v.test(emoji) || emoji.trim() !== emoji))
    throw new Error("Choose one emoji to react.");
  if (writeId !== undefined) {
    const match = typeof writeId === "string" && /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):([1-9]\d{0,15})$/i.exec(writeId);
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error("Invalid reaction write ID.");
    const key = actor + ":" + match[1].toLowerCase();
    const sequence = Number(match[2]);
    // Keep the cursor even for a clear or a repeated choice that overtook an earlier write.
    if ((message.reactionCursors?.[key] ?? 0) >= sequence) return "stale";
    (message.reactionCursors ??= {})[key] = sequence;
  }
  if ((message.reactions?.find(r => r.actor === actor)?.emoji ?? "") === emoji) return "unchanged";
  const others = (message.reactions ?? []).filter((reaction) => reaction.actor !== actor);
  message.reactions = clear ? others : [...others, { actor, emoji }];
  return "changed";
}
