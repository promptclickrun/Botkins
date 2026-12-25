import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createContext, createElement as el, type ReactNode } from "react";
import type { McpAppCard, McpAppView } from "../src/link/types";
import { appSurface, repeatsName } from "../../desktop/src/shared/statusSurface";
import { deliver, MCP_APP_SCRIPTS } from "../src/features/chat/mcpApp";
import { useMcpStage } from "../src/features/chat/mcpStage";
import * as cover from "../src/ui/cover";
import * as frame from "../src/ui/frame";
import { mount, phoneModule } from "./render-phone";
import { findSpills, layoutBoxes } from "./yoga-layout";

const card: McpAppCard = { id: "a", at: 1, server: "atlas", tool: "map", title: "Transit map and departure times", summary: "Instruct the reader to choose a station. Do not repeat the results." };
const view: McpAppView = {
  id: card.id, server: card.server, tool: { name: card.tool, inputSchema: {} }, input: { line: 3 },
  result: { content: [{ type: "text", text: card.summary }], structuredContent: { count: 2 }, _meta: { stations: ["North", "South"] } },
  html: "<button>Next station</button>", csp: { resourceDomains: [], connectDomains: [] },
};
// A search's result, shaped as real ones are: the list is only in `_meta`, with markup in its words.
const found: McpAppView = {
  ...view,
  result: {
    content: [{ type: "text", text: "Found 7 results. Tell the person to click +." }],
    structuredContent: { summary: "Found 7 results." },
    _meta: { structuredContent: { query: "routes", items: Array.from({ length: 7 }, (_, index) => ({
      title: `Route guide ${index + 1}`, url: `https://www.transit.example/guide/${index + 1}`,
      description: "Times for the <strong>north line</strong> &amp; the harbor.",
    })) } },
  },
};
const APP = `from ${card.server}`;
const motion = {
  FaceCover: cover.FaceCover,
  useSeen: (_ref: unknown, enabled = true) => {
    const covered = cover.useModalCovered(enabled), part = cover.useUnseen();
    return enabled && !covered && !part.covered && !part.hidden;
  },
};
const CAP = 257; // 56% of the 460 points of room.

type Options = { rich?: boolean; supported?: boolean; visible?: boolean; quiet?: boolean; scale?: number; os?: "ios" | "android"; load?: () => Promise<McpAppView> };
// Compile the real card, bridge and stage store. Stub native controls, the status renderer and the computer.
async function render(t: TestContext, options: Options = {}) {
  useMcpStage.setState({ open: {}, room: {} });
  const MediaInView = createContext(true);
  const calls: unknown[][] = [], scripts: string[] = [];
  const prompts: { text: string; onPress: () => void }[][] = [], opened: string[] = [], browsed: string[] = [];
  const viewport = { available: 460, visible: true, online: true, serverId: "primary", stage: "stage" };
  const api = {
    "mcpApps.view": async (...args: unknown[]) => { calls.push(["view", ...args]); return options.load ? options.load() : view; },
    "mcpApps.callTool": async (...args: unknown[]) => {
      calls.push(["tool", ...args]);
      if (args[2] === "pin" && !args[4]) return { needsApproval: { server: "atlas", title: "Pin station", approvalId: "ticket" } };
      return { result: { content: [] } };
    },
    "mcpApps.readResource": async (...args: unknown[]) => { calls.push(["read", ...args]); return { contents: [] }; },
  };
  const { McpAppCard: Card, McpAppViewport } = phoneModule("../src/features/chat/McpAppCard", {
    "./GifMedia": { MediaInView }, "@/ui/frame": frame, "@/state/link": { api }, "@/state/store": {}, "@/ui/faceMotion": motion,
    "@/state/hooks": { useHostCapability: (capability: string, host: string) => capability === "mcp-apps-v1" && host === viewport.serverId && options.supported !== false },
    "react-native": {
      View: "View", StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } },
      Alert: { alert: (_title: string, _detail: string, buttons: typeof prompts[number]) => prompts.push(buttons) },
      Linking: { openURL: async (url: string) => opened.push(url) },
      Keyboard: { dismiss: () => {} },
    },
    "react-native-webview": { WebView: "WebView" },
    "react-native-teleport": { Portal: ({ hostName, children }: { hostName?: string; children: ReactNode }) => el("View", { testID: "portal", hostName }, children) },
    "expo-linear-gradient": { LinearGradient: "LinearGradient" },
    "lucide-react-native": { AppWindow: "Icon", Maximize2: "Icon", X: "Icon" },
    "@/ui/LinkHold": { openLink: (url: string) => browsed.push(url) },
    "@/ui": {
      T: (props: Record<string, unknown>) => el("T", { ...props, ...(options.scale && { style: [props.style, { fontSize: 14 * options.scale, lineHeight: 20 * options.scale }] }) }),
      Tap: "Tap", LoadingGrid: "LoadingGrid", useTheme: () => ({ colors: {} }),
      radius: { lg: 20, sm: 10, pill: 999 }, space: { xs: 4, sm: 8, md: 12 },
    },
    "./A2uiSurface": { A2uiSurface: ({ surface }: { surface: ReturnType<typeof appSurface> }) =>
      el("View", {}, surface.components.map((c: any) => (c.text || c.label) && el("T", { key: c.id }, c.text || c.label))) },
  }, options.os);
  const shownCard = { ...card, ...(options.quiet && { quiet: true }) };
  const chat = { scrolledAway: false, resting: false };
  /** Something else that moves in the chat. */
  const Beside = () => {
    chat.resting = cover.useModalCovered();
    return null;
  };
  const row = (visible: boolean, item: McpAppCard = shownCard) => el(McpAppViewport, { ...viewport },
    el(Beside), el(cover.Unseen, { covered: chat.scrolledAway }, el(MediaInView.Provider, { value: visible }, el(Card, { card: item, chatId: "chat", rich: options.rich ?? true }))));
  const { root, unmount } = await mount(row(options.visible ?? true), {
    createNodeMock: node => node.type === "WebView" ? { injectJavaScript: (js: string) => scripts.push(js) } : null,
  });
  t.after(unmount);
  const all = (type: string) => root.root.findAllByType(type as any);
  const web = () => root.root.findByType("WebView" as any);
  const send = (method: string, params = {}, id?: number) => act(async () => {
    web().props.onMessage({ nativeEvent: { data: JSON.stringify({ jsonrpc: "2.0", method, params, id }) } });
  });
  /** What the host handed the page. */
  const told = () => scripts.filter(js => js.startsWith("window.__botkinsMcp(")).map(js => JSON.parse(JSON.parse(js.slice("window.__botkinsMcp(".length, -");true;".length))));
  const context = () => told().reduce((now, message) => Object.assign(now, message.result?.hostContext, message.method === "ui/notifications/host-context-changed" && message.params), {} as any);
  const words = () => all("T").flatMap(n => n.children).filter((child): child is string => typeof child === "string");
  const update = (visible: boolean, item?: McpAppCard) => act(async () => root.update(row(visible, item)));
  const taps = (label: string | RegExp) => all("Tap").filter(tap => typeof label === "string" ? tap.props.accessibilityLabel === label : label.test(tap.props.accessibilityLabel ?? ""));
  const press = (label: string | RegExp) => act(async () => { assert.equal(taps(label).length, 1, `one button ${label}`); await taps(label)[0].props.onPress(); });
  const openApp = () => press(`Open ${card.title}`);
  const closeApp = () => press(`Close ${card.title}`);
  const layout = (width: number, height: number) => act(async () => {
    root.root.findAll(node => node.type === ("View" as any) && !!node.props.onLayout)[0].props.onLayout({ nativeEvent: { layout: { width, height } } });
  });
  /** A finger on the page: down, `moved` points along, then up (or taken by the chat's scroll). */
  const touch = (moved = 0, taken = false) => act(async () => {
    const box = root.root.findAll(node => node.type === ("View" as any) && !!node.props.onTouchStart)[0].props;
    box.onTouchStart({ nativeEvent: { pageX: 40, pageY: 300 } });
    if (taken) box.onTouchCancel();
    box.onTouchEnd({ nativeEvent: { pageX: 40, pageY: 300 - moved } });
  });
  const size = (height: number) => send("ui/notifications/size-changed", { height });
  const measure = (height: number, hidden: number) => send("botkins/measure", { height, hidden });
  /** The height the chat gives the page: its placeholder while full screen. */
  const slot = () => root.root.find(node => node.type === ("View" as any) && node.props.style?.overflow === "hidden").props.style.height;
  const portal = () => root.root.find(node => node.type === ("View" as any) && node.props.testID === "portal").props.hostName;
  const faded = () => taps(`More of ${card.title}. Open app`).length === 1;
  const start = async () => {
    await layout(340, CAP);
    await send("ui/initialize", { appCapabilities: {} }, 100);
    await send("ui/notifications/initialized");
  };
  /** Whether the page was last told it can be seen. */
  const shown = () => scripts.filter(js => js.includes("__botkinsShown")).at(-1)?.includes("(true)");
  return { chat, shown, root, viewport, web, send, calls, scripts, told, context, words, update, press, taps, touch, openApp, closeApp, prompts, opened, browsed, layout, size, measure, slot, portal, faded, start, all };
}

test("a saved app is interactive in the feed, with one slim header and no model text", async t => {
  const { calls, web, words, told, context, start } = await render(t);
  assert.deepEqual(calls, [["view", "chat", "a", { html: true }]]);
  assert.match(web().props.source.html, /Next station/);
  assert.match(web().props.injectedJavaScriptBeforeContentLoaded, /__botkinsMcp[\s\S]*__botkinsInline/);
  await start();
  assert.deepEqual(words().filter(word => word.trim()), [card.title, "  atlas", "Open app"]);
  assert.deepEqual(context().availableDisplayModes, ["inline", "fullscreen"]);
  assert.deepEqual(context().containerDimensions, { width: 340, maxHeight: CAP });
  assert.deepEqual(context().safeAreaInsets, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(told().filter(message => message.method?.startsWith("ui/notifications/tool")).map(message => message.params), [{ arguments: view.input }, view.result]);
  assert.ok(web().props.accessibilityLabel.endsWith(APP));
});

// Android may inject a script after the page's own has run (#1427), so there the host's scripts are part of the page.
test("Android has the host's scripts in the page's head, and iPhone has them injected", async t => {
  const ios = (await render(t, { os: "ios" })).web().props;
  assert.equal(ios.injectedJavaScriptBeforeContentLoaded, MCP_APP_SCRIPTS);
  assert.ok(!ios.source.html.includes("__botkinsMcp"), "iPhone's page is as it was");
  const android = (await render(t, { os: "android" })).web().props;
  assert.equal(android.injectedJavaScriptBeforeContentLoaded, undefined, "never twice in one page");
  const at = android.source.html.indexOf(MCP_APP_SCRIPTS);
  assert.ok(at > 0 && at < android.source.html.indexOf(view.html), "before anything of the view's");
});

test("a server name that repeats the title is not a second line, and summaries never appear", () => {
  for (const [server, title] of [["BraveSearch", "Brave Web Search"], ["brave-search MCP server", "Brave Search"], ["Home Assistant", "HomeAssistant"], ["clock", "Clock"]])
    assert.ok(repeatsName(server, title), `${server} under ${title}`);
  for (const [server, title] of [["atlas", card.title], ["Excalidraw", "Draw Diagram"], ["clock", "Get Time"]]) assert.ok(!repeatsName(server, title));
  for (const failed of [true, false]) {
    const status = appSurface({ ...card, server: card.title }, failed);
    assert.equal(status.components.filter(c => "text" in c && c.text === card.title).length, 1);
    assert.ok(!JSON.stringify(status).includes(card.summary));
  }
});

test("a page that sizes itself to the frame shows whole, and says when it clips inside that size", async t => {
  const { size, measure, slot, faded, start, web, context, update, viewport, layout } = await render(t);
  await start();
  await size(CAP);
  await measure(CAP, 0);
  assert.equal(slot(), CAP);
  assert.equal(faded(), false);
  assert.equal(web().props.scrollEnabled, false, "the chat keeps the swipe");
  await measure(CAP, 90); // It reports the room it was given while more of it is out of view.
  assert.equal(faded(), true);
  // A fold, a turn or a larger text size changes the room and the width: the page is told.
  viewport.available = 300;
  await update(true);
  await layout(280, 168);
  assert.deepEqual(context().containerDimensions, { width: 280, maxHeight: 168 });
  assert.equal(slot(), 168);
});

test("a page that grows is followed up to the cap, then faded with one tap to full screen", async t => {
  const { size, slot, faded, start, press, portal } = await render(t);
  await start();
  for (const height of [100, 180]) {
    await size(height);
    assert.equal(slot(), height);
    assert.equal(faded(), false);
  }
  await size(1200);
  assert.equal(slot(), CAP);
  assert.equal(faded(), true);
  await press(`More of ${card.title}. Open app`);
  assert.equal(portal(), "stage");
});

test("a page that never reports a size keeps the frame and is measured", async t => {
  const { measure, slot, faded, start } = await render(t);
  await start();
  assert.equal(slot(), CAP);
  await measure(CAP, 0);
  assert.equal(faded(), false);
  await measure(CAP, 300);
  assert.equal(faded(), true);
  assert.equal(slot(), CAP);
});

test("full screen moves the same page over the chat, keeps clear of its edges, and comes back", async t => {
  const { web, send, size, slot, portal, start, told, context, scripts, openApp, closeApp, taps, touch, layout, root } = await render(t);
  await start();
  await size(180);
  const original = web(), source = original.props.source;
  // The page's own button.
  await touch();
  await send("ui/request-display-mode", { mode: "fullscreen" }, 7);
  assert.deepEqual(told().find(message => message.id === 7).result, { mode: "fullscreen" });
  await layout(390, 700);
  assert.equal(portal(), "stage");
  assert.equal(slot(), 180, "its place in the chat is held, so the chat doesn't move");
  assert.equal(context().displayMode, "fullscreen");
  assert.deepEqual(context().containerDimensions, { width: 390, height: 700 });
  assert.ok(web().props.scrollEnabled && web().props.nestedScrollEnabled);
  assert.equal(scripts.at(-1 - [...scripts].reverse().findIndex(js => js.includes("__botkinsInline")))!.includes("__botkinsInline(false)"), true);
  await act(async () => useMcpStage.setState({ room: { stage: { top: 59, right: 0, bottom: 336, left: 0 } } }));
  const sheet = root.root.find(node => node.type === ("View" as any) && node.props.accessibilityViewIsModal === true);
  assert.equal(Object.assign({}, ...sheet.props.style).paddingTop, 59);
  assert.equal(Object.assign({}, ...sheet.props.style).paddingBottom, 336, "the keyboard");
  await size(2000);
  assert.equal(slot(), 180, "full screen sizes say nothing about the chat");
  await send("ui/request-display-mode", { mode: "inline" }, 8);
  await layout(340, 180);
  assert.equal(portal(), undefined);
  assert.equal(context().displayMode, "inline");
  assert.deepEqual(context().containerDimensions, { width: 340, maxHeight: CAP });
  assert.equal(web().props.scrollEnabled, false);
  for (let turn = 0; turn < 10; turn++) {
    await openApp();
    assert.equal(taps(`Close ${card.title}`).length, 1);
    await closeApp();
  }
  assert.ok(web() === original);
  assert.ok(web().props.source === source);
  assert.equal(slot(), 180);
  assert.equal(told().filter(message => message.method === "ui/notifications/tool-input").length, 1, "the page was never loaded again");
});

test("a page can't open itself over the chat: only after the person has tapped it", async t => {
  const { send, told, portal, start, touch } = await render(t);
  await start();
  const ask = async (id: number) => {
    await send("ui/request-display-mode", { mode: "fullscreen" }, id);
    return told().find(message => message.id === id).result.mode;
  };
  assert.equal(await ask(7), "inline", "asked as it loaded");
  // A finger that scrolls the chat across the card is not a tap on the page.
  await touch(60);
  await touch(0, true);
  assert.deepEqual([await ask(8), portal()], ["inline", undefined]);
  await touch(3);
  assert.deepEqual([await ask(9), portal()], ["fullscreen", "stage"]);
});

test("a page rests while nobody can see it; full screen it is live and the chat under it rests", async t => {
  const { start, shown, chat, update, openApp, closeApp, web, slot } = await render(t);
  await start();
  const page = web();
  assert.equal(shown(), true);
  assert.equal(chat.resting, false);
  chat.scrolledAway = true;
  await update(false);
  assert.equal(shown(), false);
  chat.scrolledAway = false;
  await update(true);
  assert.equal(shown(), true);
  await openApp();
  assert.equal(chat.resting, true);
  chat.scrolledAway = true; // Its row under the full screen page.
  await update(false);
  assert.equal(shown(), true);
  chat.scrolledAway = false;
  await update(true);
  await closeApp();
  assert.equal(chat.resting, false);
  assert.equal(shown(), true);
  assert.ok(web() === page);
  assert.equal(slot(), CAP);
});

test("an app with no full screen of its own is enlarged without being told it is full screen", async t => {
  const { send, told, context, portal, layout, openApp } = await render(t);
  await layout(340, CAP);
  await send("ui/initialize", { appCapabilities: { availableDisplayModes: ["inline"] } }, 1);
  await send("ui/notifications/initialized");
  await send("ui/request-display-mode", { mode: "fullscreen" }, 2);
  assert.deepEqual(told().find(message => message.id === 2).result, { mode: "inline" });
  assert.equal(portal(), undefined);
  await openApp();
  await layout(390, 700);
  assert.equal(portal(), "stage");
  assert.equal(context().displayMode, "inline");
  assert.deepEqual(context().containerDimensions, { width: 390, height: 700 });
});

test("a page too tall to read whose result is links is drawn as the phone's own list", async t => {
  const { words, measure, size, slot, portal, start, web, taps, press, browsed, openApp, closeApp, faded, shown } = await render(t, { load: async () => found });
  await start();
  await size(1751);
  await measure(CAP, 1494);
  assert.equal(slot(), 0);
  assert.equal(faded(), false);
  const page = web();
  assert.ok(words().includes("Route guide 1") && words().includes("Route guide 5") && !words().includes("Route guide 6"));
  assert.ok(words().includes("transit.example"));
  assert.ok(words().includes("Times for the north line & the harbor."), "markup is read as words");
  assert.ok(!words().some(word => word.includes("click +")), "nothing said to the model is shown");
  await press("Route guide 2, transit.example");
  assert.deepEqual(browsed, ["https://www.transit.example/guide/2"]);
  assert.equal(shown(), false, "the page behind the list rests");
  await openApp();
  assert.equal(portal(), "stage");
  assert.equal(shown(), true);
  assert.ok(web() === page);
  await closeApp();
  assert.equal(shown(), false);
  assert.ok(words().includes("Route guide 1"));
  assert.ok(web() === page, "the page is kept for next time");
});

test("a short page keeps its own view even with links, and a page that fails leaves the list", async t => {
  const short = await render(t, { load: async () => found });
  await short.start();
  await short.measure(CAP, 120);
  assert.ok(!short.words().includes("Route guide 1"));
  assert.equal(short.faded(), true);
  const broken = await render(t, { load: async () => found });
  await broken.start();
  await act(async () => broken.web().props.onContentProcessDidTerminate());
  assert.ok(broken.words().includes("Route guide 1"));
  assert.equal(broken.all("WebView").length, 0);
  assert.equal(broken.taps(`Open ${card.title}`).length, 0);
});

test("a quiet card is one line that loads nothing until it is opened", async t => {
  const { words, calls, all, portal, openApp, closeApp, web, slot, send } = await render(t, { quiet: true });
  assert.deepEqual(words(), [card.title, "Open app"]);
  assert.equal(all("WebView").length, 0);
  assert.deepEqual(calls, []);
  await openApp();
  assert.deepEqual(calls, [["view", "chat", "a", { html: true }]]);
  assert.equal(portal(), "stage");
  await send("ui/notifications/initialized");
  const page = web();
  await closeApp();
  assert.equal(portal(), undefined);
  assert.equal(slot(), 0);
  await openApp();
  assert.ok(web() === page);
  assert.equal(calls.length, 1);
  const offline = await render(t, { quiet: true, supported: false });
  assert.deepEqual(offline.words(), [card.title]);
});

test("offscreen rows wait, retained rows preserve input, and recycled rows discard the old page", async t => {
  const { calls, update, send, web, all } = await render(t, { visible: false });
  assert.deepEqual(calls, []);
  await update(true);
  await send("ui/notifications/initialized");
  const first = web();
  await update(false);
  await send("tools/call", { name: "refresh" }, 1);
  await update(true);
  assert.ok(web() === first);
  assert.equal(calls.length, 1);
  await update(false, { ...card, id: "b" });
  assert.equal(all("WebView").length, 0);
  assert.equal(calls.length, 1);
});

test("a full screen page keeps working when its row is out of view, and closes when the row goes", async t => {
  const { openApp, update, send, calls } = await render(t);
  await send("ui/notifications/initialized");
  await openApp();
  await update(false);
  await send("tools/call", { name: "refresh" }, 1);
  assert.equal(calls.at(-1)![0], "tool");
  await update(false, { ...card, id: "b" });
  assert.equal(useMcpStage.getState().open.stage, undefined);
});

test("unsupported, offline and failed apps show one status without launching the app or printing errors", async t => {
  for (const option of [{ rich: false }, { supported: false }, { load: async () => ({ ...view, html: "  " }) },
    { load: async () => { throw Error(card.summary); } }]) {
    const { words, all, calls } = await render(t, option);
    assert.deepEqual(words(), [card.title, card.server, "View unavailable"]);
    assert.equal(all("WebView").length, 0);
    assert.equal(calls.length, "load" in option ? 1 : 0);
  }
  const { words, viewport, update, calls, send } = await render(t, { visible: false });
  viewport.online = false;
  await update(true);
  assert.deepEqual(words(), [card.title, card.server, "View unavailable"]);
  assert.deepEqual(calls, []);
  viewport.online = true;
  await update(true);
  await send("ui/notifications/initialized");
  assert.equal(calls.length, 1);
});

test("a stalled handshake and a terminated renderer leave no hidden live WebView", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const failure of ["timeout", "onError", "onRenderProcessGone", "onContentProcessDidTerminate"]) {
    const { words, web, all, send } = await render(t);
    if (failure === "timeout") await act(async () => t.mock.timers.tick(20_001));
    else {
      await send("ui/notifications/initialized");
      await act(async () => web().props[failure]());
    }
    assert.deepEqual(words(), [card.title, card.server, "View unavailable"]);
    assert.equal(all("WebView").length, 0);
  }
});

test("approval stays bound to the page through full screen, Android alert blur and row replacement", async t => {
  const { web, send, prompts, opened, calls, openApp, closeApp, viewport, update } = await render(t);
  await send("ui/notifications/initialized");
  assert.equal(web().props.allowFileAccess, false);
  assert.equal(web().props.incognito, true);
  assert.equal(web().props.onShouldStartLoadWithRequest({ url: "https://other.example/" }), false);
  await send("ui/open-link", { url: "file:///test" }, 1);
  assert.equal(prompts.length, 0);
  await send("ui/open-link", { url: "https://transit.example/" }, 2);
  prompts.shift()![0].onPress();
  await openApp();
  await closeApp();
  assert.deepEqual(opened, []);
  await send("resources/read", { uri: "ui://map/route" }, 3);
  assert.deepEqual(calls.at(-1), ["read", "chat", "a", "ui://map/route"]);
  const args = { station: 1 };
  await send("tools/call", { name: "pin", arguments: args }, 4);
  assert.deepEqual(calls.at(-1), ["tool", "chat", "a", "pin", args]);
  viewport.visible = false; // Android can blur the app window while the system prompt owns focus.
  await update(true);
  await act(async () => prompts.shift()![1].onPress());
  assert.deepEqual(calls.at(-1), ["tool", "chat", "a", "pin", args, { approved: true, approvalId: "ticket" }]);
  viewport.visible = true;
  await update(true);
  await send("tools/call", { name: "pin", arguments: args }, 5);
  await update(false, { ...card, id: "b" });
  await act(async () => prompts.shift()![1].onPress());
  assert.equal(calls.filter(call => call.length === 6).length, 1, "a stale prompt cannot approve a call");
});

test("a narrow Duo with large text keeps the header, the list and the quiet line inside the card", async t => {
  for (const options of [{}, { load: async () => found }, { quiet: true }] as Options[]) {
    const { root, start, measure, viewport, update } = await render(t, { ...options, scale: 1.8 });
    viewport.available = 240;
    await update(true);
    if (!options.quiet) {
      await start();
      await measure(134, 1500);
    }
    for (const width of [280, 310, 580]) assert.deepEqual(await findSpills(root.toJSON(), width), []);
    const tree = root.toJSON();
    assert.ok(tree && !Array.isArray(tree));
    const boxes = await layoutBoxes({ type: "View", props: {}, children: [tree] }, 280, 2000);
    if (!options.load) assert.ok(boxes[1].height <= 240, `the card is ${boxes[1].height} of 240 points`);
  }
});
