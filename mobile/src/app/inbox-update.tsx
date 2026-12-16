import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useInboxUpdateGroups } from "@/features/home/InboxUpdates";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { useWorkViewers } from "@/features/home/useWorkAccess";
import { ItemCard } from "@/features/today/Today";
import { useBot, useChats, usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { EmptyState, Loading, Sheet } from "@/ui";

function ClearedUpdate() {
  const { access, status } = useWorkViewers();
  const chats = useChats();
  const tasks = usePart("tasks");
  const { updates } = useInboxUpdateGroups({ chats, tasks, access });
  return <EmptyState title={status === "live" && !updates.length ? "You’re all caught up!" : "Update cleared"} />;
}

export default function InboxUpdateSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const viewer = useInboxViewer(id);
  const synced = useApp(state => state.synced);
  const board = usePart("board");
  const item = viewer?.view ? board?.find(entry => entry.id === id && entry.kind === "feed") : undefined;
  const bot = useBot(item?.botId);
  // A stale link to an already cleared item isn't a successful dismissal in this sheet.
  const openId = item?.status === "open" ? item.id : undefined;
  const [openedId, setOpenedId] = useState(openId);
  useEffect(() => { if (openId) setOpenedId(openId); }, [openId]);
  return (
    <Sheet title="Update">
      {item?.status === "open" ? <ItemCard item={item} bot={bot} hostLabel={item.hostName} />
        : !synced ? <Loading />
        : item?.status === "cleared" && openedId === id ? <ClearedUpdate />
        : <EmptyState title="This update is no longer available" />}
    </Sheet>
  );
}
