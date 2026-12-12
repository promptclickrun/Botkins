import { useLocalSearchParams } from "expo-router";
import ChatScreen from "@/features/chat/ChatScreen";
import { InboxChatSheet } from "@/features/chat/InboxChatSheet";
import { useInboxViewer } from "@/features/home/useInboxViewer";
import { EmptyState } from "@/ui";

function InboxChat({ id }: { id: string }) {
  const viewer = useInboxViewer(id);
  return (
    <InboxChatSheet>
      {height => viewer?.viewChats ? <ChatScreen sheet={{ height, live: viewer.live, chat: viewer.chat }} />
        : <EmptyState title="This chat is no longer available" />}
    </InboxChatSheet>
  );
}

export default function ChatRoute() {
  const { id, sheet } = useLocalSearchParams<{ id: string; sheet?: string }>();
  return sheet === "1" ? <InboxChat key={id} id={id} /> : <ChatScreen />;
}
