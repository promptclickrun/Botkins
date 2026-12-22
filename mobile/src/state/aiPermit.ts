// The last check before anything leaves this phone for an AI provider: every link the app opens asks
// it (src/state/link.ts), so a sender that forgets to look at the choice still sends nothing.
import { LinkError } from "@/link/client";
import { AI_OFF_ERROR, carriesToAI } from "../../link-host/ai-sharing.mjs";
import { aiAllowed, authorizeAI } from "./aiChoice";

/** Rejects a call that would reach an AI provider while AI sharing is off. */
export function permitAI(method: string, args: readonly unknown[]): Promise<void> | void {
  if (aiAllowed() || !carriesToAI(method, args)) return;
  return requireAI();
}

/** For work of several steps: before the first one, so nothing is left half done. */
export async function requireAI(): Promise<void> {
  if (!(await authorizeAI())) throw new LinkError("remote", AI_OFF_ERROR);
}
