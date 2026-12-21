import { Hash, Layers, Users } from "lucide-react-native";
import type { ChatSummary } from "@/link/types";
import type { Theme } from "@/ui";

export function ChannelIcon({ chat, colors }: { chat: Pick<ChatSummary, "projectChat" | "botIds">; colors: Theme["colors"] }) {
  if (chat.projectChat) return <Layers size={24} strokeWidth={1.9} color={colors.success} />;
  if ((chat.botIds?.length ?? 0) > 1) return <Users size={24} strokeWidth={1.9} color={colors.info} />;
  return <Hash size={24} strokeWidth={1.9} color={colors.accentText} />;
}
