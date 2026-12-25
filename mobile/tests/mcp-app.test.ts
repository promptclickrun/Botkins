// The phone's host for an MCP App's view (src/features/chat/mcpApp.ts): the MCP Apps handshake, the
// tool's input and result once, the view's calls, and the page with its policy first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { McpAppView } from "../src/link/types";
import { createMcpHost, deliver, inlineFit, MCP_APP_MEASURE, MCP_APP_REST, MCP_APP_SCRIPTS, MCP_APPS_PROTOCOL, mcpAppCsp, mcpAppPage, mcpAppUrl, resultLinks, unusable, VIEW_MAX } from "../src/features/chat/mcpApp";

const VIEW: McpAppView = {
  id: "card",
  server: "clock",
  tool: { name: "get_time", inputSchema: { properties: {} } },
  input: { zone: "UTC" },
  result: { content: [{ type: "text", text: "It is 12:00." }], structuredContent: { time: "12:00" }, _meta: { secret: "for the view" } },
  csp: { resourceDomains: ["https://cdn.clock.example", "http://plain.example"], connectDomains: ["wss://live.clock.example"] },
  html: "<!doctype html><html><head><script>/* view */</script></head><body><p>Clock</p></body></html>",
};
const CONTEXT = { theme: "light", platform: "mobile", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], deviceCapabilities: { touch: true, hover: false } } as const;

function setup() {
  const sent: Record<string, unknown>[] = [];
  const asked: string[] = [];
  const state = { height: 0, ready: 0, openLink: true, modes: [] as string[], measured: [] as number[] };
  const host = createMcpHost(
    VIEW,
    { ...CONTEXT, availableDisplayModes: [...CONTEXT.availableDisplayModes] },
    {
      callTool: async (name, args) => {
        asked.push("tool " + name + " " + JSON.stringify(args));
        if (name === "boom") throw new Error("The server is gone.");
        return { content: [{ type: "text", text: "12:01" }] };
      },
      readResource: async (uri) => (asked.push("read " + uri), { contents: [] }),
      openLink: async (url) => (asked.push("open " + url), state.openLink),
      size: (height) => (state.height = height),
      ready: () => state.ready++,
      displayMode: (mode) => (state.modes.push(mode), mode),
      measured: (height, hidden) => { state.measured = [height, hidden]; },
    },
    (message) => sent.push(message as Record<string, unknown>),
  );
  const send = (message: object) => host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return { host, sent, asked, state, send };
}

test("the handshake answers as a host, then sends the tool's input and its result once", async () => {
  const { host, sent, state, send } = setup();
  await send({ id: 1, method: "ui/initialize", params: { protocolVersion: MCP_APPS_PROTOCOL, appInfo: { name: "clock", version: "1" }, appCapabilities: {} } });
  const init = sent[0] as { id: number; result: { protocolVersion: string; hostCapabilities: Record<string, unknown>; hostContext: { theme: string; toolInfo: { tool: { name: string; inputSchema: { type: string } } } } } };
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, MCP_APPS_PROTOCOL);
  assert.deepEqual(Object.keys(init.result.hostCapabilities).sort(), ["openLinks", "serverResources", "serverTools"], "only what the phone does is offered");
  assert.equal(init.result.hostContext.toolInfo.tool.name, "get_time");
  assert.equal(init.result.hostContext.toolInfo.tool.inputSchema.type, "object");

  // Nothing about the tool goes before the view says it is initialized.
  assert.equal(sent.length, 1);
  host.context({ theme: "dark" });
  assert.equal(sent.length, 1, "a theme before the start is in the next context, not a notification");
  await send({ method: "ui/notifications/initialized", params: {} });
  await send({ method: "ui/notifications/initialized", params: {} });
  assert.deepEqual(sent.slice(1).map((message) => message.method), ["ui/notifications/tool-input", "ui/notifications/tool-result", "ui/notifications/host-context-changed"]);
  assert.deepEqual(sent[3].params, { theme: "dark" }, "a change while the view was starting still reaches it");
  assert.deepEqual((sent[1] as { params: unknown }).params, { arguments: { zone: "UTC" } });
  assert.deepEqual((sent[2] as { params: unknown }).params, VIEW.result);
  assert.equal(state.ready, 1);

  host.context({ theme: "light" });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });
  host.teardown();
  assert.equal(sent.at(-1)?.method, "ui/resource-teardown");
});

test("a view that has full screen can ask for it, and no one is switched to a mode they don't have", async () => {
  const both = setup();
  await both.send({ id: 1, method: "ui/initialize", params: { appCapabilities: {} } });
  assert.deepEqual((both.sent[0].result as { hostContext: typeof CONTEXT }).hostContext.availableDisplayModes, ["inline", "fullscreen"]);
  await both.send({ id: 2, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
  assert.deepEqual(both.sent.at(-1), { jsonrpc: "2.0", id: 2, result: { mode: "fullscreen" } });
  await both.send({ id: 3, method: "ui/request-display-mode", params: { mode: "pip" } });
  assert.deepEqual(both.sent.at(-1), { jsonrpc: "2.0", id: 3, result: { mode: "inline" } });
  assert.deepEqual(both.state.modes, ["fullscreen"]);

  const inline = setup();
  await inline.send({ id: 1, method: "ui/initialize", params: { appCapabilities: { availableDisplayModes: ["inline", "pip"] } } });
  await inline.send({ id: 2, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
  assert.deepEqual(inline.sent.at(-1), { jsonrpc: "2.0", id: 2, result: { mode: "inline" } });
  assert.equal(inline.host.supports("fullscreen"), false);
  assert.deepEqual(inline.state.modes, []);
});

test("the view is told only what changed of its room, and says how much of it is out of view", async () => {
  const { host, sent, state, send } = setup();
  host.context({ containerDimensions: { width: 340, maxHeight: 257 } });
  await send({ id: 1, method: "ui/initialize", params: {} });
  assert.deepEqual((sent[0].result as { hostContext: { containerDimensions: object } }).hostContext.containerDimensions, { width: 340, maxHeight: 257 });
  await send({ method: "ui/notifications/initialized" });
  const before = sent.length;
  host.context({ theme: "light", containerDimensions: { width: 340, maxHeight: 257 } });
  assert.equal(sent.length, before, "nothing changed");
  host.context({ theme: "light", displayMode: "fullscreen", containerDimensions: { width: 390, height: 700 } });
  assert.deepEqual(sent.at(-1)?.params, { displayMode: "fullscreen", containerDimensions: { width: 390, height: 700 } });
  await send({ method: "botkins/measure", params: { height: 257.4, hidden: 90 } });
  assert.deepEqual(state.measured, [257, 90]);
  await send({ method: "botkins/measure", params: { height: -1, hidden: 0 } });
  await send({ method: "botkins/measure", params: { height: "tall", hidden: 0 } });
  assert.deepEqual(state.measured, [257, 90]);
});

test("a frame follows the page up to its cap, and a page mostly out of view is unusable", () => {
  assert.deepEqual(inlineFit(180, undefined, 257), { frame: 180, content: 180, more: false });
  assert.deepEqual(inlineFit(1751, undefined, 257), { frame: 257, content: 1751, more: true });
  assert.deepEqual(inlineFit(undefined, undefined, 257), { frame: 257, content: 0, more: false });
  assert.deepEqual(inlineFit(257, { height: 257, hidden: 1494 }, 257), { frame: 257, content: 1751, more: true });
  assert.equal(unusable(514, 257), false);
  assert.equal(unusable(1751, 257), true);
});

test("a result's list of links is found where it is kept, and read as words only", () => {
  const item = (index: number) => ({ title: `<b>Page ${index}</b> &amp; more`, url: `https://www.site.example/${index}`, description: "A <img src=x onerror=alert(1)>line&#39;s text" });
  const expected = { url: "https://www.site.example/1", title: "Page 1 & more", site: "site.example", line: "A line's text" };
  for (const result of [
    { content: [], structuredContent: { items: [item(1), item(2)] } },
    { content: [], structuredContent: { summary: "Found." }, _meta: { structuredContent: { web: { results: [item(1), item(2)] } } } },
    { content: [{ type: "text", text: JSON.stringify([item(1), item(2)]) }] },
    { content: [{ type: "text", text: JSON.stringify(item(1)) }, { type: "text", text: JSON.stringify(item(2)) }] },
  ]) {
    const links = resultLinks(result);
    assert.equal(links.length, 2);
    assert.deepEqual(links[0], expected);
  }
  for (const result of [
    { content: [{ type: "text", text: "Two pages: https://site.example/1 and https://site.example/2" }] },
    { content: [{ type: "text", text: "{not json" }] },
    { content: [], structuredContent: { items: [item(1)] } },
    { content: [], structuredContent: { items: [{ title: "Run", url: "javascript:alert(1)" }, { title: "File", url: "file:///etc/passwd" }] } },
    { content: [], structuredContent: { stations: [{ name: "North" }, { name: "South" }] } },
    { content: [], structuredContent: { items: [item(1), item(2)] }, isError: true },
  ]) assert.deepEqual(resultLinks(result), []);
});

test("the measuring script counts what is out of view, holds inner lists in the chat and gives them back", () => {
  const sent: { params: { height: number; hidden: number } }[] = [];
  const timers: (() => void)[] = [];
  const list = { scrollHeight: 900, clientHeight: 100, style: { overflowY: "" }, scrolls: true };
  const clamped = { scrollHeight: 60, clientHeight: 30, style: { overflowY: "" }, scrolls: false };
  const window: Record<string, unknown> = { innerHeight: 250, addEventListener: () => {}, ReactNativeWebView: { postMessage: (text: string) => sent.push(JSON.parse(text)) } };
  runInNewContext(MCP_APP_MEASURE, {
    window, JSON, Math, Map, RegExp,
    document: { readyState: "complete", documentElement: { scrollHeight: 250 }, body: { getElementsByTagName: () => [clamped, list] }, addEventListener: () => {} },
    getComputedStyle: (node: typeof list) => ({ overflowY: node.style.overflowY || (node.scrolls ? "auto" : "hidden") }),
    MutationObserver: class { observe() {} },
    setTimeout: (run: () => void) => timers.push(run),
  });
  timers.shift()!();
  assert.deepEqual(sent.at(-1)!.params, { height: 250, hidden: 800 }, "a clipped line of text is not more page");
  assert.equal(list.style.overflowY, "hidden", "a swipe over it scrolls the chat");
  assert.equal(clamped.style.overflowY, "");
  (window.__botkinsInline as (inline: boolean) => void)(false);
  assert.equal(list.style.overflowY, "");
  timers.shift()!();
  assert.equal(list.style.overflowY, "", "full screen scrolls");
});

test("a page told it is out of view holds its frames, and draws them when seen again", () => {
  const frames: ((time: number) => void)[] = [];
  const styles: { textContent: string; remove: () => void }[] = [];
  const window: Record<string, unknown> = { ReactNativeWebView: {}, requestAnimationFrame: (fn: (time: number) => void) => frames.push(fn), cancelAnimationFrame: () => {} };
  runInNewContext(MCP_APP_REST, {
    window, Map, addEventListener: () => {},
    document: {
      head: { appendChild: (node: (typeof styles)[number]) => styles.push(node) },
      createElement: () => ({ textContent: "", remove: () => styles.pop() }),
      querySelectorAll: () => [], getAnimations: () => [],
    },
  });
  const rest = window.__botkinsShown as (shown: boolean) => void;
  const frame = window.requestAnimationFrame as (fn: () => void) => number;
  let drawn = 0;
  rest(false);
  assert.match(styles[0].textContent, /animation-play-state:paused/);
  frame(() => drawn++);
  assert.equal(frames.length, 0);
  rest(true);
  assert.equal(styles.length, 0);
  frames.shift()!(16);
  assert.equal(drawn, 1);
});

test("the view's calls go through the screen's calls, and a failure is an error answer", async () => {
  const { sent, asked, state, send } = setup();
  await send({ id: 2, method: "tools/call", params: { name: "refresh_time", arguments: { a: 1 } } });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "12:01" }] } });
  await send({ id: 3, method: "tools/call", params: { name: "boom" } });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "The server is gone." } });
  await send({ id: 4, method: "resources/read", params: { uri: "ui://clock/more" } });
  await send({ id: 5, method: "ui/open-link", params: { url: "https://clock.example" } });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 5, result: {} });
  state.openLink = false;
  await send({ id: 6, method: "ui/open-link", params: { url: "https://clock.example" } });
  assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 6, result: { isError: true } });
  await send({ id: 7, method: "ui/message", params: {} });
  assert.deepEqual((sent.at(-1) as { error: { code: number } }).error.code, -32601, "what the phone doesn't offer is refused");
  assert.deepEqual(asked, ['tool refresh_time {"a":1}', "tool boom {}", "read ui://clock/more", "open https://clock.example", "open https://clock.example"]);

  await send({ method: "ui/notifications/size-changed", params: { height: 99999 } });
  assert.equal(state.height, VIEW_MAX);
  // Not JSON-RPC, or not JSON: nothing happens.
  const before = sent.length;
  await setup().host.receive("not json");
  await send({ jsonrpc: "1.0", id: 8, method: "tools/call" } as object);
  assert.equal(sent.length, before + 0);
});

test("the page has the app's policy first, with only the https and wss origins the server declared", () => {
  const csp = mcpAppCsp(VIEW.csp);
  assert.match(csp, /script-src 'unsafe-inline' 'unsafe-eval' blob: https:\/\/cdn\.clock\.example;/);
  assert.match(csp, /worker-src blob: https:\/\/cdn\.clock\.example;/, "map and 3D libraries can start their workers");
  assert.ok(!csp.includes("plain.example"));
  assert.match(csp, /connect-src wss:\/\/live\.clock\.example;/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(mcpAppCsp({ resourceDomains: [], connectDomains: [] }), /connect-src 'none'/);
  const page = mcpAppPage(VIEW, "/* guard */");
  assert.ok(page.indexOf("Content-Security-Policy") < page.indexOf("/* view */"), "the policy comes before anything of the view's");
  assert.ok(page.startsWith("<!doctype html><html><head><meta charset=\"utf-8\">"));
  assert.ok(page.includes("<body><!doctype html><html><head><script>/* view */"));
  assert.equal(deliver({ a: "</script>" }), 'window.__botkinsMcp("{\\"a\\":\\"</script>\\"}");true;');
  assert.ok(!/<template shadowrootmode/i.test(mcpAppPage({ ...VIEW, html: '<template shadowrootmode="open"><iframe></iframe></template>' }, "")), "no shadow root from markup hides a frame");
  const early = mcpAppPage(VIEW, "/* guard */", MCP_APP_SCRIPTS);
  assert.ok(early.indexOf("/* guard */") < early.indexOf(MCP_APP_SCRIPTS) && early.indexOf(MCP_APP_SCRIPTS) < early.indexOf("<body>"), "the host's scripts are in the head");
  assert.ok(!/<\/script|<!--/i.test(MCP_APP_SCRIPTS), "nothing in them can end their own tag early");
});

test("each page has a web address of its own that leads nowhere, so libraries can tell their own files apart", () => {
  const url = new URL(mcpAppUrl("3F2A-c0de"));
  assert.equal(url.href, "http://mcpview-3f2a-c0de.invalid/");
  // CesiumJS resolves a worker's bare name against the page: on "about:blank" that isn't an address at all.
  assert.equal(new URL("createVerticesFromHeightmap", url).host, url.host);
  assert.throws(() => new URL("createVerticesFromHeightmap", "about:blank"));
  assert.notEqual(mcpAppUrl("one"), mcpAppUrl("two"));
  assert.equal(new URL(mcpAppUrl("a/../b?c#d")).pathname, "/");
});
