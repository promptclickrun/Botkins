// Face Home for a phone that is paired but holds nothing of its computer (#1416): what it says for each
// state of the link, what it offers, and that it gives way once a sync arrives, however late.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import type { LinkState } from "../src/link/client";
import { LAUNCH_TIMEOUT_MS, LINK_BANNER_GRACE_MS, launchHolds, linkBanner } from "../src/state/launch";
import { mount, phoneModule } from "./render-phone";

type App = { link: LinkState; synced: boolean; hydrated: boolean; pairing: { name: string }; hostedDemo: boolean; bots: { id: string; hidden?: boolean }[]; connectingForMs: number; homeScreen?: "primary" | "faces" | "bots"; primary?: "away" | "missing" | "ok" };

async function open(t: TestContext, start: Partial<App>) {
  const calls: string[] = [];
  const useApp = create<App>(() => ({ link: "connecting", synced: false, hydrated: false, pairing: { name: "Studio Mac" }, hostedDemo: false, bots: [], connectingForMs: 0, ...start }));
  const colors = new Proxy({}, { get: (_, key) => String(key) });
  const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 };
  const useTheme = () => ({ colors, dark: true });
  const useShape = () => ({ left: 0, right: 0, margins: {}, viewport: { insets: { top: 59, bottom: 34, left: 0, right: 0 } } });
  const router = { push: (path: string) => calls.push(path) };
  const native = { View: "View", ScrollView: "ScrollView", ActivityIndicator: "Spinner", RefreshControl: "Refresh", useWindowDimensions: () => ({ width: 390, height: 844 }) };
  // The banner every page has, drawn for real.
  const { LinkBanner, Loading } = phoneModule("../src/ui/Screen", {
    "expo-router": { router, Stack: { Screen: "Screen" } }, "expo-router/react-navigation": { HeaderHeightContext: {} },
    "lucide-react-native": { CloudOff: "CloudOff", RefreshCw: "RefreshCw", X: "X" }, "react-native": native,
    "react-native-keyboard-controller": {}, "react-native-safe-area-context": {}, "@/features/face/navigation": {},
    "./useShape": { useShape }, "./FaceHeader": {}, "./List": {}, "./Backdrop": {}, "./backHandler": {}, "./Glass": {}, "./LoadingGrid": { LoadingGrid: "LoadingGrid" },
    "./Tap": { Tap: "Tap" }, "./Text": { T: "T" }, "./theme": { radius: { md: 12 }, space, useTheme, slopFor: () => 0 },
    "@/state/appUpdate": { useRestarting: () => null }, "@/state/link": { wake: () => calls.push("wake") }, "@/state/prefs": {}, "@/state/store": { useApp },
    "@/state/launch": { LINK_BANNER_GRACE_MS, linkBanner }, "@/state/useLaunchTiming": { useConnectingFor: () => useApp((s) => s.connectingForMs) },
  });
  const connecting = phoneModule("../src/features/face/FaceConnecting", {
    "expo-router": { router, Stack: { Screen: "Screen" } }, "lucide-react-native": { QrCode: "QrCode" }, "react-native": native,
    "@/features/bots/FaceScroll": { useFaceInsets: () => ({ paddingLeft: 20, paddingRight: 20, paddingBottom: 58 }) },
    "@/state/appUpdate": { useRestarting: () => null }, "@/state/store": { useApp },
    "@/ui": { Button: "Button", LinkBanner, Loading, radius: { md: 12 }, space, T: "T", useShape, useTheme }, "./FacePage": { FacePage: "FacePage" },
  });
  const { default: Face } = phoneModule("../src/app/face", {
    "expo-router": { Stack: { Screen: "Screen" } }, "@/features/bots/BotsPage": { default: "BotsPage", __esModule: true },
    "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => useApp((s) => pick({ homeScreen: s.homeScreen })) }, "@/ui": { useTheme },
    "@/features/face/FaceConnecting": connecting, "@/features/face/FaceHome": { default: "FaceHome", __esModule: true }, "@/features/home/Home": { default: "Home", __esModule: true },
    "@/features/bots/primary": { usePrimary: () => ({ status: { kind: useApp(s => s.primary) } }) },
    "@/features/home/BotHome": { default: "BotHome", __esModule: true },
    "@/features/home/useWorkAccess": { useWorkAccess: () => (id: string) => ({ view: true, viewChats: true, chat: id !== "read-only", createChat: id !== "read-only" }) },
    "@/state/hooks": { useBots: () => useApp((s) => s.bots), useReady: () => useApp((s) => s.synced || s.hydrated) },
  });
  const screen = await mount(el(Face));
  t.after(screen.unmount);
  const root = screen.root.root;
  const all = (type: string) => root.findAllByType(type as never);
  return {
    calls, all, set: (next: Partial<App>) => act(async () => useApp.setState(next)),
    text: () => all("T").flatMap((node) => node.props.children).join(" | "),
    press: (label: RegExp) => act(async () => {
      const button = [...all("Button"), ...all("Tap")].find((node) => label.test(node.props.title ?? node.findAllByType("T" as never).map((line) => line.props.children).join(" ")));
      assert.ok(button, "no button " + label);
      button.props.onPress();
    }),
  };
}

test("while it connects, the page has its menu and a centered loader, and says so at once", async (t) => {
  const page = await open(t, {});
  const frame = page.all("FacePage")[0]!;
  assert.equal(frame.props.back, false, "the menu, not Back");
  assert.equal(page.all("LoadingGrid").length, 1);
  const body = page.all("ScrollView")[0]!.props.contentContainerStyle;
  assert.deepEqual([body.flexGrow, body.justifyContent, body.paddingBottom], [1, "center", 58], "centered, clear of the safe area");
  // Nothing else is on the page, so it doesn't wait out the grace period other pages give a quick connect.
  assert.match(page.text(), /Connecting to Studio Mac…/);
  await page.press(/Connecting/);
  assert.deepEqual(page.calls, ["wake"]);
});

test("a computer that can't be reached: why that may be, Retry, and pairing again", async (t) => {
  const page = await open(t, { link: "offline" });
  assert.match(page.text(), /Can't reach Studio Mac/);
  assert.match(page.text(), /asleep or offline/);
  assert.equal(page.all("LoadingGrid").length, 0);
  await page.press(/Retry/);
  await page.press(/^Pair again$/);
  assert.deepEqual(page.calls, ["wake", "/pair/scan"]);
  // Retry shows the link as connecting again (LinkClient.wake), for about as long as the grace period.
  await page.set({ link: "connecting" });
  assert.match(page.text(), /Connecting to Studio Mac…/);
});

test("a phone that was removed is told, and can pair again", async (t) => {
  const page = await open(t, { link: "revoked" });
  assert.match(page.text(), /This phone was removed from Studio Mac/);
  assert.equal(page.all("LoadingGrid").length, 0);
  await page.press(/^Pair again$/);
  assert.deepEqual(page.calls, ["/pair/scan"]);
});

test("a sync that arrives after the launch cover gave up takes the page away", async (t) => {
  assert.equal(launchHolds({ paired: true, hydrated: false, synced: false, link: "connecting", elapsedMs: LAUNCH_TIMEOUT_MS }), false);
  const page = await open(t, { link: "offline" });
  await page.set({ link: "online", synced: true, bots: [{ id: "a" }] });
  assert.equal(page.all("FacePage").length, 0);
  assert.equal(page.all("BotHome")[0]?.props.landing, true);
  assert.equal(page.text(), "", "nothing over Home while the computer is there");
  await page.set({ bots: [] });
  assert.equal(page.all("Home").length, 1, "synced without bots: the first steps");
});

test("Home from the last session says when the computer can't be reached, with Retry", async (t) => {
  const page = await open(t, { hydrated: true, homeScreen: "faces", bots: [{ id: "a" }] });
  assert.equal(page.text(), "");
  await page.set({ link: "offline" });
  assert.equal(page.all("FaceHome").length, 1);
  assert.match(page.text(), /Can't reach Studio Mac/);
  await page.press(/Retry/);
  assert.deepEqual(page.calls, ["wake"]);
});

test("Home opens Bots on the phone and honors a change to Main chat or Faces", async (t) => {
  const { usePrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  const page = await open(t, { synced: true, link: "online", bots: [{ id: "a" }], homeScreen: usePrefs.getState().homeScreen });
  assert.equal(page.all("BotsPage").length, 1);
  await page.set({ homeScreen: "primary" });
  assert.equal(page.all("BotHome")[0]?.props.landing, true);
  assert.equal(page.all("Screen")[0]?.props.options.statusBarStyle, "light");
  await page.set({ primary: "away" });
  assert.equal(page.all("BotsPage").length, 1, "no silent switch to a different computer");
  await page.set({ primary: "missing" });
  assert.equal(page.all("BotsPage").length, 1, "offer replacement only by choice");
  await page.set({ primary: "ok", homeScreen: "bots" });
  assert.deepEqual([page.all("FaceHome").length, page.all("BotsPage").length], [0, 1]);
  // A screen keeps the options of what it showed before, and the faces set the clock's color by their first band.
  assert.deepEqual(page.all("Screen").map((node) => node.props.options), [{ statusBarStyle: "light" }], "the clock can be read on the list in the dark");
  await page.set({ homeScreen: "faces" });
  assert.deepEqual([page.all("FaceHome").length, page.all("BotsPage").length], [1, 0]);
});

test("Bots Home keeps connection recovery until a first sync and first steps for an empty roster", async (t) => {
  const page = await open(t, { link: "offline", homeScreen: "bots" });
  assert.match(page.text(), /Can't reach Studio Mac/);
  await page.set({ link: "connecting" });
  assert.equal(page.all("LoadingGrid").length, 1);
  await page.set({ synced: true, link: "online" });
  assert.deepEqual([page.all("Home").length, page.all("BotsPage").length], [1, 0]);
});

test("Bots Home can unhide the last bot and list read-only bots even when no chat can open", async (t) => {
  const page = await open(t, { synced: true, link: "online", homeScreen: "bots", bots: [{ id: "a", hidden: true }] });
  assert.equal(page.all("BotsPage").length, 1, "Hidden stays reachable");
  await page.set({ bots: [{ id: "read-only" }] });
  assert.equal(page.all("BotsPage").length, 1, "viewing a bot doesn't require starting a chat");
  for (const homeScreen of ["primary", "faces"] as const) {
    await page.set({ homeScreen });
    assert.equal(page.all("Home").length, 1, `${homeScreen} still needs a chat-capable bot`);
  }
});
