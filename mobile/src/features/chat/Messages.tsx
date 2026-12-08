// One row of the chat: a person's bubble, a bot's reply on the canvas, its work line, cards and suggested replies,
// and the line for a turn that ended without finishing. Which rows there are, in which order, is turn.ts.
import { routedLabel } from "@/features/projects/coordinator";
import { routerLabel, turnTag } from "@/features/models/modelRouter";
import { ChatDivider, TurnTag } from "./TurnRoute";
import { isModelSwitch, modelSwitchLine, modelSwitchSpoken } from "./modelSwitch";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { BookOpen, Check, CheckSquare, ChevronDown, ChevronRight, CircleAlert, CirclePause, CornerDownRight, ExternalLink, FileText, FolderKanban, Layers, LayoutGrid, Sparkles, Square, TimerOff, Volume2 } from "lucide-react-native";
import { memo, useContext, useEffect, useLayoutEffect, useRef, type ComponentRef, type ReactNode, type RefObject } from "react";
import { findNodeHandle, Platform, ScrollView, Share, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { GestureDetector, useTapGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { captureViewToFile, exportMessagePdf, hasNativeExport } from "../../../modules/botkins-export";
import type { Artifact, Bot, Message, Run, Step } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useChat, useModels, usePart, useWatchedChat } from "@/state/hooks";
import { agentCaption } from "@/features/projects/projectChat";
import { chatRuns } from "./contextMath";
import { chatLine, type CostRun, runningApi } from "./costMeter";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { showToast, useApp } from "@/state/store";
import { bubbleFitsContent, resolveAgentBubble } from "./agentBubble";
import { MessageTimestamp } from "./MessageDates";
import { speakText, stopSpeech, useSpeakingNow } from "@/features/voice/tts";
import { ArtifactChips, InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { openArtifact, saveToPhotos, useMessageAttachments, useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, isVisualMedia, type MessagePart, visualMediaFromParts } from "@/features/artifacts/logic";
import { workWidth } from "./bits";
import { CONTINUE_OPEN_STEPS } from "./keep";
import { boardKindLabel, splitBoardQuote } from "./compose";
import { AlertActions } from "@/features/bots/AlertActions";
import { ConnectCard } from "./ConnectCard";
import { McpAppCard } from "./McpAppCard";
import { WorkflowActionCard } from "./WorkflowActionCard";
import { A2uiSurface } from "./A2uiSurface";
import { readAloudText } from "./readAloudText";
import { IncomingAgentMessage } from "./IncomingAgentMessage";
import { ProjectResultCard } from "@/features/projects/ProjectResultCard";
import { answerReceiptLabel, isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import { useChatPeople } from "./ChatPeopleLook";
import { authorOf, personTag, sideOf } from "./chatSides";
import { myself } from "./people";
import { PersonBadge } from "./PersonBadge";
import { accentOf, type PersonLook } from "./personLook";
import { DOUBLE_TAP_MS, select, selectionTouch, useSelecting } from "./selecting";
import { inlineFoldLabel, runActivityMenuSummary } from "./fold";
import { flipFold, FoldBody, type FoldHold, useOpenFolds } from "./FoldRow";
import { flipIsland, IslandReceiptExpanded, receiptChip, receiptKey, useIslandOpen } from "./Island";
import type { IslandEnding } from "./islandModel";
import { IslandChip } from "./IslandChip";
import { answerText, type Ending, type Item } from "./turn";
import { FACE_INDENT, mostIcon } from "./WorkRows";
import { openLink } from "@/ui/LinkHold";
import { Blocks, BotAvatar, Button, Chip, IconButton, linkChoices, Markdown, MessageHold, type PathLinks, radius, SelectableText, space, T, Tap, useMessageLink, useTheme } from "@/ui";
import type { MessageMenuActions } from "./messageMenu";
import { reminderExcerpt, type ReminderWhen } from "./messageReminder";
import { formatAsPlainText, formatForIMessage, shareableMarkdown, type CopyFormat } from "./messageExport";
import { openMessageMenu } from "./messageMenuOpen";
import { SwipeMessage } from "./SwipeMessage";
export type { Item };

/** What a held message's drawer can do beyond copying, selecting and reading: react, quote it in a reply, set a reminder, fork the chat from it, mark the chat unread, and pin the message. */
export type MessageActions = {
  /** Sends a reaction at once (message-reactions-v1). */
  onReact?: (index: number, time: number | undefined, emoji: string) => void;
  onReply: (text: string) => void;
  /** Create a one-shot self-destructing reminder routine for this message. */
  onRemind?: (message: Message, when: ReminderWhen) => Promise<void>;
  remindAutoDelete?: boolean;
  /** Missing in a group chat, which can't be forked. */
  onFork?: (index: number) => void;
  /** A turn is under way, so forking waits. */
  busy: boolean;
  onMarkUnread?: () => void;
  onPin?: (index: number, message: Message) => void;
  isPinned?: (index: number, time?: number) => boolean;
  /** Whose reaction is this phone's: "owner", or a member's id as the computer writes it. */
  actor?: string;
};

/** What every message's drawer has from the chat. `own` adds what this message's words allow. */
function holdMenu(message: Message, index: number, actions: MessageActions | undefined, own: Omit<MessageMenuActions, "react" | "reply" | "remind" | "fork" | "busy" | "markUnread" | "pin">, reading = false) {
  const mine = actions?.actor ? message.reactions?.find((r) => r.actor === actions.actor)?.emoji : undefined;
  openMessageMenu({
    mine,
    time: message.time,
    pinned: actions?.isPinned?.(index, message.time),
    reading,
    actions: {
      ...own,
      react: actions?.onReact ? (emoji) => actions.onReact!(index, message.time, emoji) : undefined,
      reply: actions ? () => actions.onReply(message.text) : undefined,
      remind:
        index >= 0 && actions?.onRemind
          ? {
              preview: reminderExcerpt(message.text, 120),
              autoDelete: actions.remindAutoDelete,
              schedule: (when) => actions.onRemind!(message, when),
            }
          : undefined,
      fork: actions?.onFork ? () => actions.onFork!(index) : undefined,
      busy: actions?.busy,
      markUnread: actions?.onMarkUnread,
      pin: index >= 0 && actions?.onPin ? () => actions.onPin!(index, message) : undefined,
    },
  });
}
const copyText = (text: string) => () => void Clipboard.setStringAsync(text).then(() => showToast("Copied", "success"));

function copyInFormat(text: string, title: string) {
  return (format: CopyFormat) => {
    void (async () => {
      try {
        if (format === "markdown") {
          await Clipboard.setStringAsync(shareableMarkdown(text));
          showToast("Copied Markdown", "success");
        } else if (format === "imessage") {
          await Clipboard.setStringAsync(formatForIMessage(text));
          showToast("Copied for iMessage", "success");
        } else if (format === "txt") {
          await Clipboard.setStringAsync(formatAsPlainText(text));
          showToast("Copied plain text", "success");
        } else if (format === "pdf") {
          if (!hasNativeExport) {
            showToast("Update the app to export PDFs", "error");
            return;
          }
          const copyToClipboard = Platform.OS === "ios";
          const pdfUri = await exportMessagePdf(title, text, copyToClipboard);
          if (copyToClipboard) {
            showToast("Copied PDF", "success");
          } else {
            await Share.share({ url: pdfUri, title, message: formatAsPlainText(text) }).catch(() => {});
          }
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Could not export message", "error");
      }
    })();
  };
}

async function saveCardViewToPhotos(ref: RefObject<ComponentRef<typeof View> | null>, backgroundHex: string) {
  try {
    if (!hasNativeExport) {
      showToast("Update the app to save cards as images", "error");
      return;
    }
    const tag = ref.current ? findNodeHandle(ref.current) : null;
    if (!tag) {
      showToast("Card is no longer visible", "error");
      return;
    }
    const uri = await captureViewToFile(tag, backgroundHex, 16);
    await saveToPhotos(uri);
    showToast("Saved card to Photos", "success");
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not save card image", "error");
  }
}

/** Wraps an A2UI or rich card so long-pressing opens the message menu with "Save card as image". */
function CardHold({
  message,
  index,
  actions,
  activity,
  copyContent,
  title,
  speech,
  children,
}: {
  message: Message;
  index: number;
  actions?: MessageActions;
  activity?: MessageMenuActions["activity"];
  copyContent: string;
  title: string;
  /** A card-only reply is read aloud from its card's hold too: the same id and voice as its footer. */
  speech?: { id: string; botId?: string };
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const cardRef = useRef<ComponentRef<typeof View>>(null);
  const reading = useSpeakingNow((state) => !!speech && state.id === speech.id);
  const words = speech ? readAloudText(message) : "";
  return (
    <MessageHold
      onHold={() =>
        holdMenu(message, index, actions, {
          copy: copyText(copyContent),
          copyFormat: copyContent ? copyInFormat(copyContent, title) : undefined,
          saveCardImage: () => void saveCardViewToPhotos(cardRef, colors.surface),
          activity,
          ...(speech && words && { read: () => speakText(speech.id, words, { botId: speech.botId }), stop: stopSpeech }),
        }, reading)
      }
    >
      <View ref={cardRef} collapsable={false}>
        {children}
      </View>
    </MessageHold>
  );
}

/**
 * Where a turn's work is shown: "Ran 2 commands ›", a quiet row on the chat with the icon of the
 * kind most of its steps are (WorkRows.tsx), in the work's column under the face. A tap opens the turn's activity.
 */
export function WorkLine({ chatId, runId, label, steps, failed }: { chatId: string; runId: string; label: string; steps?: Step[]; failed?: boolean }) {
  const { colors } = useTheme();
  const Icon = mostIcon(steps ?? []);
  return (
    <Tap
      onPress={() => router.push({ pathname: "/chat/activity", params: { chatId, runId } })}
      feel="select"
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      accessibilityLabel={label + ", show activity"}
      style={{ ...workWidth, alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingLeft: FACE_INDENT }}
    >
      <View style={{ width: 20, alignItems: "center" }}>
        <Icon size={14} color={failed ? colors.danger : colors.muted} strokeWidth={2.2} />
      </View>
      <T variant="subhead" color={failed ? "danger" : "muted"} numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
      <ChevronRight size={13} color={colors.faint} strokeWidth={2.4} />
    </Tap>
  );
}

/**
 * Wraps a message's text: a double tap turns it into text a part of which can be selected.
 * The phone itself recognizes the double tap (two quick presses on a view don't both arrive: the
 * text's own gestures take the second). One tap does nothing here, so a link inside still opens on
 * a tap, and a hold still opens the menu.
 */
function DoubleTap({ id, children }: { id: string; children: ReactNode }) {
  const twice = useTapGesture({ runOnJS: true, numberOfTaps: 2, maxDelay: DOUBLE_TAP_MS, onActivate: () => select(id) });
  return (
    <GestureDetector gesture={twice}>
      <View collapsable={false}>{children}</View>
    </GestureDetector>
  );
}

function Replies({ replies, onSend }: { replies: string[]; onSend: (text: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}>
      {replies.map((reply) => (
        <Chip key={reply} label={reply} onPress={() => onSend(reply)} />
      ))}
    </ScrollView>
  );
}

function Cards({
  run,
  latest,
  rich,
  onSend,
  onDraft,
  message,
  index,
  actions,
  activity,
  title,
}: {
  run: Run;
  latest: boolean;
  rich: boolean;
  onSend: (text: string) => void;
  onDraft?: (text: string) => void;
  message: Message;
  index: number;
  actions?: MessageActions;
  activity?: MessageMenuActions["activity"];
  title: string;
}) {
  const { colors } = useTheme();
  // Published Claude artifact link cards show whether rich cards are on or off.
  const claudeArtifacts = run.claudeArtifacts?.map((artifact) => (
    <View
      key={artifact.id}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        backgroundColor: colors.surface,
        borderRadius: radius.lg,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        padding: space.md,
      }}
    >
      <View style={{ width: 36, height: 36, borderRadius: radius.sm, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
        <Sparkles size={18} color={colors.accent} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="callout" weight="600" numberOfLines={1}>
          {artifact.title}
        </T>
        <T variant="footnote" color="muted" numberOfLines={1}>
          {(artifact.action === "update" ? "Updated Claude artifact" : "Claude artifact") +
            (artifact.private ? " · Private on claude.ai" : " · On claude.ai")}
        </T>
      </View>
      <Button title="Open" icon={ExternalLink} variant="secondary" size="sm" onPress={() => openLink(artifact.url)} accessibilityLabel={"Open " + artifact.title + " on claude.ai"} />
    </View>
  ));
  // A Connect card is an action, not a picture: it shows with rich cards off too.
  const connects = run.connects?.map((card) => <ConnectCard key={card.id} chatId={run.chatId} card={card} />);
  // An MCP App's view; with rich cards off, its saved summary.
  const views = run.mcpApps?.map((card) => (
    <CardHold key={card.id} message={message} index={index} actions={actions} activity={activity} copyContent={message.text || card.title || card.tool} title={card.title || title}>
      <McpAppCard chatId={run.chatId} card={card} rich={rich} />
    </CardHold>
  ));
  const a2uiViews = run.a2uiSurfaces?.map((surface) => (
    <CardHold key={surface.surfaceId} message={message} index={index} actions={actions} activity={activity} copyContent={message.text || ""} title={title}>
      <A2uiSurface chatId={run.chatId} surface={surface} rich={rich} />
    </CardHold>
  ));
  if (!rich)
    return (
      <>
        {claudeArtifacts}
        {connects}
        {views}
        {a2uiViews}
        {run.cards?.map((card) => (
          <View key={card.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <LayoutGrid size={14} color={colors.faint} strokeWidth={2.2} />
            <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
              {"Card: " + (card.title || "Untitled")}
            </T>
          </View>
        ))}
      </>
    );
  return (
    <>
      {claudeArtifacts}
      {connects}
      {views}
      {a2uiViews}
      {run.cards?.map((card) => {
        const singleHtml = card.blocks.length === 1 && card.blocks[0]?.type === "html";
        return (
          <View key={card.id} style={{ gap: space.md }}>
            <CardHold message={message} index={index} actions={actions} activity={activity} copyContent={message.text || card.title || ""} title={card.title || title}>
              {singleHtml ? (
                <View style={{ borderRadius: 22, overflow: "hidden" }}>
                  <Blocks blocks={card.blocks} title={card.title} onAnswer={onDraft} />
                </View>
              ) : (
                <View style={{ backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, padding: space.lg, gap: space.md }}>
                  {!!card.title && <T variant="headline">{card.title}</T>}
                  <Blocks blocks={card.blocks} title={card.title} onAnswer={onDraft} />
                </View>
              )}
            </CardHold>
            {latest && card.replies.length > 0 && <Replies replies={card.replies} onSend={onSend} />}
          </View>
        );
      })}
      {latest && !!run.options?.length && <Replies replies={run.options.map((option) => option.label)} onSend={(label) => onSend(run.options!.find((option) => option.label === label)?.prompt ?? label)} />}
    </>
  );
}

function Reactions({ message }: { message: Message }) {
  if (!message.reactions?.length) return null;
  return <T variant="callout">{message.reactions.map(r => r.emoji).join(" ")}</T>;
}

/**
 * A bubble that swipes: right replies (the same as Reply in its menu), left shows its time. With
 * timestamps on, the time is already there, so only the reply swipe is left; with no reply either,
 * the bubble is drawn as it is.
 */
function SwipeRow({ message, actions, timestamps, children }: { message: Message; actions?: MessageActions; timestamps: boolean; children: ReactNode }) {
  const format = useContext(MessageTimestamp);
  const onReply = actions && message.text?.trim() ? () => actions.onReply(message.text) : undefined;
  const time = timestamps ? undefined : message.time;
  if (!onReply && !time) return <>{children}</>;
  return (
    <SwipeMessage onReply={onReply} time={time} format={format}>
      {children}
    </SwipeMessage>
  );
}

function Stamp({ time, align }: { time?: number; align: "flex-start" | "flex-end" }) {
  const format = useContext(MessageTimestamp);
  if (!time) return null;
  return (
    <T variant="caption" color="faint" style={{ alignSelf: align, fontWeight: "400" }}>
      {format(time)}
    </T>
  );
}

/** Brief accent outline over a jumped-to user bubble that fades away cleanly without changing bubble shape. */
function BubbleHighlightRing({ seq, style }: { seq: number; style: ViewStyle }) {
  const { colors } = useTheme();
  const still = !!useReducedMotion();
  const opacity = useSharedValue(still ? 0.85 : 0.95);

  useEffect(() => {
    if (still) {
      opacity.value = 0.85;
      return;
    }
    opacity.value = 0.95;
    opacity.value = withDelay(240, withTiming(0, { duration: 1200 }));
  }, [seq, still, opacity]);

  const animStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        { borderWidth: 2, borderColor: colors.accent },
        style,
        animStyle,
      ]}
    />
  );
}

/**
 * A person's message. This phone's own person's is on the right; anyone else's is on the left
 * (chatSides.ts), with their name in their accent color over it and their round badge at its top
 * left, on the first of their messages in a row.
 */
/** Above the person's message in a project chat: who it went to, and the model when one was picked for it ("project-chat-v1"). */
function AgentCaption({ agent, routed, bots }: { agent: NonNullable<Message["agent"]>; routed?: Message["routed"]; bots: Map<string, Bot> }) {
  const models = useModels();
  return (
    <T variant="footnote" color="muted" numberOfLines={1}>
      {/* Routed by a decision model ("decision-routing-v1"): "Routed to Glory · microsoft-decision-1.1 · 94%". */}
      {routed ? routedLabel(routed, (id) => bots.get(id)?.name) : agentCaption(agent, [...bots.values()], models)}
    </T>
  );
}

export function UserBubble({ message, index, timestamps, id, chatId = "", actions, paths, media, side = "right", speaker, person, first = true, highlightSeq = 0, agentBots }: { /** A project chat's bots: the message shows who it went to. */ agentBots?: Map<string, Bot>; message: Message; index: number; timestamps: boolean; id: string; chatId?: string; actions?: MessageActions; paths?: PathLinks; media: Artifact[]; /** "left" for someone else's message. */ side?: "left" | "right"; /** Who wrote it, when it is someone else's. */ speaker?: string; /** Their badge's look. */ person?: PersonLook; /** The first of their messages in a row: it shows their name and badge. */ first?: boolean; /** Monotonic trigger when jumped to from a pin or the scroll timeline. */ highlightSeq?: number }) {
  const { colors, dark } = useTheme();
  const left = side === "left";
  const end = left ? "flex-start" : "flex-end";
  const corner = left ? { borderTopLeftRadius: first ? 6 : 20 } : { borderBottomRightRadius: 6 };
  const selecting = useSelecting((state) => state.id === id);
  const open = useMessageLink();
  const resolvedAttachments = useMessageAttachments(chatId, message.attachments, !!chatId);
  const visualAttachments = (message.attachments ?? [])
    .map((file) => resolvedAttachments[file.path])
    .filter((item): item is Artifact => !!item && isVisualMedia(item));
  const otherAttachments = (message.attachments ?? []).filter((file) => {
    const item = resolvedAttachments[file.path];
    return !item || !isVisualMedia(item);
  });
  // A Today item the person chose to discuss is a card here: it comes as a record the computer kept
  // with the message, or (from a computer that can't keep one) quoted at the top of the text.
  const quoted = splitBoardQuote(message.text ?? "");
  const record = message.mentions?.find((mention) => mention.kind === "board");
  const card = record?.kind === "board" ? { kind: boardKindLabel(record.board ?? "feed"), title: record.label, body: record.body ?? "" } : quoted.card;
  const rest = message.answer ? answerText(message) : record ? (message.text ?? "") : quoted.rest;
  const chips = (message.mentions ?? []).filter((mention) => mention.kind !== "board");
  // An answer to a bot's request shows the request it answered above it, as a quote does.
  const above = message.quote || message.answer?.title;
  const column = (
    <View style={left ? { flex: 1, minWidth: 0, alignItems: end, gap: 4 } : { alignItems: end, gap: 4, paddingLeft: "16%" }}>
      {!!agentBots && !!message.agent && <AgentCaption agent={message.agent} routed={message.routed} bots={agentBots} />}
      {left && first && !!speaker && (
        <T variant="footnote" weight="500" numberOfLines={1} style={{ color: accentOf(person?.id ?? authorOf(message), dark) }}>
          {speaker}
        </T>
      )}
      {!!above && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" }} accessibilityLabel={(message.answer ? "Answered: " : "Replying to: ") + above}>
          <CornerDownRight size={13} color={colors.faint} strokeWidth={2.2} />
          <T variant="footnote" color="muted" numberOfLines={message.answer ? 2 : 1} style={{ flexShrink: 1 }}>
            {above}
          </T>
        </View>
      )}
      {visualAttachments.length >= 2 && <MediaCarousel items={visualAttachments} maxWidth={300} align={end} />}
      {visualAttachments.length === 1 && <InlineMedia artifact={visualAttachments[0]} gallery={visualAttachments} maxWidth={280} align={end} />}
      {otherAttachments.length > 0 && (
        <View style={{ alignItems: end, gap: 4 }}>
          {otherAttachments.map((file) => {
            const artifact = resolvedAttachments[file.path];
            const chip = (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", height: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.sunken }}>
                <FileText size={14} color={colors.muted} strokeWidth={2.2} />
                <T variant="footnote" weight="600" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {file.name}
                </T>
              </View>
            );
            return artifact ? (
              <Tap key={file.path} onPress={() => openArtifact(artifact)} feel="select" accessibilityRole="button" accessibilityLabel={"Open " + file.name}>
                {chip}
              </Tap>
            ) : (
              <View key={file.path}>{chip}</View>
            );
          })}
        </View>
      )}
      {card && (
        <View accessible accessibilityLabel={card.kind + ": " + card.title} style={{ alignSelf: "stretch", gap: 2, padding: space.md, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, backgroundColor: colors.surface }}>
          <T variant="caption" weight="700" color="muted">
            {card.kind}
          </T>
          <T variant="subhead" weight="700" numberOfLines={2}>
            {card.title}
          </T>
          {!!card.body && (
            <T variant="footnote" color="ink2" numberOfLines={4}>
              {card.body}
            </T>
          )}
          {!rest && highlightSeq > 0 && <BubbleHighlightRing seq={highlightSeq} style={{ borderRadius: radius.lg }} />}
        </View>
      )}
      {chips.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: end, gap: 4 }}>
          {chips.map((mention) => {
            const Icon =
              mention.kind === "project"
                ? FolderKanban
                : mention.kind === "task"
                  ? mention.taskKind === "epic"
                    ? Layers
                    : CheckSquare
                  : mention.kind === "wiki"
                    ? BookOpen
                    : mention.kind === "file"
                      ? FileText
                      : null;
            const key = mention.kind + ":" + ("path" in mention ? mention.path : mention.id);
            const chipBody = (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", height: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.sunken }}>
                {Icon && <Icon size={14} color={colors.muted} strokeWidth={2.2} />}
                <T variant="footnote" weight="600" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {mention.label}
                </T>
              </View>
            );
            if (mention.kind === "task") {
              return (
                <Tap
                  key={key}
                  feel="select"
                  accessibilityLabel={"Open " + (mention.taskKind === "epic" ? "epic " : "task ") + mention.label}
                  onPress={() => router.push({ pathname: "/task/[id]", params: { id: mention.id } })}
                >
                  {chipBody}
                </Tap>
              );
            }
            return <View key={key}>{chipBody}</View>;
          })}
        </View>
      )}
      {!!rest &&
        (selecting ? (
          <View {...selectionTouch} style={{ backgroundColor: colors.bubble, borderRadius: 20, ...corner, paddingHorizontal: 15, paddingVertical: 10 }}>
            <SelectableText text={rest} markdown={false} color={colors.onBubble} onDone={() => useSelecting.getState().id === id && select(null)} />
            {highlightSeq > 0 && <BubbleHighlightRing seq={highlightSeq} style={{ borderRadius: 20, ...corner }} />}
          </View>
        ) : (
          <MessageHold onHold={(link) => holdMenu(message, index, actions, { copy: copyText(rest), copyFormat: copyInFormat(rest, speaker ? "Message from " + speaker : "Message"), select: () => select(id), link: link ? linkChoices(link, open) : undefined })}>
            <DoubleTap id={id}>
              <View style={{ backgroundColor: colors.bubble, borderRadius: 20, ...corner, paddingHorizontal: 15, paddingVertical: 10 }}>
                <Markdown text={rest} inline color={colors.onBubble} paths={paths} />
                {highlightSeq > 0 && <BubbleHighlightRing seq={highlightSeq} style={{ borderRadius: 20, ...corner }} />}
              </View>
            </DoubleTap>
          </MessageHold>
        ))}
      {media.length > 0 && <ArtifactChips items={media} align={end} />}
      <Reactions message={message} />
      {timestamps && <Stamp time={message.time} align={end} />}
    </View>
  );
  // Someone else's: their badge at the top left (room kept for it under the first), then the column.
  const bubble = left ? (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingRight: "12%" }}>
      <View style={{ width: 26 }}>{first && !!person && <PersonBadge person={person} size={26} />}</View>
      {column}
    </View>
  ) : (
    column
  );
  // A message with no words of its own (a file, a card) still opens the drawer, to react or reply.
  if (rest || !actions) return bubble;
  const fallbackText = message.text ?? "";
  return <MessageHold onHold={() => holdMenu(message, index, actions, { copy: copyText(fallbackText), copyFormat: fallbackText ? copyInFormat(fallbackText, speaker ? "Message from " + speaker : "Message") : undefined })}>{bubble}</MessageHold>;
}

function CommandBlock({ message }: { message: Message }) {
  const { colors, type } = useTheme();
  return (
    <View style={{ backgroundColor: colors.sunken, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm }}>
      <Text selectable maxFontSizeMultiplier={1.3} style={[type.mono, { color: colors.muted }]}>
        {message.text}
      </Text>
    </View>
  );
}

function Speaker({ bot }: { bot?: Bot }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <BotAvatar bot={bot} size={22} />
      <T variant="footnote" weight="700" color="ink2" numberOfLines={1}>
        {bot?.name ?? "Bot"}
      </T>
    </View>
  );
}

/** Reads a reply aloud, or stops it while it is being read. Small and quiet, with a 44-point target. */
function ReadAloud({ id, text, botId }: { id: string; text: string; botId?: string }) {
  const { colors } = useTheme();
  const reading = useSpeakingNow((state) => state.id === id);
  return (
    <IconButton
      icon={reading ? Square : Volume2}
      size={28}
      color={reading ? colors.accentText : colors.faint}
      label={reading ? "Stop reading" : "Read aloud"}
      onPress={() => (reading ? stopSpeech() : speakText(id, text, { botId }))}
      style={{ marginLeft: -6 }}
    />
  );
}

/** A bot's reply. A hold opens its drawer: reactions, Turn activity (when the turn did work), Reply, Fork from here, Mark unread, Pin message, Copy message, Read aloud (or Stop reading), Select text and Share. */
function Reply({ message, index, id, botId, bot, title, markdown, actions, activity, paths, parts }: { message: Message; index: number; id: string; /** The bot that wrote it, for its own voice. */ botId?: string; bot?: Bot; title?: string; markdown: boolean; actions?: MessageActions; activity?: MessageMenuActions["activity"]; paths?: PathLinks; /** The text and its MEDIA: attachments in order, when it has any the computer knows. */ parts?: MessagePart[] }) {
  const { colors } = useTheme();
  const agentMessages = usePrefs((prefs) => prefs.agentMessages);
  const agentBubbleColor = usePrefs((prefs) => prefs.agentBubbleColor);
  const reading = useSpeakingNow((state) => state.id === id);
  const selecting = useSelecting((state) => state.id === id);
  const open = useMessageLink();
  const asBubble = agentMessages === "bubbles" && !!message.text.trim();
  const bubble = asBubble ? resolveAgentBubble(bot?.bubbleColor, agentBubbleColor, colors.surface, colors.ink) : null;
  const textColor = bubble?.isCustom ? bubble.textColor : undefined;
  const fits = bubbleFitsContent(message.text, !!parts?.some((part) => part.kind !== "text"));
  const wrapBubble = (body: ReactNode) =>
    bubble ? (
      <View
        style={{
          alignSelf: "flex-start",
          ...(fits ? { maxWidth: "88%" } : { width: "88%" }),
          borderRadius: 20,
          borderTopLeftRadius: 6,
          paddingHorizontal: 15,
          paddingVertical: 10,
          backgroundColor: bubble.backgroundColor,
          ...(!bubble.isCustom ? { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : null),
        }}
      >
        {body}
      </View>
    ) : (
      body
    );
  // While its text is being selected the message is one native text view, outside the menu: a
  // hold there belongs to the selection.
  if (selecting)
    return (
      <View {...selectionTouch}>
        {wrapBubble(
          <SelectableText
            text={message.text}
            markdown={markdown}
            color={bubble ? bubble.textColor : undefined}
            onDone={() => useSelecting.getState().id === id && select(null)}
          />,
        )}
      </View>
    );
  return (
    <MessageHold
      onHold={(link) =>
        holdMenu(message, index, actions, {
          copy: copyText(message.text),
          copyFormat: copyInFormat(message.text, title || "Message"),
          activity,
          select: () => select(id),
          read: () => speakText(id, readAloudText(message), { botId }),
          stop: stopSpeech,
          share: () => void Share.share({ message: message.text }).catch(() => {}),
          link: link ? linkChoices(link, open) : undefined,
        }, reading)
      }
    >
      <DoubleTap id={id}>
        {wrapBubble(
          parts ? (
            // Each attachment is drawn where it was written (2+ consecutive visual items as a swipeable carousel), and its raw MEDIA: line is not shown.
            (() => {
              const display = groupGalleryParts(parts);
              const allVisual = visualMediaFromParts(parts);
              return (
                <View style={{ gap: space.md }}>
                  {display.map((part, at) =>
                    part.kind === "text" ? (
                      <Markdown key={at} text={part.text} plain={!markdown} color={textColor} paths={paths} />
                    ) : part.kind === "gallery" ? (
                      <MediaCarousel key={`g:${at}:${part.items[0]?.id ?? at}`} items={part.items} allItems={allVisual} />
                    ) : (
                      <InlineMedia key={part.artifact.id} artifact={part.artifact} gallery={allVisual} />
                    ),
                  )}
                </View>
              );
            })()
          ) : (
            <Markdown text={message.text} plain={!markdown} color={textColor} paths={paths} />
          ),
        )}
      </DoubleTap>
    </MessageHold>
  );
}

/** A finished turn's chip under its reply: done, or how it ended (stopped, failed), with the outcome spoken first. */
function receiptChipProps(fold: { run: Run; line: string; ending?: IslandEnding }) {
  const { state, spoken } = receiptChip(fold.run, fold.line, fold.ending);
  return { state, spoken };
}

/** Reply footer: Read aloud, timestamp, and an optional inline folded completion trigger that expands in place. */
function ReplyFooter({
  chatId,
  itemKey,
  message,
  speaker,
  timestamps,
  fold,
  bot,
  bots,
  holdFold,
}: {
  chatId: string;
  itemKey: string;
  message: Message;
  speaker?: string;
  timestamps: boolean;
  fold?: Extract<Item, { kind: "fold" }>;
  bot?: Bot;
  bots: Map<string, Bot>;
  holdFold?: FoldHold;
}) {
  const { colors } = useTheme();
  const spoken = message.actionCard ? "" : readAloudText(message);
  const showReadAloud = !!spoken;
  const showStamp = timestamps && !!message.time;
  // The receipt has its own key and starts folded to its one row, whatever Steps and Thinking are set to.
  const foldKey = fold ? (fold.island ? receiptKey(chatId, fold.run.id) : chatId + ":" + fold.run.id) : "";
  const openIsland = useIslandOpen(foldKey, !!fold?.run.steps?.some((step) => step.status === "Failed"), true);
  const openFold = useOpenFolds((state) => !!(fold && !fold.island && state[foldKey]));
  const open = fold?.island ? openIsland : openFold;
  // A turn that ended while this chat was open animates into its done chip; one from history is drawn still.
  const fresh = useRef(!!fold?.island && useApp.getState().running[chatId]?.id === fold.run.id).current;
  const lineRef = useRef<ComponentRef<typeof View>>(null);
  const wholeRef = useRef<ComponentRef<typeof View>>(null);
  const wasRef = useRef<number | null>(null);

  const flipCurrent = () => {
    if (!fold) return;
    if (fold.island) flipIsland(foldKey, open);
    else flipFold(foldKey);
  };
  const toggle = () => {
    if (!fold) return;
    const at = lineRef.current;
    if (!at || !holdFold) return flipCurrent();
    at.measureInWindow((_x, y) => {
      wasRef.current = y;
      flipCurrent();
    });
  };
  useLayoutEffect(() => {
    const before = wasRef.current;
    if (before === null || !holdFold) return;
    wasRef.current = null;
    lineRef.current?.measureInWindow((_x, top) => wholeRef.current?.measureInWindow((_x2, y, _w, height) => holdFold({ was: before, top, bottom: y + height })));
  }, [open, holdFold]);

  if (!showReadAloud && !showStamp && !fold) return null;
  // With the island, the receipt is its done chip or finished card under the line, not words on it.
  const inline = fold && !fold.island ? inlineFoldLabel(fold) : null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View ref={wholeRef} collapsable={false}>
      <View ref={lineRef} collapsable={false} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28 }}>
        {showReadAloud && <ReadAloud id={chatId + ":" + itemKey} text={spoken} botId={speaker} />}
        {showStamp && <Stamp time={message.time} align="flex-start" />}
        {fold && inline && (
          <>
            {(showReadAloud || showStamp) && (
              <T variant="footnote" color="faint" importantForAccessibility="no">
                ·
              </T>
            )}
            <Tap
              onPress={toggle}
              feel="select"
              sink={0.98}
              hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
              accessibilityLabel={fold.line + (open ? ", hide work" : ", show work")}
              accessibilityState={{ expanded: open }}
              style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, flexShrink: 1 }}
            >
              {inline.failed ? (
                <CircleAlert size={13} color={colors.danger} strokeWidth={2.5} />
              ) : (
                <Check size={13} color={colors.success} strokeWidth={2.8} />
              )}
              <T
                variant="footnote"
                color={inline.failed ? "danger" : "muted"}
                numberOfLines={1}
                style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}
              >
                {inline.label}
              </T>
              <Chevron size={12} color={inline.failed ? colors.danger : colors.faint} strokeWidth={2.6} />
            </Tap>
          </>
        )}
      </View>
      {fold?.island ? (
        open ? (
          <IslandReceiptExpanded chatId={chatId} bot={bot} run={fold.run} line={fold.line} ending={fold.ending} onClose={toggle} />
        ) : (
          <IslandChip {...receiptChipProps(fold)} label={fold.line} fresh={fresh} onPress={toggle} hint="Shows the steps" />
        )
      ) : fold && open ? (
        <FoldBody chatId={chatId} run={fold.run} entries={fold.entries} bot={bot} bots={bots} />
      ) : null}
    </View>
  );
}

export const MessageRow = memo(function MessageRow({ item, chatId, group, bots, onSend, onDraft, onOpenChat, actions, holdFold, replyRef, continues = false, highlightSeq = 0 }: { replyRef?: RefObject<ComponentRef<typeof View> | null>; item: Extract<Item, { kind: "message" }>; chatId: string; group: boolean; bots: Map<string, Bot>; /** It follows a message by the same person: no name or badge again. */ continues?: boolean; onSend: (text: string) => void; /** Text a custom view hands over, for the message box. */ onDraft?: (text: string) => void; onOpenChat?: (chatId: string) => void; actions?: MessageActions; holdFold?: FoldHold; highlightSeq?: number }) {
  const rich = useChatPrefs((prefs) => prefs.richCards);
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const timestamps = useChatPrefs((prefs) => prefs.timestamps);
  const { message, run, end, latest } = item;
  // Whose voice reads it: the bot that wrote it, or the chat's bot.
  const chat = useChat(chatId);
  const chatBot = chat?.botId;
  const speaker = message.botId ?? chatBot;
  // Someone else's message is on the left, with their name and badge (chatSides.ts).
  const people = useChatPeople();
  const me = myself(usePart("meta"));
  // Paths the computer knows become links, and a reply's MEDIA: attachments are drawn where they were
  // written (under the text in the person's own message). A reply still
  // being written is left alone until it ends, so half a path is never asked about.
  const links = useMessageLinks(chatId, message.text ?? "", message.role !== "command" && !(latest && run?.status === "Working"));
  // A project's result card ("project-coordinator-v1"): Botkins' notice about a thread or a task, never a bot's reply.
  if (message.projectCard) return <ProjectResultCard card={message.projectCard} bots={bots} onOpenChat={onOpenChat} />;
  if (message.role === "user") {
    if (isAgentMessage(message)) {
      return <IncomingAgentMessage message={message} bots={bots} calledBotId={chatBot} />;
    }
    if (item.receipt || isAnswerReceipt(message)) {
      const label = answerReceiptLabel(message);
      return (
        <View style={{ alignSelf: "flex-end", paddingVertical: 2, paddingHorizontal: 4 }} accessible accessibilityLabel={label}>
          <T variant="caption" color="muted" numberOfLines={2} style={{ textAlign: "right" }}>
            {label}
          </T>
        </View>
      );
    }
    const side = sideOf(message, me);
    const author = authorOf(message);
    const person = side === "left" ? (people.get(author) ?? { id: author, name: personTag(message, undefined, me, people) }) : undefined;
    return (
      <SwipeRow message={message} actions={actions} timestamps={timestamps}>
        <UserBubble message={message} index={item.index} timestamps={timestamps} id={chatId + ":" + item.key} chatId={chatId} actions={actions} paths={links.paths} media={links.media} side={side} speaker={personTag(message, run, me, people)} person={person} first={!continues} highlightSeq={highlightSeq} agentBots={chat?.projectChat ? bots : undefined} />
      </SwipeRow>
    );
  }
  // A model switch: "<previous> → <selected>" as a divider, where it happened.
  if (isModelSwitch(message)) return <ChatDivider text={modelSwitchLine(message)} spoken={modelSwitchSpoken(message)} />;
  if (message.role === "command") {
    const hasSurfaces = !!message.a2uiSurfaces?.length;
    return (
      <View style={{ gap: space.sm }}>
        {(!message.textFromCards || !hasSurfaces) && (
          <MessageHold onHold={() => holdMenu(message, item.index, actions, { copy: copyText(message.text), copyFormat: copyInFormat(message.text, "Command output") })}>
            <View><CommandBlock message={message} /></View>
          </MessageHold>
        )}
        {hasSurfaces &&
          message.a2uiSurfaces!.map((surface) => (
            <CardHold key={surface.surfaceId} message={message} index={item.index} actions={actions} copyContent={message.text || ""} title="Command output">
              <A2uiSurface chatId={chatId} surface={surface} rich={rich} onOpenChat={onOpenChat} />
            </CardHold>
          ))}
        <Reactions message={message} />
      </View>
    );
  }
  const speakerBot = speaker ? bots.get(speaker) : undefined;
  const exportTitle = speakerBot?.name ? `Message from ${speakerBot.name}` : "Message";
  const activitySummary = run ? runActivityMenuSummary(run) : undefined;
  const activityAction = run && activitySummary
    ? {
        ...activitySummary,
        run: () => router.push({ pathname: "/chat/activity", params: { chatId, runId: run.id } }),
      }
    : undefined;
  // A group chat's turn keeps its work line under its last reply; any other turn draws its work in place (turn.ts).
  return (
    <View ref={replyRef} collapsable={replyRef ? false : undefined} style={{ gap: space.sm }}>
      {group && <Speaker bot={message.botId ? bots.get(message.botId) : undefined} />}
      {message.actionCard ? (
        <CardHold message={message} index={item.index} actions={actions} activity={activityAction} copyContent={message.text || message.actionCard.title} title={message.actionCard.title || exportTitle}>
          <WorkflowActionCard chatId={chatId} card={message.actionCard} rich={rich} onOpenChat={onOpenChat} />
        </CardHold>
      ) : message.voiceCaption ? (
        <Reply message={{ ...message, text: message.voiceCaption }} index={item.index} id={chatId + ":" + item.key} botId={speaker} bot={speakerBot} title={exportTitle} markdown={markdown} actions={actions} activity={activityAction} />
      ) : message.textFromCards && message.a2uiSurfaces?.length ? null : (
        <SwipeRow message={message} actions={actions} timestamps={timestamps}>
          <Reply message={message} index={item.index} id={chatId + ":" + item.key} botId={speaker} bot={speakerBot} title={exportTitle} markdown={markdown} actions={actions} activity={activityAction} paths={links.paths} parts={links.parts} />
        </SwipeRow>
      )}
      {!!message.a2uiSurfaces?.length &&
        message.a2uiSurfaces.map((surface) => (
          <CardHold key={surface.surfaceId} message={message} index={item.index} actions={actions} activity={activityAction} copyContent={message.text || ""} title={exportTitle} speech={message.textFromCards ? { id: chatId + ":" + item.key, botId: speaker } : undefined}>
            <A2uiSurface
              chatId={chatId}
              surface={surface}
              rich={rich}
              onOpenChat={onOpenChat}
            />
          </CardHold>
        ))}
      <Reactions message={message} />
      {/* The turn's tag, under its last reply; a reply from before it keeps the router's quiet line. */}
      {/* A group's run model may be another member's (a reply doesn't record its own): the tag leaves it out there. */}
      {end && run && turnTag(group ? { ...run, model: undefined } : run) ? (
        <TurnTag chatId={chatId} run={group ? { ...run, model: undefined } : run} />
      ) : !!message.router && (
        <T variant="footnote" color="muted" numberOfLines={2} accessibilityLabel={"How this reply was made: " + routerLabel(message.router)}>
          {routerLabel(message.router)}
        </T>
      )}
      {end && run && <UsageLine chatId={chatId} run={run as CostRun} />}
      {/* A proactive alert: what the bot offers to do, and "Not now". */}
      {!!message.alert && !!speaker && <AlertActions botId={speaker} alert={message.alert} chatId={chatId} />}
      <ReplyFooter
        chatId={chatId}
        itemKey={item.key}
        message={message}
        speaker={speaker}
        timestamps={timestamps}
        fold={item.fold}
        bot={speakerBot}
        bots={bots}
        holdFold={holdFold}
      />
      {end && run && <Cards run={run} latest={latest} rich={rich} onSend={onSend} onDraft={onDraft} message={message} index={item.index} actions={actions} activity={activityAction} title={exportTitle} />}
    </View>
  );
});

/**
 * Settings › Chat › Show usage under replies: one faint caption under a turn's last reply, with its
 * tokens (and cost). No motion. It is drawn here only: never part of the message, so it is not
 * copied, exported, read aloud or sent to a model.
 */
function UsageLine({ chatId, run }: { chatId: string; run: CostRun }) {
  const on = useChatPrefs((prefs) => prefs.usageLine);
  const shows = useChatPrefs((prefs) => prefs.usageLineShows);
  const recent = usePart("runs");
  const view = useWatchedChat(chatId);
  if (!on || run.status === "Working") return null;
  const chatApi = shows === "cost" ? runningApi(chatRuns(chatId, recent, view?.runs) as CostRun[]).get(run.id) : undefined;
  const line = chatLine(run, shows, chatApi);
  if (!line) return null;
  return (
    <View accessible accessibilityLabel={"Usage: " + line} style={{ paddingTop: 2 }}>
      <T variant="caption" weight="400" color="muted" numberOfLines={2} style={{ fontVariant: ["tabular-nums"] }} selectable={false}>
        {line}
      </T>
    </View>
  );
}

/** The quiet line in a run the computer gave more turns by itself: "↻ Kept going: 3 plan steps were open". */
export function KeptNote({ line }: { line: string }) {
  return (
    <View style={{ minHeight: 28, justifyContent: "center" }} accessibilityLabel={line}>
      <T variant="footnote" color="faint" numberOfLines={2}>
        {line}
      </T>
    </View>
  );
}

/** A turn that ended with plan steps open: "Stopped with 2 open steps". The newest one offers Continue, which writes to the chat. */
export function OpenNote({ line, again, onSend }: { line: string; again: boolean; onSend: (text: string) => void }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 }} accessibilityLabel={line}>
      <CirclePause size={14} color={colors.faint} strokeWidth={2.3} />
      <T variant="footnote" color="faint" numberOfLines={2} style={{ flexShrink: 1 }}>
        {line}
      </T>
      {again && <Button title="Continue" size="sm" variant="ghost" onPress={() => onSend(CONTINUE_OPEN_STEPS)} />}
    </View>
  );
}

/**
 * A turn that ended without finishing, in one line: how it ended and why, in the desktop app's
 * words ("Needs you · …", "Interrupted · …", "Stopped · Reply stopped."), or "Timed out". The
 * newest such turn offers Try again, which sends its message again.
 */
export function EndedNote({ run, ending, retry }: { run: Run; ending: Ending; retry: boolean }) {
  const { colors } = useTheme();
  const line = ending.label + " · " + ending.detail;
  if (ending.kind === "stopped")
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 }} accessibilityLabel={line}>
        <CirclePause size={14} color={colors.faint} strokeWidth={2.3} />
        <T variant="footnote" color="faint" numberOfLines={2} style={{ flexShrink: 1 }}>
          {ending.label}
        </T>
        {retry && <Button title="Try again" size="sm" variant="ghost" onPress={() => void attempt(api.retry(run.id))} />}
      </View>
    );
  const soft = ending.kind === "failed" ? colors.dangerSoft : colors.warningSoft;
  const tone = ending.kind === "failed" ? "danger" : "warning";
  const Icon = ending.kind === "timed-out" ? TimerOff : CircleAlert;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, paddingLeft: space.lg, borderRadius: radius.lg, backgroundColor: soft }} accessible={!retry} accessibilityLabel={line}>
      <Icon size={18} color={colors[tone]} strokeWidth={2.3} />
      <T variant="subhead" color={tone} numberOfLines={3} style={{ flex: 1 }}>
        {line}
      </T>
      {retry && <Button title="Try again" size="sm" variant="secondary" onPress={() => void attempt(api.retry(run.id))} />}
    </View>
  );
}
