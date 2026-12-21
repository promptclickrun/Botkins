import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createContext, createElement as el } from "react";
import type { McpAppCard, McpAppView } from "../src/link/types";
import { appSurface } from "../../desktop/src/shared/statusSurface";
import { deliver } from "../src/features/chat/mcpApp";
import * as frame from "../src/ui/frame";
import { mount, phoneModule } from "./render-phone";
import { findSpills, layoutBoxes } from "./yoga-layout";

const card: McpAppCard = { id: "a", at: 1, server: "atlas", tool: "map", title: "Transit map and departure times", summary: "Instruct the reader to choose a station. Do not repeat the results." };
const view: McpAppView = {
  id: card.id, server: card.server, tool: { name: card.tool, inputSchema: {} }, input: { line: 3 },
  result: { content: [{ type: "text", text: card.summary }], structuredContent: { count: 2 }, _meta: { stations: ["North", "South"] } },
  html: "<button>Next station</button>", csp: { resourceDomains: [], connectDomains: [] },
};

// Compile the real card and bridge. Stub native controls, the status renderer and the computer.
async function render(t: TestContext, options: { rich?: boolean; supported?: boolean; visible?: boolean; load?: () => Promise<McpAppView> } = {}) {
  const MediaInView = createContext(true);
  const calls: unknown[][] = [], scripts: string[] = [];
  const prompts: { text: string; onPress: () => void }[][] = [], opened: string[] = [];
  const viewport = { available: 460, visible: true, online: true, serverId: "primary" };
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
    "./GifMedia": { MediaInView }, "@/ui/frame": frame, "@/state/link": { api }, "@/state/store": {},
    "@/state/hooks": { useHostCapability: (capability: string, host: string) => capability === "mcp-apps-v1" && host === viewport.serverId && options.supported !== false },
    "react-native": {
      View: "View", StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 } },
      Alert: { alert: (_title: string, _detail: string, buttons: typeof prompts[number]) => prompts.push(buttons) },
      Linking: { openURL: async (url: string) => opened.push(url) },
    },
    "react-native-webview": { WebView: "WebView" },
    "@/ui": {
      T: "T", Tap: "Tap", LoadingGrid: "LoadingGrid", useTheme: () => ({ colors: {} }),
      radius: { lg: 20, sm: 10 }, space: { sm: 8, md: 12 },
    },
    "./A2uiSurface": { A2uiSurface: ({ surface }: { surface: ReturnType<typeof appSurface> }) =>
      el("View", {}, surface.components.map((c: any) => (c.text || c.label) && el("T", { key: c.id }, c.text || c.label))) },
  });
  const row = (visible: boolean, item = card) => el(McpAppViewport, { ...viewport },
    el(MediaInView.Provider, { value: visible }, el(Card, { card: item, chatId: "chat", rich: options.rich ?? true })));
  const { root, unmount } = await mount(row(options.visible ?? true), {
    createNodeMock: node => node.type === "WebView" ? { injectJavaScript: (js: string) => scripts.push(js) } : null,
  });
  t.after(unmount);
  const web = () => root.root.findByType("WebView" as any);
  const send = (method: string, params = {}, id?: number) => act(async () => {
    web().props.onMessage({ nativeEvent: { data: JSON.stringify({ jsonrpc: "2.0", method, params, id }) } });
  });
  const words = () => root.root.findAllByType("T" as any).flatMap(n => n.children);
  const update = (visible: boolean, item = card) => act(async () => root.update(row(visible, item)));
  const press = () => act(async () => root.root.findByType("Tap" as any).props.onPress());
  return { root, viewport, web, send, calls, scripts, words, update, press, prompts, opened };
}

test("a saved app is interactive in the feed without opening a sheet or printing model text", async t => {
  const { calls, web, send, words, scripts } = await render(t);
  assert.deepEqual(calls, [["view", "chat", "a", { html: true }]]);
  assert.match(web().props.source.html, /Next station/);
  await send("ui/notifications/initialized");
  assert.equal(words().filter(text => text === card.title).length, 1);
  assert.ok(!words().includes(card.summary));
  assert.deepEqual(scripts, [deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: view.input } }),
    deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: view.result })]);
});

test("legacy card summaries never appear in either client's app status or fallback", () => {
  for (const failed of [true, false]) {
    const status = appSurface({ ...card, server: card.title }, failed);
    assert.equal(status.components.filter(c => "text" in c && c.text === card.title).length, 1);
    assert.ok(!JSON.stringify(status).includes(card.summary));
  }
});

test("expand and fold resize the same WebView, with scrolling confined to expanded mode", async t => {
  const { root, viewport, web, calls, scripts, send, update, press } = await render(t);
  await send("ui/notifications/initialized");
  await send("ui/notifications/size-changed", { height: 99_999 });
  const original = web(), source = original.props.source;
  for (const [width, available] of [[280, 460], [580, 660], [310, 240], [280, 160]]) {
    viewport.available = available;
    await update(true);
    const measure = async () => {
      const tree = root.toJSON();
      assert.ok(tree && !Array.isArray(tree));
      const boxes = await layoutBoxes({ type: "View", props: {}, children: [tree] }, width, 1200);
      assert.ok(boxes[1].height <= available, `whole card ${boxes[1].height} exceeds ${available}pt`);
      const frame = boxes[boxes.findIndex(b => b.label.endsWith(":WebView")) - 1];
      assert.ok(frame.height > 0 && frame.y + frame.height <= available);
      return frame.height;
    };
    const compact = await measure();
    assert.ok(compact <= available * 0.65, `bounded inline height: ${compact} of ${available}`);
    assert.equal(web().props.scrollEnabled, false);
    assert.deepEqual(await findSpills(root.toJSON(), width), []);
    await press();
    assert.ok((await measure()) > compact);
    assert.ok(web().props.scrollEnabled && web().props.nestedScrollEnabled);
    assert.deepEqual(await findSpills(root.toJSON(), width), []);
    await press();
    assert.equal(await measure(), compact);
    assert.equal(web(), original);
    assert.equal(web().props.source, source);
    await send("ui/notifications/initialized");
  }
  assert.equal(scripts.length, 2, "one delivery of the saved input and result");
  assert.deepEqual(calls, [["view", "chat", "a", { html: true }]]);
});

test("offscreen rows wait, retained rows preserve input, and recycled rows discard the old page", async t => {
  const { calls, update, send, web, root } = await render(t, { visible: false });
  assert.deepEqual(calls, []);
  await update(true);
  await send("ui/notifications/initialized");
  const first = web();
  await update(false);
  await send("tools/call", { name: "refresh" }, 1);
  await update(true);
  assert.equal(web(), first);
  assert.equal(calls.length, 1);
  await update(false, { ...card, id: "b" });
  assert.equal(root.root.findAllByType("WebView" as any).length, 0);
  assert.equal(calls.length, 1);
});

test("unsupported, offline and failed apps show one status without launching the app or printing errors", async t => {
  for (const option of [{ rich: false }, { supported: false }, { load: async () => ({ ...view, html: "  " }) },
    { load: async () => { throw Error(card.summary); } }]) {
    const { words, root, calls } = await render(t, option);
    assert.deepEqual(words(), [card.title, card.server, "View unavailable"]);
    assert.equal(root.root.findAllByType("WebView" as any).length, 0);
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
    const { words, web, root, send } = await render(t);
    if (failure === "timeout") await act(async () => t.mock.timers.tick(20_001));
    else {
      await send("ui/notifications/initialized");
      await act(async () => web().props[failure]());
    }
    assert.deepEqual(words(), [card.title, card.server, "View unavailable"]);
    assert.equal(root.root.findAllByType("WebView" as any).length, 0);
  }
});

test("approval stays bound to the page through expansion, Android alert blur and row replacement", async t => {
  const { web, send, prompts, opened, calls, press, viewport, update } = await render(t);
  await send("ui/notifications/initialized");
  assert.equal(web().props.allowFileAccess, false);
  assert.equal(web().props.incognito, true);
  assert.equal(web().props.onShouldStartLoadWithRequest({ url: "https://other.example/" }), false);
  await send("ui/open-link", { url: "file:///test" }, 1);
  assert.equal(prompts.length, 0);
  await send("ui/open-link", { url: "https://transit.example/" }, 2);
  prompts.shift()![0].onPress();
  await press();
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
