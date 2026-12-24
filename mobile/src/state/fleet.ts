// Each computer's own update, read and installed over its own link (`callHost`), for Settings ›
// Computers and a computer's page. Kept in memory only. The decisions are in
// src/features/settings/fleet.ts (tested); the restart of the computer Settings is for also goes to
// src/state/appUpdate.ts, so the link's banner says it is restarting.
import { create } from "zustand";
import { type FleetResult, settleResult, startedResult } from "@/features/settings/fleet";
import { updateBusy } from "@/features/settings/updates";
import type { AppUpdate } from "@/link/types";
import { markRestarting, updatedComputer } from "./appUpdate";
import { callHost } from "./link";
import { useApp } from "./store";

export const useFleet = create<{ updates: Record<string, AppUpdate | undefined>; results: Record<string, FleetResult | undefined> }>(() => ({ updates: {}, results: {} }));

const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "That didn't work. Try again.");
const setUpdate = (id: string, update: AppUpdate | undefined) => useFleet.setState((state) => ({ updates: { ...state.updates, [id]: update } }));
const setResult = (id: string, result: FleetResult | undefined) => useFleet.setState((state) => ({ results: { ...state.results, [id]: result } }));

/** Reads one computer's update; a computer that can't answer keeps what was read before. */
const pending = new Map<string, Promise<AppUpdate | undefined>>();
export function readHostUpdate(id: string): Promise<AppUpdate | undefined> {
  const current = pending.get(id);
  if (current) return current;
  const read = readUpdate(id).finally(() => pending.delete(id));
  pending.set(id, read);
  return read;
}

async function readUpdate(id: string): Promise<AppUpdate | undefined> {
  try {
    const update = await callHost<AppUpdate>(id, "appUpdateStatus");
    setUpdate(id, update);
    const before = useFleet.getState().results[id];
    const next = settleResult(before, update, Date.now());
    if (next !== before) setResult(id, next);
    return update;
  } catch {
    const before = useFleet.getState().results[id];
    const next = settleResult(before, undefined, Date.now());
    if (next !== before) setResult(id, next);
    return undefined;
  }
}

export async function checkHostUpdate(id: string): Promise<void> {
  setUpdate(id, await callHost<AppUpdate>(id, "checkAppUpdate"));
}

export async function setHostUpdateAuto(id: string, on: boolean): Promise<void> {
  setUpdate(id, await callHost<AppUpdate>(id, "setAppUpdateAuto", on));
}

export async function setHostUpdatePreview(id: string, on: boolean): Promise<void> {
  setUpdate(id, await callHost<AppUpdate>(id, "setAppUpdatePreview", on));
}

export async function dismissHostUpdateCopy(id: string): Promise<void> {
  setUpdate(id, await callHost<AppUpdate>(id, "dismissAppUpdateCopy"));
}

/**
 * Installs on one computer, or takes it back to an earlier version. The restart can cut the
 * reply short, so a failed call asks where it stands first.
 */
export async function installHostUpdate(id: string, method: "installAppUpdate" | "goBackAppUpdate" = "installAppUpdate"): Promise<FleetResult> {
  const before = useFleet.getState().updates[id];
  setResult(id, { kind: "installing" });
  let result: FleetResult;
  try {
    const after = await callHost<AppUpdate>(id, method);
    setUpdate(id, after);
    result = startedResult(id, before, after, Date.now());
  } catch (error) {
    const now = await callHost<AppUpdate>(id, "appUpdateStatus").catch(() => undefined);
    if (now) setUpdate(id, now);
    // Gone already: it is restarting.
    result = !now || updateBusy(now) ? startedResult(id, before, now ?? before, Date.now()) : startedResult(id, before, now, Date.now(), messageOf(error));
  }
  setResult(id, result);
  if (result.kind === "restarting" && updatedComputer(useApp.getState()) === id && result.pending.from) markRestarting(id, result.pending.from, result.pending.to, result.pending.before);
  return result;
}

/** "Update all": every target at once, each with its own result. */
export function installAll(ids: readonly string[]) {
  for (const id of ids) void installHostUpdate(id);
}

export const clearHostResult = (id: string) => setResult(id, undefined);
