// Html blocks in Today panels and chat cards: pages kept as frames (desktop/frames.mjs).
import { LEGACY_NAME } from "../desktop/home.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace, readPersistedWorkspaceText } from "./starter.mjs";
import { FilePages, FRAME_CSP, framePage, MAX_FILE_PAGE } from "../desktop/frames.mjs";
import { VIEW_GUARD, guardedPage, unshadow } from "../desktop/view-guard.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

function setup(t) {
  const dir = tempDir(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  const files = () => (existsSync(join(dir, "frames")) ? readdirSync(join(dir, "frames")).sort() : []);
  return { dir, ws, files };
}
const PAGE = "<h1 id=t>Sales</h1><script>botkins.getData().then((d) => (t.textContent = d.title))</script>";

test("a panel's html block is stored as a frame, out of the workspace file and the page's state", (t) => {
  const { ws, dir, files } = setup(t);
  ws.panels.write("pip", "c", {
    key: "sales",
    title: "Sales",
    blocks: [
      { type: "metric", label: "Total", value: "42" },
      { type: "html", html: PAGE, data: { title: "Q3", points: [1, 2, 3] }, height: 5000 },
    ],
  });
  const panel = ws.state.panels[0];
  const block = panel.blocks[1];
  assert.deepEqual(Object.keys(block).sort(), ["frame", "height", "type"]);
  assert.equal(block.height, 1200, "the height is kept within bounds");
  assert.match(block.frame, /^[0-9a-f-]{36}$/);
  assert.deepEqual(ws.state.frames.map((f) => [f.owner, f.botId]), [["panel:" + panel.id, "pip"]]);
  assert.deepEqual(files(), [block.frame + ".html", block.frame + ".json", block.frame + ".versions"]);
  for (const text of [readPersistedWorkspaceText(dir), JSON.stringify(ws.snapshot())])
    assert.doesNotMatch(text, /Sales<\/h1>|points/, "the page and its data stay out");
  assert.equal(ws.frames.html(block.frame), PAGE);
  assert.deepEqual(ws.frames.data(block.frame), { title: "Q3", points: [1, 2, 3] });
  // The bot reads its panel back: data in full, the page itself only when it is short or asked for.
  const read = ws.panels.readable(panel);
  assert.deepEqual(read.blocks[1], { type: "html", height: 1200, data: { title: "Q3", points: [1, 2, 3] }, liveVersion: 1, versionCount: 1, html: PAGE });
  ws.panels.write("pip", "c", { key: "big", title: "Big", blocks: [{ type: "html", html: "<p>" + "x".repeat(3000) + "</p>" }] });
  const big = ws.panels.readable(ws.state.panels[1]).blocks[0];
  assert.deepEqual([big.html, big.html_start.length, big.html_characters], [undefined, 1200, 3007]);
  assert.equal(ws.panels.readable(ws.state.panels[1], true).blocks[0].html.length, 3007);
});

test("updating a panel preserves its frame id across versioned builds, and a block without a page keeps the page with new data", (t) => {
  const { ws, files } = setup(t);
  const publish = (blocks, revision) => ws.panels.write("pip", "c", { key: "k", title: "T", blocks, revision });
  publish([{ type: "html", html: PAGE, data: { title: "one" } }]);
  const first = ws.state.panels[0].blocks[0].frame;
  // Only data: the page stays, the same frame id is preserved, and v2 is recorded under .versions/.
  publish([{ type: "html", data: { title: "two" } }], 1);
  const second = ws.state.panels[0].blocks[0].frame;
  assert.equal(second, first);
  assert.equal(ws.frames.html(second), PAGE);
  assert.deepEqual(ws.frames.data(second), { title: "two" });
  assert.deepEqual(files(), [second + ".html", second + ".json", second + ".versions"]);
  assert.equal(ws.frames.listVersions(second).liveVersion, 2);
  // Nothing sent for the block at all: the same frame stays.
  publish([{ type: "html" }, { type: "metric", label: "A", value: "1" }], 2);
  assert.equal(ws.state.panels[0].blocks[0].frame, second);
  // A new page updates in place as v3 while keeping the same frame id.
  publish([{ type: "html", html: "<p>new</p>" }], 3);
  const third = ws.state.panels[0].blocks[0].frame;
  assert.equal(third, first);
  assert.equal(ws.frames.html(third), "<p>new</p>");
  assert.equal(ws.frames.data(third), null);
  assert.deepEqual(files(), [third + ".html", third + ".json", third + ".versions"]);
  assert.equal(ws.frames.listVersions(third).liveVersion, 3);
  // A refused write stores nothing.
  assert.throws(() => publish([{ type: "html", html: "<p>x</p>" }, { type: "metric", label: "", value: "1" }], 4), /Invalid label/);
  assert.throws(() => publish([{ type: "html", html: "<p>x</p>" }], 1), /Panel changed/);
  assert.throws(() => publish([{ type: "html", html: "  " }], 4), /needs its page/);
  assert.throws(() => publish([{ type: "html", html: "x".repeat(300001) }], 4), /under 300,000 characters/);
  assert.throws(() => publish([{ type: "html", html: "<p>x</p>", data: "y".repeat(200001) }], 4), /data under 200,000/);
  assert.throws(() => publish([1, 2, 3].map(() => ({ type: "html", html: "<p>x</p>" })), 4), /at most two html blocks/);
  assert.deepEqual(files(), [third + ".html", third + ".json", third + ".versions"]);
  assert.throws(() => ws.panels.write("pip", "c", { key: "fresh", title: "T", blocks: [{ type: "html", data: {} }] }), /An html block needs its page/);
  ws.panels.write("pip", "c", { key: "plain", title: "T", blocks: [{ type: "metric", label: "A", value: "1" }] });
  assert.throws(() => ws.panels.write("pip", "c", { key: "plain", title: "T", revision: 1, blocks: [{ type: "html", data: {} }] }), /has no html block to keep/);
  ws.panels.change(ws.state.panels[1].id, "delete");
  // Removing the panel removes its frames.
  ws.panels.change(ws.state.panels[0].id, "delete");
  assert.deepEqual(files(), []);
  assert.deepEqual(ws.state.frames, []);
});

test("the page a frame loads has the bridge and its data first, safely", () => {
  const page = framePage("<p>Hi</p>", { text: "</script><script>alert(1)</script>", line: "a b" });
  assert.match(page, /^<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>/);
  assert.ok(page.indexOf("window, \"botkins\"") > 0 && page.indexOf("window, \"botkins\"") < page.indexOf("<p>Hi</p>"), "the bridge runs before the page");
  // Saved pages can also use the earlier bridge names.
  for (const name of [LEGACY_NAME.toLowerCase(), "bighelp"]) assert.ok(page.includes("Object.defineProperty(window, \"" + name + "\", { value: window.botkins })"), name);
  assert.equal(page.split("</script>").length - 1, 1, "data can't end the bridge's script");
  assert.match(page, /\\u003c\/script\\u003e\\u003cscript\\u003ealert\(1\)/);
  assert.match(page, /a\\u2028b/);
  // A whole document keeps its doctype and gets the bridge at the start of its head.
  const full = framePage("<!DOCTYPE html><html lang=en><head><title>T</title></head><body>x</body></html>", null);
  assert.match(full, /^<!DOCTYPE html><html lang=en><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>/);
  assert.match(full, /const data = null;/);
  assert.match(framePage("<html><body>x</body></html>", 1), /^<html><meta charset/);
  // What the frame may do: its own inline code, nothing from anywhere, sandboxed with scripts only.
  assert.match(FRAME_CSP, /default-src 'none'/);
  assert.match(FRAME_CSP, /connect-src 'none'/);
  assert.match(FRAME_CSP, /sandbox allow-scripts$/);
  assert.doesNotMatch(FRAME_CSP, /allow-same-origin|https?:/);
});

test("a frame's page takes the app's light or dark only where its author set none of their own", () => {
  const style = (page) => page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  const look = (page) => /const look = "(\w+)";/.exec(page)?.[1];
  // No colors: the app's scheme (told by the window), text color and a clear ground.
  const plain = framePage("<p>Hi</p>", null);
  assert.equal(look(plain), "app");
  assert.ok(style(plain).includes(":where(:root){color-scheme:light dark;color:var(--ink)}:where(html,body){background:transparent}"));
  // Colors of its own: a light canvas of its own, never the app's ink over them.
  const own = framePage("<style>body{color:#333;background:#fff}</style>x", null);
  assert.equal(look(own), "own");
  assert.ok(!style(own).includes("var(--ink)") && style(own).includes("color-scheme:light"));
  // A scheme or prefers-color-scheme of its own: nothing forced, and its own meta stays the only one.
  const meta = framePage('<html><head><meta name="color-scheme" content="dark"></head><body>x</body></html>', null);
  assert.equal(look(meta), "auto");
  assert.equal(meta.match(/name="color-scheme"/g).length, 2, "the author's, copied first, and their own");
  assert.ok(!/color-scheme:(light|dark)/.test(style(meta)) && !style(meta).includes("var(--ink)"));
  const query = framePage("<style>@media (prefers-color-scheme: dark){body{background:#000;color:#fff}}</style>x", null);
  assert.equal(look(query), "auto");
  assert.ok(query.includes('<meta name="color-scheme" content="light dark">'));
  // Only a page in the app's look is handed the app's scheme when the theme changes.
  assert.ok(plain.includes('if (look === "app") root.style.colorScheme = mode;'));
  // Every rule the app adds loses to the page's own.
  assert.doesNotMatch(style(plain).replace(/:root\{--[^}]*\}/, ""), /(^|\})\s*(html|body|:root)\s*[,{]/);
});

test("an HTML file's preview is served like a bot's view: guard and bridge, no data, gone once closed", () => {
  const pages = new FilePages(2);
  const id = pages.add("<h1>Report</h1>");
  assert.match(id, /^[0-9a-f-]{36}$/);
  const page = pages.page(id);
  assert.ok(page.includes("<h1>Report</h1>") && page.includes("const data = null;"));
  assert.ok(page.indexOf('Object.defineProperty(window, "botkins"') < page.indexOf("<h1>Report</h1>"));
  assert.equal(page, guardedPage(framePage("<h1>Report</h1>", null)));
  pages.close(id);
  assert.equal(pages.page(id), null);
  // A few at a time, the oldest let go; too large a page is refused.
  const [a, b, c] = [pages.add("a"), pages.add("b"), pages.add("c")];
  assert.ok(!pages.has(a) && pages.has(b) && pages.has(c));
  assert.throws(() => pages.add("x".repeat(MAX_FILE_PAGE + 1)), /too large/);
});

test("a card's html block belongs to its chat, and answers go to the right chat", async (t) => {
  const dir = tempDir(t);
  const fake = fakeClient(async (_id, _options, session) => {
    const names = session.toolNames();
    if (names.includes("render_card")) await session.tool("render_card", { title: "Chart", blocks: [{ type: "html", html: PAGE, data: { title: "card" } }] });
    return { data: { content: "done" } };
  });
  const ws = new Workspace(dir, fake.client, () => {});
  const chat = ws.createChat("pip");
  await ws.send(chat, "show a chart");
  const card = ws.state.runs[0].cards[0];
  const frame = card.blocks[0].frame;
  assert.deepEqual(ws.state.frames.map((f) => f.owner), ["chat:" + chat]);
  assert.equal(ws.frames.chatFor(frame), chat);
  // A panel's frame answers into the chat the panel was made in. When that chat is gone there is
  // none, and asking does not make one: a panel is in a space several people may open, and a chat
  // made by a look would be made for whoever looked.
  ws.panels.write("scout", chat, { key: "p", title: "P", blocks: [{ type: "html", html: "<p>p</p>" }] });
  const panelFrame = ws.state.panels[0].blocks[0].frame;
  assert.equal(ws.frames.chatFor(panelFrame), chat);
  assert.equal(ws.frames.panelOf(panelFrame).key, "p");
  assert.equal(ws.frames.panelOf(frame), null, "a card's view in a chat is no panel's");
  await ws.agents.deleteChat(chat);
  assert.throws(() => ws.frames.html(frame), /no longer exists/, "the card's frame went with its chat");
  const chats = ws.state.chats.length;
  assert.equal(ws.frames.chatFor(panelFrame), null);
  assert.equal(ws.state.chats.length, chats, "no chat was made by asking");
  assert.throws(() => ws.frames.get("../../etc/passwd"), /no longer exists/);
  // Deleting a bot removes its panels' frames.
  await ws.agents.deleteBot("scout");
  assert.deepEqual(ws.state.frames, []);
  assert.deepEqual(existsSync(join(dir, "frames")) ? readdirSync(join(dir, "frames")) : [], []);
});

test("a refused card stores no page, and a panel whose chat is gone has no chat until someone asks", async (t) => {
  const dir = tempDir(t);
  let outcome;
  const fake = fakeClient(async (_id, _options, session) => {
    if (session.toolNames().includes("render_card")) {
      try {
        await session.tool("render_card", { title: "Chart", blocks: [{ type: "html", html: PAGE }], replies: ["1", "2", "3", "4", "5", "6", "7"] });
      } catch (error) {
        outcome = error.message;
      }
    }
    return { data: { content: "done" } };
  });
  const ws = new Workspace(dir, fake.client, () => {});
  const chat = ws.createChat("pip");
  await ws.send(chat, "show a chart");
  assert.match(outcome, /Invalid replies/);
  assert.deepEqual(ws.state.frames, [], "the page of a card that was refused isn't kept");
  assert.deepEqual(existsSync(join(dir, "frames")) ? readdirSync(join(dir, "frames")) : [], []);
  // A panel whose first chat is gone: looking for its chat, however often, makes none.
  ws.panels.write("scout", "gone-chat", { key: "p", title: "P", blocks: [{ type: "html", html: "<p>p</p>" }] });
  const frame = ws.state.panels[0].blocks[0].frame;
  assert.equal(ws.frames.chatFor(frame), null);
  assert.equal(ws.frames.chatFor(frame), null);
  assert.deepEqual(ws.state.chats.filter(c => c.botId === "scout").map(c => c.main), [true]);
  assert.equal(ws.state.panels[0].chatId, "gone-chat");
});

test("a bot's page is served with the guard first, whatever its markup begins with", (t) => {
  // The guard takes away the ways to open a peer-to-peer connection, and keeps frames out of the page.
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebTransport"]) assert.ok(VIEW_GUARD.includes('"' + name + '"'), name);
  assert.ok(VIEW_GUARD.includes('"iframe,frame,object,embed,portal,fencedframe"'));
  assert.ok(!/<\/script/i.test(VIEW_GUARD), "the guard cannot end its own script");
  assert.doesNotThrow(() => new Function(VIEW_GUARD), "the guard is one whole piece of code");
  // It stands at the very start of the document, in a script of its own, before the bridge and the page.
  const early = "<script>window.first = 1</script><html><head><title>T</title></head><body><p>Hi</p></body></html>";
  const served = guardedPage(framePage(unshadow(early), null));
  assert.ok(served.startsWith("<!doctype html><script>" + VIEW_GUARD + "</script>"));
  assert.ok(served.indexOf(VIEW_GUARD) < served.indexOf("window.first = 1"), "a script the page puts before its head still runs after the guard");
  assert.ok(served.indexOf("window.first = 1") > 0 && served.indexOf('window, "botkins"') > 0);
  // Markup that would make a shadow root as the page is read is unnamed, in any spelling.
  // Only on a <template> (the one tag the parser makes a shadow root from); scripts, text and other attributes keep the word.
  assert.equal(unshadow('<template shadowrootmode="open"><iframe></iframe></template><TEMPLATE\nShadowRootMode=closed shadowrootdelegatesfocus title="shadowroot">'), '<template data-no-shadowrootmode="open"><iframe></iframe></template><TEMPLATE\ndata-no-ShadowRootMode=closed data-no-shadowrootdelegatesfocus title="shadowroot">');
  const script = '<script>const el = document.getElementById("host"); el.shadowRoot.textContent = "ready";</script><p>shadowRoot</p><div shadowrootmode=open>';
  assert.equal(unshadow(script), script);
  assert.doesNotThrow(() => new Function(/<script>(.*)<\/script>/.exec(unshadow(script))[1]));
  // A quote that never closes (in a script's string) can't hide a later template.
  assert.equal(unshadow(`<script>x='<template a="'</script><template shadowrootmode=open>`), `<script>x='<template a="'</script><template data-no-shadowrootmode=open>`);
  assert.equal(unshadow('<template title="a>b" shadowrootmode=open>'), '<template title="a>b" data-no-shadowrootmode=open>');
  assert.equal(unshadow("<templates shadowrootmode=open>"), "<templates shadowrootmode=open>");
  assert.equal(unshadow("<p>Plain</p>"), "<p>Plain</p>");
  // What the workspace serves for a frame is the guarded page.
  const { ws } = setup(t);
  const chat = ws.createChat("pip");
  const id = ws.frames.create("chat:" + chat, "pip", { html: '<template shadowrootmode="open"><b>x</b></template><p>Mine</p>', json: JSON.stringify({ n: 1 }) });
  const page = ws.frames.page(id);
  assert.ok(page.startsWith("<!doctype html><script>" + VIEW_GUARD + "</script>"));
  assert.ok(page.includes("<p>Mine</p>") && page.includes("data-no-shadowrootmode") && !/<template shadowrootmode/i.test(page));
  assert.equal(ws.frames.html(id).includes("<template shadowrootmode"), true, "the page as the bot wrote it is kept as it is");
});

test("the app's own script in a view's frame takes WebRTC away too, as a second layer", () => {
  const preload = readFileSync(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  const inFrame = preload.slice(preload.indexOf("if (process.isMainFrame === false) {"), preload.indexOf("const api = {};"));
  assert.ok(inFrame.includes("contextBridge.executeInMainWorld("), "it runs in the page's own world, from a world the page cannot reach");
  // The same names the page's guard removes (desktop/view-guard.mjs).
  const names = /for \(const name of (\[[^\]]+\])\)/.exec(VIEW_GUARD)[1];
  for (const name of JSON.parse(names)) assert.ok(inFrame.includes('"' + name + '"'), name);
  // The app's bridge is given to the app's own page only, never to a frame.
  assert.ok(preload.includes("if (process.isMainFrame === true) {"));
});

test("data with the bridge's marker words stays data on the computer too", () => {
  const data = { a: "__LOOK__", b: "__DATA__", c: "__MODE__" };
  const page = framePage("<p>x</p>", data);
  const code = /<script>([\s\S]*?)<\/script>/.exec(page)[1];
  assert.doesNotThrow(() => new Function(code));
  assert.ok(code.includes('const data = {"a":"__LOOK__","b":"__DATA__","c":"__MODE__"};'));
  assert.ok(code.includes('const look = "app";'));
});

test("a page mixing its own colors with the app's variables is its own: light variables, no app colors sent in", () => {
  const page = framePage("<style>body{background:#fff}.box{border-color:var(--line)}</style><p>Text</p>", null);
  assert.ok(page.includes('const look = "own";'));
  assert.ok(page.includes(":root{--ink:#000000;") && page.includes(":where(:root){color-scheme:light;color:#000}"));
  assert.ok(page.includes('if (look !== "own") for (const [name, value] of Object.entries(m.colors || {}))'));
});
