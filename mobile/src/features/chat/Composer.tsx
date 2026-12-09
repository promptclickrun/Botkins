// Where a person writes: cards and chips above one growing row. Attach and the field sit on
// the left; on the right are the model in use and the main button
// (Send with text or a file, Stop while the bot works, else Live voice). "/", "@" and "#" at the
// caret open a list of suggestions above it.
import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { ArrowUp, AudioLines, BookOpen, CheckSquare, CircleAlert, FileText, FolderKanban, GitPullRequest, ImageIcon, Layers, Lightbulb, Newspaper, Plus, Quote, Sparkles, Square, Target, User, Users, X } from "lucide-react-native";
import { type ComponentRef, type ReactNode, type RefObject, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Linking, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Touchable } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import type { BoardItem, Bot, Capability, MentionInput } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useCan, useChat, usePart, useSettings } from "@/state/hooks";
import { chatMentionPeople, myPlace, myself } from "./people";
import { drafts, keepDraft } from "./split";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { MessageLink } from "@/ui/LinkHold";
import { Glass, haptic, ProviderIcon, radius, space, T, Tap, useTheme } from "@/ui";
import { endTalk, startChatVoice, useLiveVoiceReady, useTalk, useTalkReady } from "../voice/api";
import { boardKindLabel, findSlashParent, findSlashSubcommand, insertSlashTag, resolveCommandOptions, segmentSlashTags, stripSlashRange, stripTrigger, teammates, toInput } from "./compose";
import { documentPickerModule, imagePickerModule, NEEDS_UPDATE } from "./native";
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

/** The field grows with the text up to this many lines, then scrolls inside. */
const MAX_LINES = 4;
/** The field's own padding, top and bottom. */
const FIELD_PAD = 6;
const COMPRESSED_WIDTH = 260;
/** The chips' row: inset from the glass so its 16pt-radius clip stays inside the box's 24pt corners. */
const CHIP_ROW = { flexGrow: 0, marginTop: 6, marginHorizontal: 8, borderRadius: 16, overflow: "hidden" } as const;

/**
 * Send/Stop/Voice touch geometry: visually a 36pt circle inside the pill, backed by a stationary
 * 50x48 native Touchable (RNGH) plus directional hitSlop so off-center taps in the pill edge or
 * dock margin still register, and moving the composer for the keyboard never drops the first tap.
 */
export const SEND_VISUAL_SIZE = 36;
export const SEND_HIT_BOX = { width: 50, height: 48, marginVertical: -6, marginLeft: -2, marginRight: -12, paddingLeft: 2, paddingRight: 12 } as const;
export const SEND_HIT_SLOP = { top: 8, right: 10, bottom: 12, left: 2 } as const;
export const MODEL_HIT_SLOP = { top: 8, right: 0, bottom: 8, left: 6 } as const;
export const COMPOSER_EDGE_SLOP = { top: 8, right: 12, bottom: 12, left: 0 } as const;

function SendButton({
  onPress,
  disabled,
  backgroundColor,
  testID,
  accessibilityLabel,
  accessibilityHint,
  children,
}: {
  onPress: () => void;
  disabled: boolean;
  backgroundColor: string;
  testID: string;
  accessibilityLabel: string;
  accessibilityHint?: string;
  children: ReactNode;
}) {
  const pressed = useSharedValue(0);
  const dim = disabled ? 0.45 : 1;
  const visual = useAnimatedStyle(
    () => ({ transform: [{ scale: 1 - pressed.value * 0.08 }], opacity: dim * (1 - pressed.value * 0.12) }),
    [dim],
  );
  return (
    <Touchable
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      testID={testID}
      disabled={disabled}
      hitSlop={SEND_HIT_SLOP}
      underlayColor="transparent"
      activeUnderlayOpacity={0}
      onPressIn={() => {
        pressed.value = withTiming(1, { duration: 60 });
      }}
      onPressOut={() => {
        pressed.value = withSpring(0, { damping: 18, stiffness: 320 });
      }}
      onPress={() => {
        haptic.tap();
        onPress();
      }}
      style={[SEND_HIT_BOX, { zIndex: 1, alignItems: "center", justifyContent: "center" }]}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          {
            width: SEND_VISUAL_SIZE,
            height: SEND_VISUAL_SIZE,
            borderRadius: SEND_VISUAL_SIZE / 2,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor,
          },
          visual,
        ]}
      >
        {children}
      </Animated.View>
    </Touchable>
  );
}

function ComposerSurface({ expansion, dock, children }: { expansion: SharedValue<number>; dock?: ReactNode; children: ReactNode }) {
  const paneWidth = useSharedValue(COMPRESSED_WIDTH);
  const size = useAnimatedStyle(() => ({
    width: expansion.value === 1 ? "100%" : COMPRESSED_WIDTH + Math.max(0, paneWidth.value - COMPRESSED_WIDTH) * expansion.value,
  }));
  return (
    <View onLayout={({ nativeEvent }) => { paneWidth.value = nativeEvent.layout.width; }} hitSlop={COMPOSER_EDGE_SLOP} style={{ alignItems: "center" }}>
      <Animated.View testID="composer-dock-anchor" hitSlop={COMPOSER_EDGE_SLOP} style={[{ maxWidth: "100%" }, size]}>
        {dock}
        <View testID="composer-surface" hitSlop={COMPOSER_EDGE_SLOP}>
          {/* Glass sits behind the content so its rounded clip never blocks off-center taps on Send. */}
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <Glass style={{ flex: 1, borderRadius: 24 }} />
          </View>
          {children}
        </View>
      </Animated.View>
    </View>
  );
}

export type ModelPill = { provider?: string; name: string; effort?: string };
export type SendOptions = { mentions?: MentionInput[]; /** People, bots and pull requests on the rail, joined to the text when sent. */ refs?: RailRef[]; attachments?: { name: string; path: string }[]; /** A message being replied to (the chat screen adds it). */ quote?: string; /** How to deliver when a reply is already running: steer, queue, or interrupt. */ delivery?: "steer" | "queue" | "interrupt" };

/** A thin ring that fills as a file goes up. */
function ProgressRing({ progress, size = 18 }: { progress: number; size?: number }) {
  const { colors } = useTheme();
  const stroke = 2.5;
  const r = (size - stroke) / 2;
  const length = 2 * Math.PI * r;
  return (
    <Svg width={size} height={size} accessibilityLabel={"Uploading, " + Math.round(progress * 100) + "%"}>
      <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.line} strokeWidth={stroke} fill="none" />
      <Circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={colors.accent}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - Math.max(0.04, progress))}
        transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"}
      />
    </Svg>
  );
}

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
  const canManage = useCan("agents", "manage");
  const { colors, dark, type } = useTheme();
  const enterSends = useChatPrefs((prefs) => prefs.enterSends);
  const compressed = useChatPrefs(prefs => prefs.composerStyle === "compressed");
  const reducedMotion = useReducedMotion();
  const expansion = useDerivedValue(() => {
    if (!compressed) return 1;
    const progress = Math.min(1, Math.max(0, keyboardProgress.value));
    return reducedMotion ? Math.round(progress) : progress;
  });
  const rowPadding = useAnimatedStyle(() => ({ paddingVertical: 2 + 3 * expansion.value }));
  const meta = usePart("meta");
  const team = usePart("team");
  const capabilities = meta?.capabilities;
  const here = useChat(chatId);
  const me = myself(meta);
  const mine = !here || myPlace(here, me) === "manages";
  const chatPeople = chatMentionPeople(team?.people, here, me);
  const canTyping = chatPeople.length > 0 && !!capabilities?.includes("chat-typing-v1");
  const canUpload = !!capabilities?.includes("uploads-v1");
  const canListPulls = !!here?.projectId && meta?.you?.kind !== "member" && !!capabilities?.includes("prs-v1");
  // One voice button. Live voice takes it when it is on (Settings › Voice); otherwise it talks by
  // turns: the phone listens, sends what was said, and reads the reply aloud. Neither is for a group chat.
  const liveReady = useLiveVoiceReady(botId);
  const talkReady = useTalkReady();
  const canVoice = !group && !!botId && (liveReady || talkReady);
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
    options = slashOptions(query, catalog.items, colors.muted, slashAtStart).filter((option) => mine || !option.action);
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
        else if (canManage && mine) router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } });
      } else void attempt(api.compact(chatId), "Compacting");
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
  const attachAction = (id: string) => {
    const run = id === "library" ? pickPhotos : id === "camera" ? takePhoto : pickFiles;
    run().catch((error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't open that.", "error"));
  };
  const attachBlocked = textOnly ? textOnly : group && !allowFiles ? "Group chats take text only." : !canUpload ? "Your computer can't take files yet. Update Botkins there." : null;

  // --- Send
  const uploading = files.some((file) => file.status === "uploading");
  const ready = files.filter((file) => file.status === "done" && file.path);
  const empty = !value.trim() && ready.length === 0 && !pinned && mentions.length === 0 && refs.length === 0;
  // The main button: Stop while a turn is under way and nothing is written, Live voice when nothing
  // is written and the computer can talk, else Send.
  const stop = working && empty && files.length === 0;
  const voice = !working && empty && files.length === 0 && canVoice;
  // While a talk is under way and the bot is not working, the button ends the talk.
  const endVoice = voice && talking;
  const sendDisabled = !stop && !voice && (empty || uploading);
  const startVoice = () => {
    if (!botId) return;
    startChatVoice(chatId, botId);
  };
  const defaultBusyDelivery = useChatPrefs((prefs) => prefs.busyDelivery ?? "steer");
  const [busyOverride, setBusyOverride] = useState<"steer" | "queue" | "interrupt" | null>(null);
  useEffect(() => {
    if (!working) setBusyOverride(null);
  }, [working]);
  const activeBusyDelivery = busyOverride ?? defaultBusyDelivery;
  const submit = async () => {
    if (empty || uploading) return;
    stopTyping();
    const sentMentions = mentions;
    const sentRefs = refs;
    const sentFiles = files;
    const sentDelivery = working ? activeBusyDelivery : undefined;
    setMentions([]);
    setRefs([]);
    setFiles([]);
    setBusyOverride(null);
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
  const chips = mentions.length > 0 || files.length > 0 || refs.length > 0;
  const busyModeLabel = activeBusyDelivery === "queue" ? "Queue message" : activeBusyDelivery === "interrupt" ? "Interrupt and send" : "Steer reply";
  const mainLabel = stop ? "Stop" : endVoice ? "End voice" : voice ? (liveReady ? "Live voice" : "Talk") : uploading ? "Send, waiting for files" : working ? busyModeLabel : "Send";
  const plus = (
    <View accessible accessibilityRole="button" accessibilityLabel="Attach" style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" }}>
      <Plus size={20} color={colors.ink2} strokeWidth={2.3} />
    </View>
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
      <ComposerSurface expansion={expansion} dock={dock}>
        {pinned && <PinnedCard item={pinned} onRemove={() => onUnpin?.()} />}
        {!!quote && <QuoteBar text={quote} onRemove={() => onUnquote?.()} />}
        {working && !empty && (
          <View
            testID="composer-busy-delivery"
            style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 6, marginHorizontal: 10 }}
          >
            {([
              { id: "steer", label: "Steer" },
              { id: "queue", label: "Queue" },
              { id: "interrupt", label: "Interrupt & send" },
            ] as const).map((choice) => {
              const selected = activeBusyDelivery === choice.id;
              return (
                <Tap
                  key={choice.id}
                  onPress={() => setBusyOverride(choice.id)}
                  feel="select"
                  testID={`composer-delivery-${choice.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={choice.label}
                  style={{
                    height: 28,
                    paddingHorizontal: 10,
                    borderRadius: radius.pill,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: selected ? colors.accentSoft : "transparent",
                    borderWidth: 1,
                    borderColor: selected ? colors.accent : colors.line,
                  }}
                >
                  <T variant="caption" weight={selected ? "700" : "500"} color={selected ? "accentText" : "ink2"}>
                    {choice.label}
                  </T>
                </Tap>
              );
            })}
          </View>
        )}
        {chips && (
          // Inset and rounded to sit inside the glass's 24pt corners: a full row of chips (five files or
          // more) otherwise scrolls past the box's curved edge. The ScrollView clips to its own bounds.
          <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={CHIP_ROW} contentContainerStyle={{ gap: 6, paddingHorizontal: space.xs }}>
            {files.map((file) => (
              <Pill
                key={file.key}
                label={file.name}
                tone={file.status === "failed" ? "danger" : undefined}
                removeLabel={"Remove " + file.name}
                onRemove={() => removeFile(file.key)}
                icon={
                  file.status === "uploading" ? (
                    <ProgressRing progress={file.progress} />
                  ) : file.status === "failed" ? (
                    <CircleAlert size={15} color={colors.danger} strokeWidth={2.3} />
                  ) : file.kind === "image" ? (
                    <ImageIcon size={15} color={colors.muted} strokeWidth={2.2} />
                  ) : (
                    <FileText size={15} color={colors.muted} strokeWidth={2.2} />
                  )
                }
              />
            ))}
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
        <Animated.View hitSlop={COMPOSER_EDGE_SLOP} style={[{ flexDirection: "row", alignItems: "flex-end", paddingHorizontal: 5, gap: space.xs }, rowPadding]}>
          {attachBlocked ? (
            <Tap onPress={() => Alert.alert("Can't attach files here", attachBlocked)} feel="select" sink={0.9} hitSlop={6} accessibilityLabel="Attach" accessibilityHint={attachBlocked}>
              {plus}
            </Tap>
          ) : (
            <MenuView
              title={files.length >= MAX_FILES ? "Up to " + MAX_FILES + " files" : undefined}
              actions={[
                { id: "library", title: "Photo library", image: "photo.on.rectangle", attributes: { disabled: files.length >= MAX_FILES } },
                { id: "camera", title: "Take a photo", image: "camera", attributes: { disabled: files.length >= MAX_FILES } },
                { id: "file", title: "File", image: "doc", attributes: { disabled: files.length >= MAX_FILES } },
              ]}
              onPressAction={({ nativeEvent }) => attachAction(nativeEvent.event)}
              style={{ padding: 6, margin: -6 }}
            >
              {plus}
            </MenuView>
          )}
          <View style={{ flex: 1, minWidth: 0, paddingVertical: FIELD_PAD }}>
            {/* The copy sizes the native input at its exact width and font scale. The fifth line scrolls inside the input. */}
            <Text
              numberOfLines={MAX_LINES}
              maxFontSizeMultiplier={1.3}
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              style={[type.body, { opacity: 0 }]}
            >
              {value.endsWith("\n") ? value + "\u200b" : value || " "}
            </Text>
            {/* Inline highlighted tags mirror behind the uncontrolled TextInput so iOS autocorrect stays intact. */}
            {hasInlineTags && (
              <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: "hidden", paddingVertical: FIELD_PAD }]}>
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
                  {value.endsWith("\n") ? "\u200b" : ""}
                </Text>
              </View>
            )}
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
              style={[StyleSheet.absoluteFill, type.body, { color: hasInlineTags ? "transparent" : colors.ink, paddingHorizontal: 0, paddingVertical: FIELD_PAD }]}
            />
          </View>
          {/* The model: only its provider's mark, beside the main button. The chat's header names the model. */}
          {agent}
          <Tap
            onPress={onModel ?? (canManage && mine ? () => router.push({ pathname: "/chat/model", params: { scope: "chat", id: chatId } }) : undefined)}
            disabled={!onModel && !canManage}
            feel="select"
            sink={0.9}
            hitSlop={MODEL_HIT_SLOP}
            testID="composer-model"
            accessibilityLabel={"Model, " + model.name + (model.effort ? ", " + model.effort : "")}
            accessibilityHint={onModel ? "Changes the model for this message" : "Changes the model"}
            style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" }}
          >
            {model.provider ? <ProviderIcon provider={model.provider} size={17} /> : <Sparkles size={17} color={colors.ink2} strokeWidth={2.2} />}
          </Tap>
          <SendButton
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
            backgroundColor={sendDisabled ? colors.lineStrong : colors.primary}
            testID={voice ? "composer-voice" : "composer-send"}
            accessibilityLabel={mainLabel}
            accessibilityHint={voice && !endVoice ? (liveReady ? "Starts live voice in this chat" : "Listens, sends what you say, and reads the reply aloud") : undefined}
          >
            {stop ? (
              <Square size={13} color={colors.onPrimary} fill={colors.onPrimary} strokeWidth={2} />
            ) : endVoice ? (
              <X size={19} color={colors.onPrimary} strokeWidth={2.6} />
            ) : voice ? (
              <AudioLines size={19} color={colors.onPrimary} strokeWidth={2.4} />
            ) : (
              <ArrowUp size={20} color={sendDisabled ? colors.surface : colors.onPrimary} strokeWidth={2.6} />
            )}
          </SendButton>
        </Animated.View>
      </ComposerSurface>
    </View>
  );
}
