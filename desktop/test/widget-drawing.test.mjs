import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DOMParser } from "@xmldom/xmldom";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { drawingSvg, readDrawing } from "../src/shared/generated/widget-drawing.mjs";
import { widgetFace } from "../src/shared/widgetFace.ts";
import { widgetCanvas, widgetSettings, widgetOptions } from "../src/shared/widgetPreview.ts";
import { reviewWidget } from "../desktop/widget-review.mjs";

const fonts = ["OpenSans-Regular", "OpenSans-SemiBold", "OpenSans-Bold", "Lora-Regular", "Lora-Bold"]
  .map(name => readFileSync(new URL(`../src/fonts/${name}.ttf`, import.meta.url)));
await initWasm(readFileSync(createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm")));
function pixels(svg) {
  const r = new Resvg(svg, { font: { fontBuffers: fonts, defaultFontFamily: "Open Sans", sansSerifFamily: "Open Sans", serifFamily: "Lora" } });
  const image = r.render();
  const out = { width: image.width, height: image.height, data: Buffer.from(image.pixels) };
  image.free(); r.free();
  return out;
}
const at = ({ width, data }, x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)].map(n => n.toString(16).padStart(2, "0")).join("");
const inked = ({ width, data }, x0, y0, x1, y1, bg) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (at({ width, data }, x, y) !== bg) n++;
  return n;
};
function xml(svg) {
  const errors = [];
  const doc = new DOMParser({ onError: (level, message) => errors.push(`${level}: ${message}`) }).parseFromString(svg, "image/svg+xml");
  assert.deepEqual(errors, []);
  return doc;
}

const adaptive = { light: "#ffffff", dark: "#16181c", tinted: "#253048" };
const ink = { light: "#17191d", dark: "#f5f7fa", tinted: "#ffffff" };
const label = (text, extra = {}) => ({ type: "text", x: 14, y: 14, w: 132, h: 40, text, fontSize: 24, weight: 700, design: "default", align: "leading", fill: ink, ...extra });
const face = (width, height, layers) => ({ width, height, background: adaptive, layers });
const drawing = {
  version: 1,
  faces: {
    small: face(160, 160, [label("8 min"), { type: "rect", x: 14, y: 120, w: 132, h: 20, radius: 10, fill: { colors: ["#ff0000", "#0000ff"], angle: 0 } }]),
    medium: face(340, 160, [label("Cedar"), { type: "action", x: 0, y: 0, w: 340, h: 160, target: "chat", label: "Open" }]),
    large: face(340, 340, [{ type: "circle", x: 120, y: 120, w: 100, h: 100, fill: "#ff0000" }, label("Elm")]),
  },
};
const now = 1_800_000_000_000;
const widget = {
  id: "w", chatId: "c", revision: 0, title: "Arrivals", size: "small", style: "ink", kind: "list", updatedAt: now, everyMinutes: 0,
  showNotes: true, showJoin: true, items: [{ label: "8 min", detail: "Platform 2" }], source: "Transit", refresh: "Read it", drawing,
};

test("a face is one standalone, well-formed SVG with its box, background and mode colors", () => {
  for (const [mode, bg, fg] of [["light", "ffffff", "17191d"], ["dark", "16181c", "f5f7fa"], ["tinted", "253048", "ffffff"]]) {
    const svg = drawingSvg(drawing.faces.small, mode);
    const root = xml(svg).documentElement;
    assert.equal(root.getAttribute("xmlns"), "http://www.w3.org/2000/svg");
    assert.deepEqual(["width", "height", "viewBox"].map(a => root.getAttribute(a)), ["160", "160", "0 0 160 160"]);
    const image = pixels(svg);
    assert.equal(image.width, 160);
    assert.equal(at(image, 2, 2), bg, `${mode} background`);
    assert.ok(inked(image, 14, 14, 146, 54, bg) > 200, `${mode} text paints`);
    // A horizontal gradient runs red to blue inside its own rect.
    assert.match(at(image, 20, 130), /^f.00/);
    assert.match(at(image, 140, 130), /^0.00f/);
    assert.ok(svg.includes(`fill="#${fg}"`));
  }
});

test("text is character data: markup, entities and the CDATA terminator stay literal letters", () => {
  const hostile = `</text><script>alert(1)</script>&amp; ]]> <image href="https://x"/> \u0000\ud800`;
  const svg = drawingSvg(face(160, 160, [label(hostile)]), "light");
  const doc = xml(svg);
  assert.equal(doc.getElementsByTagName("script").length, 0);
  assert.equal(doc.getElementsByTagName("image").length, 0);
  const text = doc.getElementsByTagName("text").item(0);
  assert.equal(text.textContent, hostile.replace(/\u0000|\ud800/g, "\ufffd"));
  // SvgXml decodes no entities, so text never uses them; an ampersand only appears inside CDATA.
  assert.doesNotMatch(svg.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ""), /&/);
});

test("malformed or newer drawings fall back instead of reaching the markup", () => {
  assert.equal(readDrawing({ ...drawing, version: 2 }), undefined);
  assert.equal(readDrawing({ version: 1, faces: { small: drawing.faces.small, medium: drawing.faces.medium } }), undefined);
  const evil = structuredClone(drawing);
  evil.faces.small.layers.push({ type: "path", x: 0, y: 0, w: 10, h: 10, d: 'M0 0" onload="alert(1)' });
  assert.equal(readDrawing(evil), undefined);
  const color = structuredClone(drawing);
  color.faces.small.background = "red;fill:url(javascript:1)";
  assert.equal(readDrawing(color), undefined);
  const remote = structuredClone(drawing);
  remote.faces.large.layers.push({ type: "image", x: 0, y: 0, w: 10, h: 10, src: "https://example.org/a.png", label: "x" });
  assert.equal(readDrawing(remote), undefined);
  const resized = structuredClone(drawing);
  resized.faces.small.width = 170;
  assert.equal(readDrawing(resized), undefined);
  assert.throws(() => drawingSvg({ ...drawing.faces.small, layers: Array(161).fill(label("x")) }), /160/);
  const checked = readDrawing({ ...drawing, faces: { ...drawing.faces, extra: { nonsense: true } } });
  assert.deepEqual(Object.keys(checked.faces), ["small", "medium", "large"]);
});

test("paths are local to their layer, stroked with round caps, and images are local PNG data", () => {
  // 1x1 PNG
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const svg = drawingSvg(face(160, 160, [
    { type: "path", x: 100, y: 100, w: 40, h: 40, d: "M 0 0 L 40 0 L 40 40 Z", fill: "#000000" },
    { type: "path", x: 10, y: 10, w: 40, h: 40, d: "M 0 20 L 40 20", stroke: "#0000ff", strokeWidth: 6 },
    { type: "image", x: 60, y: 10, w: 20, h: 20, src: png, label: "Dot" },
  ]), "light");
  const image = pixels(svg);
  assert.equal(at(image, 135, 105), "000000");
  assert.equal(at(image, 105, 135), "ffffff");
  assert.equal(at(image, 8, 30), "0000ff", "round cap extends past the end");
  assert.ok(svg.includes('stroke-linecap="round"'));
  assert.equal(xml(svg).getElementsByTagName("image").item(0).getAttribute("href"), png);
});

test("rejected proofs show the actual offending artwork in the affected appearance", async () => {
  const word = { type: "Text", text: "Moon", foreground: "#ffffff" };
  const small = { type: "ZStack", background: "#000000", alignment: "center", children: [
    { type: "Shape", shape: "circle", frame: { width: "70%", height: "70%" },
      fill: { light: "#001122", dark: "#112233", tinted: "#f3e9c6" } }, word,
  ] };
  const other = { type: "Text", text: "Moon" };
  await assert.rejects(reviewWidget({}, { small, medium: other, large: other }, {}, true), error => {
    assert.match(error.message, /tinted contrast .*Moon.*circle/);
    const [message, ...images] = error.content;
    assert.equal(message.text, error.message);
    assert.equal(images.length, 3);
    for (const [i, { data }] of images.entries()) {
      const sheet = pixels(`<svg xmlns="http://www.w3.org/2000/svg" width="1088" height="972"><image width="1088" height="972" href="data:image/png;base64,${data}"/></svg>`);
      const bg = ["001122", "112233", "f3e9c6"][i];
      assert.equal(at(sheet, 96, 90), bg);
      assert.ok(inked(sheet, 73, 108, 119, 124, bg) > 40, 'text is drawn on the circle');
    }
    return true;
  });
});

test("serif text uses Lora and default text uses Open Sans", () => {
  const width = design => {
    const image = pixels(drawingSvg(face(340, 160, [label("Hamburgefonstiv", { w: 320, design })]), "light"));
    let right = 0;
    for (let x = 0; x < 340; x++) for (let y = 14; y < 54; y++) if (at(image, x, y) !== "ffffff") right = Math.max(right, x);
    return right;
  };
  assert.notEqual(width("serif"), width("default"));
  assert.match(drawingSvg(face(160, 160, [label("A", { design: "serif" })])), /font-family="Lora,/);
  assert.match(drawingSvg(face(160, 160, [label("A")])), /font-family="'Open Sans',/);
});

test("a canvas fits the face uniformly and centered, painting the whole surface", () => {
  const svg = drawingSvg(drawing.faces.large, "light", { width: 700, height: 340 });
  const image = pixels(svg);
  assert.equal(image.width, 700);
  assert.equal(at(image, 2, 170), "ffffff");
  // The 340 square sits at x 180; its red circle centers at 180 + 170.
  assert.equal(at(image, 350, 170), "ff0000");
  assert.equal(at(image, 290, 170), "ffffff");
  const a = drawingSvg(drawing.faces.small, "light", { idPrefix: "one" }), b = drawingSvg(drawing.faces.small, "light", { idPrefix: "two" });
  assert.match(a, /id="oneg0"/);
  assert.match(b, /url\(#twog0\)/);
});

test("chat previews draw the checked layout at the family's box and fall back when stale", () => {
  const small = widgetFace(widget, widgetOptions(widget), false, now);
  assert.equal(small.drawn, true);
  assert.deepEqual([small.size.width, small.size.height], [160, 160]);
  assert.equal(small.bg, "#ffffff");
  assert.match(small.description, /8 min/);
  // An iPad size without its own face shows the large face, centered in its own box.
  const tall = widgetFace(widget, { ...widgetOptions(widget), size: "tall" }, true, now);
  assert.deepEqual([tall.size.width, tall.size.height], [340, 700]);
  assert.equal(at(pixels(tall.svg), 170, 350), "ff0000");
  // A late refresh shows the readable fallback with its stale notice, never old values as a drawing.
  const late = { ...widget, revision: 3, everyMinutes: 30, updatedAt: now - 3_600_001 * 2 };
  assert.equal(widgetCanvas(late, "small", now), undefined);
  const fallback = widgetFace(late, { ...widgetOptions(late), size: "medium" }, false, now);
  assert.equal(fallback.drawn, false);
  assert.match(fallback.description, /Out of date/);
  // A newer drawing version shows the legacy list too.
  assert.equal(widgetFace({ ...widget, drawing: { ...drawing, version: 2 } }, widgetOptions(widget), false, now).drawn, false);
});

test("a drawn layout offers no style, notes or Join settings that it would ignore", () => {
  const settings = widgetSettings({ ...widget, kind: "agenda", items: [{ label: "x", url: "https://a.b", detail: "d" }] }, widgetOptions(widget));
  assert.equal(settings.drawn, true);
  assert.equal(settings.notes, false);
  assert.equal(settings.join, false);
  const legacy = widgetSettings({ ...widget, drawing: undefined }, widgetOptions(widget));
  assert.equal(legacy.drawn, false);
  assert.equal(legacy.notes, true);
});
