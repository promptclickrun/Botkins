// Adapted from T3 Code (MIT): apps/mobile/src/components/ComposerSurface.tsx, ComposerToolbar.tsx,
// ComposerAttachmentStrip.tsx and apps/mobile/src/features/threads/ThreadComposer.tsx,
// ComposerAttachmentButton.tsx. See THIRD-PARTY-NOTICES.txt.
//
// Where a person writes: cards above one glass pill. Compact, the pill is one row: Attach,
// the field, the model's mark and the main button (Send with text or a file, Stop while the bot
// works, else Live voice). Once the text wraps it expands: the text on top, and the controls in a
// row under it with the model's name. "/", "@" and "#" at the caret open a list of suggestions above it.
import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { ArrowUp, AtSign, AudioLines, Check, ChevronDown, CircleAlert, FileText, Film, Lightbulb, Mic, Newspaper, Pause, Plus, Quote, Sparkles, Square, Target, X } from "lucide-react-native";
import type { ImagePickerAsset } from "expo-image-picker";
import { type StoreApi, useStore } from "zustand";
import { type ComponentProps, type ComponentRef, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Image, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Touchable } from "react-native-gesture-handler";
import Animated, { FadeIn, ReduceMotion, type SharedValue, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import type { BoardItem, Bot, Capability, MentionInput } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useCan, useChat, usePart, useSettings } from "@/state/hooks";
import { usePickerHost } from "@/features/models/ModelPickerHost";
import { chatMentionPeople, myPlace, myself } from "./people";
import { acceptDraftAttachment, drafts, keepDraft } from "./split";
import { draftStore } from "./continuity";
import { useMessageEditor } from "./MessageEditor";
import { isGif } from "../../../../desktop/src/shared/chatGif";
import { LocalGif, MediaInView } from "./GifMedia";
import { SketchSheet } from "./SketchSheet";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { triggerCompaction, useCompactionPill } from "./compactionStore";
import { brand, Glass, haptic, HoldMenu, ProviderIcon, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { endTalk, startChatVoice, useDictation, useLiveVoiceReady, useTalk, useTalkReady } from "../voice/api";
import { boardKindLabel, findSlashParent, insertSlashTag, joinDictation, resolveCommandOptions, stripSlashRange, teammates, toInput } from "./compose";
import { catalogWithOptions, insertTag, parseSlashInput, slashArgumentHint, slashMenu } from "../../../../desktop/src/shared/composerSlash";
import { useTagIcon } from "@/ui/inlineTags";
import { deletedTag, promptSegments, referenceLabels, tagInk, tagLabels } from "../../../../desktop/src/shared/promptTags";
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
import { type Attachment, MAX_FILES, sizeOf, upload } from "./uploads";

// On iOS, moving the caret copies the preceding character's attributes into typed
// text, including the decorator's invisible delimiters. Keep chat native there.
const useChatEditor = Platform.OS === "ios" ? () => null : useMessageEditor;
const plainField = (field: ReactNode) => field;
const COMPRESSED_WIDTH = 260;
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
  busy,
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
  busy?: boolean;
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
  const fade = disabled && !busy && tone !== "danger";
  const fill = tone === "danger" ? colors.danger : fade ? tint(colors.ink, 0.12) : colors.primary;
  const box = chrome.slot === SEND_SLOT ? SEND_HIT_BOX : sendHitBox(chrome.slot);
  return (
    <Touchable
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={busy ? { disabled, busy } : { disabled }}
      accessibilityLiveRegion={busy ? "polite" : undefined}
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
  const Icon = failed ? CircleAlert : file.paused ? Pause : ArrowUp;
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: 2, bottom: 2, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 4, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: tint(colors.shadow, 0.7) }}
    >
      <Icon size={compact ? 8 : 10} color={brand.cream} strokeWidth={2.8} />
      {!compact && (
        <T variant="caption" style={{ color: brand.cream, fontSize: 10, lineHeight: 12 }}>
          {failed ? "Failed" : file.paused ? "Paused" : Math.round(file.progress * 100) + "%"}
        </T>
      )}
    </View>
  );
}

const fileState = (file: Attachment) => (file.status === "failed" ? ", failed" + (file.error ? ": " + file.error : "") : file.paused ? ", waiting for a direct connection" : file.status === "uploading" ? ", uploading, " + Math.round(file.progress * 100) + "%" : "");

/** One attached file as a square: the picture itself, or a file's mark and name. */
function Thumbnail({ file, size, corner, compact }: { file: Attachment; size: number; corner: number; compact?: boolean }) {
  const { colors } = useTheme();
  const Icon = file.kind === "video" ? Film : FileText;
  const box = { width: size, height: size, borderRadius: corner };
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={file.name + fileState(file)} style={box}>
      {isGif(file) ? <LocalGif uri={file.uri} size={size} corner={corner} /> : file.kind === "image" ? (
        <Image source={{ uri: file.uri }} resizeMode="cover" style={[box, { backgroundColor: colors.sunken }]} />
      ) : (
        <View style={[box, { alignItems: "center", justifyContent: "center", gap: 4, paddingHorizontal: compact ? 0 : space.sm, backgroundColor: colors.sunken }]}>
          <Icon size={compact ? 15 : 22} color={colors.muted} strokeWidth={2} />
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
  const [width, setWidth] = useState(0);
  const [offset, setOffset] = useState(0);
  const stride = THUMB.size + 10;
  return (
    <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={STRIP_ROW} contentContainerStyle={{ gap: 10 }}
      onLayout={event => setWidth(event.nativeEvent.layout.width)} scrollEventThrottle={64}
      onScroll={event => setOffset(event.nativeEvent.contentOffset.x)}>
      {files.map((file, index) => (
        <View key={file.key}>
          <MediaInView.Provider value={index * stride + THUMB.size > offset && index * stride < offset + width}>
            <Thumbnail file={file} size={THUMB.size} corner={THUMB.radius} />
          </MediaInView.Provider>
          <Tap
            onPress={() => Alert.alert("Remove " + file.name + "?", "", [{ text: "Cancel", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => onRemove(file.key) }])}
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
export type SendOptions = { mentions?: MentionInput[]; promptTags?: string[]; refs?: RailRef[]; attachments?: { name: string; path: string }[]; /** A message being replied to (the chat screen adds it). */ quote?: string; /** How to deliver when a reply is already running: steer, queue, or interrupt. */ delivery?: "steer" | "queue" | "interrupt" };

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

const nameFromUri = (uri: string, fallback: string) => decodeURIComponent(uri.split(/[?#]/)[0].split("/").pop() || "") || fallback;

const videoExtension = /\.(mp4|mov|m4v|webm|mkv|avi|ogv|3gp)$/i;
const imageExtension = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;
const mediaExtensions: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif", "image/avif": "avif",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/x-m4v": "m4v", "video/webm": "webm", "video/3gpp": "3gp",
};

/** Link identifies uploads by filename. The system picker can supply just a display name or a content URI. */
function libraryFile(asset: ImagePickerAsset): Pick<Attachment, "name" | "uri" | "size" | "kind"> {
  const { uri } = asset;
  const mime = asset.mimeType?.toLowerCase().split(";")[0] ?? "";
  const leaf = nameFromUri(uri, "");
  const name = asset.fileName?.trim() || leaf;
  const video = asset.type === "video" || asset.type === "pairedVideo" || mime.startsWith("video/") ||
    (!asset.type && !mime.startsWith("image/") && (videoExtension.test(leaf) || videoExtension.test(name)));
  const extension = video ? videoExtension : imageExtension;
  const fallback = video ? "Video" : "Photo";
  const format = mime.startsWith(video ? "video/" : "image/") ? mediaExtensions[mime] : undefined;
  const ext = format ?? extension.exec(leaf)?.[1] ?? extension.exec(name)?.[1] ?? (video ? "mp4" : "jpg");
  const suffix = extension.exec(name)?.[1]?.toLowerCase();
  const matches = suffix && (suffix === ext.toLowerCase() || (suffix === "jpeg" && ext === "jpg"));
  return {
    name: matches ? name : `${name.replace(/\.[^.]+$/, "") || fallback}.${ext}`,
    uri, size: asset.fileSize ?? sizeOf(uri), kind: video ? "video" : "image",
  };
}

/** The chat's one draft store, across remounts of its screen (continuity.ts) and when the voice
 * dock covers the field. Only the composer follows each edit. The header cares when typing starts or stops. */
export function useComposerDraft(chatId: string) {
  const store = useMemo(() => draftStore(chatId), [chatId]);
  const hasText = useStore(store, text => text.trim().length > 0);
  return { store, hasText };
}

type DraftProps = Omit<ComponentProps<typeof Composer>, "value" | "onChange" | "onSend"> & {
  draft: StoreApi<string>;
  onSend: (text: string, options: SendOptions, mentions: DraftMention[]) => Promise<boolean>;
};

export function ComposerWithDraft({ draft, onSend, ...props }: DraftProps) {
  const value = useStore(draft);
  const { inputRef } = props;
  const clearing = useRef<{ text: string; echoed: boolean } | null>(null);
  const nativeDelete = useRef(false);
  useLayoutEffect(() => {
    let frame: number | null = null;
    const reset = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      clearing.current = null;
    };
    // Pickers bypass Send and main-chat resets wait for the host. Guard the
    // actual programmatic clear against a blur echo, not the press that led to it.
    const unsubscribe = draft.subscribe((next, previous) => {
      reset();
      if (next || nativeDelete.current || !inputRef.current) return;
      const pending = { text: previous, echoed: false };
      clearing.current = pending;
      frame = requestAnimationFrame(() => {
        frame = null;
        clearing.current = null;
        if (pending.echoed && !draft.getState()) inputRef.current?.clear();
      });
    });
    return () => { unsubscribe(); reset(); };
  }, [draft, inputRef]);
  return <Composer {...props} value={value}
    onChange={(text, source) => {
      // Deleting in the field is already a native edit. Let an immediate undo through.
      nativeDelete.current = !text && source === "keyboard";
      draft.setState(text);
      nativeDelete.current = false;
    }}
    isClearEcho={text => {
      if (clearing.current?.text !== text) return false;
      clearing.current.echoed = true;
      return true;
    }}
    onSend={(options, mentions) => onSend(draft.getState(), options, mentions)} />;
}

export function Composer({
  chatId,
  coveredByDecision = false,
  dictationHost,
  botId,
  group,
  topicChannel,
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
  onGoal,
  onShareScreen,
  working,
  sending = false,
  placeholder,
  model,
  agent,
  dock,
  onModel,
  allowFiles,
  textOnly,
  inputRef,
  isClearEcho,
  keyboardProgress,
}: {
  chatId: string;
  coveredByDecision?: boolean;
  /** Present only while this thread is visible and has permission to use the mic. */
  dictationHost?: string;
  botId?: string;
  group: boolean;
  topicChannel?: boolean;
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
  onChange: (text: string, source?: "keyboard") => void;
  /** Resolves to false when the message didn't go, so the attachments and references come back. */
  onSend: (options: SendOptions, mentions: DraftMention[]) => Promise<boolean>;
  onStop: () => void;
  onGoal?: () => void;
  onShareScreen?: () => void;
  working: boolean;
  sending?: boolean;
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
  isClearEcho?: (text: string) => boolean;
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
  const talkReady = useTalkReady(botId);
  const canVoice = useCan("chats", "voice") && !group && !!botId && (liveReady || talkReady);
  const talking = useTalk((talk) => talk.chatId === chatId && talk.phase !== "off");
  const teamworkOn = useSettings()?.teamwork;

  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(value.length);
  const selection = useRef({ start: value.length, end: value.length });
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBlur = () => {
    if (!blurTimer.current) return;
    clearTimeout(blurTimer.current);
    blurTimer.current = null;
  };
  useEffect(() => cancelBlur, []);
  // Remember picked capabilities locally so inline tags & nested subcommands stay highlighted even while the catalog refreshes.
  const [pickedCaps, setPickedCaps] = useState<Capability[]>([]);
  // Picks belong to this draft, even when a command clears it without starting a turn.
  useEffect(() => {
    if (!value && pickedCaps.length) setPickedCaps([]);
  }, [value, pickedCaps.length]);
  // Carried over when the chat moves between the pane and its own page (folding the phone).
  const [mentions, setMentions] = useState<DraftMention[]>(() => drafts.get(chatId)?.mentions ?? []);
  const [refs, setRefs] = useState<RailRef[]>(() => drafts.get(chatId)?.refs ?? []);
  const [files, setFiles] = useState<Attachment[]>(() => drafts.get(chatId)?.files ?? []);
  const [sketch, setSketch] = useState(false);
  useEffect(() => {
    keepDraft(chatId, { mentions, refs, files: files.filter((file) => file.status === "done") });
  }, [chatId, mentions, refs, files]);
  const transfers = useMemo(() => new Map<string, AbortController>(), [chatId]);
  useEffect(() => () => {
    for (const controller of transfers.values()) controller.abort();
    transfers.clear();
  }, [transfers]);
  const placeCaret = useRef<number | null>(null);
  const rangeEnd = useRef<number | null>(null);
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
  const hasSlashText = /(?:^|[\s(\[{])\//.test(value);
  const catalog = useCatalog(hasSlashText, botId, chatId);
  const records = useMentionables(sigil === "@" || /(?:^|[\s([{])#/.test(value), chatId, botId);
  const pulls = usePullRequests(sigil === "#", canListPulls, chatId, query);

  const knownCaps = useMemo(() => catalogWithOptions(catalog.items ?? [], pickedCaps), [catalog.items, pickedCaps]);
  const parsed = focused && hasSlashText ? parseSlashInput(value, clampedCaret) : null;
  const slash = slashMenu(parsed, knownCaps);
  const argument = slashArgumentHint(parsed, knownCaps);
  const typedSub = slash?.mode === "subcommand" ? slash : null;
  // Ordinary typing needs neither the full bot roster nor the record and command indexes.
  const roster = !value.includes("@") ? [] : group
    ? (members ?? []).flatMap((id) => bots.get(id) ?? [])
    : teammates([...bots.values()], botId, teamworkOn);
  const segments = /[/@#]/.test(value) ? promptSegments(value, knownCaps, referenceLabels(
    refs.map(refLabel), mentions, [...chatPeople, ...roster, ...(group && !topicChannel ? [{ name: "everyone" }] : [])], records.data,
  )) : [];
  const labels = tagLabels(segments);
  const tagIcon = useTagIcon();
  const tagColor = tagInk(colors);
  const taggedText = labels.length ? segments.map((part, i) => part.kind === "text" ? (
    <Text key={i} style={{ color: colors.ink }}>{part.text}</Text>
  ) : (
    <Text key={i} style={{ color: tagColor }}>
      <Text style={tagIcon}>{part.text[0]}</Text>{part.text.slice(1)}
    </Text>
  )) : null;
  const hasInlineTags = taggedText !== null;
  const activeMentions = mentions.filter(m => labels.includes("#" + m.label));
  const activeRefs = refs.filter(ref => labels.includes(refLabel(ref)));
  useEffect(() => {
    if (activeMentions.length !== mentions.length) setMentions(activeMentions);
    if (activeRefs.length !== refs.length) setRefs(activeRefs);
  }, [activeMentions, activeRefs, mentions, refs]);

  let options: Option[] = [];
  let loading = false;
  let note: string | undefined;
  const slashAtStart = (typedSub ?? trigger)?.start === 0;
  if (sigil === "/" && !typedSub && !argument) {
    // "/model" and "/compact" change the chat itself: its starter's (and the owner's), not someone's who was invited.
    options = slashOptions(query, catalog.items, colors.muted, slashAtStart).filter((option) => option.action === "model" ? !!onModel || canPick : mine || !option.action);
    loading = catalog.loading;
    note = catalog.error || undefined;
  } else if (sigil === "@") {
    // People in this chat first, then bots, then records.
    const externalNames = topicChannel || value.slice(0, trigger?.start).trim() ? undefined : records.data?.externalNames;
    options = [...personOptions(query, chatPeople, colors.muted), ...botOptions(query, roster, group, colors.muted, externalNames, topicChannel ? botId : undefined), ...recordOptions(query, records.data, colors.muted)];
    loading = records.loading;
    note = records.error || undefined;
  } else if (sigil === "#") {
    // Records first, as on the desktop, then the chat's pull requests where the computer can list them.
    const pullsShown = canListPulls && !(pulls.value && !pulls.value.available);
    options = [...recordOptions(query, records.data, colors.muted), ...(pullsShown ? pullOptions(pulls.value?.items ?? [], colors) : [])];
    loading = records.loading || (pullsShown && pulls.loading && !pulls.value);
    note = records.error || (canListPulls && pulls.value?.reason) || undefined;
  } else if (typedSub && !argument) {
    const parent = findSlashParent(knownCaps, typedSub.parent, slashAtStart);
    if (parent) {
      const prefix = [parent.command.replace(/^\//, ""), ...typedSub.path].join(" ");
      options = optionRows(prefix, resolveCommandOptions(parent.options, typedSub.path), typedSub.query, colors.muted);
    }
  }
  // A subcommand list shows only when something in it fits what is typed.
  const listOpen = !!argument || (typedSub ? options.length > 0 : !!trigger);

  // An ordinary draft has no React text child. Once a draft needs one (tags,
  // picker edits or a restore), always use the live text. Fabric can replay a
  // frozen prefix on Dynamic Type changes, even before JS sees the new size.
  const shown = useRef(value);
  const [run, setRun] = useState<"tag" | "afterTag" | "body" | null>(hasInlineTags ? "tag" : value ? "body" : null);
  // On iOS Fabric updates props BEFORE clearing text. UIKit then copies the
  // deleted tag's ink back into typingAttributes. Install body ink on the empty
  // field in the next frame, before relying on a first edit (which may be IME).
  const inputColor = Platform.OS === "ios" && (hasInlineTags || (!value && run === "tag")) ? tagColor : colors.ink;
  useLayoutEffect(() => {
    const replaced = shown.current !== value;
    shown.current = value;
    if (!value) {
      if (replaced) inputRef.current?.clear();
      if (Platform.OS === "ios" && run === "tag" && inputRef.current) {
        // The first edit can already be on its way from UIKit. Keep a live
        // body run for that draft whether the event arrives before or after us.
        const frame = requestAnimationFrame(() => setRun(current => current === "tag" ? "afterTag" : current));
        return () => cancelAnimationFrame(frame);
      }
      if (run === "body" || run === "tag") setRun(null);
    } else if (hasInlineTags) {
      if (run !== "tag") setRun("tag");
    } else if (run !== "body" && (run || replaced)) {
      setRun("body");
    }
  }, [value, inputRef, hasInlineTags, run]);

  // Syncing plain text must not cancel the picker's pending caret placement.
  useLayoutEffect(() => {
    const at = placeCaret.current;
    placeCaret.current = null;
    const end = rangeEnd.current ?? at;
    rangeEnd.current = null;
    if (at == null || end == null || !inputRef.current) return;
    inputRef.current?.focus();
    const frame = requestAnimationFrame(() => {
      if (shown.current === value) inputRef.current?.setSelection(at, end);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, inputRef, hasInlineTags]);

  const replace = (next: string, at: number, source?: "keyboard") => {
    placeCaret.current = at;
    selection.current = { start: at, end: at };
    setCaret(at);
    onChange(next, source);
  };

  const canDictate = !!dictationHost && canVoice && talkReady && !talking && !coveredByDecision;
  const dictation = useDictation(chatId, botId, canDictate ? dictationHost : undefined, words => {
    const next = joinDictation(value, words);
    replace(next, next.length);
  });
  const { preview } = dictation;
  const dictate = () => {
    if (!canDictate) return;
    inputRef.current?.blur();
    dictation.start();
  };

  const editor = useChatEditor(value, text => onChange(text, "keyboard"), inputRef, labels, undefined,
    drafts.get(chatId)?.source, next => {
      rangeEnd.current = next.end;
      replace(next.text, next.start, "keyboard");
    });
  const source = editor?.source;
  useEffect(() => {
    if (source !== undefined) keepDraft(chatId, { source });
  }, [chatId, source, !!value]);
  const measuredText = editor?.measure ?? value;
  const decorateField = editor?.decorateField ?? plainField;

  const pick = (option: Option) => {
    cancelBlur();
    if (option.option && typedSub && option.slashCommand) {
      const inserted = insertSlashTag(value, typedSub.start, typedSub.end, option.slashCommand);
      replace(inserted.text, inserted.caret);
      return;
    }
    if (!trigger) return;
    if (onGoal && trigger.start === 0 && option.slashCommand === "goal" && option.capability?.kind === "Command" && !value.slice(trigger.end).trim()) {
      placeCaret.current = null;
      onChange("");
      onGoal();
      return;
    }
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
    const token = option.externalName ? "@" + option.externalName : option.ref ? refLabel(option.ref) : mention ? "#" + mention.label : null;
    if (!token) return;
    const next = insertTag(value, trigger.start, trigger.end, token);
    replace(next.text, next.caret);
  };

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
      room--;
      accepted.push({ ...file, key: file.uri + ":" + Date.now() + ":" + accepted.length, progress: 0, status: "uploading" });
    }
    if (!accepted.length) return;
    setFiles((list) => [...list, ...accepted]);
    for (const file of accepted) {
      const controller = new AbortController();
      transfers.set(file.key, controller);
      void upload(file.uri, file.name, {
        target: chatId, signal: controller.signal,
        onProgress: progress => update(file.key, { progress }),
        onPaused: paused => {
          update(file.key, { paused });
          if (paused) showToast("Upload paused until a direct connection returns.", "info");
        },
      }).then(
        (result) => {
          if (!controller.signal.aborted) update(file.key, { status: "done", progress: 1, path: result.path, name: result.name || file.name });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : "Couldn't send this file.";
          update(file.key, { status: "failed", paused: false, error: message });
          showToast(file.name + ": " + message, "error");
        },
      ).finally(() => transfers.delete(file.key));
    }
  };
  const removeFile = (key: string) => {
    transfers.get(key)?.abort();
    setFiles((list) => list.filter((file) => file.key !== key));
  };

  const pickPhotos = async () => {
    const ImagePicker = imagePickerModule();
    if (!ImagePicker) return showToast(NEEDS_UPDATE, "error");
    // Android flattens GIFs when editing or compressing. iOS can copy the current asset directly.
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"], allowsMultipleSelection: true, selectionLimit: Math.max(1, MAX_FILES - files.length),
      quality: 1, allowsEditing: false, preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
      videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
    });
    if (result.canceled) return;
    addFiles(result.assets.map(libraryFile));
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
    if (id === "dictate") return dictate();
    if (id === "mention" || id === "tools") {
      // Open the same picker as typing the shortcut, without replacing a selection.
      const key = id === "mention" ? "@" : "/";
      const next = value + (value && !/\s$/.test(value) ? " " : "") + key;
      replace(next, next.length);
      return;
    }
    if (id === "share-screen") {
      if (!attachBlocked && onShareScreen) {
        inputRef.current?.blur();
        onShareScreen();
      }
      return;
    }
    if (attachBlocked || files.length >= MAX_FILES) return;
    if (id === "sketch") {
      inputRef.current?.blur();
      setSketch(true);
      return;
    }
    if (id === "paste") {
      pasteClipboard().catch((error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't paste that.", "error"));
      return;
    }
    const run = id === "library" ? pickPhotos : id === "camera" ? takePhoto : pickFiles;
    run().catch((error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't open that.", "error"));
  };
  const attachBlocked = textOnly ? textOnly : group && !allowFiles ? "Group chats take text only." : !uploadAllowed ? "Your team role doesn't allow uploads." : !canUpload ? "Your computer can't take files yet. Update Botkins there." : null;
  const clipboardHasPicture = useClipboardImage(!attachBlocked);
  useEffect(() => {
    if (attachBlocked || files.length >= MAX_FILES) return;
    return acceptDraftAttachment(chatId, file => addFiles([file]));
  }, [chatId, attachBlocked, files.length, transfers]);
  useEffect(() => { if (attachBlocked) setSketch(false); }, [attachBlocked]);

  // --- Send
  const uploading = files.some((file) => file.status === "uploading");
  const ready = files.filter((file) => file.status === "done" && file.path);
  const empty = !value.trim() && ready.length === 0 && !pinned;
  // The main button: Stop while a turn is under way and nothing is written, Live voice when nothing
  // is written and the computer can talk, else Send.
  const stop = mayStop && working && empty && files.length === 0;
  const pending = sending && !working && empty && files.length === 0;
  const voice = !pending && !working && empty && files.length === 0 && canVoice;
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
  // Guard repeated taps on this draft, not a new draft typed before the RPC returns.
  const submitting = useRef<symbol | null>(null);
  useLayoutEffect(() => { if (empty) submitting.current = null; }, [empty]);
  const submit = async (delivery?: Delivery) => {
    if (preview || submitting.current || empty || uploading) return;
    if (files.length && attachBlocked) return Alert.alert("Can't attach files here", attachBlocked);
    if (ready.length !== files.length) return showToast("Remove the failed attachment before sending.", "error");
    if (files.length > MAX_FILES) return showToast(`Remove files until you have ${MAX_FILES} or fewer.`, "error");
    stopTyping();
    const submission = Symbol();
    submitting.current = submission;
    editor?.close();
    const sentMentions = activeMentions;
    const sentRefs = activeRefs;
    const sentFiles = files;
    const sentDelivery = working ? (delivery ?? activeBusyDelivery) : undefined;
    setMentions([]);
    setRefs([]);
    setFiles([]);
    const ok = await onSend({
      ...(labels.length ? { promptTags: labels } : {}),
      ...(sentMentions.length ? { mentions: sentMentions.map(toInput) } : {}),
      ...(sentRefs.length ? { refs: sentRefs } : {}),
      ...(ready.length ? { attachments: ready.map((file) => ({ name: file.name, path: file.path! })) } : {}),
      ...(sentDelivery ? { delivery: sentDelivery } : {}),
    }, sentMentions).finally(() => { if (submitting.current === submission) submitting.current = null; });
    if (!ok) {
      setMentions(current => [...sentMentions, ...current.filter(m => !sentMentions.some(old => mentionKey(old) === mentionKey(m)))]);
      setRefs(current => [...sentRefs, ...current.filter(r => !sentRefs.some(old => refKey(old) === refKey(r)))]);
      setFiles(current => [...sentFiles, ...current.filter(f => !sentFiles.some(old => old.key === f.key))]);
    }
  };

  const busyModeLabel = activeBusyDelivery === "queue" ? "Queue message" : activeBusyDelivery === "interrupt" ? "Interrupt and send" : "Steer reply";
  const mainLabel = pending ? "Sending" : stop ? "Stop" : endVoice ? "End voice" : voice ? (liveReady ? "Live voice" : "Talk") : uploading ? "Send, waiting for files" : working ? busyModeLabel : "Send";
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
  // A changed glyph width matters only at the expansion boundary. Retain the exact width
  // for rotation and changes to the controls without a second render for every keystroke.
  const latestMeasure = useRef(measure);
  useLayoutEffect(() => setMeasure(latestMeasure.current), [compactWidth]);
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
  const compactThumbs = !focused && files.length > 0 && !files.some(file => isGif(file) || file.name === "Sketch.png" || file.paused || file.status === "failed");
  const measureWidth = rowWidth - 2 * EXPANDED_EDITOR_INSET;

  // At rest, put dictation next to voice. Focusing the field reveals the model
  // in the same slot. Dictation remains available from + with a draft.
  const showMic = canDictate && !focused && !value && !files.length;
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
      busy={pending}
      tone={stop ? "danger" : "primary"}
      testID={voice ? "composer-voice" : "composer-send"}
      accessibilityLabel={mainLabel}
      accessibilityHint={voice && !endVoice ? (liveReady ? "Starts live voice in this chat" : "Listens, sends what you say, and reads the reply aloud") : offersDelivery ? "Hold for other ways to send" : undefined}
      accessibilityActions={offersDelivery ? deliveries.map((choice) => ({ name: choice.id, label: choice.title })) : undefined}
      onAccessibilityAction={offersDelivery ? (name) => void submit(name as Delivery) : undefined}
    >
      {pending ? (
        <ActivityIndicator accessible={false} size="small" color={colors.onPrimary} />
      ) : stop ? (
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
      {!attachBlocked && sketch && <SketchSheet close={() => setSketch(false)} onAdd={uri => {
        addFiles([{ uri, name: "Sketch.png", size: sizeOf(uri), kind: "image" }]);
        setSketch(false);
      }} />}
      {focused && !coveredByDecision && !listOpen && editor?.palette}
      {!preview && listOpen && (
        <SuggestionList
          options={options}
          onPick={pick}
          loading={loading}
          note={note}
          argument={argument}
          label={sigil === "/" || typedSub ? (slashAtStart ? "Commands, skills and tools" : "Skills and tools") : sigil === "@" ? "Mention a person, bot, project, page or file" : "Mention a project, page, file or pull request"}
        />
      )}
      {/* The message box floats over the chat on glass (T3 Code's look): the chat scrolls under it. */}
      <ComposerFrame widen={widen} dock={dock}>
        <ComposerSurface chrome={chrome}>
          {pinned && <PinnedCard item={pinned} onRemove={() => onUnpin?.()} />}
          {!!quote && <QuoteBar text={quote} onRemove={() => onUnquote?.()} />}
          {/* Removable thumbnails above the focused field; small ones inside the row otherwise. */}
          {!compactThumbs && files.length > 0 && <AttachmentStrip files={files} onRemove={removeFile} />}
          {preview && (
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.xs }}>
              <Tap accessibilityLabel="Cancel dictation" onPress={dictation.cancel} hitSlop={0} style={{ width: ROW, height: ROW, alignItems: "center", justifyContent: "center" }}>
                <X size={20} color={colors.ink} />
              </Tap>
              <View style={{ flex: 1, paddingVertical: space.xs }}>
                <T variant="subhead" weight="600" accessibilityLiveRegion="polite">
                  {preview.phase === "starting" ? "Starting…" : preview.phase === "listening" ? "Listening…" : "Finishing…"}
                </T>
                <T variant="footnote" color="muted" numberOfLines={2} ellipsizeMode="head">{preview.words || "Review before sending"}</T>
              </View>
              <Tap accessibilityLabel="Finish dictation" accessibilityHint="Adds the words to your draft" onPress={dictation.stop}
                hitSlop={0} disabled={preview.phase !== "listening"} style={{ width: ROW, height: ROW, alignItems: "center", justifyContent: "center" }}>
                <View style={{ width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center", backgroundColor: colors.primary }}>
                  <Check size={20} color={colors.onPrimary} strokeWidth={2.5} />
                </View>
              </Tap>
            </View>
          )}
          <View
            hitSlop={COMPOSER_EDGE_SLOP}
            onLayout={({ nativeEvent }) => {
              if (preview) return;
              const progress = keyboardProgress.value;
              if (compressed && progress > 0.01 && progress < 0.99) return;
              setRowWidth(Math.round(nativeEvent.layout.width));
            }}
            style={{ flexDirection: "row", alignItems: "flex-end", display: preview ? "none" : "flex" }}
          >
            {topicChannel ? (
              <Tap onPress={() => attachAction("mention")} feel="select" hitSlop={0} accessibilityLabel="Mention an agent"
                style={{ width: ROW, height: ROW, alignItems: "center", justifyContent: "center" }}>
                <AtSign size={chrome.plusIcon} color={colors.ink2} />
              </Tap>
            ) : attachBlocked ? (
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
                  { id: "sketch", title: "Draw a sketch", image: "pencil.tip", attributes: { disabled: files.length >= MAX_FILES } },
                  ...(onShareScreen ? [{ id: "share-screen", title: "Share screen", image: "rectangle.on.rectangle" }] : []),
                  ...(canDictate && !showMic ? [{ id: "dictate", title: "Dictate a message", image: "mic" }] : []),
                  { id: "mention", title: "Mention someone or a file", image: "at" },
                  ...(botId ? [{ id: "tools", title: "Skills and tools", image: "sparkles" }] : []),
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
                  if (preview || !lines.length) return;
                  const next = {
                    lines: lines.length,
                    widest: Math.ceil(Math.max(...lines.map((line) => line.width))),
                    lineHeight: Math.ceil(lines[0].height),
                    height: Math.ceil(lines.reduce((sum, line) => sum + line.height, 0)),
                  };
                  latestMeasure.current = next;
                  if (next.lineHeight !== measure.lineHeight || next.height !== measure.height ||
                    next.lines !== measure.lines || (compactWidth > 0 && (next.widest > compactWidth) !== (measure.widest > compactWidth))) {
                    setMeasure(next);
                  }
                }}
                style={[type.body, { position: "absolute", top: 0, left: 0, width: measureWidth, opacity: 0 }]}
              >
                {measuredText === value && taggedText ? taggedText : measuredText || " "}{value.endsWith("\n") ? "\u200b" : ""}
              </Text>
            )}
            {/* The field floats over the row: over its slot while compact, over the whole top once expanded. */}
            <Animated.View style={editorStyle}>
              <PasteWrap onPaste={onPasteInput} style={StyleSheet.absoluteFill}>
                {decorateField(<TextInput
                  ref={inputRef}
                  testID="composer-input"
                  editable={!coveredByDecision}
                  focusable={!coveredByDecision}
                  showSoftInputOnFocus={!coveredByDecision}
                  onChangeText={(text) => {
                    if (isClearEcho?.(text)) return;
                    const { start, end } = selection.current;
                    const edit = hasInlineTags && start === end ? deletedTag(value, text, segments) : null;
                    if (edit) {
                      editor?.remember({ text: value, start, end });
                      replace(edit.text, edit.caret, "keyboard");
                      if (edit.text.trim()) pulseTyping();
                      else stopTyping();
                      return;
                    }
                    shown.current = text;
                    // Typing at the end keeps the caret at the end until the field reports where it is.
                    if (caret >= value.length) setCaret(text.length);
                    if (editor) editor.field.onChangeText(text);
                    else onChange(text, "keyboard");
                    if (text.trim()) pulseTyping();
                    else stopTyping();
                  }}
                  onSelectionChange={(event) => {
                    editor?.field.onSelectionChange(event);
                    selection.current = event.nativeEvent.selection;
                    setCaret(selection.current.end);
                  }}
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
                  placeholder={compactWidth && placeholder?.startsWith("Message ") && placeholder.length * type.body.fontSize * 0.5 > compactWidth ? "Message" : placeholder}
                  placeholderTextColor={colors.muted}
                  keyboardAppearance={dark ? "dark" : "light"}
                  selectionColor={colors.accent}
                  cursorColor={colors.accent}
                  multiline
                  scrollEnabled={geometry.scrolls}
                  submitBehavior={enterSends ? "submit" : "newline"}
                  returnKeyType={enterSends ? "send" : "default"}
                  onSubmitEditing={
                    enterSends
                      ? (event) => {
                          if (event.nativeEvent.text !== shown.current) return;
                          if (listOpen && options[0]) pick(options[0]);
                          else void submit();
                        }
                      : undefined
                  }
                  maxFontSizeMultiplier={1.3}
                  accessibilityLabel={placeholder}
                  textAlignVertical="top"
                  style={[StyleSheet.absoluteFill, type.body, { color: inputColor, paddingHorizontal: 0, paddingVertical: EDITOR_INSET }]}
                >
                  {value ? taggedText ?? (run ? value : null) : null}
                </TextInput>, StyleSheet.absoluteFill)}
              </PasteWrap>
            </Animated.View>
            <View
              onLayout={({ nativeEvent }) => {
                // Expanded, this row takes the slot's room; keep the compact width for the way back.
                if (preview || expanded) return;
                const width = Math.round(nativeEvent.layout.width);
                trailing.value = width;
                setTrailingWidth(width);
              }}
              style={[{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "flex-end" }, expanded ? { flex: 1 } : undefined]}
            >
              {compactThumbs && <CompactThumbnails files={files} limit={rowWidth >= 500 ? 3 : 1} />}
              <View style={[{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "center" }, expanded ? { flex: 1, justifyContent: "flex-end" } : undefined]}>
                <Animated.View key={expanded ? "expanded" : "compact"} entering={controlsEntering} style={{ minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "center" }}>
                  {/* In a project chat: who the next message goes to. */}
                  {focused && !coveredByDecision && editor?.toggle}
                  {agent}
                  <View style={expanded ? { minWidth: 0, flexShrink: 1 } : { flexShrink: 0 }}>
                    {showMic ? (
                      <Tap testID="composer-dictate" accessibilityLabel="Dictate a message" accessibilityHint="Adds speech to a draft for you to review"
                        onPress={dictate} hitSlop={0} style={{ width: ROW, height: ROW, alignItems: "center", justifyContent: "center" }}>
                        <Mic size={chrome.large ? 24 : 21} color={colors.ink2} strokeWidth={2} />
                      </Tap>
                    ) : <ModelChip
                      chrome={chrome}
                      model={model}
                      iconOnly={!expanded}
                      onPress={onModel ?? (canPick ? () => router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } }) : undefined)}
                      disabled={!onModel && !canPick}
                      hint={onModel ? "Changes the model for this message" : "Changes the model"}
                    />}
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
