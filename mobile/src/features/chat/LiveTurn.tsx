// The turn a bot is working on now. Its one plain action sits beside Ripple at the end of the chat,
// and its work opens above the dots (LiveSegment.tsx, the approved 1219 design). This row shows
// only the bot's newest thought as it streams, as one muted headline (thoughtHeadline; Activity has
// the whole thought; none with Thinking off), and then the reply as it is written.
// Interim updates are `TurnText` rows where they came (Updates). A turn that folds once it ends
// keeps room under its text for the reply's footer and the line above the reply, so the chat's end
// stays where it is when Ripple goes.
import { StyleSheet, View } from "react-native";
import type { Bot } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, space, T, useTheme } from "@/ui";
import { AnswerText } from "./AnswerText";
import { thoughtHeadline } from "./activityStory";
import { bubbleFitsContent, resolveAgentBubble } from "./agentBubble";
import { Aside } from "./Aside";
import { FEED } from "./feedModel";
import { WORK_LINE } from "./fold";
import { liveTurnDisplay } from "./liveDisplay";
import { LiveThought } from "./LiveThought";
import { type Item, resolveLiveBody } from "./turn";

/** The height of the row under a reply that holds Read aloud (MessageRow). */
const READ_ALOUD_ROW = 28;

/** Text the bot wrote before it moved on (an interim message, or a piece noted from an older computer): one of its updates. */
export function TurnText({ chatId, item }: { chatId?: string; item: Extract<Item, { kind: "text" }> }) {
  const showUpdates = useChatPrefs((prefs) => prefs.updates);
  if (!showUpdates) return null;
  return <Aside kind="update" text={item.text} chatId={chatId} canvas active={!!item.active} />;
}

/** The newest part of the turn under way: its newest thought while it thinks, then the reply as it streams in. */
export function LiveTurn({ chatId, bot, group, bots, item }: { chatId: string; bot?: Bot; group: boolean; bots: Map<string, Bot>; item: Extract<Item, { kind: "live" }> }) {
  const { colors } = useTheme();
  const intent = useApp((state) => state.parts.live?.intents[chatId]);
  const speakerId = useApp((state) => state.parts.live?.speakers[chatId]);
  const work = useChatPrefs((prefs) => prefs.work);
  const showThinking = useChatPrefs((prefs) => prefs.showThinking);
  const showUpdates = useChatPrefs((prefs) => prefs.updates);
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const speaker = (speakerId ? bots.get(speakerId) : undefined) ?? bot;
  const bubble = agentMessages === "bubbles" ? resolveAgentBubble(speaker?.bubbleColor, agentBubbleColor, colors.surface, colors.ink) : null;
  const streamTextColor = bubble?.isCustom ? bubble.textColor : undefined;
  const streamNode = (text: string) =>
    bubble ? (
      <View
        style={{
          alignSelf: "flex-start",
          ...(bubbleFitsContent(text) ? { maxWidth: "88%" } : { width: "88%" }),
          borderRadius: 20,
          borderTopLeftRadius: 6,
          paddingHorizontal: 15,
          paddingVertical: 10,
          backgroundColor: bubble.backgroundColor,
          ...(!bubble.isCustom ? { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : null),
        }}
      >
        <AnswerText text={text} plain={!markdown} color={streamTextColor} streaming />
      </View>
    ) : (
      <AnswerText text={text} plain={!markdown} streaming />
    );
  // Only this row needs new words. Markdown reuses completed blocks and formats the growing tail when a chunk arrives.
  const body = useApp((state) => state.texts[chatId]);
  const latestRun = useApp((state) => state.running[chatId]);
  const resolved = resolveLiveBody(item, body, latestRun);
  const visible = liveTurnDisplay({ stream: resolved.text, thinking: resolved.thinking, intent, work, showThinking, showUpdates });
  const stream = visible.stream;
  // The thought gives way to the reply: once text comes, it is the reply's place. Its headline is
  // taken here, once, from the whole thought: a title holds over its body, and Activity has the rest.
  const thinking = !stream ? thoughtHeadline(visible.thinking) : "";
  return (
    <View style={{ gap: space.sm + 2 }}>
      {(group || item.externalReply) && !!stream && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <BotAvatar bot={speaker} size={22} state="talking" animated={false} />
          <T variant="footnote" weight="700" color="ink2" numberOfLines={1}>
            {speaker?.name ?? "Bot"}
          </T>
        </View>
      )}
      {!!thinking && <LiveThought text={thinking} />}
      {stream && item.reserve ? (
        // Ripple's row already fills most of the space Read aloud and the line above the reply take.
        <View style={{ gap: space.sm }}>
          {streamNode(stream)}
          <View style={{ height: READ_ALOUD_ROW + WORK_LINE + space.sm - FEED.RIPPLE_HEIGHT - FEED.GAP }} />
        </View>
      ) : stream ? (
        streamNode(stream)
      ) : null}
    </View>
  );
}
