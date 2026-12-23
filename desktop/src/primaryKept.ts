// What this window last knew of the person's primary bot, so a missing one can be noticed and a
// replacement offered (src/face/PrimaryNotice.tsx). Kept per computer and person: switching computers
// is not a missing bot. The rules are in shared/botSpace.ts.
import type { KeptPrimary } from "./shared/botSpace";
import { memberTeam } from "./teamAccess";
import type { Bot, State } from "./types";

const CHANGED = "botkins-primary-kept";

export function primaryKey(state: State): string {
  const host = state.remote?.unified ? "unified" : state.remote?.using?.id ?? "local";
  return `botkins.primary.v1:${host}:${memberTeam(state)?.me.memberId ?? "owner"}`;
}
/** The stored text, which is the same string until it changes. */
export const keptText = (key: string) => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};
export function parseKept(text: string): KeptPrimary | null {
  try {
    const kept = JSON.parse(text || "null") as KeptPrimary | null;
    return kept && typeof kept.id === "string" && typeof kept.name === "string" ? kept : null;
  } catch {
    return null;
  }
}
export function keepAs(key: string, bot: Pick<Bot, "id" | "name" | "hostId">) {
  try {
    localStorage.setItem(key, JSON.stringify({ id: bot.id, name: bot.name, ...(bot.hostId && { hostId: bot.hostId }) }));
  } catch {
    /* a convenience of this window only */
  }
  window.dispatchEvent(new Event(CHANGED));
}
export function onKept(fn: () => void) {
  window.addEventListener(CHANGED, fn);
  return () => window.removeEventListener(CHANGED, fn);
}
