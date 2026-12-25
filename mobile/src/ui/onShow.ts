// Whether a screen can be seen, from the navigation state alone. What loops for ever (a Botkin's
// motion, the typing dots) runs only on a screen that is on show: a screen under another page, or in
// a tab that isn't selected, stays mounted, and its motion would cost the phone for nothing.
// When something isn't known the answer is "on show": better a Botkin that moves unseen than one
// that stands still while it is looked at. No React or React Native imports, so a test can run it.
type State = {
  type?: string;
  key: string;
  index: number;
  routes: readonly { key: string; name: string; state?: { key?: string } }[];
};

/** One navigator on the way from a screen up to the root, and the key of the route the screen is in there. */
export type Level = { state: State; key: string };
/**
 * The root stack's routes that open as sheets (src/app/_layout.tsx). A sheet leaves what is under it
 * in view. tests/onshow.test.ts fails when this list and that file differ.
 */
export const SHEETS = new Set([
  "inbox-update", "demo", "face-profile", "ai-sharing",
  "chat/request",
  "open/share",
  "chat/new", "topic-channel", "search", "chat/section", "chat/sections", "chat/model", "node-approval", "chat/activity", "chat/route", "chat/helper", "chat/command", "chat/context", "chat/people", "chat/changes", "chat/pane", "chat/model-info", "chat/message", "chat/todos",
  "bot/new", "bot/agents", "bot/takeover", "bot/[id]/edit", "bot/[id]/bubble", "bot/[id]/instructions", "bot/[id]/memory", "bot/[id]/profile", "bot/[id]/voice", "bot/[id]/proactive-setup",
  "today/new", "today/routine", "space/share", "space/new-panel", "space/ask", "space/notes", "space/versions", "artifacts/versions", "tools/[id]", "skills/[name]", "market/app/[slug]", "market/plugin-install", "market/plugin-update", "market/add-marketplace", "market/tool", "market/hook",
  "settings/bubble", "settings/usage-export", "settings/usage-range", "settings/channels/add", "settings/team/role", "tools/import", "folders", "credentials/[id]", "wiki/edit", "wiki/export", "models/signin", "projects/add-chats", "projects/attach", "projects/job", "projects/where", "pair/index", "pair/manual", "pair/name", "join", "setup",
]);
export const isSheet = (name: string) => SHEETS.has(name);
/** A sheet leaves some of the screen in view, but covers it: what moves treats it like a page. */
export const noSheets = () => false;

/** Pages that cover the whole window, also over a sheet. */
const COVERS = new Set(["bot/[id]/look"]);
type Opened = { key: string; name: string; params?: object };
/** An HTML page at full size is one too (openArtifact in src/features/artifacts/data.ts). */
const covers = ({ name, params }: Opened) => COVERS.has(name) || (name === "artifacts/view" && (params as { page?: string } | undefined)?.page === "1");

/** A page pushed from a sheet. On an iPhone or iPad it opens inside that sheet, away from the status bar. */
export function inSheet(routes: readonly Opened[], key: string, sheet = isSheet): boolean {
  const index = routes.findIndex((route) => route.key === key);
  return index > 0 && !sheet(routes[index].name) && !covers(routes[index]) && routes.slice(0, index).some((route) => sheet(route.name));
}

/**
 * On show when, at every navigator: in a stack, everything above the screen's route is a sheet; in
 * any other (the tabs), the screen's route is the selected one.
 */
export function onShow(levels: Level[], sheet = isSheet): boolean {
  return levels.every(({ state, key }) => {
    const index = state.routes.findIndex((route) => route.key === key);
    if (index < 0 || state.type === undefined) return true;
    if (state.type === "stack") return state.routes.slice(index + 1).every((route) => sheet(route.name));
    return !state.routes[state.index] || index === state.index;
  });
}
