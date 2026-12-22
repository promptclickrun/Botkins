// One thing a bot is doing, did or will do. A tap opens its chat, or its routine.
import { router } from "expo-router";
import { Activity, AlertCircle, CalendarClock, CheckCircle2, type LucideIcon, MessageCircle } from "lucide-react-native";
import { openChat } from "@/features/chat/navigate";
import { IconTile, Row, T, useTheme } from "@/ui";
import type { BotActivityRow, BotActivityTopic } from "./botSettingsGroups";

const ICONS: Record<BotActivityTopic, LucideIcon> = { active: Activity, work: CheckCircle2, error: AlertCircle, schedule: CalendarClock, chat: MessageCircle };

export function BotActivityItem({ item }: { item: BotActivityRow }) {
  const { colors } = useTheme();
  const { routineId, chatId } = item;
  const open = routineId ? () => router.push({ pathname: "/routine/[id]", params: { id: routineId } }) : chatId ? () => openChat(chatId) : undefined;
  return (
    <Row leading={<IconTile icon={ICONS[item.topic]} color={item.topic === "error" ? colors.warning : colors.ink} />} title={item.title} subtitle={item.subtitle}
      trailing={item.timestamp ? <T variant="footnote" color="muted">{item.timestamp}</T> : undefined} chevron={!!open} onPress={open} />
  );
}
