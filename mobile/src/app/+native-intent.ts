import { recipeIntent } from "@/features/market/recipeIntent";
import { redirectSystemPath as demoIntent } from "@/features/pair/demoIntent";

/** Marketplace pages that are gone. A link to one opens the Marketplace, not the missing-page screen. */
const GONE = /^(?:botkins:\/\/\/?|\/)?market\/(?:skills|pi)(?:[/?#]|$)/i;

export function redirectSystemPath(input: { path: string; initial: boolean }) {
  if (GONE.test(input.path)) return "/market";
  return recipeIntent(input.path) ?? demoIntent(input);
}
