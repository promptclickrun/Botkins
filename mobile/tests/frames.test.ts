// Custom views (html blocks): the document the phone's web view loads and what a page may say back
// (src/ui/frame.ts), and the link's call that hands the phone a view's page (link-host/server.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { schemeMeta } from "../link-host/frame-look.mjs";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { ChatDetail, Meta } from "../src/link/types";
import { AnswerPace, FRAME_CSP, NESTED_FRAME_GUARD, allowsLoad, clampHeight, frameColors, framePage, frameScript, inlineJson, readFrameMessage, STATE_LIMITS, STATE_PACE_MS, statePatch, StatePace } from "../src/ui/frame";

const theme = { mode: "dark" as const, colors: frameColors({ ink: "#ffffff", muted: "#aaaaaa", surface: "#111111", sunken: "#000000", accent: "#ef9e78", line: "#333333" }) };

test("the policy and the bridge come before anything the bot wrote", () => {
  const page = framePage('<head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><p id="x">hi</p><script>fetch("https://example.com")</script>', { n: 1 }, theme);
  const policy = page.indexOf('<meta http-equiv="Content-Security-Policy" content="' + FRAME_CSP + '">');
  const bridge = page.indexOf("window.ReactNativeWebView.postMessage");
  const theirs = page.indexOf('<p id="x">');
  assert.ok(policy > 0 && bridge > policy && theirs > bridge, "policy, then bridge, then the bot's page");
  assert.ok(page.startsWith("<!doctype html><html><head>"));
  // A second policy can only take more away, so the bot's own can't open the network again.
  assert.match(FRAME_CSP, /default-src 'none'/);
  assert.match(FRAME_CSP, /connect-src 'none'/);
  assert.match(FRAME_CSP, /form-action 'none'/);
  assert.match(FRAME_CSP, /frame-src 'none'/);
  assert.doesNotMatch(FRAME_CSP, /https?:|\*/);
});

test("the page gets its data, the theme's colors and the same bridge names as on the computer", () => {
  const page = framePage("<p>hi</p>", { title: "T", items: [1, 2] }, theme);
  assert.ok(page.includes('const data = {"title":"T","items":[1,2]};'));
  assert.ok(page.includes('let mode = "dark";'));
  assert.ok(page.includes(":root{--ink:#ffffff;"));
  assert.ok(page.includes("--accent:#ef9e78"));
  for (const name of ['"botkins"', '"commander"', '"bighelp"', "getData", "onData", "sendAnswer", "sendMessage", "openLink", "onTheme"]) assert.ok(page.includes(name), name);
  // In a card the chat scrolls, not the view; full screen the page scrolls by itself.
  assert.ok(page.includes("html{overflow:hidden}"));
  assert.ok(!framePage("<p>hi</p>", null, theme, { fill: true }).includes("html{overflow:hidden}"));
});

// Light and dark (link-host/frame-look.mjs): the app's look only where the page set none of its own.
const styleOf = (page: string) => page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
const lookOf = (page: string) => /const look = "(\w+)";/.exec(page)?.[1];

test("a page with no colors of its own takes the app's scheme, text color and a clear background", () => {
  for (const mode of ["light", "dark"] as const) {
    const page = framePage("<h1>Hi</h1><p>Plain text</p>", null, { ...theme, mode });
    assert.equal(lookOf(page), "app");
    assert.ok(page.includes('<meta name="color-scheme" content="light dark">'));
    assert.ok(styleOf(page).includes(":where(:root){color-scheme:" + mode + ";color:var(--ink)}:where(html,body){background:transparent}"), mode);
  }
  // Colors only from the app's variables are the app's look too.
  assert.equal(lookOf(framePage("<style>body{color:var(--ink);background:var(--surface)}</style>x", null, theme)), "app");
});

test("data with the bridge's marker words stays data, and the nested-frame guard runs in a script of its own", () => {
  const data = { a: "__LOOK__", b: "__MODE__", c: "__DATA__" };
  const page = framePage("<p>x</p>", data, theme);
  // Each script parses, so the guard and the bridge both run.
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0]!.includes(NESTED_FRAME_GUARD.trim()) && !scripts[0]!.includes("ReactNativeWebView"));
  for (const code of scripts) assert.doesNotThrow(() => new Function(code), code.slice(0, 60));
  assert.ok(scripts[1]!.includes("const data = " + inlineJson(data) + ";"));
  assert.ok(scripts[1]!.includes('const look = "app";') && scripts[1]!.includes('let mode = "dark";'));
});

test("markup can't make a shadow root the nested-frame guard can't see, and the page's own shadowRoot code is untouched", () => {
  const page = framePage('<div><template shadowrootmode="open"><iframe src="about:blank"></iframe></template></div><template ShadowRootMode="open"></template>', null, theme);
  const body = page.slice(page.indexOf("<body>"));
  assert.ok(body.includes('data-no-shadowrootmode="open"') && body.includes('data-no-ShadowRootMode="open"'));
  const code = '<script>const el = document.getElementById("host"); el.shadowRoot.textContent = "ready";</script><p>shadowRoot</p>';
  const served = framePage(code, null, theme);
  assert.ok(served.includes(code), "scripts and text keep the word");
  const own = [...served.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)![1]!;
  assert.doesNotThrow(() => new Function(own));
});

test("a page's own custom properties are its own colors; only the app's tokens are the app's", () => {
  const look = (html: string) => /const look = "(\w+)";/.exec(framePage(html, null, theme))?.[1];
  assert.equal(look("<style>:root{--bg:#fff}body{background:var(--bg)}</style><p>Text</p>"), "own");
  assert.equal(look("<style>body{color:var(--brand)}</style>"), "own");
  assert.equal(look("<style>:root{--surface:#fff}body{background:var(--surface)}</style>"), "own", "a token the page redefines is its own");
  assert.equal(look("<style>body{background:var(--surface, #fff)}</style>"), "own", "a literal fallback");
  assert.equal(look("<style>body{color:var(--ink);background:var(--surface)}</style>"), "app");
  // An own page keeps every token the app sends a view, in light.
  const page = framePage("<style>body{background:#fff} p{color:var(--success)}</style>", null, theme);
  for (const token of Object.keys(frameColors({}))) assert.ok(new RegExp("[{;]" + token + ":#[0-9a-f]{6}[;}]").test(page.slice(page.indexOf("<style>"), page.indexOf("</style>"))), token);
});

test("a page that mixes its own colors with the app's variables keeps a light ground and light variables", () => {
  const page = framePage("<style>body{background:#fff}.box{border-color:var(--line);color:var(--muted)}</style><p>Text</p>", null, theme);
  assert.equal(/const look = "(\w+)";/.exec(page)?.[1], "own");
  // The app's dark ink never reaches it: its variables are light, and the bridge doesn't send the app's.
  assert.ok(page.includes(":root{--ink:#000000;"));
  assert.ok(page.includes('if (look !== "own") for (const [name, value] of Object.entries(m.colors || {}))'));
  // Words that set no color of the page's own leave it in the app's look.
  assert.equal(/const look = "(\w+)";/.exec(framePage("<style>a{color:inherit;background:transparent}p{color:var(--muted) !important}</style>x", null, theme))?.[1], "app");
});

test("a page with colors of its own keeps them, on a light canvas of its own in a dark app", () => {
  const page = framePage('<style>body{color:#222;background:#fafafa}</style><p>Light page</p>', null, theme);
  assert.equal(lookOf(page), "own");
  const style = styleOf(page);
  assert.ok(style.includes(":where(:root){color-scheme:light;color:#000}:where(html){background:#fff}"));
  // Nothing of the app's own colors is forced on it, and every rule loses to the page's.
  assert.ok(!style.includes("color:var(--ink)") && !style.includes("color-scheme:dark"));
  assert.ok(!/(^|})\s*(html|body|:root)\s*\{[^}]*(color|background)/.test(style.replace(/:root\{--[^}]*\}/, "")), "only :where() rules color the page");
  // A page that only sets a text color is its own too (black text, never on the app's dark ground).
  assert.equal(lookOf(framePage('<p style="color:#111">x</p>', null, theme)), "own");
  assert.equal(lookOf(framePage('<body bgcolor="#ffffee">x</body>', null, theme)), "own");
  assert.equal(lookOf(framePage('<div style="border-color:#ddd">x</div>', null, theme)), "app");
});

test("a page's own color-scheme meta is kept and nothing of the app's scheme is added", () => {
  const page = framePage('<head><meta name="color-scheme" content="dark"></head><style>body{background:#000;color:#eee}</style>x', null, { ...theme, mode: "light" });
  assert.equal(lookOf(page), "auto");
  // Copied to the head the app writes, where it counts (the page's own lands in the body).
  assert.ok(page.indexOf('<meta name="color-scheme" content="dark">') < page.indexOf("<style>"));
  assert.ok(!page.includes('content="light dark"'));
  assert.ok(!/color-scheme:(light|dark)/.test(styleOf(page)));
  // And the bridge doesn't put the app's scheme on it when the theme changes.
  assert.ok(page.includes('if (look === "app") root.style.colorScheme = mode;'));
  // A color-scheme property of the page's own: no meta at all.
  const prop = framePage("<style>:root{color-scheme:light dark}</style>x", null, theme);
  assert.equal(lookOf(prop), "auto");
  assert.ok(!prop.includes('name="color-scheme"'));
  // Only the scheme's own words are copied, never markup.
  assert.equal(schemeMeta('<meta name=color-scheme content="dark"><b>'), '<meta name="color-scheme" content="dark">');
  assert.equal(schemeMeta("<meta name='color-scheme' content='only light \" onload=x()'>"), '<meta name="color-scheme" content="only light">');
});

test("a page with prefers-color-scheme follows the app: light dark, and no scheme or colors forced", () => {
  const html = "<style>body{background:#fff;color:#111}@media (prefers-color-scheme: dark){body{background:#111;color:#eee}}</style><p>Both</p>";
  for (const mode of ["light", "dark"] as const) {
    const page = framePage(html, null, { ...theme, mode });
    assert.equal(lookOf(page), "auto");
    assert.ok(page.includes('<meta name="color-scheme" content="light dark">'));
    const style = styleOf(page);
    assert.ok(!/color-scheme:(light|dark)/.test(style) && !style.includes("color:var(--ink)") && !style.includes("background:#fff"), mode);
  }
});

test("data can't end the script it is written into", () => {
  const nasty = { text: "</script><script>alert(1)</script><!-- &amp; " + String.fromCharCode(0x2028) };
  const json = inlineJson(nasty);
  assert.ok(!json.includes("<") && !json.includes(">") && !json.includes("&") && !json.includes(String.fromCharCode(0x2028)));
  assert.deepEqual(JSON.parse(json), nasty);
  const page = framePage("<p>hi</p>", nasty, theme);
  assert.equal(page.split("</script>").length, 3, "only the guard's and the bridge's own scripts end");
  // A color that isn't a color is left out of the style.
  const odd = framePage("<p>hi</p>", null, { mode: "light", colors: { "--ink": "red;}</style><script>x()</script>", "--muted": "#123456" } });
  assert.ok(!odd.includes("x()") && odd.includes("--muted:#123456"));
});

test("only the few things a page may say are read", () => {
  const say = (value: unknown) => readFrameMessage(typeof value === "string" ? value : JSON.stringify(value));
  assert.deepEqual(say({ botkins: 1, type: "ready" }), { type: "ready" });
  assert.deepEqual(say({ botkins: 1, type: "size", height: 321.4 }), { type: "size", height: 321.4 });
  assert.deepEqual(say({ botkins: 1, type: "answer", id: 3, text: "Tell me more" }), { type: "answer", id: 3, text: "Tell me more" });
  assert.deepEqual(say({ botkins: 1, type: "open", id: 4, url: "https://example.com/a?b=1" }), { type: "open", id: 4, url: "https://example.com/a?b=1" });
  assert.equal(say({ botkins: 1, type: "answer", id: 5, text: "x".repeat(9000) })?.type === "answer" && (say({ botkins: 1, type: "answer", id: 5, text: "x".repeat(9000) }) as { text: string }).text.length, 4000);
  for (const bad of [
    "not json",
    { type: "ready" },
    { botkins: 1, type: "size", height: "tall" },
    { botkins: 1, type: "answer", text: "no id" },
    { botkins: 1, type: "navigate", id: 1, url: "https://example.com" },
    JSON.stringify({ botkins: 1, type: "answer", id: 1, text: "x".repeat(30_000) }),
  ])
    assert.equal(say(bad), null, JSON.stringify(bad).slice(0, 60));
  assert.equal(readFrameMessage(42), null);
  // A request the page may make, but not like this, is told no (so its promise ends).
  for (const refused of [
    { botkins: 1, type: "answer", id: 1, text: "   " },
    { botkins: 1, type: "open", id: 1, url: "javascript:alert(1)" },
    { botkins: 1, type: "open", id: 1, url: "botkins://pair?x=1" },
    { botkins: 1, type: "open", id: 1, url: "file:///etc/passwd" },
    { botkins: 1, type: "open", id: 1, url: "https://" },
  ])
    assert.deepEqual(say(refused), { type: "refused", id: 1 }, JSON.stringify(refused));
  assert.deepEqual(say({ botkins: 1, type: "error", message: "x".repeat(500) }), { type: "error", message: "x".repeat(200) });
});

test("a view's web view goes nowhere but its own blank page", () => {
  assert.equal(allowsLoad("about:blank", true), true);
  for (const url of ["https://example.com/?secret=1", "http://10.0.0.1/", "about:srcdoc", "file:///etc/hosts", "botkins://x", "tel:123", "data:text/html,hi", "javascript:1"]) assert.equal(allowsLoad(url, true), false, url);
  assert.equal(allowsLoad("about:blank", false), false, "no frames inside a view");
  const home = "http://mcpview-1.invalid/";
  assert.equal(allowsLoad(home, true, home), true, "a tool app's page has an address of its own");
  for (const url of ["about:blank", home + "?secret=1", "http://mcpview-2.invalid/", "https://example.com/"]) assert.equal(allowsLoad(url, true, home), false, url);
  assert.equal(allowsLoad(home, false, home), false);
});

test("heights stay within a card, and answers are paced", () => {
  assert.equal(clampHeight(10, 160), 48);
  assert.equal(clampHeight(99999, 160), 4000);
  assert.equal(clampHeight(Number.NaN, 160), 160);
  assert.equal(clampHeight("300", 200), 200);
  const pace = new AnswerPace();
  assert.equal(pace.allow("a", 1000), true);
  assert.equal(pace.allow("a", 3000), false, "one answer every five seconds from a view");
  assert.equal(pace.allow("a", 6100), true);
  for (const [i, id] of ["b", "c", "d", "e"].entries()) assert.equal(pace.allow(id, 7000 + i), true);
  assert.equal(pace.allow("g", 8000), false, "six a minute from all views");
  assert.equal(pace.allow("g", 70_000), true);
});

test("what the app tells a page is written safely", () => {
  const script = frameScript({ type: "result", id: 2, error: "</script> didn't work" });
  assert.ok(script.startsWith("try{window.__botkinsIn(") && script.endsWith("true;"));
  assert.ok(!script.includes("</script>"));
});

test("the computer hands a phone a view's page, and only a view it has", async () => {
  const backend = new MockBackend({ speed: 0.05 });
  const link = new LinkHost({ relay: false, dir: mkdtempSync(join(tmpdir(), "botkins-frames-")), backend, port: 0, extraHosts: ["127.0.0.1"] });
  await link.setEnabled(true);
  const paired = await pair(fetch as unknown as FetchLike, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Test phone", platform: "ios" });
  const parts: Record<string, unknown> = {};
  const client = new LinkClient(paired, { fetch: fetch as unknown as FetchLike, onParts: (next) => void Object.assign(parts, next), onState: () => {} });
  client.start();
  const until = async (check: () => boolean, what: string) => {
    const end = Date.now() + 8000;
    while (!check()) {
      if (Date.now() > end) throw new Error("Timed out waiting for " + what);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  };
  await until(() => !!parts.meta, "the first state");
  assert.ok((parts.meta as Meta).capabilities.includes("frames-v1"));

  const chatId = await client.call<string>("createChat", "bot-mira");
  client.watch([chatId]);
  await client.call("send", chatId, "Show me a chart");
  await until(() => !!(parts["chat:" + chatId] as ChatDetail | undefined)?.runs.some((run) => run.cards?.length), "the card");
  const card = (parts["chat:" + chatId] as ChatDetail).runs.flatMap((run) => run.cards ?? [])[0];
  const block = card.blocks.find((b) => b.type === "html");
  assert.ok(block && block.type === "html");
  // The state a phone follows carries the view's id and height, never its page.
  assert.deepEqual(Object.keys(block).sort(), ["frame", "height", "type"]);
  assert.ok(!JSON.stringify(parts).includes("botkins.getData"));

  const page = await client.call<{ html: string; data: { title: string } }>("link.frame.page", block.frame);
  assert.match(page.html, /botkins\.getData\(\)/);
  assert.equal(page.data.title, "Open issues by repo");
  assert.deepEqual(await client.call("link.frame.chat", block.frame), { chatId });

  await assert.rejects(client.call("link.frame.page", "00000000-0000-0000-0000-000000000000"), /no longer exists/);
  await assert.rejects(client.call("link.frame.page", "../../etc/passwd"), /no longer exists/);
  await assert.rejects(client.call("link.frame.page", { toString: () => "x" }), /no longer exists/);

  // A page or data over the limits is not sent.
  backend.pages.set("11111111-1111-1111-1111-111111111111", { html: "x".repeat(300_001), data: null, chatId });
  await assert.rejects(client.call("link.frame.page", "11111111-1111-1111-1111-111111111111"), /too large/);
  client.stop();
  await link.stop();
});

test("a computer without custom views says so", async () => {
  const backend = new MockBackend({ speed: 0.05 });
  delete (backend as { frames?: unknown }).frames;
  const link = new LinkHost({ relay: false, dir: mkdtempSync(join(tmpdir(), "botkins-frames-")), backend, port: 0, extraHosts: ["127.0.0.1"] });
  await link.setEnabled(true);
  assert.ok(!link.meta().capabilities.includes("frames-v1"));
  const paired = await pair(fetch as unknown as FetchLike, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Test phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: fetch as unknown as FetchLike, onParts: () => {}, onState: () => {} });
  await assert.rejects(client.call("link.frame.page", "00000000-0000-0000-0000-000000000000"), /Update the app on your computer/);
  client.stop();
  await link.stop();
});

test("a panel's page reads and changes its saved state only through the app, within limits", () => {
  // The bridge offers it under the names the computer's own bridge uses.
  const page = framePage("<p>hi</p>", null, { mode: "light", colors: {} });
  for (const name of ["state: Object.freeze", 'ask("state")', 'ask("setState"', "onChange"]) assert.ok(page.includes(name), name);
  // What a page may say.
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "state", id: 3 })), { type: "state", id: 3 });
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "setState", id: 4, patch: { ticked: { a: true } }, label: "  Ticked a  " })), { type: "setState", id: 4, patch: { ticked: { a: true } }, label: "Ticked a" });
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "setState", id: 5, patch: { a: null } })), { type: "setState", id: 5, patch: { a: null } });
  assert.equal((readFrameMessage(JSON.stringify({ botkins: 1, type: "setState", id: 6, patch: { a: 1 }, label: "x".repeat(300) })) as { label: string }).label.length, STATE_LIMITS.label);
  // A patch that is not a plain object with something in it, or is too large, is refused: the page is told no.
  for (const patch of [null, "text", [1, 2], {}, 7]) assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "setState", id: 7, patch })), { type: "refused", id: 7 });
  assert.equal(statePatch(Object.fromEntries(Array.from({ length: STATE_LIMITS.keys + 1 }, (_unused, n) => ["k" + n, 1]))), null);
  assert.ok(statePatch(Object.fromEntries(Array.from({ length: STATE_LIMITS.keys }, (_unused, n) => ["k" + n, 1]))));
  // (A larger one never arrives: a page's whole message is read only up to 20,000 characters.)
  assert.equal(statePatch({ big: "x".repeat(STATE_LIMITS.bytes) }), null);
  assert.equal(readFrameMessage(JSON.stringify({ botkins: 1, type: "setState", id: 8, patch: { big: "x".repeat(30_000) } })), null);
  assert.equal(readFrameMessage(JSON.stringify({ botkins: 1, type: "state" })), null, "no id, no answer to give");
  // One change a second from a view, however fast its page asks; another view has its own pace.
  const pace = new StatePace();
  assert.equal(pace.allow("f1", 1000), true);
  assert.equal(pace.allow("f1", 1000 + STATE_PACE_MS - 1), false);
  assert.equal(pace.allow("f2", 1001), true);
  assert.equal(pace.allow("f1", 1000 + STATE_PACE_MS), true);
  // What the app tells a page when someone else changed the state.
  assert.ok(frameScript({ type: "state", state: { ticked: { a: true }, text: "</script>" } }).includes("\\u003c/script"));
});

test("the web view's iOS-only list prop goes in as a list, which Android's native side requires", () => {
  // react-native-webview wraps a string for iOS but passes it raw to Android, whose setter casts it to an array: a string stopped the app when a view mounted.
  const source = readFileSync(new URL("../src/ui/HtmlFrame.tsx", import.meta.url), "utf8");
  assert.match(source, /dataDetectorTypes=\{\["none"\]\}/);
  assert.doesNotMatch(source, /dataDetectorTypes="/);
});

test("opened HTML panels fill the phone panel page while keeping their saved state", () => {
  const panelPage = readFileSync(new URL("../src/features/spaces/PanelPage.tsx", import.meta.url), "utf8");
  const blocks = readFileSync(new URL("../src/ui/Blocks.tsx", import.meta.url), "utf8");
  const htmlFrame = readFileSync(new URL("../src/ui/HtmlFrame.tsx", import.meta.url), "utf8");
  // A panel that is only an app fills the screen edge-to-edge (panelLayout), with top/bottom safe insets and no ask bar.
  assert.match(panelPage, /headerShown: false/);
  assert.match(panelPage, /<Blocks[^>]*fill[^>]*top=\{contentTop\}[^>]*bottom=\{insets\.bottom\}[^>]*state=\{panelState/);
  assert.match(panelPage, /panelLayout\(panel, acts\)/);
  assert.doesNotMatch(panelPage, /AskChips|openAsk/);
  assert.match(blocks, /<HtmlFrame[^>]*state=\{state\}[^>]*fill=\{fill\}[^>]*inset=\{!fill\}/);
  assert.match(htmlFrame, /inset = true/);
});

test("panel SQLite bridge messages parse safely and shared relay frames expose no db bridge", () => {
  const page = framePage("<p>app</p>", null, { mode: "light", colors: {} });
  for (const token of ["db: Object.freeze", 'ask("dbQuery"', 'ask("dbExec"', "api.query = api.db.query", "api.exec = api.db.exec"]) {
    assert.ok(page.includes(token), "phone bridge includes " + token);
  }
  assert.deepEqual(
    readFrameMessage(JSON.stringify({ botkins: 1, type: "dbQuery", id: 10, sql: "SELECT * FROM items WHERE id = ?", params: [1] })),
    { type: "dbQuery", id: 10, sql: "SELECT * FROM items WHERE id = ?", params: [1] },
  );
  assert.deepEqual(
    readFrameMessage(JSON.stringify({ botkins: 1, type: "dbExec", id: 11, sql: "INSERT INTO items (name) VALUES (:n)", params: { n: "a" } })),
    { type: "dbExec", id: 11, sql: "INSERT INTO items (name) VALUES (:n)", params: { n: "a" } },
  );
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "dbQuery", id: 12, sql: "   " })), { type: "refused", id: 12 });
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "dbExec", id: 13, sql: "SELECT 1\0" })), { type: "refused", id: 13 });
  assert.deepEqual(readFrameMessage(JSON.stringify({ botkins: 1, type: "dbExec", id: 14, sql: "INSERT INTO t VALUES (1)", params: "bad" })), { type: "refused", id: 14 });

  // Relay shared space frame script must never expose live database bridge methods.
  const relayFrame = readFileSync(new URL("../relay/src/space-frame.js.txt", import.meta.url), "utf8");
  assert.doesNotMatch(relayFrame, /\bdbQuery\b|\bdbExec\b|\.db\b|spaces\.db/);
});

test("a hidden view rests its animations, frames and silent video, keeps its sound, and carries on when shown", () => {
  const page = framePage("<p>x</p>", null, theme);
  const bridge = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)][1]![1]!;
  const queued = new Map<number, (time: number) => void>();
  let handle = 0;
  const styles: string[] = [];
  const video = (muted: boolean) => ({ muted, volume: 1, paused: false, tagName: "VIDEO", pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } });
  const silent = video(true), heard = video(false);
  const animation = { playState: "running", pause() { this.playState = "paused"; }, play() { this.playState = "running"; } };
  const head = { appendChild: (style: { textContent: string; remove?: () => void }) => { styles.push(style.textContent); style.remove = () => void styles.pop(); } };
  const window: Record<string, any> = {
    ReactNativeWebView: { postMessage() {} },
    requestAnimationFrame: (fn: (time: number) => void) => { queued.set(++handle, fn); return handle; },
    cancelAnimationFrame: (id: number) => void queued.delete(id),
  };
  const document = {
    documentElement: { dataset: {}, style: { setProperty() {} } }, head,
    createElement: () => ({ textContent: "" }),
    querySelectorAll: (name: string) => (name === "video" ? [silent, heard] : []),
    getAnimations: () => [animation],
  };
  runInNewContext(bridge, { window, document, addEventListener() {}, Promise });
  const tell = (shown: boolean) => runInNewContext(frameScript({ type: "shown", shown }), { window });
  const ran: string[] = [];
  const draw = () => { for (const [id, fn] of [...queued]) { queued.delete(id); fn(1); } };
  window.requestAnimationFrame(() => ran.push("asked before"));
  tell(false);
  window.requestAnimationFrame(() => ran.push("asked while hidden"));
  window.cancelAnimationFrame(window.requestAnimationFrame(() => ran.push("cancelled")));
  draw();
  assert.deepEqual(ran, []);
  assert.deepEqual(styles, ["*,*::before,*::after{animation-play-state:paused!important}"]);
  assert.deepEqual([silent.paused, heard.paused, animation.playState], [true, false, "paused"]);
  tell(false);
  tell(true);
  draw();
  assert.deepEqual(ran, ["asked before", "asked while hidden"]);
  assert.deepEqual(styles, []);
  assert.deepEqual([silent.paused, heard.paused, animation.playState], [false, false, "running"]);
  window.cancelAnimationFrame(window.requestAnimationFrame(() => ran.push("cancelled later")));
  draw();
  assert.equal(ran.length, 2);
});
