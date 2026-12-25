// An HTML file at full size ("page-preview-v1"): the box it gets on every device, its buttons, and that a
// fold, the keyboard or a new version never loads the open page again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, forwardRef, useImperativeHandle } from "react";
import { create } from "zustand";
import { remoteArgs as screenArgs } from "../link-host/methods.mjs";
import { pageArea, pageColor, pageSource, screenLabel, updatedNote } from "../src/features/artifacts/pages";
import { pageButtons } from "../src/features/chat/duoActions";
import { faceLayout } from "../src/features/face/layout/geometry";
import type { Artifact } from "../src/link/types";
import type { WindowBox } from "../src/ui/duoLayout";
import { FRAME_GUARD, frameInsets, framePage, frameScript, readFrameMessage } from "../src/ui/frame";
import { type NativeFoldState, shapeOf } from "../src/ui/shape";
import { mount, phoneModule } from "./render-phone";

function windowOf(width: number, height: number, insets: WindowBox["insets"], fold?: { x: number; y: number; width: number; height: number }): WindowBox {
  const native = { hinge: fold ? "partial" : "open", fold: fold ?? null, window: { width, height } } as NativeFoldState;
  return { width, height, insets, shape: shapeOf({ width, height, insets, native }) };
}

test("the page has the whole width, ends over the home indicator, and stays on one side of a fold", () => {
  const phone = windowOf(393, 852, { top: 59, bottom: 34, left: 0, right: 0 });
  assert.deepEqual(pageArea(phone, faceLayout(phone), false), { rect: { x: 0, y: 0, width: 393, height: 852 }, top: 59, foot: 34, below: 0 });
  // The rail's own top room (22 points no one sees) is not charged to the page.
  const folded = windowOf(466, 678, { top: 22, bottom: 21, left: 0, right: 84 });
  assert.deepEqual(pageArea(folded, faceLayout(folded), true), { rect: { x: 0, y: 0, width: 382, height: 678 }, top: 0, foot: 21, below: 0 });
  const open = windowOf(951, 669, { top: 0, bottom: 21, left: 0, right: 84 });
  assert.equal(pageArea(open, faceLayout(open), true).rect.width, 867);
  const beside = pageArea(open, faceLayout(open, "document"), true).rect;
  assert.ok(beside.x > 0 && beside.x + beside.width === 867);
  const book = windowOf(951, 669, { top: 0, bottom: 21, left: 0, right: 84 }, { x: 465, y: 0, width: 21, height: 669 });
  assert.deepEqual(pageArea(book, faceLayout(book), true).rect, { x: 486, y: 0, width: 381, height: 669 });
  // Tabletop: the page is above the fold, so a keyboard under it takes nothing from it.
  const table = windowOf(669, 951, { top: 0, bottom: 21, left: 0, right: 0 }, { x: 0, y: 465, width: 669, height: 21 });
  assert.deepEqual(pageArea(table, faceLayout(table), true), { rect: { x: 0, y: 0, width: 669, height: 465 }, top: 0, foot: 0, below: 486 });
});

test("a device says what it is", () => {
  const at = (more: object) => screenLabel({ ios: true, tablet: false, duo: false, width: 393, height: 852, folded: false, ...more });
  assert.equal(at({}), "iPhone");
  assert.equal(at({ tablet: true }), "iPad");
  assert.equal(at({ duo: true, width: 466, height: 678 }), "iPhone Duo folded");
  assert.equal(at({ duo: true, width: 669, height: 951 }), "iPhone Duo open");
  assert.equal(at({ duo: true, width: 951, height: 669, folded: true }), "iPhone Duo half open");
  assert.equal(at({ ios: false }), "Android phone");
  assert.equal(at({ ios: false, tablet: true }), "Android tablet");
});

test("the source shortens files written into the page and stays readable", () => {
  const picture = "data:image/png;base64," + "A".repeat(3 * 1024 * 1024);
  const { text, cut } = pageSource('<img src="' + picture + '"><p>Hi</p>');
  assert.equal(text, '<img src="data:image/png;base64,…3 MB"><p>Hi</p>');
  assert.equal(cut, false);
  assert.equal(pageSource('<a href="data:text/plain,short">x</a>').text, '<a href="data:text/plain,short">x</a>');
  assert.deepEqual([pageSource("x".repeat(600_000)).text.length, pageSource("x".repeat(600_000)).cut], [512 * 1024, true]);
});

test("a new version is named, and the same number again is not", () => {
  assert.equal(updatedNote(2, 3), "Updated to version 3");
  assert.equal(updatedNote(3, 3), "Page updated");
  assert.equal(updatedNote(undefined, undefined), "Page updated");
});

test("the page tells its color, and is told new room without a new document", () => {
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "background", color: "rgb(253, 250, 244)" })), { type: "background", color: "rgb(253, 250, 244)" });
  assert.equal(readFrameMessage(JSON.stringify({ botkins: 1, type: "background", color: "url(x)" })), null);
  assert.equal(pageColor("rgb(253, 250, 244)"), "#fdfaf4");
  assert.equal(pageColor("rgba(0, 0, 0, 0)"), undefined);
  const page = framePage("<p>x</p>", null, { mode: "light", colors: {} }, { fill: true, top: 60 });
  assert.ok(page.includes('<style id="botkins-insets">' + frameInsets(60) + "</style>"));
  assert.match(frameScript({ type: "insets", css: frameInsets(0, 20) }), /"type":"insets"/);
});

test("the system's bar has every button it has room for", () => {
  const keys = (options: Partial<Parameters<typeof pageButtons>[0]>) => pageButtons({ code: false, versions: true, slots: 7, ...options }).map((item) => item.key.slice(5));
  assert.deepEqual(keys({ split: false }), ["close", "code", "versions", "share", "split"]);
  assert.deepEqual(keys({ versions: false }), ["close", "code", "share"]);
  assert.deepEqual(keys({ slots: 3 }), ["close", "code", "share"]);
  assert.equal(pageButtons({ code: true, versions: false, slots: 7 })[1]!.on, "yes");
});

test("a page opens in the Duo chat in front, and waits for its chat when asked to", () => {
  const { holdBeside, keepPageFor, openChatModel, openPageBeside } = phoneModule("../src/features/face/layout/beside", { "expo-router": { router: { push() {} } } });
  const opened: object[] = [];
  const open = (page: object) => opened.push(page);
  assert.equal(openPageBeside("a"), false);
  let release = holdBeside({ chatId: "c1", open });
  assert.equal(openPageBeside("a"), false, "a tablet's chat leaves the page to its own screen");
  release();
  release = holdBeside({ chatId: "c1", open, html: true, narrow: true });
  assert.equal(openPageBeside("a"), true);
  openChatModel("c1");
  release();
  keepPageFor("c2", "b");
  holdBeside({ chatId: "c1", open, html: true })();
  holdBeside({ chatId: "c2", open, html: true })();
  holdBeside({ chatId: "c2", open, html: true })();
  assert.deepEqual(opened, [{ kind: "html", id: "a" }, { kind: "html", id: "b", beside: true }]);
});

test("the link cuts page calls to their shape", () => {
  const screen = { label: "iPhone", width: 393, height: 818, top: 111 };
  assert.deepEqual(screenArgs("artifacts.read", ["a", { offset: 0, length: 1, screen: { ...screen, more: 1 } }]), ["a", { offset: 0, length: 1, screen }]);
  assert.deepEqual(screenArgs("artifacts.read", ["a", { versions: true, offset: 3 }]), ["a", { versions: true }]);
  assert.deepEqual(screenArgs("artifacts.read", ["a", { at: 2, offset: 0, length: 9 }]), ["a", { offset: 0, length: 9, at: 2 }]);
  assert.deepEqual(screenArgs("artifacts.thumbnail", ["a", { size: 512, screen }]), ["a", { size: 512, screen }]);
  assert.throws(() => screenArgs("artifacts.read", ["a", { at: 0 }]));
  assert.throws(() => screenArgs("artifacts.read", ["a", { screen: { ...screen, width: 9 } }]));
});

// The real HtmlFrame, on a web view that records what it is told.
function htmlFrame(os: "ios" | "android", told: string[] = []) {
  const WebView = forwardRef((props: object, ref) => {
    useImperativeHandle(ref, () => ({ injectJavaScript: (script: string) => told.push(script) }));
    return el("WebView", props);
  });
  globalThis.requestAnimationFrame ??= ((run: (time: number) => void) => setTimeout(() => run(0), 0)) as never;
  globalThis.cancelAnimationFrame ??= ((id: number) => clearTimeout(id)) as never;
  return phoneModule("../src/ui/HtmlFrame.tsx", {
    "expo-router": { router: {} }, "@/features/chat/navigate": {}, "lucide-react-native": { TriangleAlert: "Icon" }, "react-native": { View: "View", Alert: {}, Linking: {}, Platform: { OS: os } },
    "react-native-webview": { WebView }, "@/state/hooks": { usePart: () => undefined }, "@/state/link": {}, "@/state/store": {},
    "./faceMotion": { useSeen: () => true }, "./frameCache": {}, "./LoadingGrid": { LoadingGrid: "Grid" }, "./Tap": { Tap: "Tap" }, "./Text": { T: "T" },
    "./theme": { radius: {}, space: {}, slopFor: () => 0, useTheme: () => theme },
  }, os).HtmlFrame;
}

// Android may inject a script after the page's own has run (#1427), so there the guard is part of the page.
test("Android has the frame's guard in the page's head, and iPhone has it injected", async (t) => {
  const draw = async (os: "ios" | "android") => {
    const screen = await mount(el(htmlFrame(os), { frame: "file:g", page: { html: "<script>theirs()</script>", data: null }, height: 480, fill: true, inset: false }));
    t.after(screen.unmount);
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    return screen.root.root.findByType("WebView" as never).props;
  };
  const ios = await draw("ios");
  assert.equal(ios.injectedJavaScriptBeforeContentLoaded, FRAME_GUARD);
  assert.ok(!ios.source.html.includes(FRAME_GUARD), "iPhone's page is as it was");
  const android = await draw("android");
  assert.equal(android.injectedJavaScriptBeforeContentLoaded, undefined);
  const html: string = android.source.html;
  assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf(FRAME_GUARD), "after the policy");
  assert.ok(html.indexOf(FRAME_GUARD) === html.indexOf("<script>") + "<script>".length, "the first script of all");
  assert.ok(html.indexOf(FRAME_GUARD) < html.indexOf("theirs()"), "before anything of the bot's");
});

test("HtmlFrame keeps its document when the room at its edges changes, and after a late error", async (t) => {
  const told: string[] = [];
  const HtmlFrame = htmlFrame("ios", told);
  const page = { html: "<p>x</p>", data: null };
  let settled = 0;
  const draw = (top: number, bottom: number) => el(HtmlFrame, { frame: "file:a", page, height: 480, fill: true, inset: false, top, bottom, onSettled: () => settled++ });
  const screen = await mount(draw(100, 0));
  t.after(screen.unmount);
  await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
  const web = () => screen.root.root.findByType("WebView" as never);
  const say = (message: object) => act(async () => web().props.onMessage({ nativeEvent: { data: JSON.stringify({ botkins: 1, ...message }) } }));
  const first = web(), source = web().props.source.html;
  await say({ type: "ready" });
  await say({ type: "size", height: 900 });
  await say({ type: "size", height: 950 });
  assert.equal(settled, 1);
  await act(async () => screen.root.update(draw(0, 21)));
  await say({ type: "error", message: "late" });
  assert.ok(web() === first, "one web view");
  assert.equal(web().props.source.html, source);
  assert.ok(told.some((script) => script.includes("--inset-bottom:21px")));
});

const theme = { dark: false, colors: { canvas: "#ffffff", surface: "#ffffff", ink: "#111111", primary: "#223366", onPrimary: "#ffffff", lineStrong: "#cccccc" } };

test("an open page is replaced in place by a new version, an older one says so, and no swipe closes it", async (t) => {
  const html: Artifact = { id: "p", botId: "b", chatId: "c", path: "/p.html", name: "Launch covers.html", kind: "file", mime: "text/html", size: 9, version: "v2", time: 1, source: "media", pageVersions: 2 };
  const useFile = create<{ current: Artifact }>(() => ({ current: html }));
  const usePickedVersions = create<Record<string, number | undefined>>(() => ({}));
  const options: Record<string, unknown> = {};
  const screens: object[] = [];
  let box = windowOf(393, 852, { top: 59, bottom: 34, left: 0, right: 0 });
  let putAway = 0;
  Object.assign(box.shape, { duo: false, hasWorkRail: false, viewport: box });
  const useKeys = create(() => ({ isVisible: false, height: 0 }));
  const icon = "Icon";
  const { PageView } = phoneModule("../src/features/artifacts/PageView.tsx", {
    "@/features/artifacts/PageView": {}, "@react-native-menu/menu": { MenuView: "MenuView" }, "expo-file-system": {}, "expo-linear-gradient": { LinearGradient: "Gradient" },
    "expo-router": { router: { push() {} }, useIsFocused: () => true, useNavigation: () => navigation },
    "expo-router/react-navigation": { NavigationRouteContext: (await import("react")).createContext({ name: "artifacts/view" }) },
    "lucide-react-native": { CircleAlert: icon, Code: icon, History: icon, Package: icon, Share: icon, X: icon },
    "react-native": { AccessibilityInfo: { announceForAccessibility() {} }, ActionSheetIOS: {}, I18nManager: {}, Keyboard: { dismiss() {} }, Platform: { OS: "ios" }, ScrollView: "ScrollView", StyleSheet: { absoluteFill: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }, hairlineWidth: 1 }, View: "View" },
    "react-native-keyboard-controller": { useKeyboardState: (pick: (state: object) => unknown) => useKeys(pick), KeyboardController: { dismiss: () => void putAway++ } },
    "@/features/chat/DuoWork": { DuoBar: "DuoBar", hasDuoBar: false }, "@/features/chat/navigate": {}, "@/features/face/layout/useFaceWindow": { useFaceWindow: () => box },
    "@/features/face/navigation": {}, "@/features/files/CodeView": { CodeView: "CodeView" }, "@/state/files": {}, "@/state/fileText": {}, "@/state/store": {},
    "@/ui": { EmptyState: "EmptyState", HtmlFrame: "HtmlFrame", Loading: "Loading", T: "T", Tap: "Tap", lift: () => ({}), space: { sm: 8, md: 12, lg: 16, xxl: 24 }, tint: (hex: string) => hex, useBackLayer() {}, useTheme: () => theme },
    "./data": {
      notePageScreen: (_id: string, screen: object) => screens.push(screen), pickVersion: (id: string, version?: number) => usePickedVersions.setState({ [id]: version }), usePickedVersions,
      readPage: async (item: Artifact, at?: number) => ({ text: at ? "old " + at : "page " + item.version, whole: true }), remembered: () => undefined,
      useArtifactFile: () => ({ online: true, current: useFile((state) => state.current), retry() {} }), usePagePreview: () => true,
    },
    "./fileActions": { errorText: String, useProjectChoices: () => null }, "./useScreenLabel": { useScreenLabel: () => "iPhone" },
  });
  const navigation = { setOptions: (next: object) => Object.assign(options, next) };
  const area = pageArea(box, faceLayout(box), false);
  const screen = await mount(el(PageView, { id: "p", close() {}, area, front: true }));
  const root = screen.root.root;
  const frames = () => root.findAllByType("HtmlFrame" as never);
  const said = () => root.findAllByType("T" as never).map((node) => node.props.children).join("|");
  const wait = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  assert.deepEqual(frames().map((node) => node.props.page.html), ["page v2"]);
  assert.equal(options.gestureEnabled, false);
  const first = frames()[0]!;

  // The box it is drawn in is told once it rests, and not the one over a keyboard.
  const boxView = root.findAll((node) => typeof node.type === "string" && !!node.props.onLayout)[0]!;
  await act(async () => boxView.props.onLayout({ nativeEvent: { layout: { width: 393, height: 818 } } }));
  await act(async () => useKeys.setState({ isVisible: true, height: 336 }));
  await act(async () => boxView.props.onLayout({ nativeEvent: { layout: { width: 393, height: 516 } } }));
  assert.equal(Object.assign({}, ...boxView.props.style).bottom, 336);
  await wait(650);
  assert.deepEqual(screens, [{ label: "iPhone", width: 393, height: 818, top: 111 }]);
  assert.ok(frames()[0] === first);
  // A fold or turn puts the keyboard away: iOS tells a wrong height for it afterwards.
  const before = putAway;
  box = windowOf(852, 393, { top: 0, bottom: 21, left: 59, right: 59 });
  await act(async () => useKeys.setState({ isVisible: true, height: 68 }));
  assert.equal(putAway, before + 1);
  assert.ok(frames()[0] === first);

  // The new version is drawn behind the old one until it is laid out.
  await act(async () => useFile.setState({ current: { ...html, version: "v3", pageVersions: 3 } }));
  assert.deepEqual(frames().map((node) => node.props.page.html), ["page v2", "page v3"]);
  assert.ok(frames()[0] === first);
  const incoming = frames()[1]!;
  await act(async () => incoming.props.onSettled());
  await wait(100);
  assert.deepEqual(frames().map((node) => node.props.page.html), ["page v3"]);
  assert.ok(frames()[0] === incoming, "the same web view, not a new one");
  assert.match(said(), /Updated to version 3/);

  await act(async () => usePickedVersions.setState({ p: 1 }));
  await act(async () => frames()[1]!.props.onSettled());
  await wait(100);
  assert.deepEqual(frames().map((node) => node.props.page.html), ["old 1"]);
  assert.match(said(), /Version 1 · Back to newest/);
  await act(async () => root.findAllByType("Tap" as never).find((node) => /Back to newest/.test(node.props.accessibilityLabel))!.props.onPress());
  assert.equal(usePickedVersions.getState().p, undefined);

  await act(async () => root.findAllByType("Tap" as never).find((node) => node.props.accessibilityLabel === "Code")!.props.onPress());
  assert.equal(root.findByType("CodeView" as never).props.text, "old 1");
  assert.ok(frames().length >= 1, "the page stays under its code");
  await screen.unmount();
  assert.equal(options.gestureEnabled, true, "the next page in this place swipes back again");
});

test("the demo computer keeps the page's versions and sends the next one", async () => {
  const { MockBackend } = await import("../link-host/mock-backend.mjs");
  const demo = new MockBackend() as unknown as { capabilities: string[]; call(method: string, args: unknown[]): Promise<any> };
  assert.ok(demo.capabilities.includes("page-preview-v1"));
  const call = (name: string, ...args: unknown[]) => demo.call(name, args);
  const { items: [page] } = await call("artifacts.resolve", { chatId: "chat-covers", paths: ["/Users/demo/Code/website/launch-covers.html"] });
  assert.equal(page.pageVersions, 3);
  const { versions } = await call("artifacts.read", page.id, { versions: true });
  assert.deepEqual(versions.map((item: { version: number }) => item.version), [3, 2, 1]);
  const text = async (options: object) => Buffer.from((await call("artifacts.read", page.id, options)).data, "base64").toString();
  assert.match(await text({ at: 1 }), /This is version 1/);
  assert.match(await text({}), /This is version 3/);
});
