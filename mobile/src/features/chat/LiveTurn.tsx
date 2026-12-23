// The streaming reply, or the newest thought when the chat has no typing dots.
// With dots, LiveSegment owns the thought and the work it opens (useFeedItems.ts).
// Interim updates are `TurnText` rows where they came (Updates). A turn that folds once it ends
// keeps room under its text for the reply's footer and the line above the reply, so the chat's end
// stays where it is when Ripple goes.
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, visualMediaFromParts } from "@/features/artifacts/logic";
import type { Bot } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, space, T, useTheme } from "@/ui";
import { AnswerText } from "./AnswerText";
import { bubbleFitsContent, resolveAgentBubble } from "./agentBubble";
import { FEED } from "./feedModel";
import { WORK_LINE } from "./fold";
import { useLandedReply, usePacedReply } from "./replyReveal";
import { type Release, releaseIn } from "../../../../desktop/src/shared/replyPace";
import { type Item, resolveLiveBody } from "./turn";

/** The height of the row under a reply that holds Read aloud (MessageRow). */
const READ_ALOUD_ROW = 28;

type Speakers = { chatId: string; bot?: Bot; group: boolean; bots: Map<string, Bot> };

function Speaker({ bot }: { bot?: Bot }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <BotAvatar bot={bot} size={22} state="talking" animated={false} />
      <T variant="footnote" weight="700" color="ink2" numberOfLines={1}>
        {bot?.name ?? "Bot"}
      </T>
    </View>
  );
}

/** A reply's bubble, or the bare canvas, in the person's choice of look. `children` takes the text's color. */
function ReplyFrame({ bot, text, media = false, children }: { bot?: Bot; text: string; media?: boolean; children: (color?: string) => ReactNode }) {
  const { colors } = useTheme();
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  if (agentMessages !== "bubbles") return children();
  const bubble = resolveAgentBubble(bot?.bubbleColor, agentBubbleColor, colors.surface, colors.ink);
  return (
    <View
      style={{
        alignSelf: "flex-start",
        ...(bubbleFitsContent(text, media) ? { maxWidth: "88%" } : { width: "88%" }),
        borderRadius: 20,
        borderTopLeftRadius: 6,
        paddingHorizontal: 15,
        paddingVertical: 10,
        backgroundColor: bubble.backgroundColor,
        ...(!bubble.isCustom ? { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : null),
      }}
    >
      {children(bubble.isCustom ? bubble.textColor : undefined)}
    </View>
  );
}

/** The new letters of one piece of a message, between its attachments. */
export function partRelease(release: Release | undefined, whole: string, part: string) {
  const start = release ? whole.indexOf(part) : -1;
  return start < 0 ? undefined : releaseIn(release, start, start + part.length);
}

/**
 * Text the bot wrote before it moved on (an interim message, or a piece noted from an older
 * computer). While the bot works it reads as the reply it streamed as, attachments included.
 */
export function TurnText({ chatId, bot, group, bots, item }: Speakers & { item: Extract<Item, { kind: "text" }> }) {
  const showUpdates = useChatPrefs((prefs) => prefs.updates);
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const links = useMessageLinks(chatId, item.text, showUpdates);
  const { ink, release } = useLandedReply(chatId, item.key, undefined, item.text);
  if (!showUpdates) return null;
  const speaker = (item.botId ? bots.get(item.botId) : undefined) ?? bot;
  const answer = (text: string, color?: string, key = 0) =>
    <AnswerText key={key} text={text} ink={ink} release={partRelease(release, item.text, text)} plain={!markdown} color={color} paths={links.paths} cacheKey={chatId + ":" + item.key + ":" + key} />;
  const allVisual = links.parts ? visualMediaFromParts(links.parts) : [];
  return (
    <View style={{ gap: space.sm + 2 }}>
      {group && <Speaker bot={speaker} />}
      <ReplyFrame bot={speaker} text={item.text} media={!!links.parts?.some((part) => part.kind !== "text")}>
        {(color) => !links.parts ? answer(item.text, color) : (
          <View style={{ gap: space.md }}>
            {groupGalleryParts(links.parts).map((part, at) =>
              part.kind === "text" ? answer(part.text, color, at)
                : part.kind === "gallery" ? <MediaCarousel key={`g:${at}:${part.items[0]?.id ?? at}`} items={part.items} allItems={allVisual} />
                  : <InlineMedia key={part.artifact.id} artifact={part.artifact} gallery={allVisual} />)}
          </View>
        )}
      </ReplyFrame>
    </View>
  );
}

/** The live words, at the pace they are shown (replyReveal.ts). */
function LiveText({ chatId, bot, text, plain }: { chatId: string; bot?: Bot; text: string; plain: boolean }) {
  const paced = usePacedReply(chatId, text);
  return (
    <ReplyFrame bot={bot} text={paced.text}>
      {(color) => <AnswerText {...paced} plain={plain} color={color} streaming />}
    </ReplyFrame>
  );
}

/** The newest part of the turn under way: the reply as it streams in. */
export function LiveTurn({ chatId, bot, group, bots, item }: Speakers & { item: Extract<Item, { kind: "live" }> }) {
  const speakerId = useApp((state) => state.parts.live?.speakers[chatId]);
  const showUpdates = useChatPrefs((prefs) => prefs.updates);
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const speaker = (speakerId ? bots.get(speakerId) : undefined) ?? bot;
  // A new segment of the turn is a new text, with a pacer of its own.
  const streamNode = (text: string) => <LiveText key={item.liveFrom ?? 0} chatId={chatId} bot={speaker} text={text} plain={!markdown} />;
  // Only this row needs new words. Markdown reuses completed blocks and formats the growing tail when a chunk arrives.
  const body = useApp((state) => state.texts[chatId]);
  const latestRun = useApp((state) => state.running[chatId]);
  const resolved = resolveLiveBody(item, body, latestRun);
  const stream = showUpdates ? resolved.text : "";
  return (
    <View style={{ gap: space.sm + 2 }}>
      {(group || item.externalReply) && !!stream && <Speaker bot={speaker} />}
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
