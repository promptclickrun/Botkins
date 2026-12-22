// A channel's guest links as its computer has them. One list per channel, shared by the channel's page and the guest
// links page, and asked for again only while one of them is on screen and the app is in front.
import { useFocusEffect } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { api } from "@/state/link";
import type { GuestLinks } from "../../../../../desktop/src/shared/guests";

const lists = new Map<string, GuestLinks | null>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function put(id: string, list: GuestLinks | null) {
  if (JSON.stringify(lists.get(id)) === JSON.stringify(list)) return;
  lists.set(id, list);
  for (const listener of [...listeners]) listener();
}

export async function loadGuestLinks(id: string) {
  try {
    put(id, await api.guestLinks(id));
  } catch {
    // Not the owner, a computer from before guests, or one that is offline: what was known stays.
    if (!lists.has(id)) put(id, null);
  }
}

/** Undefined until the computer answered, null where this person has no guest links. */
export function useGuestLinks(id: string): GuestLinks | null | undefined {
  const list = useSyncExternalStore(subscribe, () => lists.get(id));
  useFocusEffect(useCallback(() => {
    const look = () => { if (AppState.currentState === "active") void loadGuestLinks(id); };
    look();
    const timer = setInterval(look, 15_000);
    const app = AppState.addEventListener("change", look);
    return () => {
      clearInterval(timer);
      app.remove();
    };
  }, [id]));
  return list;
}
