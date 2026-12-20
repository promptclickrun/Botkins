// The computer's standalone hooks ("hooks-v1"), read with `hooks.list` and kept for the computer
// Settings is for, so the list and a hook's page agree. Read again when the computer's
// `revs.hooks` goes up (each save and each run) and whenever a Hooks screen comes into view.
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect } from "react";
import { create } from "zustand";
import { useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { api } from "@/state/link";
import { onComputerChange, useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { installBotSelection } from "@/features/settings/installBotSelection";
import { useHostView } from "@/features/settings/useFleet";
import { type Hook, type HookEvent, HOOKS_CAPABILITY, type HooksGate, hooksGate } from "./model";

type Slot = { host?: string; hooks?: Hook[]; events?: HookEvent[]; error?: string };
export const useHooksStore = create<Slot>(() => ({}));
const EMPTY: Slot = {};
onComputerChange(() => useHooksStore.setState({ host: undefined, hooks: undefined, events: undefined, error: undefined }, true));

let running: Promise<void> | undefined;
let again = false;

/** Asks the computer for its hooks. A call while one runs asks once more after it. */
export function loadHooks(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  const host = installHost(useApp.getState());
  running = api["hooks.list"]()
    .then(
      ({ hooks, events }) => {
        if (installHost(useApp.getState()) === host) useHooksStore.setState({ host, hooks, events, error: undefined });
      },
      (error: unknown) => {
        if (installHost(useApp.getState()) !== host) return;
        const message = error instanceof Error ? error.message : "The hooks didn't load.";
        useHooksStore.setState((was) => (was.host === host ? { ...was, error: message } : { host, error: message }));
      },
    )
    .finally(() => {
      running = undefined;
      if (again) {
        again = false;
        void loadHooks();
      }
    });
  return running;
}

/** Puts one hook as the computer returned it in the list, so the screens show it before the next read. */
export function keepHook(hook: Hook) {
  useHooksStore.setState((was) => (was.hooks ? { ...was, hooks: was.hooks.some((h) => h.id === hook.id) ? was.hooks.map((h) => (h.id === hook.id ? hook : h)) : [...was.hooks, hook] } : was));
}

export function dropHook(id: string) {
  useHooksStore.setState((was) => (was.hooks ? { ...was, hooks: was.hooks.filter((h) => h.id !== id) } : was));
}

/** Whether this phone may show the hooks of the computer Settings is for: the owner, on a computer with "hooks-v1". */
export function useHooksGate(): HooksGate {
  const member = useHostMember();
  const capable = useHostCapability(HOOKS_CAPABILITY);
  return hooksGate(capable ? [HOOKS_CAPABILITY] : [], member);
}

/** The name of the computer Settings is for, for "runs on …" and "Update the app on …". */
export function useHostName() {
  return useApp((state) => {
    const host = installHost(state);
    const name = host === state.parts.meta?.serverId ? state.parts.meta?.name : state.pairings.find((pairing) => pairing.serverId === host)?.name;
    return name?.trim() || "your computer";
  });
}

/** The computer's hooks, read when they change there and when a Hooks screen comes into view. */
export function useHooks() {
  const gate = useHooksGate();
  const online = useOnline();
  const host = useApp(installHost);
  const revision = useApp((state) => state.parts.revs?.hooks);
  const ready = gate === "open" && online && !!host;
  useEffect(() => {
    if (ready) void loadHooks();
  }, [ready, host, revision]);
  useFocusEffect(
    useCallback(() => {
      if (ready) void loadHooks();
    }, [ready]),
  );
  const slot = useHooksStore((state) => (state.host === host ? state : EMPTY));
  return { gate, online, revision, hooks: slot.hooks, events: slot.events, error: slot.error };
}

/**
 * The choice of bots for a hook as the Install picker reads it, held in the editor's draft. The ids
 * are the computer's own (unified mode shows scoped ids). `capability` is the computer's hooks one.
 */
export function useHookBots(value: "all" | string[] | undefined, onChange: (bots: "all" | string[]) => void, capability: "hooks-v1" | "hooks-market-v1" = HOOKS_CAPABILITY) {
  const host = useApp(installHost);
  const synced = useApp((state) => state.synced);
  const { parts, link } = useHostView(host ?? "");
  const selection = installBotSelection(host, parts, value === undefined ? undefined : { host, item: "hook", bots: value }, "hook", capability);
  const online = synced && link === "online";
  const name = (id: string) => selection.available.find((row) => row.id === id)?.bot.name;
  return { ...selection, host, online, name, current: () => installHost(useApp.getState()) === host, bots: online ? selection.bots : undefined, choose: onChange };
}
