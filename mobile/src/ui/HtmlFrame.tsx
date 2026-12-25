// A custom view (an html block): a page a bot wrote, drawn in a web view inside a card or a Today
// panel. The page is not trusted (src/ui/frame.ts has the rules): it loads from a string, never
// from an address, every navigation is refused, and it reaches the app only through the few
// messages read below. The page comes from the computer (`link.frame.page`), which needs "frames-v1".
import { router } from "expo-router";
import { openChat } from "@/features/chat/navigate";
import { AppWindow, Maximize2, RefreshCw, TriangleAlert } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Linking, Platform, View, type ViewInstance } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { usePart } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast } from "@/state/store";
import { useSeen } from "./faceMotion";
import { AnswerPace, allowsLoad, clampHeight, FRAME_GUARD, frameColors, frameInsets, framePage, frameScript, readFrameMessage, STATE_TOUCH_MS, StatePace } from "./frame";
import { type LoadedFrame, pageOf } from "./frameCache";
import { LoadingGrid } from "./LoadingGrid";
import { Tap } from "./Tap";
import { T } from "./Text";
import { radius, slopFor, space, useTheme } from "./theme";

/** How long a page may take to say it is ready before the view says it didn't load. */
const PATIENCE = 20_000;
/** A page may hand over text or ask to open a link only just after the person touched it. */
const TOUCH_WINDOW = 10_000;
/** After the person says no to a link, the view can't ask again for a minute. */
const QUIET = 60_000;

const pace = new AnswerPace();
const statePace = new StatePace();

/**
 * A panel's saved state for its view ("spaces-v1"): what it is now, a number that goes up when it
 * changes, and how to change it. Without `set` the person may only look, and a change is refused.
 */
export type FrameState = {
  value: Record<string, unknown>;
  rev?: number;
  frameRev?: number;
  set?: (patch: Record<string, unknown>, label?: string) => Promise<boolean>;
  dbQuery?: (sql: string, params?: unknown[] | Record<string, unknown>) => Promise<unknown>;
  dbExec?: (sql: string, params?: unknown[] | Record<string, unknown>) => Promise<unknown>;
};
const quietUntil = new Map<string, number>();
let asking = false;

/** Opens a web page for a view, when the person says yes. One question at a time. */
function askToOpen(frame: string, url: string): Promise<boolean> {
  if (asking || Date.now() < (quietUntil.get(frame) ?? 0)) return Promise.resolve(false);
  asking = true;
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // Shown as it came.
  }
  return new Promise((resolve) => {
    const done = (open: boolean) => {
      asking = false;
      if (!open) quietUntil.set(frame, Date.now() + QUIET);
      else void Linking.openURL(url).catch(() => showToast("Couldn't open that page.", "error"));
      resolve(open);
    };
    Alert.alert("Open " + host + "?", url.length > 200 ? url.slice(0, 200) + "…" : url, [
      { text: "Cancel", style: "cancel", onPress: () => done(false) },
      { text: "Open", onPress: () => done(true) },
    ]);
  });
}

/** The chat a view's answer goes to when the view isn't in a chat: the computer knows. */
async function answerInItsChat(frame: string, text: string) {
  const { chatId } = await api["link.frame.chat"](frame);
  if (!chatId) throw new Error("This view's chat no longer exists.");
  openChat(chatId, { draft: text });
}

export type HtmlFrameProps = {
  frame: string;
  /** The height the bot asked for, until the page says its own. */
  height: number;
  title?: string;
  /** Puts a view's answer in the message box of the chat on screen. Without it the view's own chat opens. */
  onAnswer?: (text: string) => void;
  /** The whole screen: the page scrolls and zooms by itself. */
  fill?: boolean;
  /** Adds horizontal padding in `fill` mode; false for edge-to-edge full-screen panels. */
  inset?: boolean;
  /** In `fill` mode, room above the page's start for floating controls and the status bar. */
  top?: number;
  /** In `fill` mode, room under the page's end for the home indicator or floating controls. */
  bottom?: number;
  /** The view is a panel's: its saved state. Without it `botkins.state.get()` is {} and `set` is false. */
  state?: FrameState;
  /**
   * A page read on this phone (an HTML file's preview), drawn in the same sandbox as a bot's view.
   * `frame` is then only its key: nothing is asked of the computer, and the page can't hand text to a chat.
   */
  page?: LoadedFrame;
  /** Once: the page is laid out, or didn't load. */
  onSettled?: () => void;
  /** The color behind the page, as `rgb(…)`, when it has one. */
  onBackground?: (color: string) => void;
};

export function HtmlFrame({ frame, height, title, onAnswer, fill, inset = true, top = 0, bottom = 0, state, page: given, onSettled, onBackground }: HtmlFrameProps) {
  const { colors, dark } = useTheme();
  const capable = usePart("meta")?.capabilities.includes("frames-v1");
  const supported = given ? true : capable;
  // (The package types its props as `WebViewProps & P` with P undefined by default, which is nothing: P is named here.)
  const web = useRef<WebView<object>>(null);
  const [page, setPage] = useState<LoadedFrame | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  // Defer mounting the native WKWebView until the sheet/route slide settles so animations stay smooth.
  const [webReady, setWebReady] = useState(false);
  const [size, setSize] = useState(() => clampHeight(height, 160));
  const touched = useRef(0);
  const box = useRef<ViewInstance>(null);
  // The page's own code failed while it was starting (a page written on the computer can fail in a phone's browser engine).
  const [broken, setBroken] = useState(false);
  const name = title || "View from a bot";
  const theme = useMemo(() => ({ mode: dark ? ("dark" as const) : ("light" as const), colors: frameColors(colors) }), [colors, dark]);

  useEffect(() => {
    let active = true;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (active) setWebReady(true);
      });
    });
    return () => {
      active = false;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, []);

  // The page, from the computer (or the one given). Reloads when frameRev changes on update/rollback.
  const frameRev = state?.frameRev;
  useEffect(() => {
    if (!supported) return;
    let current = true;
    setPhase("loading");
    setBroken(false);
    setPage(null);
    (given ? Promise.resolve(given) : pageOf(frame, frameRev)).then(
      (loaded) => current && setPage(loaded),
      (error: unknown) => {
        if (__DEV__) console.warn("A custom view's page could not be read: " + (error instanceof Error ? error.message : String(error)));
        if (current) setPhase("failed");
      },
    );
    return () => {
      current = false;
    };
  }, [frame, frameRev, attempt, supported, given]);

  // A page that never says it is ready didn't load.
  useEffect(() => {
    if (phase !== "loading" || !page) return;
    const timer = setTimeout(() => {
      if (__DEV__) console.warn("A custom view's page never said it was ready.");
      setPhase((now) => (now === "loading" ? "failed" : now));
    }, PATIENCE);
    return () => clearTimeout(timer);
  }, [phase, page]);

  // Android injects a script from `onPageStarted`, which can come after the page's own has run (#1427):
  // there the guard is in the page's head.
  const inHead = Platform.OS === "android";
  // The document is built once for a page: a change of theme, or of the room at its edges (a fold, a
  // turn), is told to the page, which stays as it is with what the person did in it.
  const built = useRef<{ page: LoadedFrame; fill: boolean; html: string } | null>(null);
  if (page && (built.current?.page !== page || built.current.fill !== !!fill)) built.current = { page, fill: !!fill, html: framePage(page.html, page.data, theme, { fill, top, bottom, guard: inHead }) };
  useEffect(() => {
    if (phase === "ready") web.current?.injectJavaScript(frameScript({ type: "theme", ...theme }));
  }, [theme, phase]);
  useEffect(() => {
    if (phase === "ready" && fill) web.current?.injectJavaScript(frameScript({ type: "insets", css: frameInsets(top, bottom) }));
  }, [fill, top, bottom, phase]);
  const settled = useRef(false);
  const settle = () => {
    if (settled.current) return;
    settled.current = true;
    onSettled?.();
  };
  useEffect(() => {
    if (phase === "failed") settle();
  }, [phase]);
  // The panel's state changed on the computer (someone else, or this phone's own change come back): the page is told.
  const held = useRef(state);
  useEffect(() => {
    held.current = state;
  });
  const stateRev = state?.rev;
  useEffect(() => {
    if (phase === "ready" && stateRev !== undefined && held.current) web.current?.injectJavaScript(frameScript({ type: "state", state: held.current.value }));
  }, [stateRev, phase]);
  // The page is told when nobody can see it, and rests (frame.ts).
  const seen = useSeen(box, phase === "ready");
  useEffect(() => {
    if (phase === "ready") web.current?.injectJavaScript(frameScript({ type: "shown", shown: seen }));
  }, [seen, phase]);

  const fallbackInset = fill && { margin: space.xl, marginTop: top + space.xl, marginBottom: bottom + space.xl };
  if (supported === false)
    return (
      <View style={[{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }, fallbackInset]}>
        <AppWindow size={18} color={colors.muted} strokeWidth={2} />
        <T variant="footnote" color="muted" style={{ flex: 1 }}>
          Custom view. Update the app on your computer to see it here.
        </T>
      </View>
    );

  if (phase === "failed")
    return (
      <View style={[{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }, fallbackInset]} accessibilityRole="alert">
        <TriangleAlert size={18} color={colors.muted} strokeWidth={2} />
        <T variant="footnote" color="muted" style={{ flex: 1 }}>
          This view didn't load.
        </T>
        <Tap onPress={() => setAttempt((n) => n + 1)} accessibilityLabel="Try again" hitSlop={slopFor(30)} style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30 }}>
          <RefreshCw size={14} color={colors.ink} strokeWidth={2.2} />
          <T variant="footnote" weight="600">
            Try again
          </T>
        </Tap>
      </View>
    );

  const reply = (id: number, work: Promise<unknown>) =>
    work.then(
      (value) => web.current?.injectJavaScript(frameScript({ type: "result", id, value: value ?? null })),
      (error: unknown) => web.current?.injectJavaScript(frameScript({ type: "result", id, error: error instanceof Error && error.message ? error.message : "That didn't work." })),
    );

  const onMessage = (event: WebViewMessageEvent) => {
    const message = readFrameMessage(event.nativeEvent.data);
    if (__DEV__ && !message) console.warn("A custom view said something the app doesn't read: " + String(event.nativeEvent.data).slice(0, 120));
    if (!message) return;
    if (message.type === "ready") {
      setPhase("ready");
      return;
    }
    if (message.type === "error") {
      setBroken(true);
      if (__DEV__) console.warn("A custom view's page failed: " + message.message);
      return;
    }
    if (message.type === "refused") {
      void reply(message.id, Promise.reject(new Error("That can't be done from a view.")));
      return;
    }
    if (message.type === "background") {
      onBackground?.(message.color);
      return;
    }
    if (message.type === "size") {
      settle();
      if (!fill) setSize((now) => clampHeight(message.height, now));
      return;
    }
    // A panel's saved state. Reading it is free. A change is passed on only within three seconds of
    // a touch in this view and once a second at most, so a page cannot write under a person's name
    // when they only opened it. Refused, it answers false and nothing is saved.
    if (message.type === "state") {
      void reply(message.id, Promise.resolve(state?.value ?? {}));
      return;
    }
    if (message.type === "setState") {
      const may = !!state?.set && Date.now() - touched.current <= STATE_TOUCH_MS && statePace.allow(frame);
      void reply(message.id, may ? state!.set!(message.patch, message.label).catch(() => false) : Promise.resolve(false));
      return;
    }
    // Per-panel SQLite bridge (Continuity 13): query is read-only and allowed on load;
    // exec requires edit permission, recent trusted touch, and pacing.
    if (message.type === "dbQuery") {
      const run = held.current?.dbQuery;
      void reply(message.id, run ? run(message.sql, message.params) : Promise.reject(new Error("This panel does not have a database.")));
      return;
    }
    if (message.type === "dbExec") {
      const run = held.current?.dbExec;
      if (!run) {
        void reply(message.id, Promise.reject(new Error(held.current?.dbQuery ? "You can look at this space, not change it." : "This panel does not have a database.")));
        return;
      }
      if (Date.now() - touched.current > STATE_TOUCH_MS || !statePace.allow(frame)) {
        void reply(message.id, Promise.reject(new Error("Interact with this panel before saving changes.")));
        return;
      }
      void reply(message.id, run(message.sql, message.params));
      return;
    }
    // Only a view the person is working in may hand over text or ask to open a page.
    if (Date.now() - touched.current > TOUCH_WINDOW) {
      void reply(message.id, Promise.reject(new Error("Tap inside this view first.")));
      return;
    }
    if (message.type === "open") {
      void reply(message.id, askToOpen(frame, message.url));
      return;
    }
    // An answer becomes ordinary message text for the person to read and send: never a command.
    const text = message.text;
    if (given && !onAnswer) void reply(message.id, Promise.reject(new Error("A file's preview can't send an answer.")));
    else if (/^\s*\//.test(text)) void reply(message.id, Promise.reject(new Error("An answer can't start with a slash command.")));
    else if (!pace.allow(frame)) void reply(message.id, Promise.reject(new Error("Wait a moment before sending another answer.")));
    else void reply(message.id, onAnswer ? Promise.resolve(onAnswer(text)) : answerInItsChat(frame, text));
  };

  const view = (
    <View
      ref={box}
      collapsable={false}
      // Full size: padded for sheet/standalone frame routes, or edge-to-edge full-bleed for app panels.
      style={fill ? (inset ? { flex: 1, paddingHorizontal: space.lg } : { flex: 1, overflow: "hidden" }) : { height: size, borderRadius: radius.md, overflow: "hidden" }}
      // Seen before the web view takes the touch: this is how the app knows the person is working in the view.
      onTouchStart={() => {
        touched.current = Date.now();
      }}
      accessibilityLabel={name}
    >
      {webReady && built.current && (
        <WebView<object>
          key={frame + ":" + attempt}
          ref={web}
          source={{ html: built.current.html, baseUrl: "about:blank" }}
          // Every address "passes" the library's own list, so the decision below is the only one.
          // (An address that fails that list is handed to the phone's browser, which a view must never do.)
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={(request) => allowsLoad(request.url, request.isTopFrame !== false)}
          onOpenWindow={() => {}}
          // In every frame, not only the page's own: see FRAME_GUARD.
          injectedJavaScriptBeforeContentLoaded={inHead ? undefined : FRAME_GUARD}
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
          onMessage={onMessage}
          onError={(event) => {
            if (__DEV__) console.warn("A custom view's web view failed: " + event.nativeEvent.description);
            setPhase("failed");
          }}
          onHttpError={() => setPhase("failed")}
          onContentProcessDidTerminate={() => setAttempt((n) => n + 1)}
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          incognito
          cacheEnabled={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          domStorageEnabled={false}
          allowFileAccess={false}
          geolocationEnabled={false}
          allowsLinkPreview={false}
          allowsBackForwardNavigationGestures={false}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction
          // An array, not a string: iOS wraps a string for you, Android hands the raw value to a native setter
          // that takes an array, and a string there stops the app the moment the view mounts.
          dataDetectorTypes={["none"]}
          scrollEnabled={!!fill}
          bounces={!!fill}
          showsVerticalScrollIndicator={!!fill}
          showsHorizontalScrollIndicator={!!fill}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          webviewDebuggingEnabled={__DEV__}
          style={{ flex: 1, backgroundColor: "transparent", opacity: phase === "ready" ? 1 : 0 }}
          containerStyle={{ backgroundColor: "transparent" }}
        />
      )}
      {phase === "loading" && (
        <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", borderRadius: fill && !inset ? 0 : radius.md, backgroundColor: colors.sunken }}>
          <LoadingGrid label={"Loading " + name} />
        </View>
      )}
      {!fill && !state && !given && phase === "ready" && (
        <Tap
          onPress={() => router.push({ pathname: "/frame", params: { frame, title: title ?? "" } })}
          accessibilityLabel={"Open " + name + " full screen"}
          hitSlop={slopFor(28)}
          style={{ position: "absolute", top: 4, right: 4, width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, opacity: 0.9 }}
        >
          <Maximize2 size={14} color={colors.muted} strokeWidth={2.2} />
        </Tap>
      )}
    </View>
  );
  // One place in the tree with the note or without it: a page that fails while in use is never loaded again.
  return (
    <View style={fill ? { flex: 1, ...(broken && !inset ? { minHeight: 240, gap: space.sm } : {}) } : { gap: space.sm }}>
      {view}
      {broken && (
        <View style={[{ flexDirection: "row", alignItems: "center", gap: 6 }, fill && inset && { padding: space.lg }]}>
          <TriangleAlert size={13} color={colors.muted} strokeWidth={2.2} />
          <T variant="footnote" color="muted" style={{ flex: 1 }}>
            Part of this view didn't run on this phone.
          </T>
        </View>
      )}
    </View>
  );
}
