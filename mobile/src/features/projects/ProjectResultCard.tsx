// A result card in a project chat ("project-coordinator-v1", the computer's src/ProjectResultCard.tsx in the same
// words): a thread the coordinator or the person started, or a project task that finished, failed or came to
// review. A tap opens the thread or the task. The words and tones are shared (./coordinator.ts).
import { router } from "expo-router";
import { ChevronRight, GitBranch, KanbanSquare, MessagesSquare } from "lucide-react-native";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import type { Bot, ProjectCard } from "@/link/types";
import { Badge, BotAvatar, space, T, Tap, useTheme } from "@/ui";
import { cardBadge, cardCaption, cardTarget, cardTrail, trailTime, type CardTone } from "./coordinator";

const TONES: Record<CardTone, "success" | "warning" | "danger" | "accent" | "neutral"> = { positive: "success", warning: "warning", negative: "danger", accent: "accent", neutral: "neutral" };

export const ProjectResultCard = memo(function ProjectResultCard({ card, bots, onOpenChat }: { card: ProjectCard; bots: Map<string, Bot>; onOpenChat?: (chatId: string) => void }) {
  const { colors } = useTheme();
  const bot = card.botId ? bots.get(card.botId) : undefined;
  const badge = cardBadge(card);
  const target = cardTarget(card);
  const trail = cardTrail(card);
  const trailWords = trail.map((step) => step.label + " " + trailTime(step.at));
  const label = badge.label + ": " + card.title + (trailWords.length ? ". History: " + trailWords.join(", ") : "");
  const open = !target ? undefined : "chatId" in target ? () => (onOpenChat ?? openChatRoute)(target.chatId) : () => router.push({ pathname: "/task/[id]", params: { id: target.taskId } });
  const Icon = card.kind === "thread" ? MessagesSquare : KanbanSquare;
  const body = (
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.line }]}>
      <View style={styles.head}>
        {bot ? <BotAvatar bot={bot} size={24} badge={false} /> : <Icon size={18} color={colors.muted} strokeWidth={2.2} />}
        <T variant="callout" weight="600" numberOfLines={1} style={{ flex: 1 }}>
          {card.title}
        </T>
        <Badge label={badge.label} tone={TONES[badge.tone]} />
        {open && <ChevronRight size={14} color={colors.faint} strokeWidth={2.6} />}
      </View>
      <View style={styles.caption}>
        <T variant="caption" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
          {cardCaption(card, (id) => bots.get(id)?.name)}
        </T>
        {card.branch && (
          <View style={styles.branch}>
            <GitBranch size={11} color={colors.muted} strokeWidth={2.4} />
            <T variant="caption" color="muted" numberOfLines={1} style={{ fontFamily: "Menlo", flexShrink: 1 }}>
              {card.branch}
            </T>
          </View>
        )}
      </View>
      {!!card.summary && (
        <T variant="footnote" color="ink2" numberOfLines={3}>
          {card.summary}
        </T>
      )}
      {trail.length > 0 && (
        <T variant="caption" color="muted" numberOfLines={2} style={{ fontVariant: ["tabular-nums"] }}>
          {trail.map((step, i) => (
            <T key={i} variant="caption" color={i === trail.length - 1 ? "ink" : "muted"} weight={i === trail.length - 1 ? "600" : undefined}>
              {(i > 0 ? "  ·  " : "") + step.label + " " + trailTime(step.at)}
            </T>
          ))}
        </T>
      )}
    </View>
  );
  return open ? (
    <Tap onPress={open} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={card.kind === "thread" ? "Opens the thread" : "Opens the task"} style={styles.wrap}>
      {body}
    </Tap>
  ) : (
    <View style={styles.wrap} accessible accessibilityLabel={label}>
      {body}
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: { alignSelf: "stretch", marginVertical: space.xs },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.xs },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm },
  caption: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  branch: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1 },
});
