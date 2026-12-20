// Pure Safari-style forward navigation history logic.
// Records routes popped via back navigation, clears on any new forward/tab/replace navigation,
// and validates entries against live entities so a deleted item is never revived.
// No React or React Native imports so Node tests run every transition directly.
import { isSheet } from "@/ui/onShow";

export const MAX_FORWARD_HISTORY = 20;

export type ForwardEntityKind =
  | "chat"
  | "bot"
  | "project"
  | "space"
  | "panel"
  | "workflow"
  | "computer"
  | "device"
  | "channel"
  | "wiki";

export type ForwardEntity = {
  kind: ForwardEntityKind;
  id: string;
  spaceId?: string;
};

export type ForwardEntry = {
  routeName: string;
  href: string;
  entity?: ForwardEntity;
};

export type NavRouteSnapshot = {
  key: string;
  name: string;
  params?: Record<string, unknown>;
};

export type NavStackSnapshot = {
  routes: readonly NavRouteSnapshot[];
  /** Key or name of the active tab inside `(tabs)`, used to detect tab switches. */
  activeTab?: string;
};

export type ForwardHistoryState = {
  /** Stack of routes the user went back from (most recent pop at the end). */
  stack: readonly ForwardEntry[];
  /** Previous navigation stack snapshot for diffing transitions. */
  lastNav: NavStackSnapshot | null;
  /** Href currently being pushed by `goForward()` so the resulting push consumes instead of clearing. */
  pendingHref: string | null;
};

const NON_FORWARDABLE_ROUTES = new Set([
  "(tabs)",
  "welcome",
  "drawer",
  "remote",
  "pair/scan",
  "artifacts/gallery",
  "open/bot/[id]",
  "open/chat/[id]",
  "open/answer",
  "open/usage",
  "open/mission",
  "open/panel",
]);

const INTERNAL_PARAM_KEYS = new Set(["screen", "params", "initial", "path"]);

function readStringParam(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const raw = params?.[key];
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return undefined;
}

/** Whether a route is a modal, sheet, drawer, or transient redirect excluded from forward history. */
export function isNonForwardableRoute(routeName: string, params?: NavRouteSnapshot["params"]): boolean {
  if (routeName === "chat/[id]" && params?.sheet === "1") return true;
  return NON_FORWARDABLE_ROUTES.has(routeName) || isSheet(routeName) || routeName.startsWith("open/");
}

/** Extracts the underlying entity reference for routes tied to deletable items. */
export function entityForRoute(
  routeName: string,
  params?: Record<string, unknown>,
): ForwardEntity | undefined {
  if (routeName === "chat/[id]" || routeName === "chat/files") {
    const id = readStringParam(params, "id") ?? readStringParam(params, "chatId");
    return id ? { kind: "chat", id } : undefined;
  }
  if (routeName === "bot/[id]/index" || routeName.startsWith("bot/[id]/")) {
    const id = readStringParam(params, "id");
    return id ? { kind: "bot", id } : undefined;
  }
  if (routeName === "projects/[id]/index" || routeName.startsWith("projects/[id]/")) {
    const id = readStringParam(params, "id");
    return id ? { kind: "project", id } : undefined;
  }
  if (routeName === "space/[id]") {
    const id = readStringParam(params, "id");
    return id ? { kind: "space", id } : undefined;
  }
  if (routeName === "space/panel") {
    const spaceId = readStringParam(params, "spaceId") ?? readStringParam(params, "space");
    const panelId = readStringParam(params, "id") ?? readStringParam(params, "panelId") ?? readStringParam(params, "panel");
    return spaceId && panelId ? { kind: "panel", id: panelId, spaceId } : undefined;
  }
  if (routeName === "workflow/[id]") {
    const id = readStringParam(params, "id");
    return id && id !== "new" ? { kind: "workflow", id } : undefined;
  }
  if (routeName === "settings/host/[id]") {
    const id = readStringParam(params, "id");
    return id ? { kind: "computer", id } : undefined;
  }
  if (routeName === "settings/gadget/[id]") {
    const id = readStringParam(params, "id");
    return id ? { kind: "device", id } : undefined;
  }
  if (routeName === "settings/channels/[id]") {
    const id = readStringParam(params, "id");
    return id ? { kind: "channel", id } : undefined;
  }
  if (routeName === "wiki/page") {
    const wikiPath = readStringParam(params, "path");
    return wikiPath ? { kind: "wiki", id: wikiPath } : undefined;
  }
  return undefined;
}

/** Converts a React Navigation stack route into a navigable Expo Router href + entity record. */
export function routeToForwardEntry(route: {
  name: string;
  params?: Record<string, unknown>;
}): ForwardEntry | null {
  if (!route.name || isNonForwardableRoute(route.name, route.params)) return null;

  const params = route.params ?? {};
  const consumed = new Set<string>();
  const rawSegments = route.name.split("/").filter(Boolean);
  const resolvedSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (seg === "index" && i === rawSegments.length - 1) continue;
    if (seg.startsWith("[") && seg.endsWith("]")) {
      const paramName = seg.slice(1, -1).replace(/^\.\.\./, "");
      const value = readStringParam(params, paramName);
      if (!value) return null;
      consumed.add(paramName);
      resolvedSegments.push(encodeURIComponent(value));
    } else {
      resolvedSegments.push(seg);
    }
  }

  const queryParts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (consumed.has(key) || key.startsWith("_")) continue;
    // `path` is a real param on wiki/page, internal on navigation nesting elsewhere.
    if (INTERNAL_PARAM_KEYS.has(key) && !(key === "path" && route.name === "wiki/page")) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }

  const pathname = "/" + resolvedSegments.join("/");
  const href = queryParts.length > 0 ? `${pathname}?${queryParts.join("&")}` : pathname;
  const entity = entityForRoute(route.name, params);
  return entity ? { routeName: route.name, href, entity } : { routeName: route.name, href };
}

export function initialForwardHistoryState(): ForwardHistoryState {
  return { stack: [], lastNav: null, pendingHref: null };
}

type RawNavState = {
  index?: number;
  routes?: readonly {
    key?: string;
    name?: string;
    params?: Record<string, unknown>;
    state?: RawNavState;
  }[];
};

/**
 * Extracts the active root stack snapshot from `navRef.getRootState()`.
 * Unwraps Expo Router's `__root` wrapper route when present and slices to `index + 1`
 * so unfocused routes above the active stack index are ignored.
 */
export function snapshotFromRootState(raw: unknown): NavStackSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  let current = raw as RawNavState;

  // Unwrap Expo Router's `__root` container (`{ routes: [{ name: "__root", state: { index, routes } }] }`).
  while (Array.isArray(current.routes) && current.routes.length > 0) {
    const activeIndex =
      typeof current.index === "number" && current.index >= 0 && current.index < current.routes.length
        ? current.index
        : current.routes.length - 1;
    const activeRoute = current.routes[activeIndex];
    if (activeRoute?.name === "__root" && activeRoute.state?.routes?.length) {
      current = activeRoute.state;
      continue;
    }
    break;
  }

  if (!Array.isArray(current.routes) || current.routes.length === 0) return null;
  const end =
    typeof current.index === "number" && current.index >= 0 && current.index < current.routes.length
      ? current.index + 1
      : current.routes.length;
  const visible = current.routes.slice(0, end);

  let activeTab: string | undefined;
  const routes: NavRouteSnapshot[] = visible.map((route) => {
    if (route.name === "(tabs)" && route.state?.routes?.length) {
      const tabIndex =
        typeof route.state.index === "number" &&
        route.state.index >= 0 &&
        route.state.index < route.state.routes.length
          ? route.state.index
          : 0;
      const tab = route.state.routes[tabIndex];
      if (tab?.name) activeTab = tab.name;
    }
    return {
      key: route.key ?? route.name ?? "",
      name: route.name ?? "",
      params: route.params,
    };
  });

  return { routes, activeTab };
}

function samePrefix(a: readonly NavRouteSnapshot[], b: readonly NavRouteSnapshot[], count: number): boolean {
  for (let i = 0; i < count; i++) {
    if (a[i]?.key !== b[i]?.key) return false;
  }
  return true;
}

/**
 * Transitions forward history from one root navigation stack snapshot to the next.
 * - Popping a regular page appends it to the forward stack.
 * - Dismissing a modal/sheet/drawer leaves existing forward history unchanged.
 * - Completing a `goForward()` push pops the pending entry from the forward stack.
 * - Any other new push, replace, reset, or tab change clears forward history.
 */
export function reduceForwardHistory(
  state: ForwardHistoryState,
  next: NavStackSnapshot,
): ForwardHistoryState {
  const prev = state.lastNav;
  if (!prev) return { ...state, lastNav: next };

  const prevRoutes = prev.routes;
  const nextRoutes = next.routes;

  // A drawer pick can pop several pages and change the tab in one action.
  // Those abandoned pages must never become Forward targets in the new tab.
  if (prev.activeTab && next.activeTab && prev.activeTab !== next.activeTab) {
    return { stack: [], lastNav: next, pendingHref: null };
  }
  if (prevRoutes.length === nextRoutes.length && samePrefix(prevRoutes, nextRoutes, nextRoutes.length)) {
    return { ...state, lastNav: next };
  }

  // Stack shrank while sharing the remaining prefix -> back/pop/dismiss.
  if (nextRoutes.length < prevRoutes.length && samePrefix(prevRoutes, nextRoutes, nextRoutes.length)) {
    const popped = prevRoutes.slice(nextRoutes.length);
    // Dismissing only overlays/sheets/drawers preserves whatever forward stack already existed.
    const poppedForwardable = popped.map(routeToForwardEntry).filter((entry): entry is ForwardEntry => entry !== null);
    if (poppedForwardable.length === 0) {
      return { ...state, lastNav: next, pendingHref: null };
    }
    // Push in reverse order so the route immediately left is on top of the forward stack.
    const nextStack = [...state.stack, ...poppedForwardable.reverse()].slice(-MAX_FORWARD_HISTORY);
    return { stack: nextStack, lastNav: next, pendingHref: null };
  }

  // Stack grew by pushing on top of the previous routes.
  if (nextRoutes.length > prevRoutes.length && samePrefix(prevRoutes, nextRoutes, prevRoutes.length)) {
    const top = nextRoutes[nextRoutes.length - 1]!;
    // Opening a sheet, drawer, or modal overlay does not destroy forward history underneath.
    if (isNonForwardableRoute(top.name, top.params)) {
      return { ...state, lastNav: next };
    }
    const topEntry = routeToForwardEntry(top);
    if (state.pendingHref && topEntry && topEntry.href === state.pendingHref) {
      const topSaved = state.stack[state.stack.length - 1];
      const nextStack =
        topSaved && topSaved.href === state.pendingHref ? state.stack.slice(0, -1) : state.stack;
      return { stack: nextStack, lastNav: next, pendingHref: null };
    }
    // Any new regular navigation clears forward history.
    return { stack: [], lastNav: next, pendingHref: null };
  }

  // Replace, reset, or divergent navigation clears forward history.
  return { stack: [], lastNav: next, pendingHref: null };
}

/**
 * Finds the top forward entry whose backing entity still exists, pruning any deleted entries above it.
 */
export function resolveValidForward(
  stack: readonly ForwardEntry[],
  exists: (entity: ForwardEntity) => boolean,
): { entry: ForwardEntry | null; remaining: readonly ForwardEntry[] } {
  let cursor = stack.length - 1;
  while (cursor >= 0) {
    const candidate = stack[cursor]!;
    if (!candidate.entity || exists(candidate.entity)) {
      return { entry: candidate, remaining: stack.slice(0, cursor + 1) };
    }
    cursor--;
  }
  return { entry: null, remaining: [] };
}
