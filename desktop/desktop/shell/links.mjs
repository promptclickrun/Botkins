// What the system asked the app to open (a `botkins://` link on the command line or from the
// system), held until the main window claims it, and what the window was given to prefill. The page
// takes each once, as it always did (`takeTeamJoin`, `takeOpenRecipe`, `takeOpenSpace`, `takePrefill`).
//
// Nothing of Electron is imported.
import { parseSpaceDeepLink } from "../link/a2ui.mjs";
import { parseJoinUrl } from "../remote/link-client.mjs";
import { recipeLinkFrom, studioLink, studioPreview } from "../recipe-link.mjs";

export const teamUrlFrom = (argv) => argv.find((value) => typeof value === "string" && parseJoinUrl(value));
export const spaceUrlFrom = (argv) => argv.find((value) => typeof value === "string" && parseSpaceDeepLink(value));

/**
 * @param options.argv       The command line this start had.
 * @param options.showMain   Brings the main window to the front, and opens it if it is closed.
 * @param options.sendMain   (channel, value, { evenWhileLoading }) → void. Told to the main window's page if there is one. A page that is still
 *                           loading hears it only when `evenWhileLoading`: otherwise it claims what is pending when it asks.
 */
export function createLinks({ argv = process.argv, showMain, sendMain }) {
  let pendingTeamJoin = teamUrlFrom(argv) ?? null;
  let pendingOpenSpace = parseSpaceDeepLink(spaceUrlFrom(argv)) ?? null;
  let pendingRecipe = recipeLinkFrom(argv) ?? null;
  let pendingPrefill = null;

  const links = {
    get hasRecipe() {
      return pendingRecipe !== null;
    },
    /** A link to join a team. True when it is one. */
    openTeamJoin(value) {
      const url = String(value ?? "").trim();
      if (!parseJoinUrl(url)) return false;
      pendingTeamJoin = url;
      showMain();
      sendMain("open-team-join", url, { evenWhileLoading: false });
      return true;
    },
    /** A link to a recipe. True when it is one. */
    openRecipe(value) {
      if (!recipeLinkFrom([value])) return false;
      pendingRecipe = value;
      showMain();
      sendMain("open-recipe", undefined, { evenWhileLoading: true });
      return true;
    },
    /** A link to a space. True when it is one. */
    openSpace(value) {
      const target = parseSpaceDeepLink(value);
      if (!target) return false;
      pendingOpenSpace = target;
      showMain();
      sendMain("open-space", target, { evenWhileLoading: false });
      return true;
    },
    /** The page's `openLink`: a recipe or a space is the window's own. */
    open: (url) => links.openRecipe(url) || links.openSpace(url),
    /** The system's link, whichever kind. True when it was one of these. */
    openSystemLink: (url) => links.openRecipe(url) || links.openTeamJoin(url) || links.openSpace(url),
    /** An app's answer, for the message box of its chat. */
    prefill(value) {
      pendingPrefill = value;
    },
    takeTeamJoin() {
      const url = pendingTeamJoin;
      pendingTeamJoin = null;
      return url;
    },
    takeOpenRecipe() {
      const url = pendingRecipe;
      pendingRecipe = null;
      return url ? studioLink(url) : null;
    },
    takeOpenSpace() {
      const target = pendingOpenSpace;
      pendingOpenSpace = null;
      return target;
    },
    takePrefill() {
      const value = pendingPrefill;
      pendingPrefill = null;
      return value;
    },
    previewStudioFile: studioPreview,
  };
  return links;
}
