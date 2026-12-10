// Live Safari-style forward history store and root navigation tracker.
// Clears on computer switch, tab change, or any new navigation, and skips deleted items.
import { type Href, router, type useNavigationContainerRef } from "expo-router";
import { useEffect } from "react";
import { create } from "zustand";
import { onComputerChange, useApp } from "@/state/store";
import {
  type ForwardEntity,
  type ForwardEntry,
  type ForwardHistoryState,
  initialForwardHistoryState,
  type NavStackSnapshot,
  reduceForwardHistory,
  resolveValidForward,
} from "./forwardHistoryLogic";

// Named like a hook so the React Compiler recognizes it (see mobile/AGENTS.md).
export const useForwardHistory = create<ForwardHistoryState>(() => initialForwardHistoryState());

onComputerChange(() => {
  useForwardHistory.setState(initialForwardHistoryState());
});

/** Checks whether the entity referenced by a forward-history entry still exists in live state. */
export function entityExists(entity: ForwardEntity): boolean {
  const state = useApp.getState();
  const { parts, pairings } = state;
  switch (entity.kind) {
    case "chat":
      return Boolean(parts.chats?.some((chat) => chat.id === entity.id));
    case "bot":
      return Boolean(parts.bots?.some((bot) => bot.id === entity.id));
    case "project":
      return Boolean(parts.projects?.some((project) => project.id === entity.id));
    case "space":
      return Boolean(parts.spaces?.some((space) => space.id === entity.id));
    case "panel": {
      const space = parts.spaces?.find((item) => item.id === entity.spaceId);
      if (!space) return false;
      if (parts.panels?.some((panel) => panel.id === entity.id)) return true;
      if (parts.projectPanels?.some((panel) => panel.id === entity.id)) return true;
      // Spaces panels are loaded lazily; if the owning space still exists and wasn't deleted, allow navigation.
      return true;
    }
    case "workflow":
      return Boolean(parts.workflows?.some((wf) => wf.id === entity.id));
    case "computer":
      return pairings.some((pairing) => pairing.serverId === entity.id);
    case "device":
      return Boolean(parts.phones?.[entity.id]);
    case "channel":
      return Boolean(parts.channels?.some((channel) => channel.id === entity.id));
    case "wiki":
      return true;
    default:
      return true;
  }
}

/** Returns the next valid forward entry without mutating navigation, pruning deleted entries. */
export function peekForward(): ForwardEntry | null {
  const { stack } = useForwardHistory.getState();
  if (stack.length === 0) return null;
  const { entry, remaining } = resolveValidForward(stack, entityExists);
  if (remaining.length !== stack.length) {
    useForwardHistory.setState({ stack: remaining });
  }
  return entry;
}

/** Navigates forward to the most recent valid popped route, if one exists. */
export function goForward(): boolean {
  const entry = peekForward();
  if (!entry) return false;
  useForwardHistory.setState({ pendingHref: entry.href });
  router.push(entry.href as Href);
  return true;
}

export function clearForwardHistory() {
  useForwardHistory.setState((current) => ({ ...current, stack: [], pendingHref: null }));
}

/** Reactive boolean: true when a non-deleted forward route is ready for a trailing-edge swipe. */
export function useCanGoForward(): boolean {
  const stack = useForwardHistory((state) => state.stack);
  // Subscribe to entity lists so deleting a chat/bot/project/space/workflow updates forward availability immediately.
  const chats = useApp((state) => state.parts.chats);
  const bots = useApp((state) => state.parts.bots);
  const projects = useApp((state) => state.parts.projects);
  const spaces = useApp((state) => state.parts.spaces);
  const workflows = useApp((state) => state.parts.workflows);
  const pairings = useApp((state) => state.pairings);
  void chats;
  void bots;
  void projects;
  void spaces;
  void workflows;
  void pairings;
  if (stack.length === 0) return false;
  return resolveValidForward(stack, entityExists).entry !== null;
}

function snapshotFromRootState(raw: unknown): NavStackSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const state = raw as {
    routes?: readonly {
      key?: string;
      name?: string;
      params?: Record<string, unknown>;
      state?: { index?: number; routes?: readonly { key?: string; name?: string }[] };
    }[];
  };
  if (!Array.isArray(state.routes) || state.routes.length === 0) return null;
  let activeTab: string | undefined;
  const routes = state.routes.map((route) => {
    if (route.name === "(tabs)" && route.state?.routes?.length) {
      const idx = typeof route.state.index === "number" ? route.state.index : 0;
      const tab = route.state.routes[idx];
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

/** Tracks root stack transitions and keeps forward history synchronized. Call once in RootLayout. */
export function useForwardHistoryTracker(navRef: ReturnType<typeof useNavigationContainerRef>) {
  useEffect(() => {
    const sync = () => {
      try {
        if (!navRef.isReady()) return;
        const snap = snapshotFromRootState(navRef.getRootState());
        if (!snap) return;
        useForwardHistory.setState((current) => reduceForwardHistory(current, snap));
      } catch {
        // Ignore transient navigation container initialization gaps.
      }
    };
    sync();
    const unsubscribe = navRef.addListener("state", sync);
    return unsubscribe;
  }, [navRef]);
}
