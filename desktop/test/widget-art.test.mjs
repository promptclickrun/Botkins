import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ART_LIMITS, contrast, fallbackStyle, normalizeArt, normalizePath } from "../desktop/widget-art.mjs";
import { artLayout, artSvg, ringArc, ringShare } from "../src/shared/widgetArt.ts";
import { widgetArtwork, widgetOptions, widgetSample } from "../src/shared/widgetPreview.ts";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const scene = {
  palette: { bg: "#0e1430", fg: "#f4f1ff", accent: "#ffcf7a" },
  background: { colors: ["#0e1430", "#5a2f6eCC"], angle: 120 },
  reserve: { side: "right", fraction: 0.42 },
  layers: [
    { type: "ring", cx: 266, cy: 80, r: 44, max: 24, bind: "first", track: "#ffffff22", stroke: "#ffcf7a", width: 8 },
    { type: "text", text: "📚", x: 266, y: 80, size: 30 },
    { type: "path", d: "m190 160 q40 -32 80 -18 t70 -14 v32 z", fill: "#0b0f26", opacity: 0.85, blur: 2 },
  ],
};

test("path data of every SVG command becomes absolute M, L, C, Q and Z", () => {
  assert.equal(normalizePath("M10 10 h20 v20 H0 V5 l1 1 z").d, "M 10 10 L 30 10 L 30 30 L 0 30 L 0 5 L 1 6 Z");
  assert.equal(normalizePath("M0 0 C1 1 2 2 3 3 S5 5 6 6").d, "M 0 0 C 1 1 2 2 3 3 C 4 4 5 5 6 6");
  assert.equal(normalizePath("M0 0 Q1 1 2 2 T4 4").d, "M 0 0 Q 1 1 2 2 Q 3 3 4 4");
  assert.equal(normalizePath("M0,0 1,1 2,2").d, "M 0 0 L 1 1 L 2 2", "extra pairs after M are lines");
  const arc = normalizePath("M0 50 A50 50 0 0 1 100 50").d;
  assert.match(arc, /^M 0 50 C [-\d. ]+ C [-\d. ]+$/, "a half circle is two quarter Béziers");
  assert.ok(arc.endsWith("100 50"));
  for (const bad of ["L0 0", "M0 0 L1", "M0 0 X1 1", "M0 0 L1 1 url(x)", "M0 0 A1 1 0 2 0 3 3", "", "M0 0 L 1e9 0"]) {
    assert.throws(() => normalizePath(bad), /Widget art/, bad);
  }
  assert.throws(() => normalizePath("M0 0" + " L1 1".repeat(ART_LIMITS.pathSegments + 1)), /segments/);
  assert.equal(normalizePath("M0 0 a5 5 0 0110 0").d, normalizePath("M0 0 a5 5 0 0 1 10 0").d, "compact arc flags");
  for (const d of ["M0 0 A1e308 1e308 0 1 1 10 0", "M0 0 A0.0001 0.0001 0 1 1 3000 0", "M0 0 A5 5 400 0 0 1e-300 0"]) {
    // Either a clean path or a clean refusal, never NaN in stored art.
    try { assert.doesNotMatch(normalizePath(d).d, /NaN|Infinity/, d); } catch (e) { assert.match(e.message, /out of range/, d); }
  }
});

test("art takes only checked shapes and colors, and readable text colors", () => {
  const art = normalizeArt(scene, "metric");
  assert.deepEqual(art.box, [340, 160]);
  assert.equal(art.fit, "cover");
  assert.equal(art.background.colors[1], "#5a2f6ecc");
  assert.equal(art.layers[2].d, "M 190 160 Q 230 128 270 142 Q 310 156 340 128 L 340 160 Z");
  assert.equal(art.layers[0].bind, "first");
  const bad = [
    [{ layers: [{ type: "image", href: "https://x" }] }, /type/],
    [{ layers: [{ type: "rect", x: 0, y: 0, w: 1, h: 1, fill: "#fff", href: "x" }] }, /unknown field/],
    [{ layers: [{ type: "rect", x: 0, y: 0, w: 1, h: 1, fill: "red" }] }, /color/],
    [{ layers: [{ type: "rect", x: 0, y: 0, w: 1, h: 1 }] }, /fill or a stroke/],
    [{ layers: [{ type: "text", text: "nine char", x: 0, y: 0, size: 9 }] }, /characters/],
    [{ layers: [{ type: "text", text: "\u202eabc", x: 0, y: 0, size: 9 }] }, /characters/],
    [{ layers: [{ type: "text", text: "\ud800", x: 0, y: 0, size: 9 }] }, /characters/],
    [{ layers: [{ type: "text", text: "\ufffe", x: 0, y: 0, size: 9 }] }, /characters/],
    [{ box: [1, 1], layers: [{ type: "circle", cx: 0, cy: 0, r: 1, fill: "#ffffff" }] }, /box/],
    [{ layers: [{ type: "circle", cx: 0, cy: 0, r: 1, fill: "#ffffff", blur: 60 }] }, /blur/],
    [{ layers: Array(9).fill({ type: "circle", cx: 0, cy: 0, r: 1, fill: "#ffffff", blur: 2 }) }, /blur at most/],
    [{ layers: [{ type: "ring", cx: 0, cy: 0, r: 4, value: 1, max: 0.001, stroke: "#ffffff" }] }, /max/],
    [{ layers: [{ type: "ring", cx: 0, cy: 0, r: 4, stroke: "#ffffff" }] }, /value or bind/],
    [{ palette: { bg: "#ffffff", fg: "#eeeeee" } }, /contrast/],
    [{ palette: { bg: "#000000cc", fg: "#ffffff" } }, /#rrggbb/],
    [{ script: "x" }, /unknown field/],
    [{}, /palette, a background or at least one layer/],
    [{ layers: Array(ART_LIMITS.layers + 1).fill({ type: "circle", cx: 0, cy: 0, r: 1, fill: "#ffffff" }) }, /at most/],
  ];
  for (const [raw, message] of bad) assert.throws(() => normalizeArt(raw, "metric"), message, JSON.stringify(raw));
  assert.throws(() => normalizeArt({ layers: [{ type: "ring", cx: 0, cy: 0, r: 4, bind: "first", stroke: "#ffffff" }] }, "agenda"), /metric or list/);
  assert.ok(contrast("#ffffff", "#000000") > 20);
  assert.equal(fallbackStyle(art), "ink");
  assert.equal(fallbackStyle({ palette: { bg: "#f6efe2" } }), "lilac");
});

test("the preview SVG holds only drawing elements and follows the widget's own numbers", () => {
  const art = normalizeArt(scene, "metric");
  const svg = artSvg(art, 360, 170, 12);
  assert.doesNotMatch(svg, /<script|<image|<foreignObject|href=|on\w+=/i);
  assert.match(svg, /stop-color="#5a2f6e" stop-opacity="0.800"/);
  assert.match(svg, /stroke="#ffffff" stroke-opacity="0.133"/);
  assert.equal(ringShare(art.layers[0], 12), 0.5);
  assert.equal(ringShare(art.layers[0], 99), 1);
  assert.equal(ringShare(art.layers[0], undefined), 0);
  assert.equal(ringArc(0, 0, 10, 0), "");
  assert.match(ringArc(0, 0, 10, 0.5), / 0 0 1 /);
  // cover fills the widget; contain shows the whole box; anchor keeps the focal side in view.
  assert.deepEqual(artLayout({ ...art, fit: "cover", anchor: "right" }, 170, 170), { scale: 170 / 160, x: 170 - 340 * 170 / 160, y: 0 });
  assert.equal(artLayout({ ...art, fit: "contain", anchor: "center" }, 170, 170).scale, 0.5);
  const text = artSvg(normalizeArt({ layers: [{ type: "text", text: "<script>", x: 0, y: 0, size: 9 }] }, "list"), 10, 10);
  assert.match(text, />&#60;script&#62;</, "glyph text is escaped, never markup");
  // Even unchecked art can't break out of an attribute.
  const hostile = artSvg({ box: [340, 160], fit: "cover", anchor: "center", palette: { bg: "#000000", fg: "\"/><script>", accent: "#fff" },
    layers: [{ type: "path", d: "M0 0\"/><script>x</script>", fill: "red\" onload=\"x" }, { type: "rect", x: "1\"/><b>", y: 0, w: 1, h: 1, fill: "#ffffff" }] }, 10, 10);
  assert.doesNotMatch(hostile, /<script|<b>|onload/);
});

test("render_widget saves checked art and sends it to the phone", async t => {
  const ws = new Workspace(join(tempDir(t), "data"), fakeClient().client, () => {});
  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "preview", botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(bot, chat, run, task).find(tool => tool.name === "render_widget");
  assert.ok(render.parameters.properties.art, "the tool offers art");
  await assert.rejects(async () => render.handler({ title: "x", kind: "metric", items: [{ label: "n", value: 1 }], art: { layers: [{ type: "image" }] } }), /Widget art/);
  await render.handler({ title: "Reading", kind: "metric", items: [{ label: "Books", value: 17 }], art: scene });
  const card = run.cards.at(-1);
  assert.equal(card.widget.style, "ink");
  assert.equal(card.widget.art.layers.length, 3);
  const sample = widgetSample(card.widget, widgetOptions(card.widget));
  assert.equal(sample.palette.fg, "#f4f1ff", "the preview uses the art's text colors");
  assert.equal(sample.coast, false);
  assert.ok(sample.art.svg.startsWith("<svg"));
  assert.equal(sample.art.reserve.right, Math.round(0.42 * 170), "a metric starts small");
  await render.handler({ title: "Tasks", kind: "list", items: [{ label: "Done", value: 7 }],
    art: { layers: [{ type: "ring", cx: 270, cy: 80, r: 40, max: 10, bind: "first", stroke: "#ffcf7a" }] } });
  assert.equal(run.cards.at(-1).widget.items[0].value, 7, "a list keeps the number a bound ring follows");
  ws.panels.widgets.save(chat.id, card.id, { ...widgetOptions(card.widget) }, "owner");
  const [saved] = ws.snapshot().homeWidgets;
  assert.deepEqual(saved.art, card.widget.art, "the phone gets the art");
});

test("a named icon resolves to local paths and never accepts arbitrary drawing data through settings", async t => {
  const ws = new Workspace(join(tempDir(t), "data"), fakeClient().client, () => {});
  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "icon", botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(bot, chat, run, task).find(tool => tool.name === "render_widget");
  const input = { title: "Reading", size: "medium", kind: "metric", items: [{ label: "Books", value: 18 }] };
  for (const icon of [{ name: "reading" }, { name: "../book" }, { name: "book", weight: "huge" },
    { name: "book", size: 97 }, { name: "book", color: "#zzz" }, { name: "book", position: "ring" }, { name: "book", d: "M 0 0 Z" }]) {
    assert.throws(() => render.handler({ ...input, icon }), /icon|Phosphor/i);
  }
  const full = Array.from({ length: 48 }, () => ({ type: "circle", cx: 20, cy: 20, r: 1, fill: "#ffffff" }));
  assert.throws(() => render.handler({ ...input, icon: { name: "book" }, art: { layers: full } }), /layers|art/i);
  await render.handler({ ...input, icon: { name: "book-open" }, art: { reserve: scene.reserve, layers: [scene.layers[0]] } });
  assert.equal(run.cards.length, 1);
  const [card] = run.cards;
  assert.deepEqual(card.widget.icon, { name: "book-open", weight: "duotone", position: "ring" });
  assert.equal(card.widget.iconPaths[0].opacity, 0.2);
  const save = change => ws.panels.widgets.save(chat.id, card.id, { ...widgetOptions(card.widget), ...change }, "owner");
  assert.throws(() => save({ iconPaths: [] }), /settings/);
  assert.throws(() => save({ icon: { name: "bad-name" } }), /Phosphor/);
  save({ icon: { name: "books", weight: "bold", color: "#ac2261", size: 36, position: "ring" } });
  save({ title: "Older client" });
  const [saved] = ws.snapshot().homeWidgets;
  assert.equal(saved.icon.name, "books");
  assert.equal(saved.iconPaths.length, 1);
  assert.match(widgetSample(saved, widgetOptions(saved)).art.svg, /#ac2261/);
  save({ icon: null });
  const [cleared] = ws.snapshot().homeWidgets;
  assert.ok(!cleared.icon && !cleared.iconPaths);
  assert.deepEqual(cleared.art, saved.art);
});

test("render_widget and size-only saves budget the placed icon and text reserve before publishing", async t => {
  const ws = new Workspace(join(tempDir(t), "data"), fakeClient().client, () => {});
  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "icon-size", botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(bot, chat, run, task).find(tool => tool.name === "render_widget");
  const input = { title: "Reading", kind: "metric", items: [{ label: "Books", value: 2 }], size: "medium", style: "lilac" };
  const icon = { name: "gear", weight: "duotone", position: "right" };
  const art = count => {
    const path = { type: "path", fill: "#234567", d: "M 0 0" + " C 100.22 122.32 133.32 134.32 112.32 123.32".repeat(count) };
    return { layers: [path, path] };
  };
  // The original paths fit, but the positioned drawing with its reserve is too large.
  assert.throws(() => render.handler({ ...input, art: art(88), icon }), /12 KB/);
  assert.equal(run.cards?.length ?? 0, 0);
  await render.handler({ ...input, art: art(87) });
  const [card] = run.cards;
  const save = changes => ws.panels.widgets.save(chat.id, card.id, { ...widgetOptions(card.widget), ...changes }, "owner");
  save({ icon });
  const [saved] = ws.snapshot().homeWidgets;
  assert.ok(Buffer.byteLength(JSON.stringify(widgetArtwork(saved))) <= ART_LIMITS.bytes);
  assert.ok(Buffer.byteLength(JSON.stringify(widgetArtwork(saved, { ...saved, size: "large" }))) > ART_LIMITS.bytes);
  assert.throws(() => save({ size: "large" }), /12 KB/);
  assert.deepEqual(ws.snapshot().homeWidgets[0], saved, "a rejected resize leaves the widget unchanged");
  save({ size: "large", icon: null });
  assert.equal(ws.snapshot().homeWidgets[0].size, "large");
});
