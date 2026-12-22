import "react-native-reanimated";
import { useFollowingSync } from "@/features/today/followingOutbox";
import { ChevronLeft } from "lucide-react-native";
import { IconButton } from "@/ui/Button";
import "@/device/geofences";
// Learning changes made offline or cut off mid-send go to the computer when it is back (src/state/learning.ts).
import "@/state/learning";
import { DarkTheme, DefaultTheme, router, Stack, ThemeProvider, useNavigationContainerRef, usePathname } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useFonts } from "expo-font";
import { TagFontReady } from "@/ui/inlineTags";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Appearance, I18nManager, Platform, Pressable, StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { loadFaces } from "@/state/faceFiles";
import { screenNavigation } from "@/state/screenNavigation";
import { useForwardHistoryTracker } from "@/state/forwardHistory";
import { startSettingsSync } from "@/state/settingsSync";
import { boot, noteDemoActivity } from "@/state/link";
import { loadEnergySwitch } from "@/state/energy";
import { watchForCrashes } from "@/state/lastCrash";
import { startTelemetry } from "@/state/telemetry";
import { sweepAbandonedMemoryImportCache } from "@/features/bots/memoryImportCache";
import { Failed } from "@/features/crash/Failed";
import { listenForShortcuts } from "@/features/shortcuts/bridge";
import { forget, readKept } from "@/state/keep";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { loadProfile, useProfile } from "@/state/profile";
import { loadFirstRun, useFirstRun } from "@/state/firstRun";
import { FaceFlightLayer, useFlying } from "@/features/face/FaceFlight";
import { openStage, resumesOver } from "@/features/firstRun/logic";
import { JOIN_ATTEMPT_KEY, resumeDecision } from "@/features/pair/joinLogic";
import { DemoBanner } from "@/features/pair/DemoBanner";
import { chatRouteId } from "@/features/chat/chatNavigation";
import { backdropBaseColor, DecisionBackdrop, EdgeSwipeHost, railEdges, screenSwipeOptions, ToastHost, useRootBackHandler, useShape, useTheme } from "@/ui";
import { SwipeAway } from "@/ui/SwipeAway";
import { WindowRegion } from "@/ui/windowRegion";
import { DrawerMotion } from "@/ui/drawerOffset";
import { isSheet } from "@/ui/onShow";
import { LaunchCover } from "@/ui/LaunchCover";
import { ScreenShareBar } from "@/ui/ScreenShareBar";
import { PerfProbe } from "@/dev/PerfProbe";
import { homeBots } from "@/features/home/homeBot";
import { StartPrompt } from "@/features/home/StartScreen";
import { settingsLayout } from "@/features/settings/SettingsGate";
import { LAUNCH_SLOW_MS, LAUNCH_STATUS_DELAY_MS, LAUNCH_TIMEOUT_MS, launchCovered, launchHolds, launchStatus } from "@/state/launch";
import { useElapsedMarks, useHomeBotWait } from "@/state/useLaunchTiming";

const LAUNCH_MARKS = [LAUNCH_STATUS_DELAY_MS, LAUNCH_SLOW_MS, LAUNCH_TIMEOUT_MS];
const NO_BOTS: never[] = [];

void SplashScreen.preventAutoHideAsync();

// An error that would close the app is written down first (Settings › About shows it at the next launch).
watchForCrashes();
// Usage and diagnostics (src/state/telemetry.ts): reads its ids and the person's choice, in the background.
void startTelemetry();
// Sweep any abandoned temporary ZIP copies from interrupted memory imports.
sweepAbandonedMemoryImportCache();

/** A screen that throws while it draws shows what went wrong and a way back, where the app used to close. */
export { Failed as ErrorBoundary };

export default function RootLayout() {
  // Goals > Following up: changes queued on this phone go to their own computer once it is back.
  useFollowingSync();
  const [tagFontReady, tagFontError] = useFonts({ BotkinsTags: require("../../../desktop/src/shared/BotkinsTags.ttf") });
  useEffect(() => {
    if (tagFontError) console.warn("Could not load inline command icons", tagFontError);
  }, [tagFontError]);
  const theme = useTheme();
  const shape = useShape();
  const { colors } = theme;
  const reduceMotion = !!useReducedMotion();
  const navRef = useNavigationContainerRef();
  useForwardHistoryTracker(navRef);
  useRootBackHandler();
  const booted = useApp((state) => state.booted);
  const paired = useApp((state) => !!state.pairing);
  const demo = useApp((state) => state.hostedDemo);
  const pairings = useApp((state) => state.pairings);
  const profileLoaded = useProfile((state) => state.loaded);
  const profilePrompt = useProfile((state) => state.prompt);
  // Guided setup that is open for the computer in use, and setup finished in this launch: both hold
  // the optional profile and start-screen prompts until another launch.
  const firstRun = useFirstRun();
  const host = useApp((state) => state.pairing?.serverId);
  const setupOpen = !!openStage(firstRun, host) && !demo;
  const quietPrompts = setupOpen || firstRun.finishedNow || !firstRun.loaded;
  const pendingProfile = useProfile((state) => !!state.attempt);
  const pathname = usePathname();
  const resumeChecked = useRef(false);

  // Keep the same cabin mounted across boot. Only an uncached pairing waits for the link.
  const hydrated = useApp((state) => state.hydrated);
  const synced = useApp((state) => state.synced);
  const link = useApp((state) => state.link);
  const unified = useApp((state) => state.unified);
  const name = useApp((state) => state.pairing?.name);
  const bots = useApp((state) => state.parts.bots) ?? NO_BOTS;
  const [cover, setCover] = useState<"unknown" | "on" | "off">("unknown");
  useEffect(() => {
    if (booted && cover === "unknown") setCover(launchCovered({ paired, hydrated, synced }) ? "on" : "off");
  }, [booted, cover, paired, hydrated, synced]);
  const covering = cover === "on";
  const startsInChat = usePrefs(prefs => prefs.mainChat === "carousel");
  const waitingHome = useHomeBotWait(useMemo(() => homeBots(bots), [bots]), covering && startsInChat && (pathname === "/" || pathname === "/conversation"));
  const elapsedMs = useElapsedMarks(covering, LAUNCH_MARKS);
  const holding = covering && launchHolds({ paired, hydrated, synced, link, waitingHome, elapsedMs });
  const coverGone = useCallback(() => setCover("off"), []);
  const coverShown = useCallback(() => void SplashScreen.hideAsync(), []);

  const mode = usePrefs((prefs) => prefs.mode);
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";

  useEffect(() => {
    try { loadFaces(); } catch (error) { console.warn("Could not read downloaded faces", error); }
    startSettingsSync();
    void loadEnergySwitch();
    void boot();
  }, []);
  // The phone's own parts (tab bar, menus, keyboard, alerts) follow the chosen mode too.
  useEffect(() => {
    Appearance.setColorScheme(mode === "system" ? "auto" : mode);
  }, [mode]);
  // With the cover, the native splash goes once the cover is laid out over the app (coverShown).
  useEffect(() => {
    if (cover === "off") void SplashScreen.hideAsync();
  }, [cover]);
  // A join request that waits for a team's owner is picked up again at launch, on top of Welcome or
  // Home so it can always be closed. One that is old or unreadable is dropped (resumeDecision).
  // Read once, when the keychain answers: the first screen changes meanwhile ("/" leads to Welcome
  // or Home), and that must not cancel it. A person already on Join (an invite link) stays there.
  const where = useRef(pathname);
  useEffect(() => {
    where.current = pathname;
  }, [pathname]);
  useEffect(() => {
    if (!booted || resumeChecked.current) return;
    resumeChecked.current = true;
    void readKept(JOIN_ATTEMPT_KEY).then((saved) => {
      const next = resumeDecision(saved, Date.now());
      if (next.kind === "drop") void forget(JOIN_ATTEMPT_KEY).catch(() => {});
      if (next.kind === "resume" && where.current !== "/join" && where.current !== "/demo" && !useApp.getState().hostedDemo) router.push({ pathname: "/join", params: { resume: "1" } });
    }, () => {});
  }, [booted]);
  useEffect(() => {
    // A voice request targets its own computer. Never hold it under the cover
    // while a different computer's Home bot is still connecting.
    if (booted) return listenForShortcuts(true, coverGone);
  }, [booted, coverGone]);
  useEffect(() => {
    if (booted) void loadProfile(pairings.length);
  }, [booted, pairings.length]);
  // Read once, with the pairings known: a phone paired before guided setup never replays it.
  useEffect(() => {
    if (booted) void loadFirstRun(useApp.getState().pairings.length);
  }, [booted]);
  // Setup that was open when the app closed comes back over the plain start screens only.
  useEffect(() => {
    if (setupOpen && resumesOver(pathname)) router.replace("/first-run");
  }, [setupOpen, pathname]);
  useEffect(() => {
    const inSetupFlow = pathname === "/profile" || pathname.startsWith("/profile/") || pathname.startsWith("/pair") || pathname === "/join" || pathname === "/setup" || pathname === "/demo";
    if (!booted || !profileLoaded || !profilePrompt || inSetupFlow || demo || (!paired && !pendingProfile) || (paired && quietPrompts)) return;
    const timer = setTimeout(() => router.push({ pathname: "/profile", params: { prompt: profilePrompt } }), 0);
    return () => clearTimeout(timer);
  }, [booted, profileLoaded, profilePrompt, pathname, demo, paired, pendingProfile, quietPrompts]);

  const base = theme.dark ? DarkTheme : DefaultTheme;
  const screenBg = backdropBaseColor(backdrop, theme.dark, colors.canvas);
  const glassHeader = hasBackdrop && Platform.OS === "ios";
  // Every pushed page and sheet keeps out of the side rail (iPhone Duo puts the bars on one edge).
  // The tabs lay themselves out: their tab bar is that rail.
  const sides = { paddingLeft: shape.left, paddingRight: shape.right };
  // These screens position both panes in window coordinates, including their own Back controls.
  const destination = { headerShown: false, contentStyle: { backgroundColor: screenBg } };
  const browser = shape.duo ? destination : undefined;
  const navigation = { ...base, colors: { ...base.colors, background: screenBg, card: screenBg, text: colors.ink, border: colors.line, primary: colors.accent } };
  // A direct link can be the first screen. Keep the native Back item whenever there is history.
  const pageBase = {
    ...(shape.duo ? { orientation: "all" as const } : {}),
    headerShown: true,
    title: "",
    headerLeft: ({ canGoBack }: { canGoBack?: boolean }) => canGoBack ? null : (
      <IconButton icon={ChevronLeft} label="Back to start" size={44} onPress={() => router.replace("/")} />
    ),
    headerShadowVisible: false,
    headerBackButtonDisplayMode: "minimal",
    headerTintColor: colors.ink,
    headerTransparent: glassHeader,
    headerStyle: { backgroundColor: glassHeader ? "transparent" : screenBg },
    contentStyle: { backgroundColor: screenBg, ...sides, ...shape.margins },
    statusBarStyle: theme.dark ? "light" : "dark",
  } as const;
  const isIOS = Platform.OS === "ios";
  // A band flying into its chat, or back, is the whole change (src/features/face/FaceFlight.tsx).
  const flying = useFlying();
  const leadingRail = railEdges(shape, I18nManager.isRTL).leading;
  const page = ({ route }: { route: { name: string } }) => ({
    ...pageBase,
    ...screenSwipeOptions(route.name, { reduceMotion, isSheetOrModal: isSheet(route.name), isIOS, leadingRail }),
  });
  // A Duo sheet owns its safe page and leaves the rest of the window available for dismissal.
  const sheet = {
    presentation: shape.duo ? "transparentModal" : "formSheet",
    headerShown: false,
    gestureEnabled: true,
    fullScreenGestureEnabled: false,
    keyboardHandlingEnabled: true,
    ...(reduceMotion ? { animation: "fade" as const } : {}),
    sheetGrabberVisible: true,
    sheetCornerRadius: 28,
    contentStyle: shape.duo ? { backgroundColor: "transparent" } : { backgroundColor: screenBg, ...(shape.wide ? {} : sides), ...shape.margins },
  } as const;
  const tall = { ...sheet, sheetGrabberVisible: false, sheetAllowedDetents: [1] };
  const half = { ...sheet, sheetAllowedDetents: shape.duo ? [1] : [0.6, 1] };
  // Outside taps and swipes both go through navigation so unsaved changes keep their guards.
  const duoSheets = shape.duo;
  const screenLayout = (props: Parameters<typeof settingsLayout>[0] & { navigation: { isFocused: () => boolean; canGoBack: () => boolean; goBack: () => void } }) => {
    const screen = settingsLayout(props);
    if (!duoSheets || !isSheet(props.route.name)) return screen;
    const { navigation } = props;
    const close = () => {
      if (navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
    };
    return (
      <View accessibilityViewIsModal style={{ flex: 1, paddingTop: shape.top + 8, paddingLeft: shape.left,
        paddingRight: shape.right + (shape.margins.marginRight ?? 0), paddingBottom: shape.margins.marginBottom }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss sheet" onPress={close}
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
        <SwipeAway close={close} style={{ flex: 1, width: "100%", maxWidth: 640, alignSelf: "center",
          borderTopLeftRadius: 28, borderTopRightRadius: 28, overflow: "hidden", backgroundColor: screenBg }}>
          {screen}
        </SwipeAway>
      </View>
    );
  };

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: screenBg }} onTouchStart={demo ? noteDemoActivity : undefined}>
      {booted && <KeyboardProvider>
        {/* A measuring probe, in the bundle only when Metro was started with EXPO_PUBLIC_BOTKINS_PERF=1 (src/dev/PerfProbe.tsx). */}
        <PerfProbe where={pathname}>
        <TagFontReady.Provider value={tagFontReady}>
        <ThemeProvider value={navigation}>
          {demo && <DemoBanner />}
          <WindowRegion.Provider value={shape.region}>
          <DrawerMotion><EdgeSwipeHost>
          <DecisionBackdrop>
          <Stack screenOptions={page} screenLayout={screenLayout} UNSTABLE_router={screenNavigation}>
            {/* Each guard names where it leads. Without it, a phone with no computer was sent to the first open route by file name, which is the team join sheet. */}
            <Stack.Protected guard={!paired} redirectTo="/">
              <Stack.Screen name="welcome" options={{ headerShown: false, contentStyle: { backgroundColor: screenBg }, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "fade", statusBarStyle: "dark" }} />
              <Stack.Screen name="demo" options={half} />
            </Stack.Protected>
            <Stack.Protected guard={paired} redirectTo="/welcome">
              <Stack.Screen name="index" options={{ headerShown: false, animation: "none" }} />
              <Stack.Screen name="first-run" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "fade" }} />
              <Stack.Screen name="(tabs)" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, contentStyle: { backgroundColor: screenBg } }} />
              {/* An unpinned destination opened from the drawer (src/features/all/PlacePage.tsx). */}
              <Stack.Screen name="place/[id]" options={destination} />
              <Stack.Screen name="inbox-update" options={half} />
              {/* The row of bots draws its own top, under the clock, as it does in its tab. */}
              {/* Face Home, the roster of bots (src/features/face). A chat opens over it as /main. */}
              <Stack.Screen name="face" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "fade", contentStyle: { backgroundColor: screenBg } }} />
              {/* One bot's profile, over Face Home or its chat: ?bot=<id>&from=home|chat (src/features/face/FaceProfile.tsx). */}
              <Stack.Screen name="face-profile" options={half} />
              {/* The person's to-dos and alarms, from the primary bot's profile (src/features/face/FaceTodos.tsx). */}
              <Stack.Screen name="face-todos" options={destination} />
              <Stack.Screen name="main" options={{ headerShown: false, contentStyle: { backgroundColor: screenBg }, ...(flying ? { animation: "none" as const } : {}) }} />
              <Stack.Screen name="chat/[id]" dangerouslySingular={chatRouteId} options={({ route }) =>
                (route.params as { sheet?: string } | undefined)?.sheet === "1" ? {
                  presentation: "transparentModal", headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false,
                  animation: reduceMotion ? "fade" : "slide_from_bottom", contentStyle: { backgroundColor: "transparent" },
                } : { contentStyle: { backgroundColor: screenBg, ...sides } }} />
              {/* Links from widgets, Live Activities and notifications (src/features/open): each hands over to a real screen at once. */}
              <Stack.Screen name="open/bot/[id]" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Screen name="open/chat/[id]" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Screen name="open/answer" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Screen name="open/usage" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Screen name="open/mission" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Screen name="open/panel" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, animation: "none" }} />
              <Stack.Protected guard={!demo} redirectTo="/">
                <Stack.Screen name="open/share" options={tall} />
                <Stack.Screen name="tools/device" />
                <Stack.Screen name="settings/location" />
                <Stack.Screen name="settings/location-place" />
                <Stack.Screen name="settings/location-timezone" />
                <Stack.Screen name="settings/notifications" />
                <Stack.Screen name="settings/computers" />
                <Stack.Screen name="settings/host/[id]" />
              </Stack.Protected>
              <Stack.Screen name="chat/new" options={tall} />
              <Stack.Screen name="topic-channel" options={tall} />
              {/* A channel's guest links (src/features/face/guests). */}
              <Stack.Screen name="channel-guests" options={{ headerShown: false, contentStyle: { backgroundColor: screenBg } }} />
              {/* Search, and "@bot" to start a thread (src/features/home/Search.tsx). */}
              <Stack.Screen name="search" options={tall} />
              {/* The first tab's drawer: places, Needs you, threads, New, Search, Settings and the computer (src/features/home/Drawer.tsx). */}
              <Stack.Screen name="drawer" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, presentation: "transparentModal", animation: "none", contentStyle: { backgroundColor: "transparent" } }} />
              <Stack.Screen name="chat/section" options={tall} />
              <Stack.Screen name="chat/sections" options={half} />
              <Stack.Screen name="chat/model" options={tall} />
              <Stack.Screen name="node-approval" options={tall} />
              <Stack.Screen name="chat/activity" options={tall} />
              {/* A turn's route: every handoff between models. src/features/chat/TurnRoute.tsx. */}
              <Stack.Screen name="chat/route" options={tall} />
              <Stack.Screen name="chat/helper" options={tall} />
              {/* A subagent or teammate worker as a read-only thread ("child-work-v1"): src/features/chat/WorkerThread.tsx. */}
              <Stack.Screen name="chat/worker" />
              {/* A chat's files, read-only ("workspace-files-v1"): src/features/files/FilesScreen.tsx. */}
              <Stack.Screen name="chat/files" options={browser} />
              <Stack.Screen name="chat/command" options={tall} />
              <Stack.Screen name="chat/context" options={tall} />
              <Stack.Screen name="chat/request" options={tall} />
              <Stack.Screen name="chat/people" options={half} />
              <Stack.Screen name="chat/changes" options={tall} />
              <Stack.Screen name="chat/pane" options={tall} />
              <Stack.Screen name="frame" />
              <Stack.Screen name="chat/model-info" options={tall} />
              {/* A held message's drawer (src/features/chat/MessageSheet.tsx): reactions and the message's choices. */}
              <Stack.Screen name="chat/message" options={{ ...sheet, sheetAllowedDetents: [0.62, 1] }} />
              {/* A chat's todos (src/features/chat/TodoSheet.tsx): half height, drags up to see the whole list. */}
              <Stack.Screen name="chat/todos" options={half} />
              <Stack.Screen name="bot/new" options={tall} />
              <Stack.Screen name="bot/agents" options={tall} />
              <Stack.Screen name="bot/[id]/index" />
              <Stack.Screen name="bot/[id]/edit" options={tall} />
              <Stack.Screen name="bot/[id]/look" options={tall} />
              <Stack.Screen name="bot/[id]/bubble" options={tall} />
              <Stack.Screen name="bot/[id]/instructions" options={tall} />
              <Stack.Screen name="bot/[id]/memory" options={tall} />
              <Stack.Screen name="bot/[id]/profile" options={tall} />
              <Stack.Screen name="bot/[id]/credentials" />
              <Stack.Screen name="bot/[id]/voice" options={tall} />
              <Stack.Screen name="bot/[id]/capabilities" />
              <Stack.Screen name="bot/[id]/tools/index" />
              <Stack.Screen name="bot/[id]/tools/[family]" />
              <Stack.Screen name="bot/[id]/proactive" />
              <Stack.Screen name="bot/[id]/proactive-setup" options={tall} />
              <Stack.Screen name="bot/access" />
              <Stack.Screen name="today" />
              <Stack.Screen name="today/goal" />
              <Stack.Screen name="today/new" options={half} />
              <Stack.Screen name="today/routine" options={tall} />
              <Stack.Screen name="space/[id]" />
              <Stack.Screen name="space/panel" options={{ headerShown: false, contentStyle: { backgroundColor: screenBg } }} />
              <Stack.Screen name="space/share" options={tall} />
              <Stack.Screen name="space/new-panel" options={tall} />
              <Stack.Screen name="space/ask" options={half} />
              <Stack.Screen name="space/notes" options={half} />
              <Stack.Screen name="space/versions" options={half} />
              {/* Flows (Face): each page draws its own frame. */}
              <Stack.Screen name="routine/[id]" options={destination} />
              <Stack.Screen name="routine/edit" options={destination} />
              <Stack.Screen name="routine/run" options={destination} />
              {/* A full page, not a sheet: the canvas fills a tablet or a phone on its side. */}
              <Stack.Screen name="workflow/edit" options={destination} />
              <Stack.Screen name="workflow/[id]" options={destination} />
              <Stack.Screen name="task/[id]" options={tall} />
              <Stack.Screen name="tools/index" />
              <Stack.Screen name="tools/[id]" options={tall} />
              <Stack.Screen name="skills/index" />
              <Stack.Screen name="skills/[name]" options={tall} />
              <Stack.Screen name="hooks/index" />
              <Stack.Screen name="hooks/[id]" />
              <Stack.Screen name="models/index" />
              <Stack.Screen name="models/defaults" />
              <Stack.Screen name="models/decision" />
              <Stack.Screen name="models/router" />
              <Stack.Screen name="models/router-pool" />
              <Stack.Screen name="models/holds" />
              <Stack.Screen name="models/orchestration" />
              <Stack.Screen name="models/orchestration-rule" />
              <Stack.Screen name="models/[id]" />
              <Stack.Screen name="models/signin" options={{ ...sheet, sheetAllowedDetents: [0.75, 1] }} />
              <Stack.Screen name="projects/index" options={destination} />
              <Stack.Screen name="work/activity" options={destination} />
              <Stack.Screen name="work/tasks" options={destination} />
              <Stack.Screen name="work/routines" options={destination} />
              <Stack.Screen name="projects/[id]/index" options={destination} />
              <Stack.Screen name="projects/[id]/chats" options={destination} />
              <Stack.Screen name="projects/[id]/todos" options={destination} />
              <Stack.Screen name="projects/[id]/jobs" options={destination} />
              <Stack.Screen name="projects/[id]/coordinator" options={destination} />
              <Stack.Screen name="projects/[id]/brief" options={destination} />
              <Stack.Screen name="projects/[id]/artifacts" options={destination} />
              <Stack.Screen name="projects/[id]/spaces" options={destination} />
              <Stack.Screen name="projects/[id]/access" options={destination} />
              <Stack.Screen name="projects/[id]/folders" options={destination} />
              <Stack.Screen name="projects/add-chats" options={tall} />
              <Stack.Screen name="projects/attach" options={tall} />
              <Stack.Screen name="projects/job" options={tall} />
              <Stack.Screen name="projects/where" options={half} />
              <Stack.Screen name="market/app/[slug]" options={half} />
              <Stack.Screen name="market/category/[id]" />
              <Stack.Screen name="market/plugin" />
              <Stack.Screen name="market/recipe-review" />
              <Stack.Screen name="market/agent" />
              <Stack.Screen name="market/plugin-install" options={tall} />
              <Stack.Screen name="market/plugin-update" options={tall} />
              <Stack.Screen name="market/add-marketplace" options={half} />
              <Stack.Screen name="market/apps" />
              <Stack.Screen name="market/skills" />
              <Stack.Screen name="market/agents" />
              <Stack.Screen name="market/plugins" />
              <Stack.Screen name="market/pi" />
              <Stack.Screen name="market/composio" />
              <Stack.Screen name="market/tool" options={tall} />
              <Stack.Screen name="market/hooks" />
              <Stack.Screen name="market/hook" options={tall} />
              <Stack.Screen name="settings/index" />
              <Stack.Screen name="settings/connections" />
              <Stack.Screen name="settings/people" />
              <Stack.Screen name="settings/personalities" />
              <Stack.Screen name="market/personalities" />
              <Stack.Screen name="settings/devices" />
              <Stack.Screen name="settings/safety" />
              <Stack.Screen name="settings/runtime" />
              <Stack.Screen name="settings/quiet-hours" />
              <Stack.Screen name="settings/thinking-style" />
              <Stack.Screen name="settings/history" />
              <Stack.Screen name="settings/defaults" />
              <Stack.Screen name="settings/desktop" />
              <Stack.Screen name="settings/gadget/[id]" />
              <Stack.Screen name="settings/tabs" />
              <Stack.Screen name="settings/destinations" options={destination} />
              <Stack.Screen name="settings/appearance" />
              <Stack.Screen name="settings/approvals" />
              <Stack.Screen name="settings/harness" />
              <Stack.Screen name="settings/advanced" />
              <Stack.Screen name="settings/general" />
              <Stack.Screen name="settings/storage" />
              <Stack.Screen name="settings/channels" />
              <Stack.Screen name="settings/channels/[id]" />
              <Stack.Screen name="settings/channels/add" options={tall} />
              <Stack.Screen name="settings/channels/who" />
              <Stack.Screen name="settings/channels/activity" />
              <Stack.Screen name="settings/github" />
              <Stack.Screen name="settings/teamwork" />
              <Stack.Screen name="settings/usage" options={destination} />
              <Stack.Screen name="settings/usage-report" />
              <Stack.Screen name="settings/limits" />
              <Stack.Screen name="settings/usage-export" options={tall} />
              <Stack.Screen name="settings/usage-range" options={tall} />
              <Stack.Screen name="settings/usage-prices" />
              <Stack.Screen name="settings/about" />
              <Stack.Screen name="settings/diagnostics" />
              <Stack.Screen name="settings/energy" />
              <Stack.Screen name="settings/feedback" />
              <Stack.Screen name="settings/chat" />
              <Stack.Screen name="settings/experimental" />
              <Stack.Screen name="settings/voice" />
              <Stack.Screen name="settings/voice/dictation" />
              <Stack.Screen name="settings/voice/reading" />
              <Stack.Screen name="settings/voice/live" />
              <Stack.Screen name="settings/voice/keys" />
              <Stack.Screen name="settings/voice/models/index" />
              <Stack.Screen name="settings/voice/models/[id]" />
              <Stack.Screen name="settings/access" />
              <Stack.Screen name="settings/permissions/[section]" />
              <Stack.Screen name="settings/permissions/scope" />
              <Stack.Screen name="settings/window" />
              <Stack.Screen name="settings/bubble" options={half} />
              <Stack.Screen name="settings/team/index" />
              <Stack.Screen name="settings/team/role" options={tall} />
              <Stack.Screen name="settings/team/external" />
              <Stack.Screen name="settings/team/external-connect" />
              <Stack.Screen name="settings/team/external-agent" />
              <Stack.Screen name="settings/team/external-bot" />
              <Stack.Screen name="settings/team/external-role" />
              <Stack.Screen name="tools/import" options={tall} />
              <Stack.Screen name="folders" options={tall} />
              <Stack.Screen name="credentials/index" />
              <Stack.Screen name="credentials/[id]" options={tall} />
              <Stack.Screen name="credentials/manager/[id]" />
              <Stack.Screen name="remote" options={{ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, presentation: "fullScreenModal", animation: "fade", contentStyle: { backgroundColor: screenBg } }} />
              <Stack.Screen name="wiki/index" options={destination} />
              <Stack.Screen name="wiki/page" />
              <Stack.Screen name="wiki/edit" options={tall} />
              <Stack.Screen name="wiki/export" options={tall} />
              <Stack.Screen name="people/index" />
              <Stack.Screen name="people/[slug]" />
              <Stack.Screen name="artifacts/index" options={destination} />
              <Stack.Screen name="artifacts/view" />
              <Stack.Screen
                name="artifacts/gallery"
                options={{ presentation: "fullScreenModal", headerShown: false, gestureEnabled: true, fullScreenGestureEnabled: false, animation: "fade", contentStyle: { backgroundColor: "#000" }, statusBarStyle: "light" }}
              />
            </Stack.Protected>
            <Stack.Protected guard={!demo} redirectTo="/">
              <Stack.Screen name="profile/index" />
              <Stack.Screen name="profile/computers" />
              <Stack.Screen name="profile/devices" />
              <Stack.Screen name="pair/index" options={{ ...sheet, sheetGrabberVisible: false, sheetAllowedDetents: shape.duo ? [1] : [0.5] }} />
              <Stack.Screen name="pair/scan" options={{ presentation: "fullScreenModal", contentStyle: { backgroundColor: "#000" }, headerShown: false, gestureEnabled: true, fullScreenGestureEnabled: false, animation: reduceMotion ? "fade" : "slide_from_bottom" }} />
              <Stack.Screen name="pair/manual" options={{ ...sheet, sheetAllowedDetents: shape.duo ? [1] : [0.62, 1] }} />
              <Stack.Screen name="pair/name" options={{ ...sheet, sheetAllowedDetents: shape.duo ? [1] : [0.5, 1] }} />
              <Stack.Screen name="join" options={{ ...sheet, sheetAllowedDetents: shape.duo ? [1] : [0.72, 1] }} />
              <Stack.Screen name="setup" options={tall} />
            </Stack.Protected>
          </Stack>
          </DecisionBackdrop>
          </EdgeSwipeHost></DrawerMotion>
          {cover === "off" && (pathname === "/brief" || pathname === "/conversation" || pathname === "/face") && paired && !demo && profileLoaded && !profilePrompt && !pendingProfile && !quietPrompts && <StartPrompt />}
          <FaceFlightLayer top={shape.viewport.insets.top} />
          <ScreenShareBar />
          <ToastHost />
          </WindowRegion.Provider>
        </ThemeProvider>
        </TagFontReady.Provider>
        </PerfProbe>
      </KeyboardProvider>}
      {cover !== "off" && <LaunchCover holding={cover === "unknown" || holding} status={launchStatus({ elapsedMs, unified, name })} onLayout={coverShown} onGone={coverGone} />}
    </GestureHandlerRootView>
  );
}
