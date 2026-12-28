// The one header of every chat on the phone (Face spec pages 18 and 27): the menu, the bot's live face
// in the middle, then the call and its model's mark float over the text, and the optional name joins the face while
// reading history. There is no bar behind them: the chat's own frost fades what scrolls under. A channel, a group or
// a project's chat shows its Lead and its name; a chat beside the main one, its title in a small pill
// under the face. Hold the face, or tap a name, for the chat's options.
// On a Duo with the Touch Bar, the menu, the call and the model picker are in the bar instead.
import { chatIdentity } from "../../../../desktop/src/shared/chatIdentity";
import { ListChecks, Menu, PanelLeft, Phone, PhoneOff, Sparkles, Users } from "lucide-react-native";
import { type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { I18nManager, Pressable, View, type ViewInstance } from "react-native";
import Animated, { useAnimatedStyle, useDerivedValue, useReducedMotion, withTiming } from "react-native-reanimated";
import { callLabel, fitHeaderWork, modelLabel, type TodoSize, todoWidth, type WorkOverflow } from "@/features/chat/duoActions";
import { VoiceAvatarAnchor } from "@/features/voice/VoiceAvatarTransition";
import { colorOf, lookOf } from "@/data/botLook";
import type { Bot } from "@/link/types";
import { type AvatarState, useBot, useCapability, useChat, usePart } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { BackdropLayer, BotAvatar, Glass, IconButton, ProviderIcon, radius, space, T, Tap, useFaceMotion, useShape, useTheme } from "@/ui";
import { Pull, type PullPanel } from "@/ui/PullPanel";
import { avatarMotion } from "@/ui/avatarRest";
import { ChatAccent } from "@/ui/theme";
import { BotTurn } from "@/ui/touchTargets";
import { FACE_MOTION, faceColors } from "../../../../desktop/src/shared/face";
import type { todoProgress } from "../../../link-host/session-todos";
import { BotSwipe } from "./BotSwipe";
import { faceChatColors } from "./faceChat";
import { FlightTarget } from "./FaceFlight";
import { useBotSidebar } from "@/features/home/BotSidebarContext";
import { menuPanel } from "./FaceMenu";
import { openFaceProfile } from "@/features/face/layout/beside";
import { FACE_TOUCH as SIDE, useFaceType, useMoreContrast } from "./tokens";

/** What a name keeps beside its face before the chat's work takes room in the row. */
const NAME = 104;
/** The thread's title under the face, and the gap above it. */
const PILL = 24;
const PILL_GAP = 2;

/** Whose face and color a chat has: its bot, a channel's Lead, or a project's coordinator. */
export function useFaceLead(chatId: string): Bot | undefined {
  const chat = useChat(chatId);
  const projects = usePart("projects");
  const coordinated = useCapability("project-coordinator-v1");
  const project = coordinated && chat?.projectChat ? projects?.find((item) => item.id === chat.projectId) : undefined;
  return useBot(project?.coordinator?.botId ?? chat?.botId);
}

/** Glass comes from the individual controls. The chat runs behind them, up to the safe edges. */
export function FaceChatPage({ bot, bleed, children }: { bot?: Bot; /** The safe sides its holder keeps clear, which the color still fills. */ bleed?: { left: number; right: number }; children: ReactNode }) {
  const { colors, dark } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const face = useMemo(() => bot && faceColors(lookOf(bot), colorOf(bot)), [bot]);
  const contrast = useMoreContrast();
  const accent = useMemo(() => (face ? faceChatColors(face, dark, colors.canvas, contrast) : null), [face, dark, colors.canvas, contrast]);
  return (
    <ChatAccent.Provider value={accent}>
      <View style={{ flex: 1 }}>
        <View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: -(bleed?.left ?? 0), right: -(bleed?.right ?? 0), backgroundColor: accent?.canvas ?? colors.canvas }}>
          {backdrop !== "clean" && <BackdropLayer backdrop={backdrop} />}
        </View>
        {children}
      </View>
    </ChatAccent.Provider>
  );
}

/** The transcript keeps its resting inset. Only these layers move, never the measured feed,
 * the avatar mount (also the voice anchor) or the editor. The space either side of the text
 * accommodates the small avatar at the leading edge, including in right-to-left layouts. */
const CAPTION = 28;
const MINI = 24;
const INSET = 12;
const LEAD = MINI + 6;
function MainIdentity({ label, compact, children }: { label?: string; compact: boolean; children: ReactNode }) {
  const { colors } = useTheme();
  const type = useFaceType();
  const still = useReducedMotion();
  const [span, setSpan] = useState(0);
  const direction = I18nManager?.isRTL ? -1 : 1;
  const progress = useDerivedValue(() => still ? +compact : withTiming(+compact, { duration: FACE_MOTION.selection }));
  const face = useAnimatedStyle(() => {
    const t = progress.value;
    const travel = label ? Math.max(0, (span - MINI) / 2 - INSET) : 0;
    return { transform: [{ translateX: -direction * travel * Math.min(1, t * 1.45) }, { scale: 1 - t * (1 - MINI / SIDE) }] };
  });
  const glass = useAnimatedStyle(() => {
    const lift = Math.max(0, (progress.value - 0.4) / 0.6);
    const inset = (1 - lift) * LEAD / 2;
    return { left: inset, right: inset, top: (1 - lift) * (SIDE + PILL_GAP), height: CAPTION + (SIDE - CAPTION) * lift };
  });
  const caption = useAnimatedStyle(() => {
    const lift = Math.max(0, (progress.value - 0.4) / 0.6);
    return { transform: [{ translateX: direction * LEAD * lift / 2 },
      { translateY: -lift * ((SIDE + CAPTION) / 2 + PILL_GAP) }, { scale: 1 - lift * 0.05 }] };
  });
  return (
    <View style={{ alignItems: "center", minWidth: SIDE, maxWidth: "100%" }}
      onLayout={({ nativeEvent }) => setSpan(Math.round(nativeEvent.layout.width))}>
      {!!label && <Animated.View pointerEvents="none" style={[{ position: "absolute" }, glass]}>
        <Glass interactive style={{ flex: 1, borderRadius: radius.pill }} />
      </Animated.View>}
      <Animated.View style={face}>{children}</Animated.View>
      {!!label && <Animated.View pointerEvents="none" style={[{ height: CAPTION, marginTop: PILL_GAP, justifyContent: "center",
        maxWidth: "100%", paddingHorizontal: INSET + LEAD / 2 }, caption]}>
        <T testID="face-identity" numberOfLines={1} ellipsizeMode="tail" style={type.label} color={colors.ink}>{label}</T>
      </Animated.View>}
    </View>
  );
}

type Todos = { progress: ReturnType<typeof todoProgress>; onPress: () => void; expanded?: boolean };
type Agents = { onPress: () => void; expanded?: boolean; spoken?: string; waiting?: boolean };

function AgentsButton({ onPress, expanded, spoken, waiting }: Agents) {
  const { colors } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Agents" accessibilityState={{ expanded }} accessibilityValue={spoken ? { text: spoken } : undefined}
      onPress={onPress} style={{ width: 44, minHeight: SIDE, alignItems: "center", justifyContent: "center" }}>
      <Users size={20} color={waiting ? colors.warning : expanded ? colors.accent : colors.ink} strokeWidth={2.1} />
    </Pressable>
  );
}

function TodoButton({ progress, onPress, expanded, size }: Todos & { size: TodoSize }) {
  const { colors } = useTheme();
  const color = progress.failed ? colors.danger : progress.blocked ? colors.warning : colors.ink;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={progress.spoken} accessibilityState={{ expanded }} onPress={onPress}
      style={{ width: todoWidth(size, progress.fraction), minHeight: SIDE, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: space.xs }}>
      <ListChecks size={19} color={color} strokeWidth={2.2} />
      {size !== "icon" && <T variant="footnote" weight="600" color={color} numberOfLines={1} adjustsFontSizeToFit
        style={{ flexShrink: 1, fontVariant: ["tabular-nums"], writingDirection: "ltr" }}>{size === "full" ? `Todos ${progress.fraction}` : progress.fraction}</T>}
    </Pressable>
  );
}

type HeaderPill = { text: string; spoken: string; needsYou: boolean; /** Work goes on: a still dot before the words. */ runs?: boolean; panel: (at: { x: number; top: number }) => PullPanel };

/** A count in the title pill's glass: a tap or a pull opens what it counts under it. */
function CountPill({ text, spoken, needsYou, runs, panel, id }: HeaderPill & { id: string }) {
  const { colors } = useTheme();
  const pill = useRef<ViewInstance>(null);
  const at = useRef({ x: 0, top: 0 });
  const measure = () => pill.current?.measureInWindow((x, y, width, height) => { at.current = { x: x + width / 2, top: y + height + space.xs }; });
  return (
    <Pull panel={() => panel(at.current)}>
      {(press) => (
        <Tap feel="select" sink={0.96} testID={id} onPress={() => { measure(); press(); }} preserveOpacity hitSlop={{ top: PILL_GAP, bottom: 18, left: 8, right: 8 }}
          accessibilityRole="button" accessibilityLabel={spoken}>
          <View ref={pill} collapsable={false} onLayout={measure}>
            <Glass interactive style={{ minHeight: PILL, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: space.md }}>
              {runs && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.info }} />}
              <T variant="footnote" weight="600" color={needsYou ? colors.warning : colors.ink} numberOfLines={1}>{text}</T>
            </Glass>
          </View>
        </Tap>
      )}
    </Pull>
  );
}

export type FaceChatHeaderProps = {
  bot?: Bot;
  /** The name of a channel, a group or a project's chat, beside its Lead. A chat with one bot has none: its face says who. */
  title?: string;
  /** What a tap on that name does, such as opening the channel's page. The chat's options without it. */
  onTitle?: () => void;
  /** The title of a bot's chat that isn't its main one, shown under the face. Empty until it has one, which keeps its place. */
  about?: string;
  /** Updates kept out of the conversation: a pill under the face counts them, and opens them. */
  updates?: HeaderPill;
  /** Commands and subagents that run in the background: a pill beside it, for as long as any does. */
  background?: HeaderPill;
  state?: AvatarState;
  /** The chat is in front with nothing over it: only then does the face move. */
  active?: boolean;
  /** The face is on the voice dock. */
  docked?: boolean;
  /** Left out while the chat is still loading. `family` is the model's maker, for the mark. */
  model?: { family?: string; name: string; effort?: string };
  /** Opens the chat's model and thinking. Left out for someone who may not change them. */
  onModel?: () => void;
  /** The model is open beside the chat: `onModel` closes it. */
  modelOpen?: boolean;
  /** The voice call, left of the model. Left out where nobody can be called. */
  call?: { active: boolean; onPress: () => void };
  /** The Touch Bar has the menu, the call and the model picker: the header doesn't repeat them. */
  inBar?: boolean;
  /** The model picker as a panel, where it isn't shown beside the chat: a tap or a pull on the mark opens it. */
  modelPanel?: () => PullPanel;
  /** The chat's work, while there is some and no Touch Bar has it. What doesn't fit is in the options. */
  todos?: Todos;
  agents?: Agents;
  /** Draws the chat's options around the face, which opens them. */
  options?: (overflow: WorkOverflow, face: (open: () => void) => ReactNode) => ReactNode;
  /** A chat in a sheet: the sheet's own controls in the menu's place. */
  leading?: ReactNode;
  onHeight?: (height: number) => void;
  /** Main chat only. Other conversations keep their own channel or thread title. */
  identity?: { showNameAndRole: boolean; compact: boolean };
};

export function FaceChatHeader({ bot, title, onTitle, about, updates, background, state, active = true, docked, model, onModel, modelOpen, modelPanel, call, inBar, todos, agents, options, leading, onHeight, identity }: FaceChatHeaderProps) {
  const { colors } = useTheme();
  const { viewport } = useShape();
  const turn = useContext(BotTurn);
  const sidebar = useBotSidebar();
  const still = !!useReducedMotion();
  const [open, show] = useState(false);
  const [width, setWidth] = useState(0);
  // A name beside the face, or a phone on its side, leaves no height for the large one.
  const size = identity || title || viewport.height < 500 ? SIDE : 60;
  const labelText = identity?.showNameAndRole && bot ? chatIdentity(bot) : undefined;
  const avatar = useRef<ViewInstance>(null);
  const live = useFaceMotion(avatar, active && !open && !docked);
  // A reaction or an outcome is played in full, once. Whatever goes on is one small movement at a time.
  const reacting = !!state && avatarMotion[state] === "once";
  const thread = about !== undefined && !title;
  // Something is under the face: the chat's title, its updates, its background work.
  const under = thread || !!updates || !!background;
  const flight = useMemo(() => bot && faceColors(lookOf(bot), colorOf(bot)), [bot]);
  const type = useFaceType();
  const dial = inBar ? undefined : call;
  const callRoom = dial ? SIDE + space.xs : 0;
  // The face stays in the middle, so each side has half of what is left.
  const center = labelText ? Math.max(200, size + NAME) : size + (title ? NAME : 0);
  const room = Math.max(0, (width - 2 * space.md - center) / 2 - SIDE - space.xs - callRoom);
  const work = fitHeaderWork(room, 0, todos?.progress.fraction, !!agents);
  const x = turn?.x;
  const follow = useAnimatedStyle(() => ({ transform: [{ translateX: still || !x ? 0 : Math.max(-36, Math.min(36, x.value * 0.4)) }] }), [still, x]);

  const face = (open?: () => void) => {
    const actions = [
      ...(open ? [{ name: "options", label: "Chat options" }] : []),
      ...(turn ? [{ name: "next", label: "Next bot" }, { name: "previous", label: "Previous bot" }] : []),
    ];
    const act = (name: string) => name === "options" ? open?.() : turn?.step(name === "next" ? 1 : -1);
    const image = (
      <View ref={avatar} collapsable={false}>
        <VoiceAvatarAnchor place="home" size={size}>
          <FlightTarget bot={title || docked ? undefined : bot} state={state} colors={flight}>
            {reacting ? <BotAvatar bot={bot} state={state} size={size} animated={live} still={!live} /> : <BotAvatar bot={bot} state={state} size={size} calm={live} />}
          </FlightTarget>
        </VoiceAvatarAnchor>
      </View>
    );
    return (
      <Animated.View style={[{ flexShrink: 1, minWidth: 0 }, under && { alignItems: "center" }, follow]}>
        <BotSwipe style={{ flexDirection: "row", alignItems: "center", minWidth: 0 }}>
          <Tap feel="select" sink={0.94} testID="face-avatar" style={identity ? { maxWidth: "100%", flexShrink: 1 } : undefined} disabled={!bot} preserveOpacity
            onPress={() => { if (active && bot) openFaceProfile(bot.id); }}
            onLongPress={open}
            accessibilityLabel={[labelText || bot?.name || "Bot", title && "Lead of " + title, "profile"].filter(Boolean).join(", ")}
            accessibilityHint={open ? "Hold for chat options" : undefined}
            accessibilityActions={actions} onAccessibilityAction={({ nativeEvent }) => act(nativeEvent.actionName)}>
            {identity ? <MainIdentity label={labelText} compact={identity.compact}>{image}</MainIdentity> : image}
          </Tap>
          {!!title && (
            <Tap feel="select" sink={0.98} testID="face-title" onPress={onTitle ?? open} onLongPress={onTitle && open} disabled={!onTitle && !open} preserveOpacity
              accessibilityLabel={title} accessibilityHint={onTitle ? "Opens the channel's page" : "Opens the chat's options"}
              style={{ flexShrink: 1, minWidth: 0, minHeight: SIDE, justifyContent: "center", paddingLeft: space.sm }}>
              <T numberOfLines={1} style={type.label}>{title}</T>
            </Tap>
          )}
        </BotSwipe>
        {/* The title and the pills share a row where they fit, else the title is above. */}
        {under && (about || updates || background ? (
          <View testID="face-under" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center", columnGap: space.xs, rowGap: space.xs, marginTop: PILL_GAP, maxWidth: "100%" }}>
            {thread && !!about && (
              <Tap feel="select" sink={0.96} testID="face-thread" onPress={open} disabled={!open} preserveOpacity hitSlop={{ top: PILL_GAP, bottom: 10, left: 8, right: 8 }}
                accessibilityLabel={about} accessibilityHint={open ? "Opens the chat's options" : undefined}
                style={{ maxWidth: "100%" }}>
                <Glass interactive={!!open} style={{ minHeight: PILL, borderRadius: radius.pill, justifyContent: "center", paddingHorizontal: space.md }}>
                  <T variant="footnote" weight="600" color={colors.ink} numberOfLines={1}>{about}</T>
                </Glass>
              </Tap>
            )}
            {updates && <CountPill id="face-updates" {...updates} />}
            {background && <CountPill id="face-background" {...background} />}
          </View>
        ) : <View testID="face-thread-space" style={{ height: PILL + PILL_GAP }} />)}
      </Animated.View>
    );
  };
  const round = { width: SIDE, height: SIDE, borderRadius: SIDE / 2, alignItems: "center", justifyContent: "center" } as const;
  const label = model && modelLabel(model);
  // Someone who can't change the model has no button for it in the bar, so the mark stays here.
  const mark = model && !(inBar && onModel) && (
    <Glass interactive={!!onModel} style={round}>
      {model.family ? <ProviderIcon provider={model.family} name={model.name} size={20} /> : <Sparkles size={20} color={colors.ink} strokeWidth={2.2} />}
    </Glass>
  );
  // Both sides are as wide as the wider one, so what is in the middle is centered.
  // With a pill under the face, the buttons stay level with the face.
  const side = { flexGrow: 1, flexBasis: 0, minWidth: SIDE + callRoom + (work.used ? work.used + space.xs : 0), flexDirection: "row", alignItems: "center", gap: space.xs, height: under || labelText ? Math.max(size, SIDE) : undefined } as const;
  return (
    <View pointerEvents="box-none"
      onLayout={({ nativeEvent: { layout } }) => { setWidth(Math.floor(layout.width)); onHeight?.(Math.ceil(layout.height)); }}
      style={{ flexDirection: "row", alignItems: under || labelText ? "flex-start" : "center", minHeight: 50, paddingHorizontal: space.md, zIndex: 2 }}>
      <View pointerEvents="box-none" style={side}>
        {(!!leading || (!inBar && !sidebar?.beside)) && (
          <Glass interactive style={{ flexDirection: "row", borderRadius: radius.pill }}>
            {leading ?? (sidebar ? (
              <IconButton icon={PanelLeft} size={SIDE} label="Menu" accessibilityState={{ expanded: sidebar.shown }} onPress={sidebar.toggle} />
            ) : (
              <Pull panel={() => menuPanel(show)}>
                {(press) => <IconButton icon={Menu} size={SIDE} label="Menu" onPress={press} />}
              </Pull>
            ))}
          </Glass>
        )}
      </View>
      {options ? options(work.overflow, face) : face()}
      <View pointerEvents="box-none" style={[side, { justifyContent: "flex-end" }]}>
        {!!work.used && (
          <Glass style={{ flexDirection: "row", borderRadius: radius.pill }}>
            {todos && work.todo && <TodoButton {...todos} size={work.todo} />}
            {agents && work.agents && <AgentsButton {...agents} />}
          </Glass>
        )}
        {dial && (
          <Tap onPress={dial.onPress} feel="select" sink={0.9} hitSlop={0} testID="face-call" accessibilityLabel={callLabel(dial.active)}>
            {dial.active
              ? <View style={[round, { backgroundColor: colors.danger }]}><PhoneOff size={20} color={colors.surface} strokeWidth={2.2} /></View>
              : <Glass interactive style={round}><Phone size={20} color={colors.ink} strokeWidth={2.2} /></Glass>}
          </Tap>
        )}
        {mark && (onModel ? (
          <Pull panel={modelPanel} onPress={onModel}>
            {(press) => <Tap onPress={press} feel="select" sink={0.9} hitSlop={0} testID="face-model" accessibilityLabel={label} accessibilityState={{ expanded: !!modelOpen }} accessibilityHint={modelOpen ? "Closes the model and thinking" : "Changes the model and thinking"}>{mark}</Tap>}
          </Pull>
        ) : <View accessible accessibilityRole="image" accessibilityLabel={label} testID="face-model">{mark}</View>)}
      </View>
    </View>
  );
}
