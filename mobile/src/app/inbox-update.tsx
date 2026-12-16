import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useInboxUpdateGroups } from "@/features/home/InboxUpdates";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { useWorkViewers } from "@/features/home/useWorkAccess";
import { ItemCard } from "@/features/today/Today";
import { useBot, useChats, usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { EmptyState, Loading, Sheet } from "@/ui";

function ClearedUpdate() {
  const { access, status } = useWorkViewers();
  const chats = useChats();
  const tasks = usePart("tasks");
  const { updates } = useInboxUpdateGroups({ chats, tasks, access });
  const syncing = useApp(state => !state.synced || !!state.pendingBaselines?.length);
  const caughtUp = status === "live" && !syncing && !updates.length;
  return <EmptyState title={caughtUp ? "You’re all caught up!" : "Update cleared"} />;
}

export default function InboxUpdateSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const viewer = useInboxViewer(id);
  // Unified can be online before this update's computer has sent its first snapshot.
  const link = useApp(state => {
    const primary = state.pairing?.serverId ?? null;
    const host = hostOfId(id, primary);
    if (!host || (!state.unified && host !== primary)) return;
    const source = state.unified ? state.unifiedHosts.find(entry => entry.id === host && entry.included)?.state : state.link;
    if (source === "online" && (!state.synced || state.pendingBaselines?.includes(host))) return "connecting";
    return source;
  });
  const available = !!viewer?.view && !!link && link !== "revoked";
  const live = link === "online" && viewer?.live;
  const board = usePart("board");
  const item = available ? board?.find(entry => entry.id === id && entry.kind === "feed") : undefined;
  const bot = useBot(item?.botId);
  // A stale link to an already cleared item isn't a successful dismissal in this sheet.
  const openId = live && item?.status === "open" ? item.id : undefined;
  const [openedId, setOpenedId] = useState(openId);
  useEffect(() => { if (!available || openId) setOpenedId(openId); }, [available, openId]);
  let content = <EmptyState title="This update is no longer available" />;
  if (available) {
    if (item?.status === "cleared" && openedId === id) content = <ClearedUpdate />;
    else if (link === "offline") content = <EmptyState title="Reconnect to check this update" />;
    else if (!live) content = <Loading />;
    else if (item?.status === "open") content = <ItemCard item={item} bot={bot} hostLabel={item.hostName} />;
  }
  return <Sheet title="Update">{content}</Sheet>;
}
