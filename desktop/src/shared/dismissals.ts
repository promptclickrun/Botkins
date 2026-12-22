// What the person put aside under "Needs you", on this device and for the rest of its day.
//
// Only the decision's own identity is kept (decisionRef in inboxDecisions.ts, or a fingerprint of it):
// whose it is, on which computer, and which round of it. So a new or changed prompt is a new one and
// shows, and nothing here can answer, assign, read or wake anything.

export type Dismissed = { day: number; refs: string[] };

/** The saved refs that still count: today's. Anything unreadable hides nothing. */
export function dismissedRefs(saved: unknown, day: number): Set<string> {
  const { day: kept, refs } = (saved ?? {}) as Partial<Dismissed>;
  return new Set(kept === day && Array.isArray(refs) ? refs.filter((ref) => typeof ref === "string") : []);
}

/** The latest saved choice with these put aside, or brought back. Yesterday's go. */
export function withDismissals(saved: unknown, day: number, refs: readonly string[], hide: boolean): Dismissed {
  const next = dismissedRefs(saved, day);
  for (const ref of refs) if (hide) next.add(ref);
  else next.delete(ref);
  return { day, refs: [...next] };
}

/** How long Undo stays. After it, "Restore dismissed" brings them back. */
export const UNDO_MS = 10_000;
/** Both apps say what a dismissal did, since the bot still waits. */
export const DISMISSED_LINE = "Hidden on this device for today. It still waits for you.";
