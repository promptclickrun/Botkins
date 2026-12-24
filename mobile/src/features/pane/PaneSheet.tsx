// The side pane a bot opened beside a chat, as a sheet over the chat: one tab for each panel. A
// panel is a custom view, a table, a website or the computer's screen ("side-pane-v1"; the
// contract is the desktop app's docs/SIDE_PANE.md).
import { pullRequestUrl } from "../../../link-host/pr-url.mjs";
import { ChatPullRequestsSheet } from "../chat/PullRequestCard";
import { PullRequestSheet } from "./PullRequestSheet";
import { MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Ellipsis, Globe, RefreshCw, TriangleAlert } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, I18nManager, ScrollView, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { PanePanel } from "@/link/types";
import { useBots, usePart, useWatchedChat } from "@/state/hooks";
import { api, attempt, freshSync } from "@/state/link";
import {
  Blocks,
  Button,
  Chip,
  Dot,
  EDGE_SWIPE,
  edgeStripHitSlop,
  EmptyState,
  HtmlFrame,
  LoadingGrid,
  Sheet,
  shouldCommitEdgeSwipe,
  space,
  T,
  Tap,
  trailingDirection,
  useBackLayer,
  useShape,
  useTheme,
} from "@/ui";
import { handToChat } from "./inbox";
import { askForPage, paneBody, paneFront, paneUrl } from "./pane";
import { PaneDevice } from "./PaneDevice";
import { PaneScreen } from "./PaneScreen";
import { paneClosed, paneOpened } from "./usePane";

/**
 * A view whose page the computer hasn't named yet (its panel came before its page, or the page was
 * replaced): a loading grid while it may still come, then a clear error with a retry. Never blank.
 */
function PageComing() {
  const { colors } = useTheme();
  // Each try asks the computer for the chat again (a fresh sync), then waits for the page.
  const [tries, setTries] = useState(0);
  const [ended, setEnded] = useState<"synced" | "offline" | null>(null);
  useEffect(() => {
    let live = true;
    setEnded(null);
    void askForPage(freshSync, (ms) => new Promise((done) => setTimeout(done, ms))).then((how) => live && setEnded(how));
    return () => {
      live = false;
    };
  }, [tries]);
  if (!ended)
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <LoadingGrid label="Loading this view" />
      </View>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, margin: space.xl, padding: space.md, borderRadius: 12, backgroundColor: colors.sunken }} accessibilityRole="alert">
      <TriangleAlert size={18} color={colors.muted} strokeWidth={2} />
      <T variant="footnote" color="muted" style={{ flex: 1 }}>
        {ended === "offline" ? "This view didn't load: the computer didn't answer." : "This view didn't load: the computer hasn't sent its page."}
      </T>
      <Tap onPress={() => setTries((n) => n + 1)} accessibilityLabel="Try again" style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30 }}>
        <RefreshCw size={14} color={colors.ink} strokeWidth={2.2} />
        <T variant="footnote" weight="600">
          Try again
        </T>
      </Tap>
    </View>
  );
}

function Body({ panel, chatId, close }: { panel: PanePanel; chatId: string; close: () => void }) {
  const { colors } = useTheme();
  const body = paneBody(panel);
  if (body === "page-coming") return <PageComing />;
  if (body === "page" && panel.frame)
    return (
      <HtmlFrame
        frame={panel.frame}
        height={480}
        title={panel.title}
        fill
        // The text goes to this chat's message box, for the person to read and send.
        onAnswer={(text) => {
          handToChat(chatId, text);
          close();
        }}
      />
    );
  if (body === "table" && panel.columns?.length)
    return (
      <ScrollView contentContainerStyle={{ padding: space.lg }}>
        <Blocks blocks={[{ type: "table", columns: panel.columns, rows: panel.rows ?? [] }]} />
      </ScrollView>
    );
  if (panel.kind === "web") {
    const url = paneUrl(panel.url);
    if (!url) return <EmptyState icon={Globe} title="This address can't be opened" />;
    let host = url;
    try {
      host = new URL(url).host;
    } catch {
      // Shown as it came.
    }
    return (
      <View style={{ padding: space.xl, gap: space.lg, alignItems: "center" }}>
        <Globe size={28} color={colors.muted} strokeWidth={2} />
        <T variant="callout" center selectable numberOfLines={3}>
          {host}
        </T>
        <Button title="Open" onPress={() => void WebBrowser.openBrowserAsync(url).catch(() => {})} />
      </View>
    );
  }
  if (panel.kind === "screen") return <PaneScreen chatId={chatId} />;
  if (panel.kind === "device") return <PaneDevice panel={panel} chatId={chatId} />;
  return <EmptyState title="Nothing to show" />;
}

export default function PaneSheet() {
  const { pull, pulls, chatId } = useLocalSearchParams<{ pull?: string; pulls?: string; chatId?: string }>();
  const meta = usePart("meta");
  const { width } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  const { duo } = useShape();
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
  }, []);

  useBackLayer("pane", close, true);

  // Leading-edge swipe toward the trailing edge dismisses the pane while leaving interior
  // horizontal content (tab chips, wide tables, HtmlFrame, PR diffs, PaneDevice) completely free.
  const closeDir: 1 | -1 = trailingDirection(rtl) > 0 ? -1 : 1;
  const dragX = useSharedValue(0);
  const dismissPan = usePanGesture({
    // iPhone Duo's full-screen sheets get this swipe from the root (SwipeAway in src/app/_layout.tsx).
    enabled: !duo,
    hitSlop: edgeStripHitSlop("leading", rtl),
    activeOffsetX: closeDir > 0 ? EDGE_SWIPE.ACTIVATE_X : -EDGE_SWIPE.ACTIVATE_X,
    failOffsetX: closeDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      dragX.value = Math.max(0, event.translationX * closeDir);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, closeDir, width)) {
        scheduleOnRN(close);
      } else {
        dragX.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled) dragX.value = withTiming(0, { duration: 120 });
    },
  });

  const dragStyle = useAnimatedStyle(() => {
    if (reduceMotion) {
      const fraction = width > 0 ? Math.max(0.25, 1 - dragX.value / width) : 1;
      return { opacity: fraction, transform: [{ translateX: 0 }] };
    }
    return { opacity: 1, transform: [{ translateX: dragX.value * closeDir }] };
  }, [closeDir, reduceMotion, width]);

  const target = pullRequestUrl(pull);
  const canShowPulls = !!meta?.capabilities.includes("pr-panel-v1") && meta.you?.kind !== "member";
  const content =
    target && canShowPulls ? (
      <PullRequestSheet key={target.url} url={target.url} />
    ) : pulls && chatId && canShowPulls ? (
      <ChatPullRequestsSheet chatId={chatId} />
    ) : (
      <BotPaneSheet />
    );

  return (
    <GestureDetector gesture={dismissPan}>
      <Animated.View style={[{ flex: 1 }, dragStyle]}>{content}</Animated.View>
    </GestureDetector>
  );
}

function BotPaneSheet() {
  const { chatId, panel: wanted } = useLocalSearchParams<{ chatId: string; panel?: string }>();
  return <ChatPaneContent chatId={chatId} wanted={wanted} select={panel => router.setParams({ panel })} close={() => router.back()} />;
}

export function ChatPaneContent({ chatId, wanted, select, close, embedded }: {
  chatId: string; wanted?: string; select: (id: string) => void; close: () => void; embedded?: boolean;
}) {
  const { colors } = useTheme();
  const pane = useWatchedChat(chatId)?.pane;
  const bots = useBots();
  const panels = pane?.panels ?? [];
  const panel = panels.find((item) => item.id === wanted) ?? paneFront(pane);

  useEffect(() => {
    if (embedded) return;
    paneOpened(chatId);
    // Closed by the person: for the rest of the running turn no bot opens it again. (Closed
    // because a bot asked: nothing to tell.)
    return () => {
      if (!paneClosed()) void api.sidePane(chatId, "closed").catch(() => {});
    };
  }, [chatId, embedded]);

  // The tab on screen is the one in front, for every screen that shows this chat.
  const id = panel?.id;
  const front = pane?.active;
  useEffect(() => {
    if (id && id !== front) void api.sidePane(chatId, "select", id).catch(() => {});
  }, [chatId, id, front]);

  if (!panel)
    return (
      <Sheet title="Side pane">
        <EmptyState title="Nothing here now" />
      </Sheet>
    );
  const bot = bots.find((item) => item.id === panel.botId);
  const from = bot && panel.kind !== "device" ? "From " + bot.name : "";
  return (
    <Sheet title={panel.title || "Side pane"} scroll={false} contentStyle={{ paddingHorizontal: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.sm }}>
        {/* One view needs no tabs: the title above names it. */}
        {panels.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={{ gap: space.sm, alignItems: "center" }}>
            {panels.map((item) => (
              <Chip key={item.id} label={item.title || "Untitled"} selected={item.id === panel.id} leading={item.unseen && item.id !== panel.id ? <Dot /> : undefined} onPress={() => select(item.id)} />
            ))}
          </ScrollView>
        ) : <T variant="footnote" color="muted" style={{ flex: 1 }}>{from}</T>}
        <MenuView
          actions={[
            { id: panel.pinned ? "unpin" : "pin", title: panel.pinned ? "Stop keeping in front" : "Keep in front", image: panel.pinned ? "pin.slash" : "pin" },
            { id: "remove", title: "Remove from this chat…", image: "trash", attributes: { destructive: true } },
          ]}
          onPressAction={({ nativeEvent }) => {
            const action = nativeEvent.event as "pin" | "unpin" | "remove";
            if (action !== "remove") return void attempt(api.sidePane(chatId, action, panel.id));
            Alert.alert("Remove “" + (panel.title || "Untitled") + "”?", "This removes it from this chat on all your devices.", [
              { text: "Cancel", style: "cancel" },
              { text: "Remove", style: "destructive", onPress: () => {
                void attempt(api.sidePane(chatId, "remove", panel.id));
                if (panels.length === 1) close();
              } },
            ]);
          }}
        >
          <View accessible accessibilityRole="button" accessibilityLabel={"More for " + (panel.title || "this panel")} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Ellipsis size={20} color={colors.ink2} strokeWidth={2.2} />
          </View>
        </MenuView>
      </View>
      {!!from && panels.length > 1 && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          {from}
        </T>
      )}
      <View style={{ flex: 1 }}>
        <Body key={panel.kind === "screen" || panel.kind === "device" ? panel.id : panel.kind === "rich_ui" ? panel.id + ":" + (panel.frame ?? panel.updatedAt) : panel.id + ":" + panel.updatedAt} panel={panel} chatId={chatId} close={close} />
      </View>
    </Sheet>
  );
}
