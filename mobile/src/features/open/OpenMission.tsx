import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { openChat } from "@/features/chat/navigate";
import { useApp } from "@/state/store";
import { Loading } from "@/ui";
import { missionRoute, type MissionParams } from "./missionRoute";
import { switchToHost, whenSynced } from "./opening";

export default function OpenMission() {
  const { host, kind, id, at } = useLocalSearchParams<MissionParams>();
  useEffect(() => {
    let active = true;
    async function open() {
      // Switching computers disables unified view. Keep it and resolve against the merged list instead.
      if (!useApp.getState().unified) await switchToHost(host);
      const synced = await whenSynced();
      if (!active) return;
      const state = useApp.getState();
      const target = synced ? missionRoute({ host, kind, id, at }, state.pairing?.serverId, state.unified, state.parts) : undefined;
      if (target?.kind === "chat") return openChat(target.id, target.at ? { at: target.at } : undefined, { resetToHome: true });
      router.replace("/");
      if (target?.kind === "task") router.push({ pathname: "/task/[id]", params: { id: target.id } });
      if (target?.kind === "workflow") router.push({ pathname: "/workflow/[id]", params: { id: target.id, runId: target.runId } });
      if (target?.kind === "node") router.push({ pathname: "/node-approval", params: { request: target.id } });
      if (target?.kind === "request") router.push({ pathname: "/chat/request", params: { id: target.id, chatId: target.chatId } });
    }
    void open().catch(() => { if (active) router.replace("/"); });
    return () => { active = false; };
  }, [host, kind, id, at]);
  return <Loading />;
}
