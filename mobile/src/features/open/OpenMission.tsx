import { type Href, router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { openChat } from "@/features/chat/navigate";
import { pooledEntries, wakeShortcutHost } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { Loading } from "@/ui";
import {
  MISSION_SYNC_TIMEOUT_MS,
  type MissionParams,
  resolveMissionStep,
  shouldSwitchMissionHost,
  validMissionParams,
  waitForMissionTarget,
} from "./missionRoute";
import { switchToHost } from "./opening";

function waitForBoot(ms: number, signal: AbortSignal): Promise<boolean> {
  const ready = () => {
    const state = useApp.getState();
    return Boolean(state.booted || state.pairing);
  };
  if (signal.aborted) return Promise.resolve(false);
  if (ready()) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), ms);
    const stop = useApp.subscribe(() => {
      if (ready()) finish(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (ready()) finish(true);
  });
}

export default function OpenMission() {
  const { host, kind, id, at } = useLocalSearchParams<MissionParams>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function open() {
      const params: MissionParams = { host, kind, id, at };
      if (!validMissionParams(params)) {
        router.replace("/");
        return;
      }
      const deadline = Date.now() + MISSION_SYNC_TIMEOUT_MS;
      const booted = await waitForBoot(deadline - Date.now(), signal);
      if (signal.aborted) return;
      if (!booted) {
        router.replace("/");
        return;
      }
      // Switching computers disables unified view. Keep it and wait for the target computer's own live sync.
      const initial = useApp.getState();
      if (shouldSwitchMissionHost(params.host, initial, usePrefs.getState().unifiedHosts)) {
        await switchToHost(params.host);
        if (signal.aborted) return;
      }
      const sources = {
        getState: () => useApp.getState(),
        subscribe: (listener: () => void) => useApp.subscribe(listener),
        getPooled: pooledEntries,
      };
      if (resolveMissionStep(params, sources.getState(), sources.getPooled()).status === "wait") {
        wakeShortcutHost(params.host);
      }
      const target = await waitForMissionTarget(params, sources, Math.max(0, deadline - Date.now()), signal);
      if (signal.aborted) return;
      if (target?.kind === "chat") return openChat(target.id, target.at !== undefined ? { at: target.at } : undefined, { resetToHome: true });
      router.replace("/");
      if (target?.kind === "task") router.push({ pathname: "/task/[id]", params: { id: target.id } });
      if (target?.kind === "shared-task") {
        router.push({
          pathname: "/work/tasks",
          params: target.projectId ? { projectId: target.projectId, taskId: target.id } : { taskId: target.id },
        } as Href);
      }
      if (target?.kind === "workflow") router.push({ pathname: "/workflow/[id]", params: { id: target.id, runId: target.runId } });
      if (target?.kind === "node") router.push({ pathname: "/node-approval", params: { request: target.id } });
      if (target?.kind === "request") router.push({ pathname: "/chat/request", params: { id: target.id, chatId: target.chatId } });
    }
    void open().catch(() => { if (!signal.aborted) router.replace("/"); });
    return () => { controller.abort(); };
  }, [host, kind, id, at]);
  return <Loading />;
}
