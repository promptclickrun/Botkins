// The view of an MCP App in a chat, with the desktop's words: a tool of an MCP server declared an
// interactive view, and the computer kept the view's page, the tool's input and its result
// ("mcp-apps-v1", the computer's desktop/mcp-apps.mjs). The page is drawn in a web view from a string
// (mcpApp.ts builds it, with the policy its server declared); every navigation is refused. Its calls go
// to the computer, which sends them only to the card's own server and checks the chat's access each
// time. A tool that may change something, and a link, ask the person first. Showing the card again
// never runs the tool again. Without the capability, with rich cards off, or when the view can't be
// shown, show only the app's identity and status. Old summaries can contain model instructions.
//
// In the chat the page has a frame of bounded height that never scrolls by itself. More than fits is
// faded out, one tap from full screen. A page with less than half of itself in view, whose result is a
// list of links, is drawn as that list instead. Full screen moves the same native view over the chat
// (McpAppStage.tsx). A card the computer marked quiet (a lookup the bot made for itself) is one line.
import { A2uiSurface } from "./A2uiSurface";
import { appSurface, repeatsName } from "../../../../desktop/src/shared/statusSurface";
import { LinearGradient } from "expo-linear-gradient";
import { AppWindow, Maximize2, X } from "lucide-react-native";
import { createContext, type ReactNode, type RefObject, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Keyboard, Linking, Platform, StyleSheet, View, type ViewInstance } from "react-native";
import { Portal } from "react-native-teleport";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { McpAppCard as Card, McpAppView, McpToolResult } from "@/link/types";
import { useHostCapability } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast } from "@/state/store";
import { FaceCover, useSeen } from "@/ui/faceMotion";
import { allowsLoad, NESTED_FRAME_GUARD } from "@/ui/frame";
import { openLink as openWebLink } from "@/ui/LinkHold";
import { LoadingGrid, radius, space, T, Tap, useTheme } from "@/ui";
import { MediaInView } from "./GifMedia";
import { createMcpHost, deliver, inlineFit, MCP_APP_SCRIPTS, mcpAppPage, mcpAppUrl, type ResultLink, resultLinks, unusable, VIEW_MIN } from "./mcpApp";
import { leaveFull, showFull, useMcpStage } from "./mcpStage";

/** How long a view may take to say it is ready. */
const PATIENCE = 20_000;
/** A page that may be drawn as a list is shown once it is measured, or after this long. */
const MEASURE_PATIENCE = 1500;
/** The tallest a page's frame is in the chat. */
const INLINE_MAX = 400;
const LINKS_SHOWN = 5;
const BLUR = "document.activeElement&&document.activeElement.blur&&document.activeElement.blur();true;";
const refused = (text: string): McpToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Asks the person; one question at a time. */
let asking = false;
function ask(title: string, message: string, yes: string): Promise<boolean> {
  if (asking) return Promise.resolve(false);
  asking = true;
  return new Promise((resolve) => {
    const done = (answer: boolean) => {
      asking = false;
      resolve(answer);
    };
    Alert.alert(title, message, [
      { text: "Don't allow", style: "cancel", onPress: () => done(false) },
      { text: yes, onPress: () => done(true) },
    ]);
  });
}

/** How each card last looked (the newest 200), so a card mounted again starts there and the rows under it don't jump. */
const remembered = new Map<string, { height?: number; listed?: boolean }>();
function remember(id: string, look: { height?: number; listed?: boolean }) {
  const next = { ...remembered.get(id), ...look };
  remembered.delete(id);
  remembered.set(id, next);
  if (remembered.size > 200) remembered.delete(remembered.keys().next().value!);
}

type Props = { chatId: string; card: Card; rich: boolean };

type Viewport = { available: number; visible: boolean; online: boolean; serverId?: string; stage: string };
const AppRoom = createContext<Viewport | null>(null);

// ChatScreen accounts for the keyboard, composer and folded Duo. Keep typing and unrelated
// stream updates from invalidating every saved card or subscribing each one to the host.
export function McpAppViewport({ available, visible, online, serverId, stage, children }: Viewport & { children: ReactNode }) {
  const supported = useHostCapability("mcp-apps-v1", serverId);
  const value = useMemo(() => supported && online && serverId ? { available, visible, online, serverId, stage } : null,
    [available, visible, online, serverId, stage, supported]);
  return <AppRoom.Provider value={value}>{children}</AppRoom.Provider>;
}

export function McpAppCard({ chatId, card, rich }: Props) {
  const viewport = useContext(AppRoom);
  const inView = useContext(MediaInView);
  if (!rich || !viewport) return card.quiet ? <QuietLine card={card} /> : <A2uiSurface rich chatId={chatId} surface={appSurface(card, true)} />;
  // A recycled row must never bind the previous page to another chat's calls.
  return <AppView key={`${viewport.serverId}:${chatId}:${card.id}`} chatId={chatId} card={card}
    visible={inView && viewport.visible} available={viewport.available} stage={viewport.stage} />;
}

/** A lookup the bot made for itself: one line, which opens its app when the computer can be reached. */
function QuietLine({ card, open }: { card: Card; open?: () => void }) {
  const { colors } = useTheme();
  const name = card.title || card.tool;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: open ? 44 : undefined }}>
      <AppWindow size={15} color={colors.muted} />
      <T variant="footnote" color="muted" numberOfLines={1} style={{ flex: 1 }}>{name}</T>
      {open && <OpenButton name={name} onPress={open} />}
    </View>
  );
}

function OpenButton({ name, onPress, disabled }: { name: string; onPress: () => void; disabled?: boolean }) {
  const { colors } = useTheme();
  return (
    <Tap disabled={disabled} accessibilityRole="button" accessibilityLabel={`Open ${name}`} onPress={onPress}
      style={{ minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs }}>
      <Maximize2 size={14} color={colors.accentText} />
      <T variant="footnote" weight="600" color="accentText">Open app</T>
    </Tap>
  );
}

/** A result's links as the phone's own rows: the title, the site and a line of text. */
function Links({ links }: { links: ResultLink[] }) {
  const { colors } = useTheme();
  const [all, setAll] = useState(false);
  return (
    <View>
      {(all ? links : links.slice(0, LINKS_SHOWN)).map((link) => (
        <Tap key={link.url} accessibilityRole="link" accessibilityLabel={`${link.title}, ${link.site}`} onPress={() => openWebLink(link.url)}
          style={{ minHeight: 44, gap: 2, paddingVertical: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
          <T variant="subhead" weight="600" numberOfLines={2}>{link.title}</T>
          <T variant="caption" color="muted" numberOfLines={1}>{link.site}</T>
          {!!link.line && <T variant="footnote" numberOfLines={2}>{link.line}</T>}
        </Tap>
      ))}
      {!all && links.length > LINKS_SHOWN && (
        <Tap accessibilityRole="button" onPress={() => setAll(true)} style={{ minHeight: 44, justifyContent: "center" }}>
          <T variant="footnote" weight="600" color="accentText">Show all {links.length}</T>
        </Tap>
      )}
    </View>
  );
}

/**
 * Tells the page whether anyone can see it, so it rests when covered, scrolled away or in the back. It
 * sits inside the page's cover: full screen it is seen, while the chat under it rests.
 */
function PageRest({ web, box, ready, unseen }: { web: RefObject<WebView<object> | null>; box: RefObject<ViewInstance | null>; ready: boolean; unseen: boolean }) {
  const seen = useSeen(box, ready) && !unseen;
  useEffect(() => {
    if (ready) web.current?.injectJavaScript(`window.__botkinsShown&&window.__botkinsShown(${seen});true;`);
  }, [web, seen, ready]);
  return null;
}

function AppView({ chatId, card, visible, available, stage }: Omit<Props, "rich"> & { visible: boolean; available: number; stage: string }) {
  const { colors, dark } = useTheme();
  const web = useRef<WebView<object>>(null);
  const page = useRef<ViewInstance>(null);
  const [view, setView] = useState<McpAppView | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const full = useMcpStage((state) => state.open[stage] === card.id);
  const room = useMcpStage((state) => (state.open[stage] === card.id ? state.room[stage] : undefined));
  const quiet = !!card.quiet;
  // A quiet card loads nothing until it is opened; after that its page is kept.
  const [opened, setOpened] = useState(false);
  const live = full || (visible && !quiet);
  const active = useRef(false);
  const isFull = useRef(full);
  // Where a finger went down on the page, and whether it ever tapped it: a page may not open itself.
  const finger = useRef<{ x: number; y: number } | null>(null);
  const touched = useRef(false);
  useLayoutEffect(() => {
    isFull.current = full;
    active.current = live && phase !== "failed";
    return () => { active.current = false; };
  }, [full, live, phase]);
  // The page's own numbers, as it sits in the chat: full screen ones say nothing about that.
  const [reported, setReported] = useState(() => remembered.get(card.id)?.height);
  const [measured, setMeasured] = useState<{ height: number; hidden: number }>();
  const [listed, setListed] = useState(() => !!remembered.get(card.id)?.listed);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [waited, setWaited] = useState(false);
  const theme = dark ? "dark" : "light";

  useEffect(() => {
    if (!live || view || phase !== "loading") return;
    let current = true;
    api["mcpApps.view"](chatId, card.id, { html: true }).then(
      (found) => current && (found?.id === card.id && found.html?.trim() ? setView(found) : setPhase("failed")),
      () => current && setPhase("failed"),
    );
    return () => {
      current = false;
    };
  }, [chatId, card.id, live, view, phase]);

  useEffect(() => {
    if (!live || phase !== "loading") return;
    const timer = setTimeout(() => setPhase((now) => (now === "loading" ? "failed" : now)), PATIENCE);
    return () => clearTimeout(timer);
  }, [live, phase]);

  const open = () => {
    // Nothing may hold the keyboard or focus while the native view moves.
    Keyboard.dismiss();
    web.current?.injectJavaScript(BLUR);
    setOpened(true);
    showFull(stage, card.id);
  };
  const close = () => {
    Keyboard.dismiss();
    web.current?.injectJavaScript(BLUR);
    leaveFull(stage, card.id);
  };
  const doors = useRef({ open, close });
  useLayoutEffect(() => { doors.current = { open, close }; });
  useEffect(() => () => leaveFull(stage, card.id), [stage, card.id]);
  useEffect(() => { if (phase === "failed") leaveFull(stage, card.id); }, [phase, stage, card.id]);

  // The host's side of the view, made once for the view it shows.
  const host = useMemo(() => {
    if (!view) return null;
    // A native alert can take focus. Only the same mounted page may use its answer.
    const confirm = async (title: string, detail: string, yes: string) => {
      const page = web.current;
      return active.current && !!page && (await ask(title, detail, yes)) && web.current === page;
    };
    return createMcpHost(
      view,
      // The theme and room are set just below, before the view starts, and told to it as they change.
      { theme: "light", platform: "mobile", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"],
        deviceCapabilities: { touch: true, hover: false }, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
      {
        callTool: async (name, args) => {
          const first = await api["mcpApps.callTool"](chatId, card.id, name, args);
          if ("result" in first) return first.result;
          const { title, server, recipients, account, approvalId } = first.needsApproval;
          const isEmailSend = Array.isArray(recipients) && recipients.length > 0;
          const recipientSummary = isEmailSend ? recipients.join(", ") : "";
          const detail = isEmailSend
            ? `Send email to ${recipientSummary}${account ? ` via ${account}` : ""} using “${title}” from this view.`
            : "Run “" + title + "” from this view.";
          if (!(await confirm("Allow " + server + "?", detail, "Allow"))) return refused("The person didn't allow this.");
          const again = await api["mcpApps.callTool"](chatId, card.id, name, args, {
            approved: true,
            ...(approvalId ? { approvalId } : {}),
          });
          return "result" in again ? again.result : refused("The person didn't allow this.");
        },
        readResource: (uri) => api["mcpApps.readResource"](chatId, card.id, uri),
        openLink: async (url) => {
          let host = "";
          try {
            const parsed = new URL(url);
            if (parsed.protocol === "https:" || parsed.protocol === "http:") host = parsed.host;
          } catch {
            // Not an address: refused below.
          }
          if (!host || !(await confirm("Open " + host + "?", url.length > 200 ? url.slice(0, 200) + "…" : url, "Open"))) return false;
          await Linking.openURL(url).catch(() => showToast("Couldn't open that page.", "error"));
          return true;
        },
        size: (height) => {
          if (isFull.current) return;
          remember(card.id, { height });
          setReported(height);
        },
        measured: (height, hidden) => { if (!isFull.current) setMeasured({ height, hidden }); },
        displayMode: (mode) => {
          if (mode === "inline") {
            doors.current.close();
            return "inline";
          }
          if (isFull.current) return "fullscreen";
          if (!active.current || !touched.current) return "inline";
          doors.current.open();
          return "fullscreen";
        },
        ready: () => setPhase(now => now === "loading" ? "ready" : now),
      },
      (message) => web.current?.injectJavaScript(deliver(message)),
    );
  }, [view, chatId, card.id]);
  useEffect(() => () => host?.teardown(), [host]);

  const cap = Math.max(VIEW_MIN, Math.min(INLINE_MAX, Math.floor(available * 0.56)));
  const fit = inlineFit(reported, measured, cap);
  // Told on every change: theme, fold, turn, text size (the chat's room), and full screen.
  useEffect(() => {
    if (!host || !size.width) return;
    host.context({
      theme,
      displayMode: full && host.supports("fullscreen") ? "fullscreen" : "inline",
      containerDimensions: full ? { width: size.width, height: size.height } : { width: size.width, maxHeight: cap },
    });
  }, [host, theme, full, size.width, size.height, cap]);
  // Lists inside the page are held still in the chat and given back full screen.
  const wasFull = useRef(false);
  useEffect(() => {
    if (wasFull.current === full) return;
    wasFull.current = full;
    web.current?.injectJavaScript(`window.__botkinsInline&&window.__botkinsInline(${!full});true;`);
  }, [full]);

  const links = useMemo(() => (view ? resultLinks(view.result) : []), [view]);
  const ready = phase === "ready";
  const waiting = links.length > 0 && !measured && !waited;
  useEffect(() => {
    if (!ready || !waiting || !live) return;
    const timer = setTimeout(() => setWaited(true), MEASURE_PATIENCE);
    return () => clearTimeout(timer);
  }, [ready, waiting, live]);
  const tooMuch = !full && ready && !!measured && links.length > 0 && unusable(fit.content, fit.frame);
  useEffect(() => {
    if (!tooMuch || listed) return;
    remember(card.id, { listed: true });
    setListed(true);
  }, [tooMuch, listed, card.id]);

  // The page is built once for a view: a change of theme is told to it, and it stays as it is.
  const home = mcpAppUrl(card.id);
  // Android injects a script from `onPageStarted`, which can come after the page's own has run: the page
  // then posts to itself and never gets ready (#1427). There the scripts are in the page's head.
  const inHead = Platform.OS === "android";
  const source = useMemo(() => view ? { html: mcpAppPage(view, NESTED_FRAME_GUARD, inHead ? MCP_APP_SCRIPTS : ""), baseUrl: home } : null, [view, home, inHead]);
  useEffect(() => { touched.current = false; }, [source]);

  const name = card.title || card.tool;
  const border = view?.prefersBorder !== false;
  const surface = border ? colors.surface : colors.canvas;
  const failed = phase === "failed";
  if (failed && !links.length) return quiet ? <QuietLine card={card} /> : <A2uiSurface rich chatId={chatId} surface={appSurface(card, true)} />;
  const shown = ready && !waiting;
  // The list stands in the page's place. The page stays mounted, unseen, for full screen.
  const listing = !quiet && (failed || listed);
  const unseen = !full && (quiet || listing);
  return (
    <View style={quiet ? undefined : { backgroundColor: border ? colors.surface : "transparent", borderRadius: radius.lg,
      borderWidth: border ? StyleSheet.hairlineWidth : 0, borderColor: colors.line, paddingHorizontal: border ? space.md : 0,
      paddingBottom: border ? space.md : 0, gap: space.xs }}>
      {quiet ? <QuietLine card={card} open={open} /> : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <T variant="footnote" weight="600" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            {name}{repeatsName(card.server, name) ? null : <T variant="footnote" color="muted">{"  " + card.server}</T>}
          </T>
          {!failed && <OpenButton name={name} disabled={!ready} onPress={open} />}
        </View>
      )}
      {listing && <Links links={links} />}
      {!failed && (!quiet || opened) && (
        <View collapsable={false} pointerEvents={unseen ? "none" : "auto"} accessibilityElementsHidden={unseen}
          importantForAccessibility={unseen ? "no-hide-descendants" : "auto"}
          style={{ height: quiet || listing ? 0 : fit.frame, overflow: "hidden", borderRadius: radius.sm }}>
          <Portal hostName={full ? stage : undefined}>
            {/* This view is what moves. Never let it be flattened away: the web view would lose its page. */}
            <FaceCover on={full}>
            <View ref={page} collapsable={false} accessibilityViewIsModal={full} onAccessibilityEscape={full ? close : undefined}
              style={full ? [StyleSheet.absoluteFill, { backgroundColor: colors.canvas, paddingTop: room?.top, paddingRight: room?.right,
                paddingBottom: room?.bottom, paddingLeft: room?.left }] : { height: fit.frame }}>
              {full && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md }}>
                  <T variant="subhead" weight="600" numberOfLines={1} style={{ flex: 1 }}>{name}</T>
                  <Tap accessibilityRole="button" accessibilityLabel={`Close ${name}`} onPress={close}
                    style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                    <X size={22} color={colors.ink} />
                  </Tap>
                </View>
              )}
              <View collapsable={false} style={{ flex: 1 }}
                onTouchStart={({ nativeEvent }) => { finger.current = { x: nativeEvent.pageX, y: nativeEvent.pageY }; }}
                // A swipe that scrolls the chat over the card is not a tap on the page.
                onTouchCancel={() => { finger.current = null; }}
                onTouchEnd={({ nativeEvent }) => {
                  const from = finger.current;
                  finger.current = null;
                  if (from && Math.hypot(nativeEvent.pageX - from.x, nativeEvent.pageY - from.y) < 10) touched.current = true;
                }}
                onLayout={({ nativeEvent: { layout } }) => {
                const width = Math.round(layout.width), height = Math.round(layout.height);
                setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
              }}>
                {!shown && live && <LoadingGrid label="Loading app" style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]} />}
                {source && (live || ready) && (
                  <WebView<object>
                    ref={web}
                    accessibilityLabel={name + " from " + card.server}
                    source={source}
                    originWhitelist={["*"]}
                    onShouldStartLoadWithRequest={(request) => allowsLoad(request.url, request.isTopFrame !== false, home)}
                    injectedJavaScriptBeforeContentLoaded={inHead ? undefined : MCP_APP_SCRIPTS}
                    onMessage={(event: WebViewMessageEvent) => { if (active.current) void host?.receive(event.nativeEvent.data); }}
                    onError={() => setPhase("failed")}
                    onRenderProcessGone={() => setPhase("failed")}
                    onContentProcessDidTerminate={() => setPhase("failed")}
                    style={{ backgroundColor: "transparent", opacity: shown ? 1 : 0 }}
                    pointerEvents={shown ? "auto" : "none"}
                    scrollEnabled={full}
                    nestedScrollEnabled={full}
                    bounces={false}
                    javaScriptEnabled
                    javaScriptCanOpenWindowsAutomatically={false}
                    setSupportMultipleWindows={false}
                    incognito
                    allowFileAccess={false}
                    mediaPlaybackRequiresUserAction
                  />
                )}
              </View>
              {!unseen && !full && shown && fit.more && (
                <Tap accessibilityRole="button" accessibilityLabel={`More of ${name}. Open app`} onPress={open}
                  style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 64, justifyContent: "flex-end", alignItems: "center", paddingBottom: space.xs }}>
                  <LinearGradient pointerEvents="none" colors={[/^#[0-9a-f]{6}$/i.test(surface) ? surface + "00" : "transparent", surface]} style={StyleSheet.absoluteFill} />
                  <View style={{ paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.pill, backgroundColor: colors.surface,
                    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
                    <T variant="caption" weight="600" color="accentText">Show all</T>
                  </View>
                </Tap>
              )}
              <PageRest web={web} box={page} ready={ready} unseen={unseen} />
            </View>
            </FaceCover>
          </Portal>
        </View>
      )}
    </View>
  );
}
