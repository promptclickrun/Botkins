// An HTML file at full size: the page edge to edge, Close at its top left, and Code, Versions and Share at
// its top right. The page starts under the buttons and scrolls behind them. On iPhone Duo the buttons are
// in the system's bar and nothing lies over the page. A fold, a turn, the keyboard and a new version of
// the file never load the page again, so what the person did in it stays; a new version is drawn behind the
// old one and takes its place when it is ready.
//
// On a phone or a tablet it is its own page (ArtifactView.tsx). On iPhone Duo a page opened from a chat is
// drawn in that chat (ChatScreen.tsx), over it or beside it, so there is one chat.
import { MenuView } from "@react-native-menu/menu";
import { Directory, File, Paths } from "expo-file-system";
import { LinearGradient } from "expo-linear-gradient";
import { router, useIsFocused, useNavigation } from "expo-router";
import { NavigationRouteContext } from "expo-router/react-navigation";
import { CircleAlert, Code, History, type LucideIcon, Package, Share, X } from "lucide-react-native";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, ActionSheetIOS, I18nManager, Keyboard, Platform, ScrollView, StyleSheet, View, type ViewStyle } from "react-native";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";
import { DuoBar, hasDuoBar } from "@/features/chat/DuoWork";
import { type PageKey, pageButtons } from "@/features/chat/duoActions";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import { keepPageFor } from "@/features/face/layout/beside";
import { faceLayout, place, worksBeside } from "@/features/face/layout/geometry";
import { useFaceWindow } from "@/features/face/layout/useFaceWindow";
import { leaveFacePage } from "@/features/face/navigation";
import { CodeView } from "@/features/files/CodeView";
import type { Artifact } from "@/link/types";
import { shareLocalFile } from "@/state/files";
import { cleanFileName } from "@/state/fileText";
import { showToast } from "@/state/store";
import { EmptyState, HtmlFrame, lift, Loading, space, T, Tap, tint, useBackLayer, useTheme } from "@/ui";
import { Unseen } from "@/ui/cover";
import { workSlots } from "@/ui/duoLayout";
import { screenSwipeOptions } from "@/ui/edgeSwipe";
import { luminance } from "@/ui/themes";
import { artifactKey } from "../../../../desktop/src/shared/artifactVersion";
import { pageScreen, pageTitle } from "../../../../desktop/src/shared/pagePreview";
import { notePageScreen, pickVersion, readPage, remembered, useArtifactFile, usePagePreview, usePickedVersions } from "./data";
import { errorText, openChat, shareArtifact, useProjectChoices } from "./fileActions";
import { type PageArea, pageArea, pageColor, pageSource, updatedNote } from "./pages";
import { useScreenLabel } from "./useScreenLabel";

const FILL = StyleSheet.absoluteFill as ViewStyle;
/** Touch targets: 44 points on Apple, 48 dp on Android. */
const BUTTON = Platform.OS === "android" ? 48 : 44;
const NOTE_MS = 2400;
const PAINT_MS = 80;
/** How long the system's bar may take to show the buttons before the page draws its own. */
const BAR_MS = 700;

type Drawn = { key: string; html: string; page: { html: string; data: null } | null; at?: number; versions?: number };

/** The page on screen, and the next one while it is drawn out of sight. */
function useDrawnPage(artifact: Artifact | undefined, at: number | undefined, online: boolean) {
  const [drawn, setDrawn] = useState<Drawn>();
  const [next, setNext] = useState<Drawn>();
  const [error, setError] = useState<string>();
  const [tries, setTries] = useState(0);
  const [note, setNote] = useState<string>();
  const now = useRef<Drawn | undefined>(undefined);
  const coming = useRef<Drawn | undefined>(undefined);
  const wanted = artifact && (at ? artifact.id + "@" + at : artifactKey(artifact));
  const show = (page: Drawn) => {
    // The newest took the newest's place: the person didn't ask for it, so it is said.
    if (now.current && !now.current.at && !page.at) setNote(updatedNote(now.current.versions, page.versions));
    now.current = page;
    coming.current = undefined;
    setDrawn(page);
    setNext(undefined);
  };
  useEffect(() => {
    if (!artifact || !wanted) return;
    if (now.current?.key === wanted) {
      coming.current = undefined;
      setNext(undefined);
      return;
    }
    if (!online || coming.current?.key === wanted) return;
    let live = true;
    setError(undefined);
    readPage(artifact, at).then(
      ({ text, whole }) => {
        if (!live) return;
        const page: Drawn = { key: wanted, html: text, page: whole ? { html: text, data: null } : null, at, versions: artifact.pageVersions };
        if (!now.current || !page.page) return show(page);
        coming.current = page;
        setNext(page);
      },
      (reason: unknown) => {
        if (!live) return;
        const text = errorText(reason, "Couldn't read that file.");
        setError(text);
        if (now.current) showToast(text, "error");
      },
    );
    return () => {
      live = false;
    };
  }, [wanted, online, tries]);
  useEffect(() => {
    if (!note) return;
    AccessibilityInfo.announceForAccessibility(note);
    const timer = setTimeout(() => setNote(undefined), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  return {
    drawn, next, note, error: drawn ? undefined : error,
    retry: () => setTries((n) => n + 1),
    /** The next page is laid out: it takes the place of the one on screen, once it had a moment to paint. */
    settled: (page: Drawn) => void setTimeout(() => coming.current === page && show(page), PAINT_MS),
  };
}

type PageViewProps = {
  id: string;
  close: () => void;
  area: PageArea;
  /** Nothing of the app lies over it in its own screen, so its buttons may take the system's bar. */
  front: boolean;
  /** The chat it is drawn in, which needs no way there. */
  inChat?: boolean;
  /** Room for the chat next to the page: whether it is there, and how to change that. */
  split?: { on: boolean; toggle: () => void };
  /** There is room for its chat next to it, which opens with the page beside it. */
  chatFits?: boolean;
};

export function PageView({ id, close, area, front, inChat, split: held, chatFits }: PageViewProps) {
  const theme = useTheme();
  const { colors, dark } = theme;
  const { online, current, failed, retry } = useArtifactFile(id);
  const known = current ?? remembered(id);
  const title = pageTitle(known?.name ?? "Page");
  const capable = usePagePreview(id);
  const picked = usePickedVersions((all) => all[id]);
  const versions = capable && (current?.pageVersions ?? 0) > 1;
  const at = versions ? picked : undefined;
  const { drawn, next, note, error, retry: readAgain, settled } = useDrawnPage(current, at, online);
  useEffect(() => () => pickVersion(id), [id]);

  // ---- The buttons: in the system's bar where there is one, else over the page
  const box = useFaceWindow();
  const { shape } = box;
  const rail = shape.duo && shape.hasWorkRail && hasDuoBar;
  const barLayout = [box.width, box.height, shape.rail, shape.pose].join("/");
  const [ready, setReady] = useState(false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!rail || !front || ready) return;
    const timer = setTimeout(() => setLate(true), BAR_MS);
    return () => clearTimeout(timer);
  }, [rail, front, ready, barLayout]);
  const floating = !rail || late;
  const buttonsTop = Math.max(area.top, space.sm);
  const top = floating ? buttonsTop + BUTTON + space.sm : area.top;

  const [codeOpen, setCodeOpen] = useState(false);
  // A page too large to draw is read as its source.
  const code = codeOpen || (!!drawn && !drawn.page);
  const source = useMemo(() => (code && drawn ? pageSource(drawn.html) : undefined), [code, drawn?.html]);
  const toggleCode = () => {
    Keyboard.dismiss();
    setCodeOpen((open) => !open);
  };
  const openVersions = () => router.push({ pathname: "/artifacts/versions", params: { id } });
  const share = () => {
    if (!current) return;
    if (!drawn?.at) return void shareArtifact(current);
    // An older version isn't a file on the computer's list: what was read is shared.
    try {
      const folder = new Directory(Paths.cache, "botkins-artifacts", "version-" + drawn.at);
      folder.create({ intermediates: true, idempotent: true });
      const file = new File(folder, cleanFileName(current.name, "page.html"));
      file.create({ overwrite: true });
      file.write(drawn.html);
      void shareLocalFile(file.uri).catch(() => {});
    } catch (reason) {
      showToast(errorText(reason, "Couldn't share that file."), "error");
    }
  };
  const projects = useProjectChoices(current);
  const chatId = chatFits ? current?.chatId : undefined;
  const split = held ?? (chatId ? { on: false, toggle: () => { keepPageFor(chatId, id); openChatRoute(chatId, undefined, { replace: true }); } } : undefined);
  const toChat = current?.chatId && !inChat ? () => openChat(current) : undefined;
  const items = shape.hasWorkRail ? pageButtons({ code, versions, split: split?.on, slots: workSlots(box.height) }) : [];
  const versionsInMenu = !floating && versions && !items.some((item) => item.key === "page-versions");
  const menu: { id: string; title: string; run: () => void }[] = [
    { id: "share", title: "Share", run: share },
    ...(versionsInMenu ? [{ id: "versions", title: "Versions", run: openVersions }] : []),
    ...(toChat ? [{ id: "chat", title: "Open chat", run: toChat }] : []),
  ];
  // The system's bar takes taps only, so its Share asks in the system's own list.
  const choose = (choices: { title: string; run: () => void }[]) =>
    ActionSheetIOS.showActionSheetWithOptions({ options: [...choices.map((item) => item.title), "Cancel"], cancelButtonIndex: choices.length, userInterfaceStyle: dark ? "dark" : "light" }, (index) => choices[index]?.run());
  const press = (key: PageKey) => {
    if (key === "page-close") close();
    else if (key === "page-code") toggleCode();
    else if (key === "page-versions") openVersions();
    else if (key === "page-split") split?.toggle();
    else {
      const more = projects ? [{ title: "Add to a project…", run: () => choose(projects.items.map((item) => ({ title: item.state === "on" ? "Remove from " + item.title : item.title, run: () => projects.pick(item.id) }))) }] : [];
      if (menu.length + more.length === 1) share();
      else choose([...menu, ...more]);
    }
  };

  // ---- The page keeps every touch: no swipe goes back while it is open
  const navigation = useNavigation();
  const route = useContext(NavigationRouteContext);
  const name = route?.name ?? "";
  useEffect(() => {
    navigation.setOptions({ gestureEnabled: false, fullScreenGestureEnabled: false } as object);
    return () => {
      const { gestureEnabled, fullScreenGestureEnabled } = screenSwipeOptions(name, { reduceMotion: false, isIOS: Platform.OS === "ios" });
      navigation.setOptions({ gestureEnabled, fullScreenGestureEnabled } as object);
    };
  }, [navigation, name]);

  // The clock is read over the page, which fades into its own color under it.
  const [behind, setBehind] = useState<Record<string, string | undefined>>({});
  const color = (!code && drawn && behind[drawn.key]) || colors.canvas;
  const overPage = floating && area.top > 0;
  const lightText = overPage ? luminance(color) < 0.4 : dark;
  useEffect(() => {
    navigation.setOptions({ statusBarStyle: lightText ? "light" : "dark" } as object);
    return () => navigation.setOptions({ statusBarStyle: dark ? "light" : "dark" } as object);
  }, [navigation, lightText, dark]);

  // ---- The page's box: over the home indicator, and over the keyboard while it is up
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const foot = Math.max(area.foot, keyboard - area.below);
  // A fold or turn with the keyboard up in the page: iOS then tells only the height of the bar over the
  // keys, and the page would end under them. The keyboard is put away, and what was typed stays.
  useEffect(() => {
    if (Platform.OS === "ios") void KeyboardController.dismiss();
  }, [box.width]);
  const label = useScreenLabel();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const told = useRef("");
  useEffect(() => {
    if (!capable || !online || !front || !size || !current) return;
    const screen = pageScreen(label, size.width, size.height, top);
    const words = JSON.stringify(screen);
    if (!screen || told.current === words) return;
    // A fold passes through sizes no one looks at.
    const timer = setTimeout(() => {
      told.current = words;
      notePageScreen(id, screen);
    }, 600);
    return () => clearTimeout(timer);
  }, [capable, online, front, size, top, label, id, !!current]);

  const problem = !drawn && (failed ?? error);
  return (
    <View style={{ flex: 1, backgroundColor: color }} accessibilityLabel={title}>
      <View style={[FILL, { bottom: foot }]}
        onLayout={({ nativeEvent: { layout } }) => {
          if (!keyboard) setSize((held) => (held?.width === layout.width && held.height === layout.height ? held : { width: layout.width, height: layout.height }));
        }}>
        <Unseen hidden={code}>
          {[drawn, next].map((page) => page?.page && (
            <View key={page.key} pointerEvents={page === drawn && !code ? "auto" : "none"} accessibilityElementsHidden={page !== drawn || code}
              importantForAccessibility={page !== drawn || code ? "no-hide-descendants" : "auto"} style={[FILL, (page !== drawn || code) && { opacity: 0 }]}>
              <HtmlFrame frame={"file:" + page.key} page={page.page} height={480} title={title} fill inset={false} top={top}
                onSettled={() => settled(page)} onBackground={(css) => setBehind((held) => ({ ...held, [page.key]: pageColor(css) }))} />
            </View>
          ))}
        </Unseen>
        {code && source && (
          <ScrollView style={FILL} contentInsetAdjustmentBehavior="never" contentContainerStyle={{ paddingTop: top + space.sm, paddingBottom: space.xxl, paddingHorizontal: space.md, gap: space.md }}>
            {!drawn?.page && <T variant="footnote" color="muted">This page is larger than 16 MB, so it isn't drawn here. Its start is below; share it to open the whole page.</T>}
            {source.text.trim() ? <CodeView text={source.text} name="page.html" /> : <T variant="callout" color="muted">Empty file</T>}
            {source.cut && <T variant="footnote" color="muted" center>Showing the first 512 KB</T>}
          </ScrollView>
        )}
        {!drawn && (
          <View style={[FILL, { paddingTop: top, justifyContent: "center" }]}>
            {problem ? <EmptyState icon={CircleAlert} title="Couldn't open this page" text={problem} action="Try again" onAction={failed ? retry : readAgain} />
              : online ? <Loading /> : <EmptyState icon={Package} title="Can't reach your computer" />}
          </View>
        )}
      </View>
      {overPage && (
        <LinearGradient pointerEvents="none" colors={[tint(color, 0.96), tint(color, 0.96), tint(color, 0)]} locations={[0, 0.65, 1]}
          style={{ position: "absolute", left: 0, right: 0, top: 0, height: area.top + 14 }} />
      )}
      {!!drawn?.at && (
        <Pill bottom={foot + 76}>
          <Tap onPress={() => pickVersion(id)} accessibilityLabel={"Version " + drawn.at + ". Back to newest"} style={{ minHeight: BUTTON, justifyContent: "center", paddingHorizontal: space.lg }}>
            <T variant="subhead" weight="600" style={{ color: colors.canvas }}>{"Version " + drawn.at + " · Back to newest"}</T>
          </Tap>
        </Pill>
      )}
      {!!note && !drawn?.at && (
        <Pill top={top + space.sm}>
          <T variant="subhead" weight="600" style={{ color: colors.canvas, paddingHorizontal: space.lg, paddingVertical: 10 }}>{note}</T>
        </Pill>
      )}
      {floating && (
        <>
          <Floating style={{ left: space.md, top: buttonsTop }}>
            <Tap onPress={close} sink={0.9} accessibilityLabel="Close" style={buttonStyle}><Glyph icon={X} /></Tap>
          </Floating>
          <Floating style={{ right: space.md, top: buttonsTop }}>
            <Tap onPress={toggleCode} sink={0.9} hitSlop={0} disabled={!drawn?.page} preserveOpacity accessibilityLabel="Code" accessibilityState={{ selected: code }}
              style={[buttonStyle, code && { backgroundColor: colors.primary }]}><Glyph icon={Code} on={code} /></Tap>
            {versions && <Tap onPress={openVersions} sink={0.9} hitSlop={0} accessibilityLabel="Versions" style={buttonStyle}><Glyph icon={History} /></Tap>}
            {menu.length === 1 && !projects ? (
              <Tap onPress={share} sink={0.9} hitSlop={0} accessibilityLabel="Share" style={buttonStyle}><Glyph icon={Share} /></Tap>
            ) : (
              <MenuView
                actions={[
                  ...menu.map((item) => ({ id: item.id, title: item.title })),
                  ...(projects ? [{ id: "projects", title: "Add to a project…", subactions: projects.items.map((item) => ({ ...item, id: "project:" + item.id })) }] : []),
                ]}
                onPressAction={({ nativeEvent: { event } }) => (event.startsWith("project:") ? projects?.pick(event.slice(8)) : menu.find((item) => item.id === event)?.run())}
              >
                <View accessible accessibilityRole="button" accessibilityLabel="Share" style={buttonStyle}><Glyph icon={Share} /></View>
              </MenuView>
            )}
          </Floating>
        </>
      )}
      {rail && front && <DuoBar key={barLayout} actions={items} pick={press} onReady={setReady} />}
    </View>
  );
}

const buttonStyle: ViewStyle = { width: BUTTON, height: BUTTON, borderRadius: BUTTON / 2, alignItems: "center", justifyContent: "center" };

function Glyph({ icon: Icon, on }: { icon: LucideIcon; on?: boolean }) {
  const { colors } = useTheme();
  return <Icon size={20} color={on ? colors.onPrimary : colors.ink} strokeWidth={2.1} />;
}

/** Nearly solid, so it reads over a light page and a dark one. */
function Floating({ style, children }: { style: ViewStyle; children: ReactNode }) {
  const theme = useTheme();
  const { colors } = theme;
  return (
    <View style={[{ position: "absolute", flexDirection: "row", borderRadius: BUTTON / 2 + 1, backgroundColor: tint(colors.surface, 0.94), borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }, lift(theme, 2), style]}>
      {children}
    </View>
  );
}

/** A short word over the page, in the middle. */
function Pill({ top, bottom, children }: { top?: number; bottom?: number; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: space.md, right: space.md, top, bottom, alignItems: "center" }}>
      <View style={[{ borderRadius: 22, backgroundColor: theme.colors.ink }, lift(theme, 2)]}>{children}</View>
    </View>
  );
}

/** A page on a screen of its own. With a fold it stays on one side of it. */
export function PageRoute({ id }: { id: string }) {
  const { colors } = useTheme();
  const box = useFaceWindow();
  const focused = useIsFocused();
  const area = pageArea(box, faceLayout(box, undefined, I18nManager.isRTL), box.shape.duo);
  useBackLayer("route", leaveFacePage, focused);
  const { left, width } = place(area.rect, box.width, I18nManager.isRTL);
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }} onAccessibilityEscape={() => { leaveFacePage(); return true; }}>
      <View style={{ position: "absolute", left, width, top: 0, ...(area.below ? { height: area.rect.height } : { bottom: 0 }) }}>
        <PageView id={id} close={leaveFacePage} area={area} front chatFits={box.shape.duo && !box.shape.fold && worksBeside(box)} />
      </View>
    </View>
  );
}
