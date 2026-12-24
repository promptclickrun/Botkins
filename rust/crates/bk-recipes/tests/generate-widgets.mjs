// What the JavaScript widget modules answer (widget-art, widget-bindings, widget-icon-catalog, widget-tree,
// widget-drawing and widget-raster), so the Rust pipeline can be held to it. Big answers are kept as hashes.
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { DESKTOP, hash, sections, write } from "./lib.mjs";

const load = (file) => import(pathToFileURL(path.join(DESKTOP, file)).href);
const run = (fn) => { try { return { out: fn() }; } catch (error) { return { err: error.message }; } };

// A one-pixel PNG.
const chunk = (type, body) => {
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
  const tail = Buffer.alloc(4); tail.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), body])));
  return Buffer.concat([head, Buffer.from(type), body, tail]);
};
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
const T = (text, extra = {}) => ({ type: "Text", text, ...extra });
const V = (children, extra = {}) => ({ type: "VStack", children, ...extra });
const H = (children, extra = {}) => ({ type: "HStack", children, ...extra });
const data = { label: "Steps", value: 7421, goal: 10000, unit: "steps", flag: true, off: false, history: [3, 5, 2, 8, 6, 9, 4],
  items: [{ name: "Oat milk", n: 2 }, { name: "Eggs", n: 12 }, { name: "Spinach", n: 1 }], url: "https://example.com", note: "Walk every day" };
const bold = { size: 28, weight: 700 };
const cases = [
  ["metric", { small: V([T("{{label}}", { font: { size: 13, weight: 600 } }), T("{{value}}", { font: bold, lineLimit: 1 })], { padding: 14, spacing: 4 }),
    medium: H([V([T("{{label}}"), T("{{value}} {{unit}}", { font: { size: 24, weight: 800, monospacedDigits: true } })], { alignment: "leading" }),
      { type: "Ring", value: "{{value}}", max: "{{goal}}", frame: { width: 80, height: 80 } }], { padding: 16, spacing: 12 }),
    large: V([T("{{label}}", { font: { size: 20, weight: 700, design: "serif" } }), { type: "Chart", style: "area", values: "{{history}}", frame: { height: 120 } },
      { type: "Bar", value: "{{value}}", max: "{{goal}}" }, { type: "Divider" }, T("{{note}}", { lineLimit: 2, alignment: "center" })], { padding: 16, spacing: 8, background: { light: "#fff7e6", dark: "#222222", tinted: "#334455" } }) }],
  ["fit", { small: V([T("A rather long heading that must shrink to fit this small box", { minimumScale: 0.5, lineLimit: 3, font: { size: 22, weight: 700 } })], { padding: 12 }),
    medium: V([T("Short")], { padding: 10 }), large: V([T("Large")], { padding: 10 }) }],
  ["nofit", { small: V([T("An enormous word like supercalifragilisticexpialidocious", { font: { size: 40 } })], { padding: 12 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["repeat", { small: V([T("List")], { padding: 14 }),
    medium: V([{ type: "HStack", repeat: "{{items}}", children: [T("{{item.name}}", { lineLimit: 1 }), T("{{item.n}}", { alignment: "trailing" })] }, T("Hidden", { show: "{{off}}" }), T("Shown", { hide: "{{off}}" })], { padding: 14, spacing: 2 }),
    large: { type: "Grid", columns: 2, spacing: 6, padding: 14, children: [T("a"), T("b"), T("{{items.length}}"), T("{{items.1.name}}")] } }],
  ["actions", { small: V([{ type: "Button", intent: "openChat", label: "Open the chat", children: [T("Chat", { frame: { height: 50 } })] }], { padding: 10 }),
    medium: H([{ type: "Link", target: "usage", label: "Usage", frame: { width: 120, height: 60 }, children: [T("Usage")] }, T("Hi")], { padding: 10, spacing: 10 }),
    large: V([T("Large"), { type: "Button", intent: "openUsage", label: "x", children: [{ type: "Button", intent: "openChat", label: "y", children: [T("nested")] }] }], { padding: 10 }) }],
  ["actions-ok", { small: V([{ type: "Button", intent: "openChat", label: "Open the chat", children: [T("Chat")] }], { padding: 10 }),
    medium: H([{ type: "Link", target: "usage", label: "Usage", frame: { width: 120 }, children: [T("Usage")] }, { type: "Spacer" }, T("Hi")], { padding: 10, spacing: 10 }),
    large: V([T("Large")], { padding: 10 }), extraLarge: V([T("Wide", { font: { size: 30, design: "monospaced" } })], { padding: 20 }) }],
  ["marks", { small: V([T("Marks")], { padding: 14 }),
    medium: { type: "ZStack", padding: 8, children: [{ type: "Shape", shape: "capsule", fill: "#dbeafe", frame: { width: 200, height: 40 } }, { type: "Shape", shape: "path", d: "M 10 90 L 50 10 Q 70 50 90 90 Z", stroke: "#1d4ed8", strokeWidth: 3, frame: { width: 60, height: 60 } },
      { type: "Icon", name: "sun", weight: "bold", frame: { width: 30, height: 30 } }, T("Marks", { font: { size: 14 } })] },
    large: V([T("Large"), { type: "Icon", name: "cloud-rain", symbol: "cloud.rain", frame: { height: 40 } }, { type: "Chart", style: "bar", values: [1, -2, 3] }, { type: "Image", src: `data:image/png;base64,${PNG}`, label: "A pixel", frame: { width: 40, height: 40 } }], { padding: 12, spacing: 4 }) }],
  ["marks-ok", { small: V([T("Marks")], { padding: 14 }),
    medium: H([{ type: "Shape", shape: "path", d: "M 10 90 L 50 10 Q 70 50 90 90 Z", fill: "#1d4ed8", stroke: "#0f172a", strokeWidth: 3, frame: { width: 60 } },
      { type: "Icon", name: "sun", weight: "bold", frame: { width: 40 } }, { type: "Shape", shape: "capsule", fill: { colors: ["#fecaca", "#bfdbfe"], angle: 90 }, frame: { width: 60, height: 30 } }, T("Marks", { font: { size: 14 } })], { padding: 8, spacing: 6 }),
    large: V([T("Large"), { type: "Icon", name: "cloud-rain", symbol: "cloud.rain", frame: { height: 40 } }, { type: "Chart", style: "bar", values: [1, -2, 3], frame: { height: 60 } }, { type: "Chart", style: "line", values: [4, 4, 4], frame: { height: 30 } },
      { type: "Image", src: `data:image/png;base64,${PNG}`, label: "A pixel", frame: { width: 40, height: 40 } }], { padding: 12, spacing: 4 }) }],
  ["contrast", { small: V([T("Hard to read", { foreground: "#cccccc", font: { size: 16 } })], { padding: 14, background: "#ffffff" }), medium: V([T("x")]), large: V([T("x")]) }],
  ["contrast-art", { small: V([T("Over a shape", { foreground: { light: "#222222", dark: "#eeeeee", tinted: "#ffffff" } }), { type: "Shape", shape: "rect", fill: "#777777", frame: { width: 120, height: 120 } }], { padding: 10 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["rotate", { small: { type: "ZStack", children: [T("Tilted", { rotation: 30, font: { size: 18, weight: 700 } })], padding: 20 }, medium: V([T("x")]), large: V([T("x")]) }],
  ["overlap", { small: { type: "ZStack", padding: 20, children: [T("One"), T("Two")] }, medium: V([T("x")]), large: V([T("x")]) }],
  ["corner", { small: V([T("Corner", { offset: { x: -50, y: -60 } })], { padding: 1 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["bounds", { small: V([T("x", { offset: { x: 300 } })], { padding: 5 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["unresolved", { small: V([T("{{missing}}")]), medium: V([T("x")]), large: V([T("x")]) }],
  ["badnode", { small: V([{ type: "Script", text: "x" }]), medium: V([T("x")]), large: V([T("x")]) }],
  ["extra", { small: V([T("x", { onTap: "run()" })]), medium: V([T("x")]), large: V([T("x")]) }],
  ["notext", { small: V([{ type: "Spacer" }]), medium: V([T("x")]), large: V([T("x")]) }],
  ["padding", { small: V([T("x")], { padding: 90 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["binding-text", { small: V([T("{{label}}: {{value}} of {{goal}} ({{ nope")]), medium: V([T("x")]), large: V([T("x")]) }],
  ["too-wide", { small: H([T("a", { frame: { width: 100 } }), T("b", { frame: { width: 100 } })], { padding: 10 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["images", { small: V([T("x"), { type: "Image", src: `data:image/png;base64,${PNG.slice(0, 40)}`, label: "bad" }], { padding: 10 }), medium: V([T("x")]), large: V([T("x")]) }],
  ["gauge", { small: V([T("G"), { type: "Gauge", value: 0, thickness: 8 }, { type: "Ring", value: 100, max: 100, track: "#dddddd", fill: { colors: ["#ff0000", "#0000ff"], angle: 90 } }], { padding: 10 }), medium: V([T("x")]), large: V([T("x")]) }],
];

const paths = ["M 0 0 L 10 10", "m1 2 3 4 5 6", "M10 10 h5 v5 H0 V0 z", "M0 0 C 1 2 3 4 5 6 S 7 8 9 10", "M0 0 Q 1 2 3 4 T 5 6", "M10 10 a5 5 0 0110 10", "M10 10 A 5 5 30 1 0 20 20 Z", "M0 0 A 0 5 0 0 1 10 10",
  "L 1 1", "M 0 0 L 1", "M 0 0 X 1 1", "M 0 0 L 1e5 1", "M1e3 .5 L-.5-.5", "M 0 0 a1 1 0 2 0 5 5", "", "   ", "M 0 0 L 4001 0", "M 0 0 z 5 5", "M 0 0 L 1 1 2 2 3 3", "M0,0,L1,1", "M 0 0 A 50 50 0 1 1 1 1", "M 1.005 2.675 L 3.14159 2.71828"];
const arts = [
  [{ palette: { bg: "#102030", fg: "#ffffff", accent: "#ffcc00" }, layers: [{ type: "circle", cx: 50, cy: 50, r: 30, fill: "#FF0000" }, { type: "ring", cx: 100, cy: 80, r: 40, value: 30, fill: "#00ff00" }] }, "metric"],
  [{ background: { colors: ["#000000", "#ffffff"], angle: 45 }, box: [200, 100], fit: "contain", anchor: "left", reserve: { side: "right", fraction: 0.3 }, layers: [{ type: "path", d: "m0 0 l10 10 a5 5 0 0 1 10 10 z", fill: "#abcdef", opacity: 0.5, blur: 3 }, { type: "text", text: " ☀️ ", x: 5, y: 5, size: 20, weight: "bold" }] }, "list"],
  [{ small: { layers: [{ type: "rect", x: 0, y: 0, w: 160, h: 160, r: 12, fill: "#ff00ff" }] }, medium: { palette: { bg: "#000000", fg: "#ffffff" } } }, "list"],
  [{ palette: { bg: "#777777", fg: "#888888" } }, "list"], [{ layers: [{ type: "rect", x: 0, y: 0, w: 1, h: 1 }] }, "list"], [{ layers: [{ type: "ring", cx: 0, cy: 0, r: 5, bind: "first", fill: "#ffffff" }] }, "agenda"],
  [{ layers: [{ type: "blob" }] }, "list"], [{}, "list"], [[], "list"], [{ small: { layers: [] } }, "list"], [{ layers: [{ type: "circle", cx: 1, cy: 1, r: 1, fill: "#fff" }] }, "list"], [{ layers: [{ type: "text", text: "x\u0007", x: 0, y: 0, size: 5 }] }, "list"],
  [{ layers: Array.from({ length: 49 }, () => ({ type: "circle", cx: 1, cy: 1, r: 1, fill: "#ffffff" })) }, "list"], [{ box: [10, 10], layers: [{ type: "circle", cx: 1, cy: 1, r: 1, fill: "#ffffff" }] }, "list"], [{ reserve: { side: "up" }, layers: [{ type: "circle", cx: 1, cy: 1, r: 1, fill: "#ffffff" }] }, "list"],
];
const icons = [["sun", "bold"], ["acorn", "duotone"], ["airplane-tilt", "fill"], ["book-open", "thin"], ["nope", "regular"], ["sun", "huge"], ["x", "light"], ["arrow-left", "regular"], ["cloud-rain", "duotone"]];
const choices = [{ name: "sun" }, { name: "book", weight: "bold" }, { name: "basket", position: "left", size: 40, color: "#ff8800" }, { name: "sun", position: "ring" }, null, { name: "airplane-tilt", weight: "fill", position: "right", size: 96 }, { name: "zzz" }];

sections.widgets = async () => {
  const { normalizePath, normalizeArt, fallbackStyle } = await load("widget-art.mjs");
  const { phosphorCatalog, applyWidgetIcon } = await load("widget-icon-catalog.mjs");
  const { placedArtwork } = await load("widget-geometry.mjs");
  const { compileWidget } = await load("widget-tree.mjs");
  const { checkWidgetInput } = await load("widget-bindings.mjs");
  const { drawingSvg, drawingWords, readDrawing, checkFace } = await load("widget-drawing.mjs");
  const { render } = await load("widget-raster.mjs");
  const catalog = phosphorCatalog();
  const records = [];
  for (const d of paths) records.push({ k: "path", d, ...run(() => normalizePath(d, "p")) });
  for (const [art, kind] of arts) records.push({ k: "art", art, kind, ...run(() => { const out = normalizeArt(art, kind); return out === undefined ? null : { h: hash(out), bytes: JSON.stringify(out).length, style: fallbackStyle(out) }; }) });
  for (const [name, weight] of icons) records.push({ k: "icon", name, weight, ...run(() => hash(catalog.paths(name, weight))) });
  for (const choice of choices) for (const art of [undefined, arts[0][0]]) {
    const widget = { kind: "list", ...(art && { art: normalizeArt(art, "list") }) };
    records.push({ k: "apply", choice, art: art ? 1 : 0, ...run(() => { applyWidgetIcon(widget, choice); return widget.icon ? { icon: widget.icon, h: hash(widget.iconPaths) } : null; }) });
  }
  for (const [name, layout] of cases) {
    const record = { k: "compile", name, layout, data };
    Object.assign(record, run(() => {
      checkWidgetInput(layout, data, ["small", "medium", "large", "extraLarge", "tall"]);
      const { drawing, items } = compileWidget(layout, data);
      const svgs = [];
      for (const [family, face] of Object.entries(drawing.faces)) for (const mode of ["light", "dark", "tinted"]) svgs.push(drawingSvg(face, mode, {}));
      const pixels = [];
      for (const [family, face] of Object.entries(drawing.faces)) {
        const flat = { ...face, layers: face.layers.filter(l => l.type !== "text" && l.type !== "action") };
        pixels.push(hash(Buffer.from(render(drawingSvg(flat, "dark", { width: face.width, height: face.height }), true)).toString("base64")));
      }
      return { drawing: hash(drawing), items, svg: hash(svgs), words: hash(Object.values(drawing.faces).map(drawingWords)), pixels, read: hash(readDrawing(drawing) ?? null) };
    }));
    records.push(record);
  }
  write("widgets", records);
};
