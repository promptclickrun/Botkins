// The view of an MCP App in a chat, with the desktop's words: a tool of an MCP server declared an
// interactive view, and the computer kept the view's page, the tool's input and its result
// ("mcp-apps-v1", the computer's desktop/mcp-apps.mjs). The page is drawn in a web view from a string
// (mcpApp.ts builds it, with the policy its server declared); every navigation is refused. Its calls go
// to the computer, which sends them only to the card's own server and checks the chat's access each
// time. A tool that may change something, and a link, ask the person first. Showing the card again
// never runs the tool again. Without the capability, with rich cards off, or when the view can't be
// shown, show only the app's identity and status. Old summaries can contain model instructions.
import { A2uiSurface } from "./A2uiSurface";
import { appSurface } from "../../../../desktop/src/shared/statusSurface";
import { createContext, type ReactNode, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Linking, StyleSheet, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { McpAppCard as Card, McpAppView, McpToolResult } from "@/link/types";
import { useHostCapability } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast } from "@/state/store";
import { allowsLoad, NESTED_FRAME_GUARD } from "@/ui/frame";
import { LoadingGrid, radius, space, T, Tap, useTheme } from "@/ui";
import { MediaInView } from "./GifMedia";
import { createMcpHost, deliver, MCP_APP_BRIDGE, mcpAppPage, VIEW_MIN } from "./mcpApp";

/** How long a view may take to say it is ready. */
const PATIENCE = 20_000;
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

/** The last height each card's page asked for (the newest 200 cards), so a card mounted again starts there. */
const lastHeights = new Map<string, number>();
function rememberHeight(id: string, height: number) {
  lastHeights.delete(id);
  lastHeights.set(id, height);
  if (lastHeights.size > 200) lastHeights.delete(lastHeights.keys().next().value!);
}

type Props = { chatId: string; card: Card; rich: boolean };

type Viewport = { available: number; visible: boolean; online: boolean; serverId?: string };
const AppRoom = createContext<Viewport | null>(null);

// ChatScreen accounts for the keyboard, composer and folded Duo. Keep typing and unrelated
// stream updates from invalidating every saved card or subscribing each one to the host.
export function McpAppViewport({ available, visible, online, serverId, children }: Viewport & { children: ReactNode }) {
  const supported = useHostCapability("mcp-apps-v1", serverId);
  const value = useMemo(() => supported && online && serverId ? { available, visible, online, serverId } : null,
    [available, visible, online, serverId, supported]);
  return <AppRoom.Provider value={value}>{children}</AppRoom.Provider>;
}

export function McpAppCard({ chatId, card, rich }: Props) {
  const viewport = useContext(AppRoom);
  const inView = useContext(MediaInView);
  if (!rich || !viewport) return <A2uiSurface rich chatId={chatId} surface={appSurface(card, true)} />;
  // A recycled row must never bind the previous page to another chat's calls.
  return <AppView key={`${viewport.serverId}:${chatId}:${card.id}`} chatId={chatId} card={card}
    visible={inView && viewport.visible} available={viewport.available} />;
}

function AppView({ chatId, card, visible, available }: Omit<Props, "rich"> & { visible: boolean; available: number }) {
  const { colors, dark } = useTheme();
  const web = useRef<WebView<object>>(null);
  const [view, setView] = useState<McpAppView | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [expanded, setExpanded] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = visible && phase !== "failed";
    return () => { active.current = false; };
  }, [visible, phase]);
  // A card that scrolls out of the chat's list is mounted again when it comes back. It starts at
  // the height it last had, so the rows under it don't jump while its page loads again.
  const [height, setHeightNow] = useState(() => lastHeights.get(card.id) ?? 400);
  const setHeight = (next: number) => {
    rememberHeight(card.id, next);
    setHeightNow(next);
  };
  const theme = dark ? "dark" : "light";

  useEffect(() => {
    if (!visible || view || phase !== "loading") return;
    let live = true;
    api["mcpApps.view"](chatId, card.id, { html: true }).then(
      (found) => live && (found?.id === card.id && found.html?.trim() ? setView(found) : setPhase("failed")),
      () => live && setPhase("failed"),
    );
    return () => {
      live = false;
    };
  }, [chatId, card.id, visible, view, phase]);

  useEffect(() => {
    if (!visible || phase !== "loading") return;
    const timer = setTimeout(() => setPhase((now) => (now === "loading" ? "failed" : now)), PATIENCE);
    return () => clearTimeout(timer);
  }, [visible, phase]);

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
      // The theme is set just below, before the view starts, and told to it as it changes.
      { theme: "light", platform: "mobile", displayMode: "inline", availableDisplayModes: ["inline"], deviceCapabilities: { touch: true, hover: false } },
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
        size: setHeight,
        ready: () => setPhase(now => now === "loading" ? "ready" : now),
      },
      (message) => web.current?.injectJavaScript(deliver(message)),
    );
  }, [view, chatId, card.id]);
  useEffect(() => host?.theme(theme), [host, theme]);
  useEffect(() => () => host?.teardown(), [host]);

  // The page is built once for a view: a change of theme is told to it, and it stays as it is.
  const source = useMemo(() => view ? { html: mcpAppPage(view, NESTED_FRAME_GUARD), baseUrl: "about:blank" } : null, [view]);

  if (phase === "failed") return <A2uiSurface rich chatId={chatId} surface={appSurface(card, true)} />;
  const name = card.title || card.tool;
  // Expand in place: moving the page to a modal would recreate its JS state and bridge.
  const compact = Math.min(height, 400, Math.floor(available * 0.56));
  // Bound the whole card. Yoga reserves the actual wrapped header and padding first,
  // then shrinks only the frame. Leave room to drag chat outside a short expanded page.
  const budget = expanded ? available : Math.floor(available * 0.8);
  const border = view?.prefersBorder !== false;
  const ready = phase === "ready";
  return (
    <View style={{ maxHeight: budget, backgroundColor: border ? colors.surface : "transparent", borderRadius: radius.lg,
      borderWidth: border ? StyleSheet.hairlineWidth : 0, borderColor: colors.line, paddingHorizontal: border ? space.md : 0,
      paddingVertical: border && available >= 260 ? space.md : 0, gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <A2uiSurface inlineStatus rich chatId={chatId} surface={appSurface(card)} />
        </View>
        <Tap disabled={!ready} accessibilityRole="button" accessibilityState={{ expanded }}
          accessibilityLabel={`${expanded ? "Collapse" : "Expand"} ${name}`} onPress={() => setExpanded(value => !value)}
          style={{ minHeight: 44, minWidth: 44, maxWidth: "45%", justifyContent: "center", paddingHorizontal: space.sm }}>
          <T variant="subhead" weight="600" color="accentText">{expanded ? "Collapse" : "Expand"}</T>
        </Tap>
      </View>
      <View style={{ height: expanded ? Math.min(800, available) : Math.max(VIEW_MIN, compact), flexShrink: 1, overflow: "hidden", borderRadius: radius.sm }}>
        {!ready && visible && <LoadingGrid label="Loading app" style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]} />}
        {source && (visible || ready) && (
          <WebView<object>
            ref={web}
            accessibilityLabel={name + " from " + card.server}
            source={source}
            originWhitelist={["*"]}
            onShouldStartLoadWithRequest={(request) => allowsLoad(request.url, request.isTopFrame !== false)}
            injectedJavaScriptBeforeContentLoaded={MCP_APP_BRIDGE}
            onMessage={(event: WebViewMessageEvent) => { if (active.current) void host?.receive(event.nativeEvent.data); }}
            onError={() => setPhase("failed")}
            onRenderProcessGone={() => setPhase("failed")}
            onContentProcessDidTerminate={() => setPhase("failed")}
            style={{ backgroundColor: "transparent", opacity: ready ? 1 : 0 }}
            pointerEvents={ready ? "auto" : "none"}
            scrollEnabled={expanded}
            nestedScrollEnabled={expanded}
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
    </View>
  );
}
