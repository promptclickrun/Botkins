// Imported first by main.tsx: ChannelsSettings reads window.botkins when its module loads.
import { CONNECTIONS } from "./fixture";

const ok = async () => ({});
(window as unknown as { botkins: Record<string, unknown> }).botkins = {
  channelsList: async () => CONNECTIONS,
  channelPairList: async () => [],
  channelLogs: async () => [],
  channelRemoteBots: async () => [],
  channelTest: async () => ({ ok: true, detail: "ok" }),
  channelAdd: ok,
  channelBind: ok,
  channelSetPolicy: ok,
  channelPause: ok,
  channelResume: ok,
  channelRemove: ok,
  channelPairApprove: ok,
  channelPairDeny: ok,
};
