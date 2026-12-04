// Shift+Click selection in the chat list (src/Pages.tsx): which chats a bulk Archive or Delete
// acts on. Pure, so tests import it under Node.

export type SelectableChat = { id: string; pinned?: boolean };

export type SkipReason = "pinned" | "busy";

export type BulkSplit<T extends SelectableChat> = {
  /** The chats the action runs on, in selection order. */
  targets: T[];
  /** Selected chats left alone, and why. */
  skipped: { chat: T; reason: SkipReason }[];
};

/** Why a chat can't be bulk-cleaned, or undefined when it can. A pinned chat is kept on purpose; a running turn would be cut off. */
export function skipReason(chat: SelectableChat, busy: (id: string) => boolean): SkipReason | undefined {
  if (chat.pinned) return "pinned";
  if (busy(chat.id)) return "busy";
  return undefined;
}

/** Splits the selected chats into the ones a bulk action runs on and the ones it skips. Ids no longer in `chats` drop. */
export function splitBulkSelection<T extends SelectableChat>(
  chats: readonly T[],
  selected: Iterable<string>,
  busy: (id: string) => boolean,
): BulkSplit<T> {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const out: BulkSplit<T> = { targets: [], skipped: [] };
  for (const id of new Set(selected)) {
    const chat = byId.get(id);
    if (!chat) continue;
    const reason = skipReason(chat, busy);
    if (reason) out.skipped.push({ chat, reason });
    else out.targets.push(chat);
  }
  return out;
}

/** The line under the cleanup bar's count: what a bulk action will leave alone. */
export function skippedLine(skipped: { reason: SkipReason }[]): string {
  const pinned = skipped.filter((s) => s.reason === "pinned").length;
  const busy = skipped.length - pinned;
  const parts = [pinned && `${pinned} pinned`, busy && `${busy} running`].filter(Boolean);
  return parts.length ? `Skips ${parts.join(" and ")}` : "";
}

/** Shift+Click toggles one chat in the selection. */
export function toggleSelected(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}
