import { useLocalSearchParams } from "expo-router";
import ChatScreen from "@/features/chat/ChatScreen";
import { InboxChatSheet } from "@/features/chat/InboxChatSheet";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { EmptyState } from "@/ui";

function InboxChat({ id, expanded }: { id: string; expanded: boolean }) {
  const viewer = useInboxViewer(id);
  return (
    <InboxChatSheet initiallyExpanded={expanded}>
      {(height, header) => viewer?.viewChats ? <ChatScreen sheet={{ height, header, live: viewer.live, chat: viewer.chat }} />
        : <>{header()}<EmptyState title="This chat is no longer available" /></>}
    </InboxChatSheet>
  );
}

export default function ChatRoute() {
  const { id, sheet, expanded } = useLocalSearchParams<{ id: string; sheet?: string; expanded?: string }>();
  return sheet === "1" ? <InboxChat key={id} id={id} expanded={expanded === "1"} /> : <ChatScreen />;
}
