// "Allow once" on a risky approval, from a notification or a Live Activity: the app opens on the
// chat, asks for Face ID, Touch ID or the passcode, and only then answers. It stands in for the
// press and hold the request panel asks for (docs/live-cards.md, section 7).
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { verifyOwner } from "@/features/credentials/shared";
import { api, attempt } from "@/state/link";
import { isNodeJobRequest } from "@/state/pushRouting";
import { Loading } from "@/ui";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { showChat, showRequest, switchToHost, whenSynced } from "./opening";
import { mustBeRead } from "./review";

export default function OpenAnswer() {
  const { request, chat, host } = useLocalSearchParams<{ request?: string; chat?: string; host?: string }>();
  useEffect(() => {
    void (async () => {
      const initial = useApp.getState();
      if (!initial.unified || !host || hostOfId(request, initial.pairing?.serverId ?? null) !== host) await switchToHost(host);
      const synced = await whenSynced();
      const current = useApp.getState();
      const primary = current.pairing?.serverId ?? null;
      if (host && (hostOfId(request, primary) !== host || hostOfId(chat, primary) !== host)) return router.replace("/");
      const requests = current.parts.live?.requests;
      const pending = requests?.find((item) => item.chatId === chat && item.id === request && (!item.expiresAt || item.expiresAt > Date.now()));
      if (isNodeJobRequest({ chatId: chat, nodeJob: pending?.nodeJob })) {
        router.replace("/");
        router.push({ pathname: "/node-approval", params: { ...(request && { request }), ...(chat && { chat }), ...(host && { host }) } });
        return;
      }
      if (chat) showChat(chat);
      if (!synced || !request || !pending) return;
      if (mustBeRead(requests, request)) return showRequest(pending.chatId, request);
      if (pending.kind !== "permission" || !(await verifyOwner("Allow the risky command"))) return;
      const state = useApp.getState();
      const live = state.parts.live?.requests;
      if (!state.synced || (state.pairing?.serverId ?? null) !== primary || mustBeRead(live, request)) return;
      if (!live?.some(item => item.id === request && item.chatId === chat && item.kind === "permission" && !item.nodeJob && (!item.expiresAt || item.expiresAt > Date.now()))) return;
      await attempt(api.respond(request, { action: "approve" }), "Allowed");
    })();
  }, [request, chat, host]);
  return <Loading />;
}
