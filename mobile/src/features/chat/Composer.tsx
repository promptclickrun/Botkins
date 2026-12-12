// Adapted from T3 Code (MIT): apps/mobile/src/components/ComposerSurface.tsx, ComposerToolbar.tsx,
// ComposerAttachmentStrip.tsx and apps/mobile/src/features/threads/ThreadComposer.tsx,
// ComposerAttachmentButton.tsx. See THIRD-PARTY-NOTICES.txt.
//
// Where a person writes: cards and chips above one glass pill. Compact, the pill is one row: Attach,
// the field, the model's mark and the main button (Send with text or a file, Stop while the bot
// works, else Live voice). Once the text wraps it expands: the text on top, and the controls in a
// row under it with the model's name. "/", "@" and "#" at the caret open a list of suggestions above it.
import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { ArrowUp, AudioLines, BookOpen, CheckSquare, ChevronDown, CircleAlert, FileText, FolderKanban, GitPullRequest, Layers, Lightbulb, Newspaper, Plus, Quote, Sparkles, Square, Target, User, Users, X } from "lucide-react-native";
import { type ComponentRef, type ReactNode, type RefObject, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Image, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Touchable } from "react-native-gesture-handler";
import Animated, { FadeIn, ReduceMotion, type SharedValue, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import type { BoardItem, Bot, Capability, MentionInput } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useCan, useChat, usePart, useSettings } from "@/state/hooks";
import { usePickerHost } from "@/features/models/ModelPickerHost";
import { chatMentionPeople, myPlace, myself } from "./people";
import { drafts, keepDraft } from "./split";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { triggerCompaction, useCompactionPill } from "./compactionStore";
import { MessageLink } from "@/ui/LinkHold";
import { brand, Glass, haptic, HoldMenu, ProviderIcon, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { endTalk, startChatVoice, useLiveVoiceReady, useTalk, useTalkReady } from "../voice/api";
import { boardKindLabel, findSlashParent, findSlashSubcommand, insertSlashTag, resolveCommandOptions, segmentSlashTags, stripSlashRange, stripTrigger, teammates, toInput } from "./compose";
import { COMPOSER_TRANSITION_MS, composerChrome, composerExpanded, compactInsets, EDITOR_INSET, editorGeometry, EXPANDED_EDITOR_INSET, MAX_LINES, ROW, sendHitBox } from "./composerLayout";
import { documentPickerModule, imagePickerModule, NEEDS_UPDATE } from "./native";
import { pastedFiles, showPasteRow, type PastePayload } from "./paste";
import { clipboardAttachment, PasteWrap, useClipboardImage } from "./pasteInput";
import { addRef, MAX_RAIL_REFS, type RailRef, refKey, refLabel } from "./rail";
import {
  botOptions,
  type DraftMention,
  findTrigger,
  MAX_MENTIONS,
  mentionKey,
  type Option,
  optionRows,
  personOptions,
  pullOptions,
  recordOptions,
  slashOptions,
  SuggestionList,
  useCatalog,
  useMentionables,
  usePullRequests,
} from "./Suggestions";
import { type Attachment, MAX_BYTES, MAX_FILES, sizeOf, upload } from "./uploads";

const COMPRESSED_WIDTH = 260;
/** The chips' row: inset from the glass so its 16pt-radius clip stays inside the box's 27pt corners. */
const CHIP_ROW = { flexGrow: 0, marginTop: 6, marginHorizontal: 8, borderRadius: 16, overflow: "hidden" } as const;
/** The thumbnails' row (T3 Code's strip, 14pt in): its 12pt-radius clip stays inside the box's corners. */
const STRIP_ROW = { flexGrow: 0, marginTop: 8, marginBottom: 4, marginHorizontal: 14, borderRadius: 12, overflow: "hidden" } as const;
const THUMB = { size: 72, radius: 16 } as const;
const COMPACT_THUMB = { size: 30, radius: 8 } as const;
/** A thumbnail's remove button: 22pt, with slop to a 44pt target. */
const REMOVE = 22;
/** A held Send waits this long, a little sooner than iOS opens the menu (HOLD_MS in Tap.tsx). */
const HOLD_MS = 350;
const noop = () => {};

/**
 * Send/Stop/Voice touch geometry (T3 Code's sizes): a 30pt circle in a 44pt slot, backed by a
 * stationary native Touchable (RNGH) a little larger than the slot, plus directional hitSlop, so
 * off-centre taps at the pill's rounded end or in the dock's margin still register, and moving the
 * composer for the keyboard never drops the first tap.
 */
export const SEND_SLOT = ROW;
export const SEND_VISUAL_SIZE = composerChrome(false).circle;
export const SEND_HIT_BOX = sendHitBox(SEND_SLOT);
export const SEND_HIT_SLOP = { top: 8, right: 10, bottom: 12, left: 2 } as const;
export const MODEL_HIT_SLOP = { top: 8, right: 0, bottom: 8, left: 6 } as const;
export const COMPOSER_EDGE_SLOP = { top: 8, right: 12, bottom: 12, left: 0 } as const;

type Chrome = ReturnType<typeof composerChrome>;
type Delivery = "steer" | "queue" | "interrupt";
/** The ways to send while a reply runs, offered on a held Send (T3 Code's follow-up menu), in the words of Settings › Chat. */
const DELIVERIES: { id: Delivery; title: string; subtitle: string }[] = [
  { id: "steer", title: "Steer", subtitle: "Guides the active reply when supported; queues otherwise" },
  { id: "queue", title: "Queue", subtitle: "Waits and sends after the current reply finishes" },
  { id: "interrupt", title: "Interrupt & send", subtitle: "Stops the current reply and sends right away" },
];

/**
 * The main button (T3 Code's ComposerActionButton): a filled circle that dims to 70% under the
 * finger, without moving. Disabled, the circle is a faint ink and the icon fades as one layer.
 */
function SendButton({
  chrome,
  onPress,
  disabled,
  tone,
  held,
  testID,
  accessibilityLabel,
  accessibilityHint,
  accessibilityActions,
  onAccessibilityAction,
  children,
}: {
  chrome: Chrome;
  onPress: () => void;
  disabled: boolean;
  tone: "primary" | "danger";
  /** Inside a menu that opens on a hold: the hold must not also send. */
  held?: boolean;
  testID: string;
  accessibilityLabel: string;
  accessibilityHint?: string;
  accessibilityActions?: { name: string; label: string }[];
  onAccessibilityAction?: (name: string) => void;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const pressed = useSharedValue(0);
  const visual = useAnimatedStyle(() => ({ opacity: 1 - pressed.value * 0.3 }));
  const fill = tone === "danger" ? colors.danger : disabled ? tint(colors.ink, 0.12) : colors.primary;
  const fade = disabled && tone !== "danger";
  const box = chrome.slot === SEND_SLOT ? SEND_HIT_BOX : sendHitBox(chrome.slot);
  return (
    <Touchable
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction && ((event) => onAccessibilityAction(event.nativeEvent.actionName))}
      testID={testID}
      disabled={disabled}
      hitSlop={SEND_HIT_SLOP}
      underlayColor="transparent"
      activeUnderlayOpacity={0}
      {...(held ? { onLongPress: noop, delayLongPress: HOLD_MS } : null)}
      onPressIn={() => {
        pressed.value = 1;
      }}
      onPressOut={() => {
        pressed.value = 0;
      }}
      onPress={() => {
        haptic.tap();
        onPress();
      }}
      style={[box, { zIndex: 1, alignItems: "center", justifyContent: "center" }]}
    >
      <Animated.View
        pointerEvents="none"
        style={[{ width: chrome.circle, height: chrome.circle, borderRadius: chrome.circle / 2, alignItems: "center", justifyContent: "center", backgroundColor: fill }, visual]}
      >
        {/* Fade the icon as one layer: opacity on a stroked icon would stack where its strokes overlap. */}
        <View needsOffscreenAlphaCompositing={fade} style={fade ? { opacity: 0.38 } : undefined}>
          {children}
        </View>
      </Animated.View>
    </Touchable>
  );
}

const LABEL_ENTERING = FadeIn.duration(160);

/**
 * The model (T3 Code's ComposerInlineControl): the provider's mark, the model's name, its thinking
 * level and a chevron. While the composer is compact it is only the mark and the chevron, beside Send.
 */
function ModelChip({ chrome, model, iconOnly, onPress, disabled, hint }: { chrome: Chrome; model: ModelPill; iconOnly: boolean; onPress?: () => void; disabled: boolean; hint: string }) {
  const { colors } = useTheme();
  const reducedMotion = useReducedMotion();
  return (
    <View style={{ maxWidth: iconOnly ? 190 : "100%", overflow: "hidden" }}>
      <Tap
        onPress={onPress}
        disabled={disabled}
        feel="select"
        sink={1}
        hitSlop={MODEL_HIT_SLOP}
        testID="composer-model"
        accessibilityLabel={"Model, " + model.name + (model.effort ? ", " + model.effort : "")}
        accessibilityHint={hint}
        style={{ height: ROW, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: 12 }}
      >
        <View style={{ width: chrome.modelIcon, height: chrome.modelIcon, alignItems: "center", justifyContent: "center" }}>
          {model.provider ? <ProviderIcon provider={model.provider} size={chrome.modelIcon} /> : <Sparkles size={chrome.modelIcon} color={colors.ink2} strokeWidth={2.2} />}
        </View>
        {!iconOnly && (
          <Animated.View entering={reducedMotion ? undefined : LABEL_ENTERING} style={{ flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
            <T variant={chrome.large ? "callout" : "subhead"} weight="500" numberOfLines={1} style={{ flexShrink: 1 }}>
              {model.name}
            </T>
            {!!model.effort && (
              <T variant={chrome.large ? "subhead" : "footnote"} color="muted" numberOfLines={1}>
                {model.effort}
              </T>
            )}
          </Animated.View>
        )}
        <ChevronDown size={chrome.chevron} color={colors.ink2} strokeWidth={2.6} />
      </Tap>
    </View>
  );
}

/** A file's state on its thumbnail: how far it has gone up, or that it failed (T3 Code's badge). */
function UploadBadge({ file, compact }: { file: Attachment; compact?: boolean }) {
  const { colors } = useTheme();
  if (file.status === "done") return null;
  const failed = file.status === "failed";
  const Icon = failed ? CircleAlert : ArrowUp;
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: 2, bottom: 2, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 4, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: tint(colors.shadow, 0.7) }}
    >
      <Icon size={compact ? 8 : 10} color={brand.cream} strokeWidth={2.8} />
      {!compact && (
        <T variant="caption" style={{ color: brand.cream, fontSize: 10, lineHeight: 12 }}>
          {failed ? "Failed" : Math.round(file.progress * 100) + "%"}
        </T>
      )}
    </View>
  );
}

const fileState = (file: Attachment) => (file.status === "failed" ? ", failed" + (file.error ? ": " + file.error : "") : file.status === "uploading" ? ", uploading, " + Math.round(file.progress * 100) + "%" : "");

/** One attached file as a square: the picture itself, or a file's mark and name. */
function Thumbnail({ file, size, corner, compact }: { file: Attachment; size: number; corner: number; compact?: boolean }) {
  const { colors } = useTheme();
  const box = { width: size, height: size, borderRadius: corner };
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={file.name + fileState(file)} style={box}>
      {file.kind === "image" ? (
        <Image source={{ uri: file.uri }} resizeMode="cover" style={[box, { backgroundColor: colors.sunken }]} />
      ) : (
        <View style={[box, { alignItems: "center", justifyContent: "center", gap: 4, paddingHorizontal: compact ? 0 : space.sm, backgroundColor: colors.sunken }]}>
          <FileText size={compact ? 15 : 22} color={colors.muted} strokeWidth={2} />
          {!compact && (
            <T variant="caption" color="ink2" numberOfLines={1} style={{ fontSize: 10, lineHeight: 12, fontWeight: "400", textAlign: "center", alignSelf: "stretch" }}>
              {file.name}
            </T>
          )}
        </View>
      )}
      {file.status === "failed" && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: corner, borderWidth: 2, borderColor: colors.danger }]} />}
      <UploadBadge file={file} compact={compact} />
    </View>
  );
}

/** The files going with the message, as removable thumbnails above the focused field (T3 Code's strip). */
function AttachmentStrip({ files, onRemove }: { files: Attachment[]; onRemove: (key: string) => void }) {
  const { colors } = useTheme();
  return (
    <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={STRIP_ROW} contentContainerStyle={{ gap: 10 }}>
      {files.map((file) => (
        <View key={file.key}>
          <Thumbnail file={file} size={THUMB.size} corner={THUMB.radius} />
          <Tap
            onPress={() => onRemove(file.key)}
            feel="select"
            sink={0.9}
            hitSlop={(44 - REMOVE) / 2}
            accessibilityLabel={"Remove " + file.name}
            style={{ position: "absolute", top: 4, right: 4, width: REMOVE, height: REMOVE, borderRadius: REMOVE / 2, alignItems: "center", justifyContent: "center", backgroundColor: tint(colors.shadow, 0.55) }}
          >
            <X size={11} color={brand.cream} strokeWidth={3} />
          </Tap>
        </View>
      ))}
    </ScrollView>
  );
}

/** The files as small squares inside the one-row composer while the field isn't focused; "+2" for the rest. */
function CompactThumbnails({ files, limit }: { files: Attachment[]; limit: number }) {
  const { colors } = useTheme();
  const rest = files.length - limit;
  return (
    <View
      accessible
      accessibilityLabel={files.length === 1 ? "1 file attached" : files.length + " files attached"}
      style={{ height: ROW, flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 4 }}
    >
      {files.slice(0, limit).map((file) => (
        <Thumbnail key={file.key} file={file} size={COMPACT_THUMB.size} corner={COMPACT_THUMB.radius} compact />
      ))}
      {rest > 0 && (
        <View style={{ width: COMPACT_THUMB.size, height: COMPACT_THUMB.size, borderRadius: COMPACT_THUMB.radius, alignItems: "center", justifyContent: "center", backgroundColor: colors.sunken }}>
          <T variant="caption" color="muted" style={{ fontSize: 10 }}>
            {"+" + rest}
          </T>
        </View>
      )}
    </View>
  );
}

/**
 * The pill's frame. With Composer style Compressed it is a centred 260pt pill that widens to the
 * whole pane as the keyboard rises (on the UI thread); otherwise it always takes the whole pane.
 * The dock sits in it, above the glass, so it tracks the pill's width.
 */
function ComposerFrame({ widen, dock, children }: { widen: SharedValue<number>; dock?: ReactNode; children: ReactNode }) {
  const paneWidth = useSharedValue(COMPRESSED_WIDTH);
  const size = useAnimatedStyle(() => ({
    width: widen.value === 1 ? "100%" : COMPRESSED_WIDTH + Math.max(0, paneWidth.value - COMPRESSED_WIDTH) * widen.value,
  }));
  return (
    <View onLayout={({ nativeEvent }) => { paneWidth.value = nativeEvent.layout.width; }} hitSlop={COMPOSER_EDGE_SLOP} style={{ alignItems: "center" }}>
      <Animated.View testID="composer-dock-anchor" hitSlop={COMPOSER_EDGE_SLOP} style={[{ maxWidth: "100%" }, size]}>
        {dock}
        {children}
      </Animated.View>
    </View>
  );
}

/**
 * The glass pill (T3 Code's ComposerSurface): a 27pt circular-cornered capsule with a soft shadow,
 * Liquid Glass where the phone has it and a solid surface where it doesn't (`Glass`). The glass sits
 * behind the content, in a layer that takes no touches, so its rounded clip never blocks an
 * off-centre tap on Send.
 */
function ComposerSurface({ chrome, children }: { chrome: Chrome; children: ReactNode }) {
  const { colors, dark } = useTheme();
  const shape = { borderRadius: chrome.radius, borderCurve: "circular" } as const;
  return (
    <View testID="composer-surface" hitSlop={COMPOSER_EDGE_SLOP} style={[shape, { boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 28, color: tint(colors.shadow, dark ? 0.35 : 0.15) }] }]}>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Glass style={[{ flex: 1 }, shape]} />
      </View>
      <View style={{ paddingVertical: chrome.paddingVertical }}>{children}</View>
    </View>
  );
}

export type ModelPill = { provider?: string; name: string; effort?: string };
export type SendOptions = { mentions?: MentionInput[]; /** People, bots and pull requests on the rail, joined to the text when sent. */ refs?: RailRef[]; attachments?: { name: string; path: string }[]; /** A message being replied to (the chat screen adds it). */ quote?: string; /** How to deliver when a reply is already running: steer, queue, or interrupt. */ delivery?: "steer" | "queue" | "interrupt" };

/**
 * A small removable pill above the field: an attached command, a file going up, a mentioned record,
 * or a person, bot or pull request the message goes to or links. `onPress` opens it (a pull request).
 */
function Pill({ icon, label, tone, onRemove, removeLabel, onPress }: { icon: ReactNode; label: string; tone?: "danger" | "accent"; onRemove: () => void; removeLabel: string; onPress?: () => void }) {
  const { colors } = useTheme();
  const bg = tone === "danger" ? colors.dangerSoft : tone === "accent" ? colors.accentSoft : colors.sunken;
  const textColor = tone === "danger" ? "danger" : tone === "accent" ? "accentText" : "ink2";
  const closeColor = tone === "accent" ? colors.accentText : colors.muted;
  return (
    <View style={{ height: 32, maxWidth: 220, flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10, borderRadius: radius.pill, backgroundColor: bg }}>
      {onPress ? (
        <Tap onPress={onPress} feel="select" sink={0.95} accessibilityRole="link" accessibilityLabel={"Open " + label} style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          {icon}
          <T variant="footnote" weight="600" color={textColor} numberOfLines={1} style={{ flexShrink: 1 }}>
            {label}
          </T>
        </Tap>
      ) : (
        <>
          {icon}
          <T variant="footnote" weight="600" color={textColor} numberOfLines={1} style={{ flexShrink: 1 }}>
            {label}
          </T>
        </>
      )}
      <Tap onPress={onRemove} feel="select" sink={0.9} hitSlop={{ top: 6, bottom: 6, right: 6 }} accessibilityLabel={removeLabel} style={{ width: 30, height: 32, alignItems: "center", justifyContent: "center" }}>
        <X size={14} color={closeColor} strokeWidth={2.4} />
      </Tap>
    </View>
  );
}

function mentionIcon(mention: DraftMention, color: string) {
  const Icon =
    mention.kind === "project"
      ? FolderKanban
      : mention.kind === "task"
        ? mention.taskKind === "epic"
          ? Layers
          : CheckSquare
        : mention.kind === "wiki"
          ? BookOpen
          : FileText;
  return <Icon size={14} color={color} strokeWidth={2.2} />;
}

const BOARD_ICON = { feed: Newspaper, idea: Lightbulb, goal: Target } as const;

/** The Today card being discussed, pinned above the field until the first message goes. */
function PinnedCard({ item, onRemove }: { item: BoardItem; onRemove: () => void }) {
  const { colors } = useTheme();
  const Icon = BOARD_ICON[item.kind] ?? Newspaper;
  const body = item.body.trim();
  return (
    <View
      testID="composer-pinned"
      style={{ marginHorizontal: space.sm, marginTop: 4, flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingLeft: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.sunken }}
    >
      <View accessible accessibilityLabel={boardKindLabel(item.kind) + ": " + item.title + (body ? ". " + body : "")} style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Icon size={13} color={colors.muted} strokeWidth={2.3} />
          <T variant="caption" color="muted" numberOfLines={1}>
            {boardKindLabel(item.kind)}
          </T>
        </View>
        <T variant="subhead" weight="600" numberOfLines={1}>
          {item.title}
        </T>
        {!!body && (
          <T variant="footnote" color="muted" numberOfLines={2}>
            {body}
          </T>
        )}
      </View>
      <Tap onPress={onRemove} feel="select" sink={0.9} hitSlop={4} accessibilityLabel={"Unpin " + item.title} style={{ width: 40, height: 40, marginTop: -space.xs, alignItems: "center", justifyContent: "center" }}>
        <X size={15} color={colors.muted} strokeWidth={2.4} />
      </Tap>
    </View>
  );
}

/** The message being replied to, above the field until the next message goes. */
function QuoteBar({ text, onRemove }: { text: string; onRemove: () => void }) {
  const { colors } = useTheme();
  return (
    <View testID="composer-quote" style={{ marginHorizontal: space.sm, marginTop: 4, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
      <Quote size={13} color={colors.muted} strokeWidth={2.3} />
      <T variant="footnote" color="muted" numberOfLines={2} style={{ flex: 1, paddingVertical: space.sm }} accessibilityLabel={"Replying to: " + text}>
        {text}
      </T>
      <Tap onPress={onRemove} feel="select" sink={0.9} hitSlop={4} accessibilityLabel="Cancel reply" style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}>
        <X size={15} color={colors.muted} strokeWidth={2.4} />
      </Tap>
    </View>
  );
}

const nameFromUri = (uri: string, fallback: string) => decodeURIComponent(uri.split("/").pop() || "") || fallback;

export function Composer({
  chatId,
  botId,
  group,
  members,
  bots,
  pinned,
  onUnpin,
  quote,
  onUnquote,
  value,
  onChange,
  onSend,
  onStop,
  working,
  placeholder,
  model,
  agent,
  dock,
  onModel,
  allowFiles,
  textOnly,
  inputRef,
  keyboardProgress,
}: {
  chatId: string;
  botId?: string;
  group: boolean;
  /** A group chat's members, in answer order. */
  members?: string[];
  bots: Map<string, Bot>;
  /** The Today card being discussed; the chat screen sends it with the first message. */
  pinned?: BoardItem;
  onUnpin?: () => void;
  /** The message being replied to; the chat screen sends it with the next message. */
  quote?: string;
  onUnquote?: () => void;
  value: string;
  onChange: (text: string) => void;
  /** Resolves to false when the message didn't go, so the chips come back. */
  onSend: (options: SendOptions, mentions: DraftMention[]) => Promise<boolean>;
  onStop: () => void;
  working: boolean;
  placeholder: string;
  model: ModelPill;
  /** In a project chat: who the next message goes to, drawn before the model ("project-chat-v1"). */
  agent?: ReactNode;
  /** Optional in-bounds dock rendered in real layout space directly above the composer pill (e.g. active workers dock). */
  dock?: ReactNode;
  /** In a project chat: the model is picked for the next message, not saved on the chat. */
  onModel?: () => void;
  /** Allows attaching files even when `group` is true (a project's own chat). */
  allowFiles?: boolean;
  /** Why files can't be sent here, when the chat takes text only. */
  textOnly?: string;
  inputRef: RefObject<ComponentRef<typeof TextInput> | null>;
  keyboardProgress: SharedValue<number>;
}) {
  const compactionPill = useCompactionPill(chatId);
  const compacting = compactionPill?.status === "compacting";
  const { colors, dark, type, control } = useTheme();
  const chrome = composerChrome((Platform.OS === "ios" && Platform.isPad) || control?.size === "large");
  const enterSends = useChatPrefs((prefs) => prefs.enterSends);
  const compressed = useChatPrefs(prefs => prefs.composerStyle === "compressed");
  const reducedMotion = useReducedMotion();
  // Compressed: the pill widens with the keyboard, on the UI thread.
  const widen = useDerivedValue(() => {
    if (!compressed) return 1;
    const progress = Math.min(1, Math.max(0, keyboardProgress.value));
    return reducedMotion ? Math.round(progress) : progress;
  });
  const meta = usePart("meta");
  const team = usePart("team");
  const capabilities = meta?.capabilities;
  const here = useChat(chatId);
  const picker = usePickerHost(here?.hostId);
  const canPick = !!here && picker.live && picker.access.manage && !here.projectChat && (!picker.access.member || here.createdBy === picker.access.memberId);
  const me = myself(meta);
  const mine = !here || myPlace(here, me) === "manages";
  const chatPeople = chatMentionPeople(team?.people, here, me);
  const canTyping = chatPeople.length > 0 && !!capabilities?.includes("chat-typing-v1");
  const uploadAllowed = useCan("chats", "upload");
  const mayStop = useCan("chats", "control");
  const canUpload = uploadAllowed && !!capabilities?.includes("uploads-v1");
  const canListPulls = !!here?.projectId && meta?.you?.kind !== "member" && !!capabilities?.includes("prs-v1");
  // One voice button. Live voice takes it when it is on (Settings › Voice); otherwise it talks by
  // turns: the phone listens, sends what was said, and reads the reply aloud. Neither is for a group chat.
  const liveReady = useLiveVoiceReady(botId);
  const talkReady = useTalkReady();
  const canVoice = useCan("chats", "voice") && !group && !!botId && (liveReady || talkReady);
  const talking = useTalk((talk) => talk.chatId === chatId && talk.phase !== "off");
  const teamworkOn = useSettings()?.teamwork;

  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(value.length);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBlur = () => {
    if (!blurTimer.current) return;
    clearTimeout(blurTimer.current);
    blurTimer.current = null;
  };
  useEffect(() => cancelBlur, []);
  // Remember picked capabilities locally so inline tags & nested subcommands stay highlighted even while the catalog refreshes.
  const [pickedCaps, setPickedCaps] = useState<Capability[]>([]);
  const [scrollY, setScrollY] = useState(0);
  // Carried over when the chat moves between the pane and its own page (folding the phone).
  const [mentions, setMentions] = useState<DraftMention[]>(() => drafts.get(chatId)?.mentions ?? []);
  const [refs, setRefs] = useState<RailRef[]>(() => drafts.get(chatId)?.refs ?? []);
  const [files, setFiles] = useState<Attachment[]>(() => drafts.get(chatId)?.files ?? []);
  useEffect(() => {
    keepDraft(chatId, { mentions, refs, files: files.filter((file) => file.status === "done") });
  }, [chatId, mentions, refs, files]);
  const removed = useRef(new Set<string>());
  const placeCaret = useRef<number | null>(null);
  const typingRef = useRef({ active: false, lastSent: 0 });
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canTypingRef = useRef(canTyping);
  canTypingRef.current = canTyping;
  const sendTyping = (active: boolean) => {
    void api["link.chat.typing"](chatId, active).catch(() => {});
  };
  const stopTyping = () => {
    if (typingTimer.current) {
      clearTimeout(typingTimer.current);
      typingTimer.current = null;
    }
    if (!typingRef.current.active) return;
    typingRef.current.active = false;
    typingRef.current.lastSent = 0;
    sendTyping(false);
  };
  const pulseTyping = () => {
    if (!canTypingRef.current) return;
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      typingTimer.current = null;
      stopTyping();
    }, 3000);
    const now = Date.now();
    if (!typingRef.current.active || now - typingRef.current.lastSent >= 2000) {
      typingRef.current.active = true;
      typingRef.current.lastSent = now;
      sendTyping(true);
    }
  };
  useEffect(() => () => stopTyping(), [chatId]);
  useEffect(() => {
    if (!canTyping) stopTyping();
  }, [canTyping]);

  // --- Suggestions
  const clampedCaret = Math.max(0, Math.min(caret, value.length));
  const trigger = focused ? findTrigger(value, clampedCaret) : null;
  const sigil = trigger?.sigil;
  const query = trigger?.query ?? "";
  // "/skill sub" typed anywhere in the field (including immediately after picking a skill).
  const typedSub = focused && !trigger ? findSlashSubcommand(value, clampedCaret) : null;
  const hasSlashText = /(?:^|[\s(\[{])\//.test(value);
  const catalog = useCatalog(sigil === "/" || !!typedSub || hasSlashText, botId, chatId);
  const records = useMentionables(sigil === "@" || sigil === "#", chatId, botId);
  const pulls = usePullRequests(sigil === "#", canListPulls, chatId, query);

  const knownCaps = useMemo(() => {
    const list = catalog.items ?? [];
    if (!pickedCaps.length) return list;
    const seen = new Set(list.map((c) => c.command.toLowerCase()));
    return [...list, ...pickedCaps.filter((c) => !seen.has(c.command.toLowerCase()))];
  }, [catalog.items, pickedCaps]);
  const segments = useMemo(() => segmentSlashTags(value, knownCaps), [value, knownCaps]);
  const hasInlineTags = segments.some((s) => s.kind !== "text");
  useEffect(() => {
    if (!value) setScrollY(0);
  }, [value]);

  let options: Option[] = [];
  let loading = false;
  let note: string | undefined;
  const slashAtStart = trigger ? trigger.start === 0 : typedSub ? typedSub.start === 0 : true;
  if (sigil === "/") {
    // "/model" and "/compact" change the chat itself: its starter's (and the owner's), not someone's who was invited.
    options = slashOptions(query, catalog.items, colors.muted, slashAtStart).filter((option) => option.action === "model" ? !!onModel || canPick : mine || !option.action);
    loading = catalog.loading;
    note = catalog.error || undefined;
  } else if (sigil === "@") {
    // People in this chat first, then bots, then records.
    const roster = group ? (members ?? []).flatMap((id) => bots.get(id) ?? []) : teammates([...bots.values()], botId, teamworkOn);
    options = [...personOptions(query, chatPeople, colors.muted), ...botOptions(query, roster, group, colors.muted), ...recordOptions(query, records.data, colors.muted)];
    loading = records.loading;
    note = records.error || undefined;
  } else if (sigil === "#") {
    // Records first, as on the desktop, then the chat's pull requests where the computer can list them.
    const pullsShown = canListPulls && !(pulls.value && !pulls.value.available);
    options = [...recordOptions(query, records.data, colors.muted), ...(pullsShown ? pullOptions(pulls.value?.items ?? [], colors) : [])];
    loading = records.loading || (pullsShown && pulls.loading && !pulls.value);
    note = records.error || (canListPulls && pulls.value?.reason) || undefined;
  } else if (typedSub) {
    const parent = findSlashParent(knownCaps, typedSub.parent, slashAtStart);
    if (parent) {
      const prefix = [parent.command.replace(/^\//, ""), ...typedSub.path].join(" ");
      options = optionRows(prefix, resolveCommandOptions(parent.options, typedSub.path), typedSub.query, colors.muted);
    }
  }
  // A subcommand list shows only when something in it fits what is typed.
  const listOpen = !!trigger || (!!typedSub && options.length > 0);

  // The field keeps its own text: it is never handed `value` back as a person types. Writing text
  // into an iPhone's field between keystrokes resets its autocorrect and inline predictions, so
  // only text that comes from somewhere else (a picked suggestion, a draft that was cleared or put
  // back) is pushed in, once, with the caret after it.
  const shown = useRef("");
  // What was last pushed in as a prop. The phone acts on a pushed text only when it differs from
  // the one pushed before, whatever was typed since, so a repeat needs a nudge first.
  const pushed = useRef("");
  const push = (text: string) => {
    const field = inputRef.current;
    if (!field) return;
    if (text === "") {
      // Emptying goes by command: it works whatever was pushed before.
      field.clear();
      return;
    }
    if (text === pushed.current) field.setNativeProps({ text: text + " " });
    field.setNativeProps({ text });
    pushed.current = text;
  };
  useEffect(() => {
    if (value === shown.current) return;
    shown.current = value;
    push(value);
    // The phone drops a push that crosses a keystroke it has not reported yet. When nothing was
    // typed since, the same text is pushed once more a moment later, so the field can't be left behind.
    const again = setTimeout(() => shown.current === value && push(value), 180);
    const at = placeCaret.current;
    placeCaret.current = null;
    if (at == null) return () => clearTimeout(again);
    inputRef.current?.focus();
    // After the new text is in the field, or the caret would be clamped to the old text.
    const frame = requestAnimationFrame(() => inputRef.current?.setSelection(at, at));
    const later = setTimeout(() => shown.current === value && inputRef.current?.setSelection(at, at), 240);
    return () => {
      clearTimeout(again);
      clearTimeout(later);
      cancelAnimationFrame(frame);
    };
  }, [value, inputRef]);

  const replace = (next: string, at: number) => {
    placeCaret.current = at;
    setCaret(at);
    onChange(next);
  };

  const pick = (option: Option) => {
    cancelBlur();
    if (option.option && typedSub && option.slashCommand) {
      const inserted = insertSlashTag(value, typedSub.start, typedSub.end, option.slashCommand);
      replace(inserted.text, inserted.caret);
      return;
    }
    if (!trigger) return;
    if (option.action) {
      const next = stripSlashRange(value, trigger.start, trigger.end);
      replace(next.text, next.caret);
      if (option.action === "model") {
        if (onModel) onModel();
        else if (canPick) router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } });
      } else if (!compacting) {
        void triggerCompaction(chatId, () => api.compact(chatId), { busy: working });
      }
      return;
    }
    if (option.slashCommand) {
      if (option.capability) {
        const cap = option.capability;
        setPickedCaps((prev) =>
          prev.some((c) => c.command.toLowerCase() === cap.command.toLowerCase()) ? prev : [...prev, cap],
        );
      }
      const inserted = insertSlashTag(value, trigger.start, trigger.end, option.slashCommand);
      replace(inserted.text, inserted.caret);
      return;
    }
    // A pick goes on the rail; the typed "@query" or "#query" leaves the field.
    const mention = option.mention;
    if (mention && !mentions.some((m) => mentionKey(m) === mentionKey(mention))) {
      if (mentions.length >= MAX_MENTIONS) {
        showToast("Mention up to " + MAX_MENTIONS + " things in one message.", "error");
        return;
      }
      setMentions([...mentions, mention]);
    }
    if (option.ref) {
      const list = addRef(refs, option.ref);
      if (!list) {
        showToast("Add up to " + MAX_RAIL_REFS + " people, bots or pull requests to one message.", "error");
        return;
      }
      setRefs(list);
    }
    const next = stripTrigger(value, trigger.start, trigger.end);
    replace(next.text, next.caret);
  };

  const removeMention = (mention: DraftMention) => setMentions(mentions.filter((m) => m !== mention));
  const removeRef = (ref: RailRef) => setRefs(refs.filter((r) => refKey(r) !== refKey(ref)));

  // --- Files
  const update = (key: string, patch: Partial<Attachment>) => setFiles((list) => list.map((file) => (file.key === key ? { ...file, ...patch } : file)));
  const addFiles = (picked: { name: string; uri: string; size: number; kind: Attachment["kind"] }[]) => {
    let room = MAX_FILES - files.length;
    const accepted: Attachment[] = [];
    for (const file of picked) {
      if (room <= 0) {
        showToast("Up to " + MAX_FILES + " files in one message.", "error");
        break;
      }
      if (file.size > MAX_BYTES) {
        showToast(file.name + " is over 25 MB.", "error");
        continue;
      }
      room--;
      accepted.push({ ...file, key: file.uri + ":" + Date.now() + ":" + accepted.length, progress: 0, status: "uploading" });
    }
    if (!accepted.length) return;
    setFiles((list) => [...list, ...accepted]);
    for (const file of accepted)
      upload(
        file.uri,
        file.name,
        (progress) => update(file.key, { progress }),
        () => removed.current.has(file.key),
      ).then(
        (result) => update(file.key, { status: "done", progress: 1, path: result.path, name: result.name || file.name }),
        (error: unknown) => {
          if (removed.current.has(file.key)) return;
          const message = error instanceof Error ? error.message : "Couldn't send this file.";
          update(file.key, { status: "failed", error: message });
          showToast(file.name + ": " + message, "error");
        },
      );
  };
  const removeFile = (key: string) => {
    removed.current.add(key);
    setFiles((list) => list.filter((file) => file.key !== key));
  };

  const pickPhotos = async () => {
    const ImagePicker = imagePickerModule();
    if (!ImagePicker) return showToast(NEEDS_UPDATE, "error");
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images", "videos"], allowsMultipleSelection: true, selectionLimit: Math.max(1, MAX_FILES - files.length), quality: 1 });
    if (result.canceled) return;
    addFiles(result.assets.map((asset) => ({ name: asset.fileName || nameFromUri(asset.uri, "Photo.jpg"), uri: asset.uri, size: asset.fileSize ?? sizeOf(asset.uri), kind: "image" as const })));
  };
  const takePhoto = async () => {
    const ImagePicker = imagePickerModule();
    if (!ImagePicker) return showToast(NEEDS_UPDATE, "error");
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert("Camera access is off", "Turn it on in Settings to take a photo here.", [
        { text: "Not now", style: "cancel" },
        { text: "Settings", onPress: () => void Linking.openSettings() },
      ]);
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.9 });
    if (result.canceled) return;
    addFiles(result.assets.map((asset) => ({ name: asset.fileName || nameFromUri(asset.uri, "Photo.jpg"), uri: asset.uri, size: asset.fileSize ?? sizeOf(asset.uri), kind: "image" as const })));
  };
  const pickFiles = async () => {
    const DocumentPicker = documentPickerModule();
    if (!DocumentPicker) return showToast(NEEDS_UPDATE, "error");
    const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (result.canceled) return;
    addFiles(result.assets.map((asset) => ({ name: asset.name, uri: asset.uri, size: asset.size ?? sizeOf(asset.uri), kind: "file" as const })));
  };
  // A picture on the clipboard, from the menu's Paste row: saved as a file, then through addFiles like a photo.
  const pasteClipboard = async () => {
    const pasted = await clipboardAttachment();
    if ("error" in pasted) return showToast(pasted.error, "error");
    addFiles([pasted.file]);
  };
  // A paste into the field: pictures (still, GIF, WebP) come as files; text stays the field's own.
  const onPasteInput = (payload: PastePayload) => {
    const pictures = pastedFiles(payload, sizeOf);
    if (!pictures.length) return;
    if (attachBlocked) return Alert.alert("Can't attach files here", attachBlocked);
    addFiles(pictures);
  };
  const attachAction = (id: string) => {
    if (id === "paste") {
      pasteClipboard().catch((error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't paste that.", "error"));
      return;
    }
    const run = id === "library" ? pickPhotos : id === "camera" ? takePhoto : pickFiles;
    run().catch((error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't open that.", "error"));
  };
  const attachBlocked = textOnly ? textOnly : group && !allowFiles ? "Group chats take text only." : !uploadAllowed ? "Your team role doesn't allow uploads." : !canUpload ? "Your computer can't take files yet. Update Botkins there." : null;
  const clipboardHasPicture = useClipboardImage(!attachBlocked);

  // --- Send
  const uploading = files.some((file) => file.status === "uploading");
  const ready = files.filter((file) => file.status === "done" && file.path);
  const empty = !value.trim() && ready.length === 0 && !pinned && mentions.length === 0 && refs.length === 0;
  // The main button: Stop while a turn is under way and nothing is written, Live voice when nothing
  // is written and the computer can talk, else Send.
  const stop = mayStop && working && empty && files.length === 0;
  const voice = !working && empty && files.length === 0 && canVoice;
  // While a talk is under way and the bot is not working, the button ends the talk.
  const endVoice = voice && talking;
  const sendDisabled = !stop && !voice && (empty || uploading);
  const startVoice = () => {
    if (!botId) return;
    startChatVoice(chatId, botId);
  };
  // While a reply runs, a tap sends the way Settings › Chat says; a hold on Send offers the others.
  const preferred = useChatPrefs((prefs) => prefs.busyDelivery ?? "steer");
  const activeBusyDelivery = !mayStop && preferred === "interrupt" ? "queue" : preferred;
  const deliveries = mayStop ? DELIVERIES : DELIVERIES.filter(option => option.id !== "interrupt");
  const submit = async (delivery?: Delivery) => {
    if (empty || uploading) return;
    stopTyping();
    const sentMentions = mentions;
    const sentRefs = refs;
    const sentFiles = files;
    const sentDelivery = working ? (delivery ?? activeBusyDelivery) : undefined;
    setMentions([]);
    setRefs([]);
    setFiles([]);
    const ok = await onSend({
      ...(sentMentions.length ? { mentions: sentMentions.map(toInput) } : {}),
      ...(sentRefs.length ? { refs: sentRefs } : {}),
      ...(ready.length ? { attachments: ready.map((file) => ({ name: file.name, path: file.path! })) } : {}),
      ...(sentDelivery ? { delivery: sentDelivery } : {}),
    }, sentMentions);
    if (!ok) {
      setMentions(current => [...sentMentions, ...current.filter(m => !sentMentions.some(old => mentionKey(old) === mentionKey(m)))]);
      setRefs(current => [...sentRefs, ...current.filter(r => !sentRefs.some(old => refKey(old) === refKey(r)))]);
      setFiles(current => [...sentFiles, ...current.filter(f => !sentFiles.some(old => old.key === f.key))]);
    }
  };

  const openMessageLink = useContext(MessageLink);
  const chips = mentions.length > 0 || refs.length > 0;
  const busyModeLabel = activeBusyDelivery === "queue" ? "Queue message" : activeBusyDelivery === "interrupt" ? "Interrupt and send" : "Steer reply";
  const mainLabel = stop ? "Stop" : endVoice ? "End voice" : voice ? (liveReady ? "Live voice" : "Talk") : uploading ? "Send, waiting for files" : working ? busyModeLabel : "Send";
  // While a reply runs and there is something to send, a hold on Send offers the other ways to send it.
  const offersDelivery = working && !stop && !sendDisabled;

  // --- Compact or expanded (T3 Code's useCompactComposerEditor)
  // The text is measured by a hidden copy at the expanded field's width, so whether it wraps
  // depends on the text alone. The row's width is read only while the pill is at rest: as a
  // Compressed pill widens with the keyboard it changes every frame, and the end is what counts.
  const [rowWidth, setRowWidth] = useState(0);
  const [trailingWidth, setTrailingWidth] = useState(0);
  const trailing = useSharedValue(0);
  const [measure, setMeasure] = useState({ lines: 1, widest: 0, lineHeight: type.body.lineHeight, height: type.body.lineHeight });
  const leading = ROW;
  const compactWidth = rowWidth > 0 && trailingWidth > 0 ? Math.max(0, rowWidth - leading - trailingWidth - 8) : 0;
  const expanded = composerExpanded({ text: value, lines: measure.lines, widest: measure.widest, compactWidth });
  const geometry = editorGeometry({ lineHeight: measure.lineHeight, contentHeight: measure.height });
  // Animate only while typing: a chat switch or a restored draft lands in place.
  const animate = Platform.OS === "ios" && focused;
  const expansion = useDerivedValue(() => {
    const target = expanded ? 1 : 0;
    return animate ? withTiming(target, { duration: COMPOSER_TRANSITION_MS, reduceMotion: ReduceMotion.System }) : target;
  });
  // Frame properties, not transforms: Reanimated applies a transform frames ahead of layout, which
  // tore the text from its frame. Hanging from the row's top lets the text ride the growing edge.
  const editorStyle = useAnimatedStyle(() => {
    const compact = compactInsets({ leading, trailing: trailing.value });
    const progress = expansion.value;
    return {
      position: "absolute",
      overflow: "hidden",
      // The compact slot is unknown until the controls have been laid out; until then the field would cover them.
      opacity: expanded || trailing.value > 0 ? 1 : 0,
      height: geometry.height,
      top: geometry.compactTop * (1 - progress),
      left: compact.left + (EXPANDED_EDITOR_INSET - compact.left) * progress,
      // Snapping the far edge keeps the line from rewrapping while the near edge moves.
      right: expanded ? EXPANDED_EDITOR_INSET : compact.right,
    };
  });
  const slotStyle = useAnimatedStyle(() => ({
    height: geometry.compactRowHeight + (geometry.expandedRowHeight - geometry.compactRowHeight) * expansion.value,
  }));
  // The expanded controls take the row the text is leaving; they show once the text has lifted.
  const controlsEntering = animate && expanded ? FadeIn.delay(COMPOSER_TRANSITION_MS / 2).duration(COMPOSER_TRANSITION_MS / 2).reduceMotion(ReduceMotion.System) : undefined;
  const compactThumbs = !focused && files.length > 0;
  const measureWidth = rowWidth - 2 * EXPANDED_EDITOR_INSET;

  const plus = (
    <View accessible accessibilityRole="button" accessibilityLabel="Attach" style={{ width: ROW, height: ROW, borderRadius: ROW / 2, alignItems: "center", justifyContent: "center" }}>
      <Plus size={chrome.plusIcon} color={colors.ink2} strokeWidth={2} />
    </View>
  );
  const sendButton = (
    <SendButton
      chrome={chrome}
      held={offersDelivery}
      onPress={
        stop
          ? () => {
              // Stopping the bot also ends a talk: the person took over.
              if (talking) endTalk();
              onStop();
            }
          : endVoice
            ? endTalk
            : voice
              ? startVoice
              : () => void submit()
      }
      disabled={sendDisabled}
      tone={stop ? "danger" : "primary"}
      testID={voice ? "composer-voice" : "composer-send"}
      accessibilityLabel={mainLabel}
      accessibilityHint={voice && !endVoice ? (liveReady ? "Starts live voice in this chat" : "Listens, sends what you say, and reads the reply aloud") : offersDelivery ? "Hold for other ways to send" : undefined}
      accessibilityActions={offersDelivery ? deliveries.map((choice) => ({ name: choice.id, label: choice.title })) : undefined}
      onAccessibilityAction={offersDelivery ? (name) => void submit(name as Delivery) : undefined}
    >
      {stop ? (
        <Square size={chrome.icon - 4} color={colors.canvas} fill={colors.canvas} strokeWidth={2} />
      ) : endVoice ? (
        <X size={chrome.icon} color={colors.onPrimary} strokeWidth={2.6} />
      ) : voice ? (
        <AudioLines size={chrome.icon} color={colors.onPrimary} strokeWidth={2.4} />
      ) : (
        <ArrowUp size={chrome.icon} color={sendDisabled ? colors.ink : colors.onPrimary} strokeWidth={2.6} />
      )}
    </SendButton>
  );

  return (
    <View hitSlop={COMPOSER_EDGE_SLOP} style={{ gap: space.sm }}>
      {listOpen && (
        <SuggestionList
          options={options}
          onPick={pick}
          loading={loading}
          note={note}
          label={sigil === "/" || typedSub ? (slashAtStart ? "Commands, skills and tools" : "Skills and tools") : sigil === "@" ? "Mention a person, bot, project, page or file" : "Mention a project, page, file or pull request"}
        />
      )}
      {/* The message box floats over the chat on glass (T3 Code's look): the chat scrolls under it. */}
      <ComposerFrame widen={widen} dock={dock}>
        <ComposerSurface chrome={chrome}>
          {pinned && <PinnedCard item={pinned} onRemove={() => onUnpin?.()} />}
          {!!quote && <QuoteBar text={quote} onRemove={() => onUnquote?.()} />}
          {/* Removable thumbnails above the focused field; small ones inside the row otherwise. */}
          {focused && files.length > 0 && <AttachmentStrip files={files} onRemove={removeFile} />}
          {chips && (
            // Inset and rounded to sit inside the glass's corners: a full row of chips otherwise
            // scrolls past the box's curved edge. The ScrollView clips to its own bounds.
            <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={CHIP_ROW} contentContainerStyle={{ gap: 6, paddingHorizontal: space.xs }}>
              {refs.map((ref) => (
                <Pill
                  key={refKey(ref)}
                  label={refLabel(ref)}
                  icon={ref.kind === "pr" ? <GitPullRequest size={15} color={colors.muted} strokeWidth={2.2} /> : ref.kind === "person" ? <User size={15} color={colors.muted} strokeWidth={2.2} /> : <Users size={15} color={colors.muted} strokeWidth={2.2} />}
                  removeLabel={"Remove " + refLabel(ref)}
                  onRemove={() => removeRef(ref)}
                  {...(ref.kind === "pr" && { onPress: () => openMessageLink(ref.url) })}
                />
              ))}
              {mentions.map((mention) => (
                <Pill key={mentionKey(mention)} label={mention.label} icon={mentionIcon(mention, colors.muted)} removeLabel={"Remove " + mention.label} onRemove={() => removeMention(mention)} />
              ))}
            </ScrollView>
          )}
          <View
            hitSlop={COMPOSER_EDGE_SLOP}
            onLayout={({ nativeEvent }) => {
              const progress = keyboardProgress.value;
              if (compressed && progress > 0.01 && progress < 0.99) return;
              setRowWidth(Math.round(nativeEvent.layout.width));
            }}
            style={{ flexDirection: "row", alignItems: "flex-end" }}
          >
            {attachBlocked ? (
              <Tap onPress={() => Alert.alert("Can't attach files here", attachBlocked)} feel="select" sink={0.9} hitSlop={0} accessibilityLabel="Attach" accessibilityHint={attachBlocked}>
                {plus}
              </Tap>
            ) : (
              <MenuView
                title={files.length >= MAX_FILES ? "Up to " + MAX_FILES + " files" : undefined}
                actions={[
                  { id: "camera", title: "Take photo", image: "camera", attributes: { disabled: files.length >= MAX_FILES } },
                  { id: "library", title: "Photo library", image: "photo", attributes: { disabled: files.length >= MAX_FILES } },
                  { id: "file", title: "Choose files", image: "folder", attributes: { disabled: files.length >= MAX_FILES } },
                  // Only while the clipboard holds a picture.
                  ...(showPasteRow(clipboardHasPicture, attachBlocked) ? [{ id: "paste", title: "Paste", subtitle: "The picture you copied", image: "doc.on.clipboard", attributes: { disabled: files.length >= MAX_FILES } }] : []),
                ]}
                onPressAction={({ nativeEvent }) => attachAction(nativeEvent.event)}
              >
                {plus}
              </MenuView>
            )}
            {/* The field's slot: it holds the row's height, which grows on the UI thread as the field expands. */}
            <Animated.View
              style={[
                { flex: 1, minWidth: expanded || compactThumbs || !!agent ? 0 : "40%" },
                slotStyle,
                expanded ? { flex: 0, width: 0 } : undefined,
              ]}
            />
            {/* The copy measures the text at the expanded field's width and type; the fifth line scrolls inside the field. */}
            {measureWidth > 0 && (
              <Text
                numberOfLines={MAX_LINES + 1}
                maxFontSizeMultiplier={1.3}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                pointerEvents="none"
                onTextLayout={({ nativeEvent }) => {
                  const lines = nativeEvent.lines;
                  if (!lines.length) return;
                  const next = {
                    lines: lines.length,
                    widest: Math.ceil(Math.max(...lines.map((line) => line.width))),
                    lineHeight: Math.ceil(lines[0].height),
                    height: Math.ceil(lines.reduce((sum, line) => sum + line.height, 0)),
                  };
                  setMeasure((last) => (last.lines === next.lines && last.widest === next.widest && last.lineHeight === next.lineHeight && last.height === next.height ? last : next));
                }}
                style={[type.body, { position: "absolute", top: 0, left: 0, width: measureWidth, opacity: 0 }]}
              >
                {value.endsWith("\n") ? value + "​" : value || " "}
              </Text>
            )}
            {/* The field floats over the row: over its slot while compact, over the whole top once expanded. */}
            <Animated.View style={editorStyle}>
              {/* Inline highlighted tags mirror behind the uncontrolled TextInput so iOS autocorrect stays intact. */}
              {hasInlineTags && (
                <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: "hidden", paddingVertical: EDITOR_INSET }]}>
                  <Text
                    maxFontSizeMultiplier={1.3}
                    accessible={false}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={[type.body, { color: colors.ink, transform: [{ translateY: -scrollY }] }]}
                  >
                    {segments.map((seg, i) =>
                      seg.kind === "text" ? (
                        seg.text
                      ) : (
                        <Text key={i} style={{ color: colors.accentText, backgroundColor: colors.accentSoft }}>
                          {seg.text}
                        </Text>
                      ),
                    )}
                    {value.endsWith("\n") ? "​" : ""}
                  </Text>
                </View>
              )}
              <PasteWrap onPaste={onPasteInput} style={StyleSheet.absoluteFill}>
                <TextInput
                  ref={inputRef}
                  testID="composer-input"
                  onChangeText={(text) => {
                    shown.current = text;
                    // Typing at the end keeps the caret at the end until the field reports where it is.
                    if (caret >= value.length) setCaret(text.length);
                    onChange(text);
                    if (text.trim()) pulseTyping();
                    else stopTyping();
                  }}
                  onSelectionChange={(event) => setCaret(event.nativeEvent.selection.end)}
                  onScroll={(event) => setScrollY(event.nativeEvent.contentOffset.y)}
                  onFocus={() => {
                    cancelBlur();
                    setFocused(true);
                  }}
                  onBlur={() => {
                    stopTyping();
                    // Defer hiding suggestions by a beat so a tap on a suggestion row never gets dropped
                    // if the native keyboard/TextInput blurs on touch-down before the row's onPress fires.
                    cancelBlur();
                    blurTimer.current = setTimeout(() => {
                      blurTimer.current = null;
                      setFocused(false);
                    }, 150);
                  }}
                  placeholder={placeholder}
                  placeholderTextColor={colors.faint}
                  keyboardAppearance={dark ? "dark" : "light"}
                  selectionColor={colors.accent}
                  cursorColor={colors.accent}
                  multiline
                  scrollEnabled={geometry.scrolls}
                  submitBehavior={enterSends ? "submit" : "newline"}
                  returnKeyType={enterSends ? "send" : "default"}
                  onSubmitEditing={
                    enterSends
                      ? () => {
                          if (listOpen && options[0]) pick(options[0]);
                          else void submit();
                        }
                      : undefined
                  }
                  maxFontSizeMultiplier={1.3}
                  accessibilityLabel={placeholder}
                  textAlignVertical="top"
                  style={[StyleSheet.absoluteFill, type.body, { color: hasInlineTags ? "transparent" : colors.ink, paddingHorizontal: 0, paddingVertical: EDITOR_INSET }]}
                />
              </PasteWrap>
            </Animated.View>
            <View
              onLayout={({ nativeEvent }) => {
                // Expanded, this row takes the slot's room; keep the compact width for the way back.
                if (expanded) return;
                const width = Math.round(nativeEvent.layout.width);
                trailing.value = width;
                setTrailingWidth(width);
              }}
              style={[{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "flex-end" }, expanded ? { flex: 1 } : undefined]}
            >
              {compactThumbs && <CompactThumbnails files={files} limit={rowWidth >= 500 ? 3 : 1} />}
              <View style={[{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "center" }, expanded ? { flex: 1, justifyContent: "flex-end" } : undefined]}>
                <Animated.View key={expanded ? "expanded" : "compact"} entering={controlsEntering} style={{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "center" }}>
                  {/* In a project chat: who the next message goes to. Then the model, always beside the main button. */}
                  {agent}
                  <View style={expanded ? { minWidth: 0, flexShrink: 1 } : { flexShrink: 0 }}>
                    <ModelChip
                      chrome={chrome}
                      model={model}
                      iconOnly={!expanded}
                      onPress={onModel ?? (canPick ? () => router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } }) : undefined)}
                      disabled={!onModel && !canPick}
                      hint={onModel ? "Changes the model for this message" : "Changes the model"}
                    />
                  </View>
                </Animated.View>
                {offersDelivery ? (
                  <HoldMenu
                    title="Send this message"
                    actions={deliveries.map((choice) => ({ id: choice.id, title: choice.title, subtitle: choice.subtitle, state: choice.id === activeBusyDelivery ? "on" : "off" }))}
                    onPressAction={({ nativeEvent }) => void submit(nativeEvent.event as Delivery)}
                  >
                    {sendButton}
                  </HoldMenu>
                ) : (
                  sendButton
                )}
              </View>
            </View>
          </View>
        </ComposerSurface>
      </ComposerFrame>
    </View>
  );
}
