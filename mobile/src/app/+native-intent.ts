import { launchOpen, whenLaunchOpen } from "@/state/launchGate";
import { recipeIntent } from "@/features/market/recipeIntent";
import { redirectSystemPath as demoIntent } from "@/features/pair/demoIntent";

/** Marketplace pages that are gone. A link to one opens the Marketplace, not the missing-page screen. */
const GONE = /^(?:botkins:\/\/\/?|\/)?market\/(?:skills|pi)(?:[/?#]|$)/i;

export function redirectSystemPath(input: { path: string; initial: boolean }) {
  const path = GONE.test(input.path) ? "/market" : recipeIntent(input.path) ?? demoIntent(input);
  // The router keeps the link that started the app until the pages mount. A later one waits for them here.
  return input.initial || launchOpen() ? path : whenLaunchOpen().then(() => path);
}
