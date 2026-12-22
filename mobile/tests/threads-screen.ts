// The real Threads screen in Node: ChatList, ChatBoard and ThreadRows compiled as the phone compiles
// them (React Compiler on), with the plain logic (the items, sections, order, swipe rules, unread)
// as it is. Native views are names; the list is the honest stand-in of legend-list-stub.ts; the
// gestures are their configs, which a test calls as the phone's UI thread would. What a test can
// count here is what a phone does: which rows are mounted, and which ones draw again.
import { act, createElement as el, useEffect, useLayoutEffect, useRef } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { create } from "zustand";
import * as childWorkMod from "../src/features/chat/childWork";
import * as messagePinsMod from "../src/features/chat/messagePins";
import * as readSwipeMod from "../src/features/chat/readSwipe";
import * as sectionsMod from "../src/features/chat/sections";
import * as threadBoardMod from "../src/features/chat/threadBoard";
import * as threadItemsMod from "../src/features/chat/threadItems";
import * as threadsOrderMod from "../src/features/chat/threadsOrder";
import * as unreadMod from "../src/features/chat/unread";
import { DRAG } from "../src/features/home/drag";
import type { ChatSummary } from "../src/link/types";
import { activityLabel, chatActivity } from "../src/state/sessionActivity";
import { applyParts, useApp } from "../src/state/store";
import { createListStub } from "./legend-list-stub";
import { mount, phoneModule } from "./render-phone";

export type PanConfig = {
  enabled?: boolean;
  manualActivation?: boolean;
  activeOffsetX?: number | [number, number];
  failOffsetX?: number | [number, number];
  failOffsetY?: number | [number, number];
  onTouchesDown?: (event: { handlerTag: number; allTouches: { absoluteX: number; absoluteY: number }[] }) => void;
  onTouchesMove?: (event: { handlerTag: number; allTouches: { absoluteX: number; absoluteY: number }[] }) => void;
  onActivate?: (event: { absoluteX: number; absoluteY: number }) => void;
  onUpdate?: (event: { translationX: number; absoluteX: number; absoluteY: number }) => void;
  onDeactivate?: (event: { translationX: number; canceled: boolean }) => void;
  onFinalize?: () => void;
};

export type ThreadsOptions = {
  chats: Partial<ChatSummary>[];
  bots?: { id: string; name: string; role?: string; hidden?: boolean }[];
  offlineBots?: string[];
  sections?: { id: string; name: string }[];
  capabilities?: string[];
  canView?: boolean;
  canChat?: boolean;
  live?: Record<string, unknown>;
  childWork?: unknown[];
  /** Two panes: the chat open beside the list. */
  split?: { active: boolean; id: string | null };
  /** Room for two panes (an opened iPhone Duo): the list sits beside the chosen chat. */
  wide?: boolean;
  /** How many items the list stand-in mounts. */
  window?: number;
  /** An iPhone Duo: `setShape` and `setWindow` then fold, unfold and turn it. */
  duo?: boolean;
  tablet?: boolean;
  /** The Channels page of the Face menu in place of Threads, with the same board and rows. */
  channels?: boolean;
};

export const IDLE_LIVE = { active: [], streams: {}, intents: {}, thinking: {}, speakers: {}, requests: [], queued: {} };

export function threadsScreen({ chats, bots = [{ id: "b1", name: "Glory", role: "Coder" }], sections = [], offlineBots = [], capabilities = ["chat-sections-v1"], canView = true, canChat = true, live = IDLE_LIVE, childWork, split, wide = false, window, duo, tablet = false, channels = false }: ThreadsOptions) {
  const visibility = create(() => ({ focused: true, active: true, sidebar: true, reduced: false, animations: true }));
  /** One entry for every time a chat's row drew, by chat id. */
  const rowRenders: string[] = [];
  /** A row that was created, and one that was thrown away, by the chat it held then. */
  const mounts: string[] = [];
  const unmounts: string[] = [];
  const flagCalls: { id: string; flags: Record<string, unknown> }[] = [];
  const deleteCalls: string[] = [];
  const alerts: { title: string; message?: string; buttons?: { text?: string; style?: string; onPress?: () => void }[] }[] = [];
  const sectionCalls: { id: string; sectionId: string | null }[] = [];
  const opened: string[] = [];
  const started: string[] = [];
  const failedTags: number[] = [];
  const activatedTags: number[] = [];
  const panConfigs: PanConfig[] = [];
  let panCalls = 0;
  const measured = { layer: [0, 0, 390, 844], row: [0, 300, 390, 64], place: (index: number) => [20 + index * 120, 60, 110, 44] };
  const counts = { haptics: 0, taps: 0, loops: 0, starts: 0, scrolling: false, frameCallbacks: 0, scrollTo: [] as number[] };
  const list = createListStub(window);
  /** The chat pane beside the list: each time one was made or thrown away, by its chat. */
  const paneMounts: string[] = [];
  const paneUnmounts: string[] = [];
  /** Chats pushed on a page of their own, and what the edge swipe and Back would do now. */
  const pushed: string[] = [];
  const edges: { active: boolean; leading?: { label: string } | null }[] = [];
  const backLayers: boolean[] = [];
  const useWindow = create(() => ({ width: 390, height: 844 }));
  const useShapeState = create(() => ({ wide, pose: "flat" as string, fold: null as unknown, left: 0, right: 0, tabRoom: 64, duo, margins: {} }));

  applyParts({
    bots,
    chats,
    chatSections: sections,
    ...(childWork ? { childWork } : {}),
    meta: { capabilities: childWork ? [...capabilities, "child-work-v1"] : capabilities, you: { kind: "owner" } },
    live,
    settings: {},
  });

  const node = (frame: () => number[]) => ({ measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) => done(...(frame() as [number, number, number, number])) });
  const iconProxy = new Proxy({}, { get: (_, name) => String(name) });
  const rn = {
    Easing: { linear: "linear" },
    Keyboard: { dismiss() {} },
    Animated: {
      View: "SpinnerView",
      Value: class {
        interpolate() { return "rotate"; }
        setValue() {}
      },
      timing: (_value: unknown, config: unknown) => config,
      loop: () => ({
        start() { counts.loops++; counts.starts++; },
        stop() { counts.loops--; },
      }),
    },
    Alert: {
      alert(title: string, message?: string, buttons?: { text?: string; style?: string; onPress?: () => void }[]) {
        alerts.push({ title, message, buttons });
      },
    },
    Platform: { OS: "ios", isPad: false },
    StyleSheet: { hairlineWidth: 0.5, absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } },
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
    useWindowDimensions: () => useWindow(),
  };
  const reanimated = {
    __esModule: true,
    default: { View: "AnimatedView", ScrollView: "AnimatedScrollView" },
    useAnimatedRef: () => useRef({ current: null }).current,
    useSharedValue: (value: unknown) => useRef({ value }).current,
    // The phone hands back the same style object on every render; so does this.
    useAnimatedStyle: (style: () => unknown) => useRef(style()).current,
    useFrameCallback: () => {
      counts.frameCallbacks++;
      return useRef({ setActive(on: boolean) { counts.scrolling = on; } }).current;
    },
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown, _config?: unknown, done?: (finished: boolean) => void) => {
      done?.(true);
      return value;
    },
    scrollTo: (_ref: unknown, _x: number, y: number) => void counts.scrollTo.push(y),
  };
  const gestures = {
    GestureDetector: (props: { gesture?: unknown; children?: unknown }) => el("GestureDetector", { gesture: props.gesture }, props.children as never),
    GestureStateManager: {
      fail: (tag: number) => void failedTags.push(tag),
      activate: (tag: number) => void activatedTags.push(tag),
    },
    useCompetingGestures: (...all: unknown[]) => ({ kind: "competing", gestures: all }),
    usePanGesture: (config: PanConfig) => {
      // The latest render's config for each of the list's two pans, in the order the list makes
      // them: the drag first, the swipe second. Both take the touch themselves (manual activation).
      const at = panCalls++ % 2;
      panConfigs[at] = config;
      return { kind: "pan", config };
    },
  };
  const colors = {
    canvas: "#fff", surface: "#f5f5f5", sunken: "#eee", raised: "#fff", ink: "#000", ink2: "#222", muted: "#666", faint: "#999", line: "#ddd",
    accent: "#923F26", accentText: "#923F26", onAccent: "#fff", warning: "#a60", shadow: "#000",
  };
  const face = { fontSize: 16, lineHeight: 22, fontWeight: "400", fontFamily: undefined };
  const theme = {
    colors,
    dark: false,
    type: { headline: face, callout: face, subhead: face, footnote: face, caption: face, label: face },
    control: { field: 50, row: 54, chip: 36 },
  };
  const ui = {
    BackdropLayer: "BackdropLayer",
    BotAvatar: "BotAvatar",
    Chip: (props: Record<string, unknown>) => el("Chip", props),
    FaceHeader: ({ actions, ...props }: Record<string, unknown>) => el("FaceHeader", props, actions as never),
    EmptyState: "EmptyState",
    Glass: "Glass",
    HoldMenu: (props: Record<string, unknown>) => el("HoldMenu", props, props.children as never),
    IconButton: "IconButton",
    LinkBanner: "LinkBanner",
    Loading: "Loading",
    Mascot: "Mascot",
    T: "T",
    Tap: (props: Record<string, unknown>) => el("Tap", props, props.children as never),
    foldGap: () => 0,
    haptic: {
      tap: () => void counts.taps++,
      select: () => void counts.haptics++,
    },
    listWidth: () => 320,
    radius: { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 },
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
    tint: () => "transparent",
    useBackLayer: (_kind: string, _close: () => void, active: boolean) => void backLayers.push(active),
    useEdgePaneRegistration: (edge: { active: boolean; leading?: { label: string } | null }) => void edges.push(edge),
    useFrozenWhenHidden: <T,>(value: T) => value,
    useMotion: (enabled: boolean) => visibility(s => enabled && s.active && s.animations && !s.reduced),
    useOnShow: (enabled = true) => enabled,
    useShape: () => ({ ...useShapeState(), viewport: { ...useWindow(), insets: { top: 44, bottom: 34, left: 0, right: 0 } } }),
    useTabReady: () => true,
    useTextPrompt: () => ({ ask() {}, node: null }),
    useTheme: () => theme,
  };
  const hooks = {
    activityLabel,
    useBots: () => useApp((state) => state.parts.bots ?? []),
    useCan: (_scope: string, action: string) => (action === "view" ? canView : canChat),
    useCapability: (name: string) => useApp((state) => state.parts.meta?.capabilities.includes(name) ?? false),
    // Every row asks this as it draws, so it counts the draws; and it is created and thrown away with its row.
    useChatActivity: (id: string) => {
      rowRenders.push(id);
      useEffect(() => {
        mounts.push(id);
        return () => void unmounts.push(id);
      }, []);
      return useApp((state) => chatActivity(state.parts.live, id));
    },
    useChats: () => useApp((state) => state.parts.chats ?? []),
    useOnline: () => true,
    usePart: (key: string) => useApp((state) => state.parts[key as keyof typeof state.parts]),
    useReady: () => useApp((state) => state.synced || state.hydrated),
    useSettings: () => useApp((state) => state.parts.settings),
  };
  const link = {
    api: {
      setChatFlags: async (id: string, flags: Record<string, unknown>) => void flagCalls.push({ id, flags }),
      deleteChat: async (id: string) => void deleteCalls.push(id),
      "link.chats.setSection": async (id: string, sectionId: string | null) => void sectionCalls.push({ id, sectionId }),
      setPreferences: async () => {},
    },
    boundApi: () => ({ isCurrent: () => true }),
    startBotThread: async (id: string) => { started.push(id); return "created-" + id; },
    attempt: async (work: Promise<unknown>) => work,
  };
  const routes: (string | { pathname: string; params?: Record<string, string> })[] = [];
  const router = {
    navigate: route => routes.push(route), canGoBack: () => routes.length > 0, back: () => routes.pop(),
    replace: route => routes.splice(-1, 1, route), dismissTo: route => routes.splice(0, routes.length, route),
    push: route => { routes.push(route); if (route.pathname === "/chat/[id]") pushed.push(route.params.id); },
  };
  // Threads (or Channels) is open over Home, with whatever was pushed over it.
  const path = () => {
    const over = routes.filter(route => typeof route === "object").map(route => ({ name: route.pathname.slice(1), params: route.params }));
    return { index: over.length + 1, routes: [{ name: "face" }, { name: channels ? "channels" : "chats" }, ...over] };
  };
  const primeChat = (id: string) => void opened.push(id);
  const splitMod = phoneModule("../src/features/chat/split", { "@/state/link": { primeChat } });
  const destinations = phoneModule("../src/features/all/open", {
    "expo-router": { router },
  });
  const navigate = phoneModule("../src/features/chat/navigate", {
    "expo-router": { router }, "expo-router/build/global-state/navigationRef": { navigationRef: { isReady: () => true, getRootState: path } },
    "@/features/spaces/logic": {}, "@/features/all/open": destinations, "@/state/link": { primeChat }, "./split": splitMod,
  });
  const { useChatSplit } = splitMod;
  if (split) useChatSplit.setState(split);
  const sectionMenus = { moveToSection: () => ({ id: "section", title: "Move to section" }), runSectionChoice: () => false };
  const menu = { MenuView: ({ children, ...props }: { children?: unknown }) => el("MenuView", props, children as never) };

  // A view that holds a ref answers a measurement as a laid-out view would: the drag's layer (it takes
  // no touch), a place in its tray (the only views with a callback ref; their frames come in the
  // order they were made), or a chat's row.
  const made = { places: 0 };
  function MeasuredView(props: Record<string, unknown> & { ref?: { current: unknown } | ((value: unknown) => void) }) {
    const { ref, ...rest } = props;
    const mine = useRef<ReturnType<typeof node> | null>(null);
    if (!mine.current) {
      const at = typeof ref === "function" ? made.places++ : -1;
      mine.current = node(() => (at >= 0 ? measured.place(at % Math.max(1, places.current)) : rest.pointerEvents === "none" ? measured.layer : measured.row));
    }
    useLayoutEffect(() => {
      if (typeof ref === "function") ref(mine.current);
      else if (ref) ref.current = mine.current;
    });
    return el("View", rest, rest.children as never);
  }
  const places = { current: 1 };
  const boardRn = { ...rn, View: MeasuredView };
  const rowsMod = phoneModule("../src/features/chat/ThreadRows", {
    "expo-router": { router },
    "./useTopicChannelAccess": { useCanEditTopicChannel: () => canChat && capabilities.includes("topic-channel-v1") },
    "./titleActions": { regenerateTitleAction: { id: "regen", title: "Regenerate title" } },
    "./ChannelIcon": phoneModule("../src/features/chat/ChannelIcon", { "lucide-react-native": iconProxy }),
    "lucide-react-native": iconProxy,
    "react-native": boardRn,
    "react-native-reanimated": reanimated,
    "@/state/hooks": hooks,
    "@/ui": ui,
    "./readSwipe": readSwipeMod,
    "./threadBoard": threadBoardMod,
    "./workers": { ThreadWorkers: "ThreadWorkers" },
  });
  const boardMod = phoneModule("../src/features/chat/ChatBoard", {
    "@legendapp/list/reanimated": list.module,
    "expo-router": { useScrollToTop: () => {} },
    "lucide-react-native": iconProxy,
    "react-native": boardRn,
    "react-native-gesture-handler": gestures,
    "react-native-reanimated": reanimated,
    "react-native-worklets": { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => void run(...args) },
    "@/features/home/drag": { DRAG },
    "@/state/hooks": hooks,
    "@/state/link": link,
    "@/state/store": { useApp },
    "@/state/unified": { parseScopedId: () => undefined },
    "@/ui": ui,
    "./exportActions": { canExport: () => false, exportA11yActions: () => [], exportChat: async () => {}, exportFormatOf: () => null, exportMenuAction: () => ({ id: "export", title: "Export" }) },
    "./people": { myPlace: () => "manages", myself: () => "owner" },
    "./readSwipe": readSwipeMod,
    "./sectionMenus": sectionMenus,
    "./sections": sectionsMod,
    "./split": splitMod,
    "./threadBoard": threadBoardMod,
    "./threadItems": threadItemsMod,
    "./ThreadRows": rowsMod,
    "./titleActions": { regenerateTitle: () => {}, regenerateTitleAction: { id: "regen", title: "Regenerate title" } },
  });
  // As the real hook does, the same two functions on every render.
  const messagePins = { forChat: (chat: ChatSummary) => chat.messagePins, setPin: async () => {} };
  let pickedChip: string | null = null;
  const ChatChips = ({ chips, picked, onPick, trailing }: { chips: { value: string; label: string; count?: number }[]; picked: string; onPick: (value: string) => void; trailing?: unknown }) => {
    pickedChip = picked;
    return el("ChatChips", { picked }, chips.map((chip) => el("Chip", { key: chip.value, label: chip.label, count: chip.count, selected: picked === chip.value, onPress: () => onPick(chip.value) })), trailing as never);
  };
  // Made once for its chat, as the real pane's screen is: a remount here loses what the chat held.
  function ChatPane(props: { id: string }) {
    useEffect(() => {
      paneMounts.push(props.id);
      return () => void paneUnmounts.push(props.id);
    }, [props.id]);
    return el("ChatPane", props);
  }
  const fields = phoneModule("../src/ui/liquid-glass/LiquidFields", {
    "lucide-react-native": iconProxy,
    "react-native": rn,
    "react-native-reanimated": reanimated,
    "../Glass": ui,
    "../Tap": ui,
    "../Text": ui,
    "../theme": ui,
    "./LiquidLoaders": {},
    "./useReducedMotion": {},
  });
  const dock = phoneModule("../src/ui/SearchDock", {
    "react-native": rn,
    "react-native-keyboard-controller": { KeyboardAvoidingView: "KeyboardAvoidingView" },
    "./liquid-glass/LiquidFields": fields,
    "./theme": ui,
    "./useShape": ui,
  });
  const listMod = phoneModule("../src/features/chat/ChatList", {
    "@/features/home/useWorkAccess": {
      useCanStartThread: (local: boolean) => local,
      useWorkAccess: () => (id: string) => ({ live: !offlineBots.includes(id), view: canView, viewChats: canView, chat: canChat, createChat: canChat }),
    },
    "@/ui/SearchDock": dock,
    "@react-native-menu/menu": menu,
    "expo-router": { router, useIsFocused: () => visibility(s => s.focused) },
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => visibility(s => enabled && s.active) },
    "lucide-react-native": iconProxy,
    "react-native": rn,
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }) },
    "@/state/hooks": hooks,
    "@/state/link": link,
    "@/state/prefs": { usePrefs: (select: (prefs: { backdrop: string; chatChipOrder: string[]; threadsMenuMode: string }) => unknown) => select({ backdrop: "clean", chatChipOrder: [], threadsMenuMode: "auto-close" }) },
    "@/state/store": { useApp },
    "@/ui/shape": { isTablet: () => tablet },
    "@/ui": ui,
    "./ChatBoard": boardMod,
    "./ChatScreen": { ChatPane },
    "./childWork": childWorkMod,
    "./IPadThreadsDrawer": { IPadThreadsSplit: ({ chatPane, renderSidebar }) => el("IPadThreadsSplit", null, renderSidebar({ active: visibility(s => s.sidebar) }), chatPane) },
    "./navigate": navigate,
    "./open": { markChatsPageRead: async () => {} },
    "./split": splitMod,
    "./sectionMenus": sectionMenus,
    "./messagePins": messagePinsMod,
    "./useMessagePins": { useMessagePins: () => messagePins },
    "./ChatChips": { ChatChips },
    "./useTopicChannelAccess": { useCanCreateTopicChannel: () => canChat && capabilities.includes("topic-channel-v1") },
    "./sections": sectionsMod,
    "./threadItems": threadItemsMod,
    "./threadsOrder": threadsOrderMod,
    "./unread": unreadMod,
    "./workers": { useChildWork: () => useApp((state) => (state.parts.meta?.capabilities.includes("child-work-v1") ? (state.parts as { childWork?: unknown[] }).childWork : undefined)) },
  });

  const channelsMod = phoneModule("../src/features/face/Channels", {
    "expo-router": { router, useIsFocused: () => visibility(s => s.focused) },
    "lucide-react-native": iconProxy,
    "react-native": rn,
    "@/features/chat/ChatBoard": boardMod,
    "@/features/chat/navigate": navigate,
    "@/features/chat/sections": sectionsMod,
    "@/features/chat/threadItems": threadItemsMod,
    "@/features/chat/threadsOrder": threadsOrderMod,
    "@/features/chat/useTopicChannelAccess": { useCanCreateTopicChannel: () => canChat && capabilities.includes("topic-channel-v1") },
    "@/state/hooks": hooks,
    "@/state/prefs": { usePrefs: (select: (prefs: { backdrop: string }) => unknown) => select({ backdrop: "clean" }) },
    "@/state/store": { useApp },
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => visibility(s => enabled && s.active) },
    "@/ui": ui,
  });
  const element = el(channels ? channelsMod.default : listMod.default);

  async function show(wrap: (screen: ReturnType<typeof el>) => ReturnType<typeof el> = (screen) => screen) {
    const screen = await mount(wrap(element));
    const root = () => screen.root.root;
    /** The chats' rows on screen (not the list's pooled ones, kept out of view), top to bottom. */
    const rows = () =>
      root()
        .findAll((one) => one.type === ("ListCell" as never) && !one.props.hidden)
        .sort((a, b) => Number(a.props.index) - Number(b.props.index))
        .flatMap((cell) => cell.findAll((one) => one.type === ("Tap" as never) && one.props.accessibilityHint === "Long press for more"));
    const titles = () => rows().map((row) => String(row.props.accessibilityLabel).split(", ")[0]);
    const row = (title: string) => {
      const found = rows().find((one) => String(one.props.accessibilityLabel).startsWith(title + ", "));
      if (!found) throw new Error("No row on screen for " + title + ". On screen: " + titles().join(" | "));
      return found;
    };
    /** The view of a chat's row that tells the list a finger came down on it. */
    const touchable = (title: string) => {
      let at: ReactTestInstance | null = row(title);
      while (at && typeof at.props.onTouchStart !== "function") at = at.parent;
      if (!at) throw new Error("The row for " + title + " takes no touch");
      return at;
    };
    return {
      screen,
      root,
      rows,
      titles,
      row,
      touchable,
      /** A finger comes down on a chat's row: the row tells the list, as the phone's touch event would. */
      touch: (title: string) => act(async () => void touchable(title).props.onTouchStart({ nativeEvent: {} })),
      chip: (label: string) => {
        const found = root().findAll((one) => one.type === ("Chip" as never) && one.props.label === label)[0];
        if (!found) throw new Error("No chip " + label);
        return found;
      },
      pressChip: (label: string) => act(async () => void root().findAll((one) => one.type === ("Chip" as never) && one.props.label === label)[0]!.props.onPress()),
      /** The drag's tray is laid out: the phone tells it so, and it measures its places. */
      layoutTray: () => act(async () => void root().findAll((one) => one.type === ("AnimatedView" as never) && typeof one.props.onLayout === "function")[0]!.props.onLayout({ nativeEvent: { layout: {} } })),
      search: (text: string) => act(async () => void root().findByType("TextInput" as never).props.onChangeText(text)),
      unmount: screen.unmount,
    };
  }

  return {
    element,
    show,
    list: list.handle,
    viewable: (...ids: string[]) => act(async () => {
      const report = list.handle.props!.onViewableItemsChanged as (info: { viewableItems: { key: string }[] }) => void;
      report({ viewableItems: ids.map(id => ({ key: "chat:" + id })) });
    }),
    visibility,
    useChatSplit,
    splitMod,
    navigate,
    router,
    routes,
    rowRenders,
    mounts,
    unmounts,
    flagCalls,
    deleteCalls,
    alerts,
    sectionCalls,
    opened,
    started,
    failedTags,
    activatedTags,
    /** The list's two pans, as last drawn: `drag` is hold-then-move, `swipe` is the read mark. */
    pans: () => ({ drag: panConfigs[0]!, swipe: panConfigs[1]! }),
    panConfigs,
    counts,
    measured,
    places,
    pickedChip: () => pickedChip,
    paneMounts,
    paneUnmounts,
    pushed,
    edges,
    backLayers,
    setShape: (patch: Partial<ReturnType<typeof useShapeState.getState>>) => act(async () => void useShapeState.setState(patch)),
    setWindow: (size: { width: number; height: number }) => act(async () => void useWindow.setState(size)),
  };
}

/** A chat with the fields a list row needs. */
export function makeChat(overrides: Partial<ChatSummary> & { id: string }): ChatSummary {
  return { botId: "b1", title: "Chat " + overrides.id, time: 1_700_000_000_000, count: 3, ...overrides };
}

/** Many chats, newest first: every fifth unread, a third in each of two sections. */
export function manyChats(count: number, now = Date.now()): ChatSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: "c" + i,
    botId: "b" + (i % 12),
    title: "Conversation " + i,
    time: now - i * 60_000,
    count: 5,
    unread: i % 5 === 0,
    ...(i % 3 === 0 ? { sectionId: "s1" } : i % 3 === 1 ? { sectionId: "s2" } : {}),
    last: { role: "assistant" as const, text: "Message preview text for chat " + i },
  }));
}
export const TWELVE_BOTS = Array.from({ length: 12 }, (_, i) => ({ id: "b" + i, name: "Bot " + i, role: "Helper" }));
export const TWO_SECTIONS = [{ id: "s1", name: "Work" }, { id: "s2", name: "Personal" }];
