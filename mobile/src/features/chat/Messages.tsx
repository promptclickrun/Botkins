// One row of the chat: a person's bubble, a bot's reply on the canvas, its work line, cards and suggested replies,
// and the line for a turn that ended without finishing. Which rows there are, in which order, is turn.ts.
import { openActivity } from "@/features/face/layout/beside";
import { routedLabel } from "@/features/projects/coordinator";
import { routerLabel } from "@/features/models/modelRouter";
import { ChatDivider, TurnTag } from "./TurnRoute";
import { isModelSwitch, modelSwitchLine, modelSwitchNote, modelSwitchSpoken } from "./modelSwitch";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { BookOpen, Check, CheckSquare, ChevronDown, ChevronRight, CircleAlert, RotateCcw, CirclePause, CornerDownRight, ExternalLink, FileText, FolderKanban, Layers, Sparkles, Square, TimerOff, Volume2 } from "lucide-react-native";
import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { findNodeHandle, Platform, Share, StyleSheet, Text, View, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { captureViewToFile, exportMessagePdf, hasNativeExport } from "../../../modules/botkins-export";
import type { Artifact, Bot, Card, Message, Run, Step } from "@/link/types";
import { promptPreview } from "../../../../desktop/src/shared/authoring";
import { useChatPrefs } from "@/state/chatPrefs";
import { useHostMember, useModels, usePart, useWatchedChat } from "@/state/hooks";
import { parseScopedId } from "@/state/unified";
import { agentCaption } from "@/features/projects/projectChat";
import { chatRuns } from "./contextMath";
import { chatLine, type CostRun, runningApi } from "./costMeter";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { bubbleFitsContent, resolveAgentBubble } from "./agentBubble";
import { MessageTimestamp } from "./MessageDates";
import { speakText, stopSpeech, useSpeakingNow } from "@/features/voice/tts";
import { useFeedLook, useFeedWidth } from "./feedLook";
import { SwipeTarget, TwiceTarget } from "./FeedTouch";
import { ArtifactChips, Attachment, InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { isRecipeFile } from "@/features/market/recipeIntent";
import { openArtifact, saveToPhotos, useMessageAttachments, useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, isVisualMedia, type MessagePart, visualMediaFromParts } from "@/features/artifacts/logic";
import { workWidth } from "./bits";
import { boardKindLabel, splitBoardQuote } from "./compose";
import { AlertActions } from "@/features/bots/AlertActions";
import { ConnectCard } from "./ConnectCard";
import { AnswerText } from "./AnswerText";
import { partRelease, useLandedReply } from "./replyReveal";
import { McpAppCard } from "./McpAppCard";
import { WidgetPreview } from "./WidgetPreview";
import { WorkflowActionCard } from "./WorkflowActionCard";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { alertText } from "../../../../desktop/src/shared/proactiveCard";
import { groupReceipt } from "../../../../desktop/src/shared/interactionGroup";
import { legacyCard, quickReplies, type LegacyFrame } from "../../../../desktop/src/shared/legacyCard";
import { readAloudText } from "./readAloudText";
import { IncomingAgentMessage } from "./IncomingAgentMessage";
import { taskChatCard } from "../../../../desktop/src/shared/taskChatCard";
import { deliveryName } from "../../../../desktop/src/shared/chatUpdates";
import { TaskMessageCard } from "./TaskMessageCard";
import { ProjectResultCard } from "@/features/projects/ProjectResultCard";
import { answerReceiptLabel, isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import { useChatPeople } from "./ChatPeopleLook";
import { authorOf, personTag, sideOf } from "./chatSides";
import { PersonBadge } from "./PersonBadge";
import { accentOf, type PersonLook } from "./personLook";
import { select, selectionTouch, useSelecting } from "./selecting";
import { runActivityMenuSummary } from "./fold";
import { type FoldHold, WorkStory } from "./FoldRow";
import { answerText, replyTagRun, type Ending, type Item } from "./turn";
import { FACE_INDENT, mostIcon } from "./WorkRows";
import { openLink } from "@/ui/LinkHold";
import { BotAvatar, Button, DecisionModal, IconButton, InlineCard, linkChoices, Markdown, MessageHold, type PathLinks, radius, SelectableText, space, T, Tap, useMessageLink, useTheme } from "@/ui";
import { HtmlFrame } from "@/ui/HtmlFrame";
import type { MessageMenuActions } from "./messageMenu";
import { reminderExcerpt, type ReminderWhen } from "./messageReminder";
import { formatAsPlainText, formatForIMessage, shareableMarkdown, type CopyFormat } from "./messageExport";
import { openMessageMenu } from "./messageMenuOpen";
export type { Item };

/** What a held message's drawer can do beyond copying, selecting and reading: react, quote it in a reply, set a reminder, fork the chat from it, mark the chat unread, and pin the message. */
export type MessageActions = {
  /** Sends a reaction at once (message-reactions-v1). */
  onReact?: (index: number, time: number | undefined, emoji: string) => void;
  canVoice?: boolean;
  onEdit?: (text: string) => void;
  onReply?: (text: string) => void;
  /** Create a one-shot self-destructing reminder routine for this message. */
  onRemind?: (message: Message, when: ReminderWhen) => Promise<void>;
  remindAutoDelete?: boolean;
  /** Track this in Goals > Following up ("continuous-improvement-v1"). Missing for a member or an older computer. */
  onTrack?: (message: Message, index: number) => void;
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
function holdMenu(message: Message, index: number, actions: MessageActions | undefined, own: Omit<MessageMenuActions, "react" | "reply" | "remind" | "track" | "fork" | "busy" | "markUnread" | "pin">, reading = false) {
  const mine = actions?.actor ? message.reactions?.find((r) => r.actor === actions.actor)?.emoji : undefined;
  openMessageMenu({
    mine,
    time: message.time,
    pinned: actions?.isPinned?.(index, message.time),
    reading,
    actions: {
      ...own,
      react: actions?.onReact ? (emoji) => actions.onReact!(index, message.time, emoji) : undefined,
      reply: actions?.onReply ? () => actions.onReply!(message.text) : undefined,
      remind:
        index >= 0 && actions?.onRemind
          ? {
              preview: reminderExcerpt(message.text, 120),
              autoDelete: actions.remindAutoDelete,
              schedule: (when) => actions.onRemind!(message, when),
            }
          : undefined,
      track: index >= 0 && message.text && actions?.onTrack ? () => actions.onTrack!(message, index) : undefined,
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
  message: Message | undefined;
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
  return (
    <MessageHold
      onHold={() => {
        if (!message) return; // A live app can arrive before its reply.
        // Read when the drawer opens: a card at rest follows no store for it.
        const words = speech ? readAloudText(message) : "";
        holdMenu(message, index, actions, {
          copy: copyText(copyContent),
          copyFormat: copyContent ? copyInFormat(copyContent, title) : undefined,
          saveCardImage: () => void saveCardViewToPhotos(cardRef, colors.surface),
          activity,
          ...(actions?.canVoice !== false && speech && words && { read: () => speakText(speech.id, words, { botId: speech.botId }), stop: stopSpeech }),
        }, !!speech && useSpeakingNow.getState().id === speech.id);
      }}
    >
      <View ref={cardRef} collapsable={false}>
        {children}
      </View>
    </MessageHold>
  );
}

/**
 * Wraps a message's text: a double tap turns it into text a part of which can be selected. The
 * list recognizes the double tap (FeedTouch.tsx): two quick presses on a view don't both arrive as
 * taps, since the text's own gestures take the second. One tap does nothing here, so a link inside
 * still opens on a tap, and a hold still opens the drawer.
 */
function DoubleTap({ id, children }: { id: string; children: ReactNode }) {
  return (
    <TwiceTarget id={id} onTwice={() => select(id)}>
      {children}
    </TwiceTarget>
  );
}

function activityFor(chatId: string, run?: Run) {
  const summary = run && runActivityMenuSummary(run);
  return run && summary ? { ...summary, run: () => openActivity(chatId, run.id) } : undefined;
}

/** Keep both wrappers mounted while the final message supplies its copy, save and activity actions. */
export function McpAppRow({ chatId, item, actions }: { chatId: string; item: Extract<Item, { kind: "mcp-app" }>; actions?: MessageActions }) {
  const { rich } = useFeedLook();
  const { card, reply } = item;
  const title = card.title || card.tool;
  return <CardHold message={reply?.message} index={reply?.index ?? -1} actions={actions}
    activity={activityFor(chatId, reply?.run)} copyContent={reply?.message.text || title} title={title}>
    <McpAppCard chatId={chatId} card={card} rich={rich} />
  </CardHold>;
}

function HistoryCard({ card, chatId, latest, rich, onSend, onDraft }: {
  card: Card; chatId: string; latest: boolean; rich: boolean; onSend: (text: string) => void; onDraft?: (text: string) => void;
}) {
  const [frame, setFrame] = useState<LegacyFrame>();
  const singleHtml = card.blocks.length === 1 && card.blocks[0]?.type === "html";
  return <>
    <A2uiSurface rich={rich} chatId={chatId} {...legacyCard(latest ? card : { ...card, replies: [] }, onSend, setFrame)} />
    {frame && <DecisionModal title={singleHtml ? "" : card.title} close={() => setFrame(undefined)}>
      <HtmlFrame frame={frame.frame} height={frame.height} title={card.title} onAnswer={onDraft} />
    </DecisionModal>}
  </>;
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
  const member = useHostMember(parseScopedId(run.chatId)?.hostId);
  // HTML apps open on the computer. Only project the saved summary here.
  const apps = !member && run.apps?.map((app) => (
    <A2uiSurface key={app.id} rich={rich} chatId={run.chatId} surface={statusSurface({
      id: `chat-app-${app.id}`, title: app.title, summary: app.description,
      badge: app.sendsAnswers ? { label: "Sends answers", tone: "accent" } : undefined,
    })} />
  ));
  const claudeArtifacts = run.claudeArtifacts?.map((artifact) => (
    <InlineCard key={artifact.id}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <View style={{ width: 36, height: 36, borderRadius: radius.sm, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
          <Sparkles size={18} color={colors.accent} />
        </View>
        <View style={{ flex: 1 }}>
          <A2uiSurface inlineStatus rich={rich} chatId={run.chatId} surface={statusSurface({
            id: `claude-artifact-${artifact.id}`, title: artifact.title,
            caption: (artifact.action === "update" ? "Updated Claude artifact" : "Claude artifact") +
              (artifact.private ? " · Private on claude.ai" : " · On claude.ai"),
          })} />
        </View>
        <Button title="Open" icon={ExternalLink} variant="secondary" size="sm" style={{ alignSelf: "center" }}
          onPress={() => openLink(artifact.url)} accessibilityLabel={"Open " + artifact.title + " on claude.ai"} />
      </View>
    </InlineCard>
  ));
  // A Connect card is an action, not a picture: it shows with rich cards off too.
  const connects = run.connects?.filter(card => run.status !== "Working" || member || card.status !== "needed").map((card) => <ConnectCard key={card.id} chatId={run.chatId} card={card} />);
  const a2uiViews = run.a2uiSurfaces?.map((surface) => (
    <CardHold key={surface.surfaceId} message={message} index={index} actions={actions} activity={activity} copyContent={message.text || ""} title={title}>
      <A2uiSurface workingRow={run.status === "Working"} inChat chatId={run.chatId} surface={surface} rich={rich} />
    </CardHold>
  ));
  return (
    <>
      {apps}
      {claudeArtifacts}
      {connects}
      {a2uiViews}
      {run.cards?.map((card) => {
        if (card.widget) return <WidgetPreview key={card.id} chatId={run.chatId} cardId={card.id} widget={card.widget} rich={rich} />;
        return (
          <CardHold key={card.id} message={message} index={index} actions={actions} activity={activity} copyContent={message.text || card.title || ""} title={card.title || title}>
            <HistoryCard card={card} chatId={run.chatId} latest={latest} rich={rich} onSend={onSend} onDraft={onDraft} />
          </CardHold>
        );
      })}
      {latest && !!run.options?.length && <A2uiSurface rich={rich} chatId={run.chatId} {...quickReplies(run.id, run.options, onSend)} />}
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
function SwipeRow({ id, message, actions, timestamps, turn, children }: { /** A bot's words, not a bubble or a card. */ turn?: boolean; /** The row's own name in the list: the swipe moves the row a touch began on. */ id: string; message: Message; actions?: MessageActions; timestamps: boolean; children: ReactNode }) {
  const format = useContext(MessageTimestamp);
  const onReply = actions?.onReply && message.text?.trim() ? () => actions.onReply?.(message.text) : undefined;
  const time = timestamps ? undefined : message.time;
  if (!onReply && !time && !turn) return <>{children}</>;
  return (
    <SwipeTarget id={id} onReply={onReply} time={time} format={format} turn={turn}>
      {children}
    </SwipeTarget>
  );
}

function Stamp({ time, align }: { time?: number; align: "flex-start" | "flex-end" }) {
  const format = useContext(MessageTimestamp);
  if (!time) return null;
  return (
    <T variant="caption" color="muted" style={{ alignSelf: align, fontWeight: "400" }}>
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

/** Declared files are separate from MEDIA lines. Keep the declared name
 * visible on older hosts, and open only an artifact resolved for this chat. */
function MessageFiles({ chatId, files, end, inline }: {
  chatId: string;
  files: NonNullable<Message["attachments"]>;
  end: "flex-start" | "flex-end";
  inline?: Artifact[];
}) {
  const { colors } = useTheme();
  const seen = new Set(inline?.map((item) => item.path));
  const attachments = files.filter((file) => {
    if (seen.has(file.path)) return false;
    seen.add(file.path);
    return true;
  });
  const resolvedAttachments = useMessageAttachments(chatId, attachments, !!chatId);
  const visualAttachments = attachments
    .map((file) => resolvedAttachments[file.path])
    .filter((item): item is Artifact => !!item && isVisualMedia(item));
  const otherAttachments = attachments.filter((file) => {
    const item = resolvedAttachments[file.path];
    return !item || !isVisualMedia(item);
  });
  return (
    <>
      {visualAttachments.length >= 2 && <MediaCarousel items={visualAttachments} maxWidth={300} align={end} />}
      {visualAttachments.length === 1 && <InlineMedia artifact={visualAttachments[0]} gallery={visualAttachments} maxWidth={280} align={end} />}
      {otherAttachments.length > 0 && (
        <View style={{ alignItems: end, gap: 4 }}>
          {otherAttachments.map((file) => {
            const artifact = resolvedAttachments[file.path];
            if (artifact && isRecipeFile(artifact.name)) return <Attachment key={file.path} artifact={artifact} />;
            const chip = (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", minHeight: 32, paddingVertical: space.xs, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.sunken }}>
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
    </>
  );
}

export function UserBubble({ message, index, timestamps, id, chatId = "", actions, paths, media, side = "right", speaker, person, first = true, highlightSeq = 0, agentBots, taskCard }: { /** A project chat's bots: the message shows who it went to. */ agentBots?: Map<string, Bot>; message: Message; index: number; timestamps: boolean; id: string; chatId?: string; actions?: MessageActions; paths?: PathLinks; media: Artifact[]; taskCard?: ReactNode; /** "left" for someone else's message. */ side?: "left" | "right"; /** Who wrote it, when it is someone else's. */ speaker?: string; /** Their badge's look. */ person?: PersonLook; /** The first of their messages in a row: it shows their name and badge. */ first?: boolean; /** Monotonic trigger when jumped to from a pin or the scroll timeline. */ highlightSeq?: number }) {
  const { colors, dark } = useTheme();
  const { markdown, highlight, wrapCode } = useFeedLook();
  const [expanded, setExpanded] = useState(false);
  const left = !taskCard && side === "left";
  const end = left || taskCard ? "flex-start" : "flex-end";
  const bubbleStyle = { backgroundColor: colors.bubble, borderRadius: radius.lg, paddingHorizontal: 15, paddingVertical: 10 };
  const selecting = useSelecting((state) => state.id === id);
  const open = useMessageLink();
  const attachments = taskCard ? [] : message.attachments ?? [];
  // A Today item the person chose to discuss is a card here: it comes as a record the computer kept
  // with the message, or (from a computer that can't keep one) quoted at the top of the text.
  const quoted = splitBoardQuote(message.text ?? "");
  const record = message.mentions?.find((mention) => mention.kind === "board");
  const card = record?.kind === "board" ? { kind: boardKindLabel(record.board ?? "feed"), title: record.label, body: record.body ?? "" } : quoted.card;
  const rest = message.answer ? answerText(message) : record ? (message.text ?? "") : quoted.rest;
  const preview = taskCard ? null : promptPreview(rest);
  // Size the hold target before Yoga measures the list inside it. Use the
  // declared attachments so resolving a thumbnail cannot change text width.
  const textLayout: ViewStyle | undefined = !taskCard && (attachments.length > 0 || (markdown && !bubbleFitsContent(rest)))
    ? { alignSelf: "stretch" } : undefined;
  const chips = (message.mentions ?? []).filter((mention) => mention.kind !== "board" && !message.promptTags?.includes("#" + mention.label));
  const tagAction = (label: string) => {
    const m = message.mentions?.find(r => r.kind !== "board" && "#" + r.label === label);
    if (m?.kind === "task") return () => router.push({ pathname: "/task/[id]", params: { id: m.id } });
    if (m?.kind === "project") return () => router.push({ pathname: "/project/[id]", params: { id: m.id } });
    if (m?.kind === "wiki") return () => router.push({ pathname: "/wiki/page", params: { path: m.path } });
  };
  // An answer to a bot's request shows the request it answered above it, as a quote does.
  const above = message.quote || message.answer?.title;
  const column = (
    <View style={taskCard ? { gap: space.sm } : left ? { flex: 1, minWidth: 0, alignItems: end, gap: 4 } : { alignItems: end, gap: 4, paddingLeft: "16%" }}>
      {!taskCard && !!agentBots && !!message.agent && <AgentCaption agent={message.agent} routed={message.routed} bots={agentBots} />}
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
      {attachments.length > 0 && <MessageFiles chatId={chatId} files={attachments} end={end} />}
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
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", minHeight: 32, paddingVertical: space.xs, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: colors.sunken }}>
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
      {(!!rest || !!taskCard) &&
        (selecting && rest ? (
          <View {...selectionTouch} style={[textLayout, bubbleStyle]}>
            <SelectableText text={rest} markdown={markdown} color={colors.onBubble} onDone={() => useSelecting.getState().id === id && select(null)} />
            {highlightSeq > 0 && <BubbleHighlightRing seq={highlightSeq} style={{ borderRadius: radius.lg }} />}
          </View>
        ) : (
          <MessageHold style={textLayout} onHold={(link) => holdMenu(message, index, actions, { edit: !left && !taskCard && !message.answer && index >= 0 && actions?.onEdit ? () => actions.onEdit?.(rest) : undefined, copy: copyText(rest), copyFormat: copyInFormat(rest, speaker ? "Message from " + speaker : "Message"), select: () => select(id), link: link ? linkChoices(link, open) : undefined })}>
            <DoubleTap id={id}>
              <View style={taskCard ? undefined : bubbleStyle}>
                {taskCard ?? <Markdown text={!expanded && preview !== null ? preview : rest} user plain={!markdown}
                  color={colors.onBubble} paths={paths} highlight={highlight} wrapCode={wrapCode} cacheKey={id}
                  promptTags={message.promptTags} tagAction={message.mentions?.length ? tagAction : undefined} />}
                {preview !== null && <Tap accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(v => !v)}
                  style={{ minHeight: 44, justifyContent: "center", alignItems: "flex-start" }}>
                  <T variant="footnote" weight="600" style={{ color: colors.onBubble }}>{expanded ? "Show less" : "Show more"}</T>
                </Tap>}
                {highlightSeq > 0 && <BubbleHighlightRing seq={highlightSeq} style={{ borderRadius: radius.lg }} />}
              </View>
            </DoubleTap>
          </MessageHold>
        ))}
      {media.length > 0 && <ArtifactChips items={media} align={end} />}
      <Reactions message={message} />
      {timestamps && !taskCard && <Stamp time={message.time} align={end} />}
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
  if (rest || taskCard || !actions) return bubble;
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

function Speaker({ bot, name }: { bot?: Bot; name?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <BotAvatar bot={bot} size={22} />
      <T variant="footnote" weight="700" color="ink2" numberOfLines={1}>
        {name ?? bot?.name ?? "Bot"}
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
function Reply({ message, index, id, chatId, botId, bot, title, markdown, actions, activity, paths, parts, taskCard }: { message: Message; index: number; id: string; chatId: string; /** The bot that wrote it, for its own voice. */ botId?: string; bot?: Bot; title?: string; markdown: boolean; actions?: MessageActions; activity?: MessageMenuActions["activity"]; paths?: PathLinks; taskCard?: ReactNode; /** The text and its MEDIA: attachments in order, when it has any the computer knows. */ parts?: MessagePart[] }) {
  const { colors } = useTheme();
  const { agentMessages, agentBubbleColor, highlight, wrapCode } = useFeedLook();
  const feedWidth = useFeedWidth();
  const selecting = useSelecting((state) => state.id === id);
  const open = useMessageLink();
  const { ink, release } = useLandedReply(chatId, id, message.runId ?? "", message.text);
  const asBubble = !taskCard && agentMessages === "bubbles" && !!message.text.trim();
  const bubble = asBubble ? resolveAgentBubble(bot?.bubbleColor, agentBubbleColor, colors.surface, colors.ink) : null;
  const textColor = bubble?.isCustom ? bubble.textColor : undefined;
  const fits = bubble && bubbleFitsContent(message.text, !!parts?.some((part) => part.kind !== "text"));
  // On the canvas a reply's text is as wide as the list's rows, so a table in it is drawn once. A bubble's width is its own.
  const tableWidth = bubble || feedWidth <= 0 ? undefined : feedWidth;
  const wrapBubble = (body: ReactNode) =>
    bubble ? (
      <View
        style={{
          alignSelf: "flex-start",
          ...(fits ? { maxWidth: "92%" } : { width: "100%" }),
          borderRadius: radius.lg,
          paddingHorizontal: space.lg,
          paddingVertical: space.md,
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
          ...(actions?.canVoice !== false && { read: () => speakText(id, readAloudText(message), { botId }), stop: stopSpeech }),
          share: () => void Share.share({ message: message.text }).catch(() => {}),
          link: link ? linkChoices(link, open) : undefined,
          // Read when the drawer opens: a reply at rest follows no store for it.
        }, useSpeakingNow.getState().id === id)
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
                  {taskCard}
                  {display.map((part, at) =>
                    part.kind === "text" ? (
                      !taskCard && <AnswerText key={at} text={part.text} ink={ink} release={partRelease(release, message.text, part.text)} plain={!markdown} color={textColor} paths={paths} highlight={highlight} wrapCode={wrapCode} cacheKey={id + ":" + at} width={tableWidth} />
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
            taskCard ?? <AnswerText text={message.text} ink={ink} release={release} plain={!markdown} color={textColor} paths={paths} highlight={highlight} wrapCode={wrapCode} cacheKey={id} width={tableWidth} />
          ),
        )}
      </DoubleTap>
    </MessageHold>
  );
}

/** Reply footer: Read aloud and the time. The turn's work line is above the reply (FoldRow.tsx). */
function ReplyFooter({
  canVoice = true,
  chatId,
  itemKey,
  message,
  speaker,
  timestamps,
}: {
  chatId: string;
  itemKey: string;
  canVoice?: boolean;
  message: Message;
  speaker?: string;
  timestamps: boolean;
}) {
  const spoken = message.actionCard ? "" : readAloudText(message);
  const showReadAloud = canVoice && !!spoken;
  const showStamp = timestamps && !!message.time;
  if (!showReadAloud && !showStamp) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28 }}>
      {showReadAloud && <ReadAloud id={chatId + ":" + itemKey} text={spoken} botId={speaker} />}
      {showStamp && <Stamp time={message.time} align="flex-start" />}
    </View>
  );
}

export const MessageRow = memo(function MessageRow({ item, chatId, group, bots, onSend, onDraft, onOpenChat, actions, holdFold, replyRef, continues = false, highlightSeq = 0 }: { replyRef?: RefObject<ComponentRef<typeof View> | null>; item: Extract<Item, { kind: "message" }>; chatId: string; group: boolean; bots: Map<string, Bot>; /** It follows a message by the same person: no name or badge again. */ continues?: boolean; onSend: (text: string) => void; /** Text a custom view hands over, for the message box. */ onDraft?: (text: string) => void; onOpenChat?: (chatId: string) => void; actions?: MessageActions; holdFold?: FoldHold; highlightSeq?: number }) {
  // The chat's settings and the chat itself come from the list, read once for all its rows (feedLook.ts).
  const { rich, markdown, timestamps, me, chatBotId: chatBot, projectChat, usageLine, showModelUsed } = useFeedLook();
  const { message, run, end, latest } = item;
  // Whose voice reads it: the bot that wrote it, or the chat's bot.
  const speaker = message.botId ?? chatBot;
  // Someone else's message is on the left, with their name and badge (chatSides.ts).
  const people = useChatPeople();
  // Paths the computer knows become links, and a reply's MEDIA: attachments are drawn where they were
  // written (under the text in the person's own message). A reply still
  // being written is left alone until it ends, so half a path is never asked about.
  const task = taskChatCard(message);
  const external = message.from?.kind === "agent" || !!task?.external;
  const resolved = useMessageLinks(chatId, external ? "" : message.projectCard?.summary ?? message.text ?? "", !external && message.role !== "command" && !(latest && run?.status === "Working"));
  const links: typeof resolved = external ? { media: [] } : resolved;
  // A project's result card ("project-coordinator-v1"): Botkins' notice about a thread or a task, never a bot's reply.
  if (message.projectCard) return <ProjectResultCard id={chatId + ":" + item.key} card={message.projectCard} bots={bots} onOpenChat={onOpenChat} hold={holdFold} links={links} />;
  const recipient = message.agent?.botId ?? (group ? undefined : chatBot);
  const taskCard = task && (
    <TaskMessageCard
      id={chatId + ":" + item.key}
      card={task}
      recipient={recipient ? bots.get(recipient)?.name : undefined}
      time={message.time}
      links={links}
      hold={holdFold}
      chatId={chatId}
      attachments={message.attachments}
      security={task.security}
    />
  );
  if (message.role === "user") {
    if (!taskCard && isAgentMessage(message)) {
      return <IncomingAgentMessage id={chatId + ":" + item.key} message={message} bots={bots} calledBotId={message.agent?.botId ?? chatBot} links={links} hold={holdFold} chatId={chatId} />;
    }
    if (!taskCard && (item.receipt || isAnswerReceipt(message))) {
      if (message.answer?.grouped) return <A2uiSurface rich={rich} chatId={chatId} surface={groupReceipt(message.answer.requestId, message.text)} />;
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
      <SwipeRow id={item.key} message={message} actions={actions} timestamps={timestamps || !!taskCard}>
        <UserBubble message={message} index={item.index} timestamps={timestamps} id={chatId + ":" + item.key} chatId={chatId} actions={actions} paths={links.paths} media={taskCard ? [] : links.media} taskCard={taskCard} side={side} speaker={personTag(message, run, me, people)} person={person} first={!continues} highlightSeq={highlightSeq} agentBots={projectChat ? bots : undefined} />
      </SwipeRow>
    );
  }
  // A model switch: "<previous> → <selected>" as a divider, where it happened.
  if (isModelSwitch(message)) return <ChatDivider text={modelSwitchLine(message)} note={modelSwitchNote(message)} spoken={modelSwitchSpoken(message)} />;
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
              <A2uiSurface workingRow={run?.status === "Working"} inChat chatId={chatId} surface={surface} rich={rich} onOpenChat={onOpenChat} />
            </CardHold>
          ))}
        <Reactions message={message} />
      </View>
    );
  }
  const tagRun = end && run ? replyTagRun(run, message, group, showModelUsed) : undefined;
  const speakerBot = speaker ? bots.get(speaker) : undefined;
  const delivery = deliveryName(message);
  const exportTitle = speakerBot?.name ? `Message from ${speakerBot.name}` : "Message";
  const activityAction = activityFor(chatId, run);
  // A group chat's turn keeps its work line under its last reply; any other turn draws its work in place (turn.ts).
  return (
    <View ref={replyRef} collapsable={replyRef ? false : undefined} style={{ gap: space.sm }}>
      {!taskCard && (delivery || group || item.externalReply) && <Speaker name={delivery} bot={message.botId || item.externalReply || delivery ? speakerBot : undefined} />}
      {/* The turn's work: one muted line directly above its final reply, which opens in place. */}
      {item.fold && (
        <View style={workWidth}>
          <WorkStory chatId={chatId} item={item.fold} hold={holdFold} />
        </View>
      )}
      {message.alert?.runId && speaker ? (
        <CardHold message={message} index={item.index} actions={actions} activity={activityAction} copyContent={message.text} title={exportTitle} speech={{ id: chatId + ":" + item.key, botId: speaker }}>
          <AlertActions key={`${speaker}:${message.alert.runId}`} botId={speaker} alert={message.alert} {...alertText(message.text)} chatId={chatId} onOpenChat={onOpenChat} />
        </CardHold>
      ) : message.actionCard ? (
        <CardHold message={message} index={item.index} actions={actions} activity={activityAction} copyContent={message.text || message.actionCard.title} title={message.actionCard.title || exportTitle}>
          <WorkflowActionCard chatId={chatId} card={message.actionCard} rich={rich} onOpenChat={onOpenChat} />
        </CardHold>
      ) : message.voiceCaption ? (
        <Reply message={{ ...message, text: message.voiceCaption }} index={item.index} id={chatId + ":" + item.key} chatId={chatId} botId={speaker} bot={speakerBot} title={exportTitle} markdown={markdown} actions={actions} activity={activityAction} />
      ) : message.textFromCards && (message.a2uiSurfaces?.length || run?.cards?.length) ? null : (
        <SwipeRow id={item.key} message={message} actions={actions} timestamps={timestamps || !!taskCard} turn={!taskCard && !!message.text.trim()}>
          <Reply message={message} index={item.index} id={chatId + ":" + item.key} chatId={chatId} botId={speaker} bot={speakerBot} title={exportTitle} markdown={markdown} actions={actions} activity={activityAction} paths={links.paths} parts={taskCard ? undefined : links.parts} taskCard={taskCard} />
        </SwipeRow>
      )}
      {!!message.a2uiSurfaces?.length &&
        message.a2uiSurfaces.map((surface) => (
          <CardHold key={surface.surfaceId} message={message} index={item.index} actions={actions} activity={activityAction} copyContent={message.text || ""} title={exportTitle} speech={message.textFromCards ? { id: chatId + ":" + item.key, botId: speaker } : undefined}>
            <A2uiSurface workingRow={run?.status === "Working"} inChat
              chatId={chatId}
              surface={surface}
              rich={rich}
              onOpenChat={onOpenChat}
            />
          </CardHold>
        ))}
      {!!message.attachments?.length && !external && !taskCard && !message.interim && !(latest && run?.status === "Working") && (
        <MessageFiles chatId={chatId} files={message.attachments} end="flex-start" inline={links.media} />
      )}
      <Reactions message={message} />
      {/* The turn's tag, under its last reply; a reply from before it keeps the router's quiet line. */}
      {tagRun ? (
        <TurnTag chatId={chatId} run={tagRun} />
      ) : !!message.router && (
        <T variant="footnote" color="muted" numberOfLines={2} accessibilityLabel={"How this reply was made: " + routerLabel(message.router)}>
          {routerLabel(message.router)}
        </T>
      )}
      {usageLine && end && run && <UsageLine chatId={chatId} run={run as CostRun} />}
      <ReplyFooter
        canVoice={actions?.canVoice}
        chatId={chatId}
        itemKey={item.key}
        message={message}
        speaker={speaker}
        timestamps={timestamps && !taskCard}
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
  // Mounted only while the setting is on (MessageRow): with it off a reply reads none of this.
  const shows = useChatPrefs((prefs) => prefs.usageLineShows);
  const recent = usePart("runs");
  const view = useWatchedChat(chatId);
  if (run.status === "Working") return null;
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

/**
 * A turn that ended without finishing: one muted sentence that says why, in the desktop app's words,
 * and Try again on the newest such turn (a text button, which sends its message again). No box:
 * finished work is text. When the turn's line already says how it ended ("Stopped after 3m 10s",
 * `lined`), the sentence is the reason alone; otherwise it leads with how, beside a warning mark.
 */
export function EndedNote({ run, ending, retry, lined = false }: { run: Run; ending: Ending; retry: boolean; lined?: boolean }) {
  const { colors } = useTheme();
  // The line above says "Stopped" or "Needs attention"; only these two add to that.
  const line = lined && ending.kind !== "timed-out" && ending.kind !== "interrupted" ? ending.detail : ending.label + " · " + ending.detail;
  const tone = ending.kind === "failed" || ending.kind === "timed-out" ? colors.danger : colors.muted;
  const Icon = ending.kind === "timed-out" ? TimerOff : ending.kind === "stopped" ? CirclePause : CircleAlert;
  return (
    <View style={[workWidth, { gap: 2 }]}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }} accessible accessibilityLabel={line}>
        {!lined && (
          <View style={{ paddingTop: 3 }}>
            <Icon size={14} color={tone} strokeWidth={2.3} />
          </View>
        )}
        <T variant="subhead" color="muted" numberOfLines={3} style={{ flexShrink: 1, fontSize: 14, lineHeight: 20 }}>
          {line}
        </T>
      </View>
      {retry && (
        <Tap
          onPress={() => void attempt(api.retry(run.id))}
          feel="select"
          accessibilityRole="button"
          accessibilityLabel="Try again"
          style={{ alignSelf: "flex-start", minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <RotateCcw size={15} color={colors.ink} strokeWidth={2.3} />
          <T variant="subhead" weight="600" color="ink">
            Try again
          </T>
        </Tap>
      )}
    </View>
  );
}
