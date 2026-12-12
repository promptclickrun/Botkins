import { useLocalSearchParams } from "expo-router";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { ItemCard } from "@/features/today/Today";
import { useBot, usePart } from "@/state/hooks";
import { EmptyState, Sheet } from "@/ui";

export default function InboxUpdateSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const viewer = useInboxViewer(id);
  const item = usePart("board")?.find(entry => entry.id === id && entry.kind === "feed" && entry.status === "open");
  const bot = useBot(item?.botId);
  return (
    <Sheet title="Update">
      {item && viewer?.view ? <ItemCard item={item} bot={bot} hostLabel={item.hostName} /> : <EmptyState title="This update is no longer available" />}
    </Sheet>
  );
}
