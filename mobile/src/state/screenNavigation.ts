// The root stack represents the path back to a list. Visiting another item in that
// list changes the selection, even when the link came from a child of the old item.
import type { ComponentProps } from "react";
import type { Stack } from "expo-router";
import { getStackBrowserHistoryAction } from "expo-router/build/react-navigation/routers/StackRouter";
import { isSheet } from "@/ui/onShow";

type StackOverride = NonNullable<ComponentProps<typeof Stack>["UNSTABLE_router"]>;
type Page = { name: string; params?: object };

// A push from inside another feature still has a parent (e.g. Project → Tasks).
// Selecting a place uses navigate and starts at Home instead.
const destinations = new Set([
  "main", "bots", "channels", "chats", "spaces", "work/index", "market/index", "projects/index", "work/tasks", "work/activity", "work/routines",
  "artifacts/index", "wiki/index", "settings/usage", "settings/index", "face-todos",
  "space/[id]", "space/panel", "settings/desktop", "settings/computers", "settings/channels/[id]",
]);

// Some sibling sections use different route names. A link from a detail
// within one of these sections can still switch directly to its sibling.
const siblings = [
  ["work/tasks", "work/routines", "work/activity"],
  [
    "projects/[id]/chats", "projects/[id]/todos", "projects/[id]/jobs", "projects/[id]/brief",
    "projects/[id]/spaces", "projects/[id]/artifacts", "projects/[id]/access", "projects/[id]/folders",
    "projects/[id]/coordinator",
  ],
  [
    "market/apps", "market/agents", "market/hooks", "market/plugins",
    "market/personalities", "market/recipes",
  ],
  [
    "settings/appearance", "settings/chat", "settings/voice",
    "settings/notifications", "settings/general", "settings/people", "settings/connections",
    "settings/safety", "settings/devices", "settings/advanced",
  ],
  ["settings/window", "settings/thinking-style"],
  ["settings/voice/dictation", "settings/voice/reading", "settings/voice/live", "settings/voice/keys", "settings/voice/models/index"],
  ["settings/computers", "settings/location", "settings/watch", "settings/storage"],
  ["settings/harness", "settings/runtime", "settings/images", "settings/experimental", "settings/feedback", "settings/about"],
  ["settings/diagnostics", "settings/energy"],
  ["profile/computers", "profile/devices"],
];
const group = new Map(siblings.flatMap(names => names.map(name => [name, names] as const)));

function sameParams(a: object = {}, b: object = {}) {
  return Object.entries(a).every(([key, value]) => value === Reflect.get(b, key)) &&
    Object.entries(b).every(([key, value]) => value === Reflect.get(a, key));
}

function idOf({ params }: Page) {
  return params && "id" in params ? params.id : undefined;
}

const viewOf = ({ params }: Page) => (params && "view" in params ? params.view : undefined);

// Keep independent multi-step pickers, setup and handoffs intact. A task
// is an item in a list even though the phone presents its detail as a sheet.
const itemSheets = new Set(["task/[id]", "tools/[id]", "skills/[name]", "credentials/[id]", "market/app/[slug]", "market/tool", "market/hook"]);
function isTransient(name: string) {
  return name.startsWith("open/") || name.startsWith("pair/") || name === "first-run" || name === "welcome" || name === "bot/[id]/look" ||
    (isSheet(name) && !itemSheets.has(name));
}

function selectionIndex(pages: readonly Page[], target: Page, global: boolean) {
  const { name } = target;
  const current = pages.length - 1;
  if (isTransient(name)) {
    // A double tap should never open the identical sheet a second time.
    return pages[current]?.name === name && sameParams(pages[current].params, target.params) ? current : -1;
  }
  // A place opens over Home, in place of whatever was open there.
  if (global && destinations.has(name)) {
    const home = pages.findIndex(page => page.name === "face");
    if (home >= 0) return home < current ? home + 1 : -1;
  }
  const index = pages.findIndex(page => page.name === name);
  // An epic opens its children (including "Add child") in the same editor.
  // Only switch items below the epic when that is where the person came from.
  if (index >= 0 && name === "task/[id]" && target.params && "parentId" in target.params &&
      target.params.parentId && target.params.parentId === idOf(pages[index]!)) {
    return pages.findIndex((page, i) => i > index && page.name === name);
  }
  // A bot's space opens its groups and Edit bot over itself. One of them takes the place of another.
  if (index >= 0 && name === "bot/[id]/index" && viewOf(target) && !viewOf(pages[index]!) && idOf(pages[index]!) === idOf(target)) {
    return pages.findIndex((page, i) => i > index && page.name === name);
  }
  if (index >= 0) return index;
  const family = group.get(name);
  if (!family) return -1;
  return pages.findLastIndex(page => family.includes(page.name) && idOf(page) === idOf(target));
}

// Resolve the path in the same action as the selection. React Navigation still owns
// removal guards, transition keys, nested tab state and the native back gesture.
export const screenNavigation: StackOverride = original => ({
  getStateForAction(state, action, options) {
    const pass = () => original.getStateForAction(state, action, options);
    if (!["PUSH", "NAVIGATE", "REPLACE", "POP_TO"].includes(action.type) ||
        (action.target && action.target !== state.key) ||
        (action.source && action.source !== state.routes[state.index]?.key)) return pass();
    const page = action.payload as Page | undefined;
    if (!page?.name || !state.routeNames.includes(page.name)) return pass();
    const active = state.routes.slice(0, state.index + 1);
    // Going Home when a link opened the app elsewhere: Face replaces that whole path.
    const landed = action.type === "POP_TO" && page.name === "face" && !active.some(route => route.name === "face");
    const index = landed ? 0 : selectionIndex(active, page, action.type === "NAVIGATE");
    const previous = active[index];
    if (!previous) return pass();

    if (previous.name === page.name) {
      const unchanged = sameParams(previous.params, page.params);
      // Pop to the exact position. A child and its parent may share a route name.
      if (unchanged && index < state.index) {
        return original.getStateForAction(state, { ...action, type: "POP", payload: { count: state.index - index } }, options);
      }
      // Reuse the mounted screen and let Expo apply updated chat link parameters.
      if (unchanged || (page.name === "chat/[id]" && idOf(previous) === idOf(page))) {
        return original.getStateForAction(state, { ...action, type: "POP_TO" }, options);
      }
    }

    // A different item needs a fresh screen, with no draft, focus or params from
    // the old one. Routes after the active index are preloads, not visited pages.
    const base = index === state.index ? state : {
      ...state, index, routes: [...active.slice(0, index + 1), ...state.routes.slice(state.index + 1)],
    };
    const replace = { ...action, type: "REPLACE", source: previous.key };
    const result = original.getStateForAction(base, replace, options);
    if (!result || typeof result !== "object" || base === state) return result;
    return { ...result, browserHistory: getStackBrowserHistoryAction(state, result.state, replace) };
  },
});
