import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { Resvg } from "@resvg/resvg-wasm";
import { AVATAR_LIMITS, KIT_INK, compileAvatarDrawing, validateAvatarDrawing } from "../desktop/avatar-drawing.mjs";
import { rasterReady } from "../desktop/avatar-raster.mjs";
import { avatarExamples } from "../desktop/avatar-examples.mjs";

const require = createRequire(import.meta.url);
const fixture = () => JSON.parse(readFileSync(new URL("fixtures/avatar-drawing.json", import.meta.url), "utf8"));
const kit = (() => {
  const context = vm.createContext({});
  vm.runInContext(readFileSync(new URL("../design/botkins-kit/customize.js", import.meta.url), "utf8"), context);
  return vm.runInContext("Botkins", context);
})();

const decoder = await (await import("@jsquash/webp/codec/dec/webp_dec.js")).default({
  noInitialRun: true,
  instantiateWasm(imports, done) {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(require.resolve("@jsquash/webp/codec/dec/webp_dec.wasm"))), imports);
    done(instance);
    return instance.exports;
  },
});
const webp = (base64) => {
  const bytes = Buffer.from(base64, "base64");
  assert.equal(bytes.subarray(0, 4).toString(), "RIFF");
  assert.equal(bytes.subarray(8, 16).toString(), "WEBPVP8L", "lossless WebP");
  return decoder.decode(bytes);
};
await rasterReady();
const pixels = (svg) => {
  const r = new Resvg(svg);
  const image = r.render();
  const out = { width: image.width, data: Uint8Array.from(image.pixels) };
  image.free();
  r.free();
  return out;
};
const at = ({ width, data }, x, y) => Array.from(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

test("compiles a drawing into the pieces a downloaded face carries", async () => {
  const result = await compileAvatarDrawing(fixture());
  assert.deepEqual(Object.keys(result).sort(), ["colors", "drawing", "geometry", "layers", "original", "preview", "source"]);
  assert.deepEqual(result.geometry, { tx: 0, ty: 0, scale: 1, left: 86, right: 130, y: 150 });
  // The shipped Koi (avatars/packs/bloubs/1/koi.zip) was fitted by botkins-layers.py to these colors.
  assert.deepEqual(result.colors, { shell: "#c47758", ink: KIT_INK, own: ["#b96341", "#cc852d", "#f3e0c4", KIT_INK] });
  assert.deepEqual(Object.keys(result.layers), ["shell", "accent", "paper", "shade"], "no rest: every part has a role");
  for (const data of [result.preview, result.original, ...Object.values(result.layers)]) assert.match(data, /^[A-Za-z0-9+/]+=*$/, "raw base64, no data URL");
  assert.equal(Buffer.from(result.preview, "base64").subarray(1, 4).toString(), "PNG");
  assert.equal(webp(result.original).width, 512);
  for (const layer of Object.values(result.layers)) assert.equal(webp(layer).width, 384);
  const total = [result.preview, result.original, ...Object.values(result.layers)].reduce((n, s) => n + s.length, 0);
  assert.ok(total < 64 * 1024, `small enough for the Link (${total} chars)`);

  // The source reads like a kit head: the kit's renderer finds its roles, placement and anchors.
  assert.match(result.source, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 256 256" width="256" height="256"><title>Koi<\/title>/);
  assert.match(result.source, /<g transform="translate\(0 0\) scale\(1\)">/);
  assert.match(result.source, /<g data-layer="eyes" data-anchors="86,130,150" fill="#593515">/);
  assert.doesNotMatch(result.source, /<(?!\/?(svg|title|g|path|ellipse)\b)/, "only the host's own elements");
  assert.match(kit.render(result.source, "Oval", "Fern", { blink: false }), /fill="#373722"/);
});

test("a pure white faceplate still installs on a phone and renders white", async () => {
  const value = fixture();
  for (const part of value.parts) if (part.role === "paper") part.fill = "#ffffff";
  const { layers, colors } = await compileAvatarDrawing(value);
  assert.equal(colors.own[2], "#ffffff");
  assert.equal(at(webp(layers.paper), 129, 225)[3], 0);
  assert.deepEqual(at(webp(layers.shade), 129, 225), [255, 255, 255, 255]);
});

test("visible white and black shells keep the phone mask even when all their color is in shade", async () => {
  for (const fill of ["#ffffff", "#000000"]) {
    const value = fixture();
    for (const part of value.parts) if (part.role === "shell") part.fill = fill;
    const { layers, original, colors } = await compileAvatarDrawing(value);
    assert.equal(colors.own[0], fill);
    assert.equal(webp(layers.shell).width, 384);
    const gray = fill === "#ffffff" ? 255 : 0;
    assert.deepEqual(at(webp(original), 200, 188), [gray, gray, gray, 255]);
    assert.deepEqual(at(webp(layers.shade), 150, 141), [gray, gray, gray, 255]);
  }
});

test("draws eyes on the preview only, at the anchors", async () => {
  const result = await compileAvatarDrawing(fixture());
  const ink = hex(KIT_INK).map((c) => Math.round(c * 255));
  const preview = pixels(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><image width="256" height="256" href="data:image/png;base64,${result.preview}"/></svg>`);
  for (const x of [86, 130]) assert.deepEqual(at(preview, x, 150), [...ink, 255], "eye at its anchor");
  assert.notDeepEqual(at(preview, 108, 150), [...ink, 255], "no eye between the anchors");
  const original = webp(result.original);
  for (const x of [86, 130]) {
    const [r, g, b] = at({ width: 512, data: original.data }, x * 2, 300);
    assert.deepEqual([r, g, b], [0xf4, 0xe3, 0xca], "the original shows the faceplate, not an eye");
  }
});

test("layers stacked in each kit palette match the kit's own render", async () => {
  const result = await compileAvatarDrawing(fixture());
  const layers = Object.fromEntries(Object.entries(result.layers).map(([name, data]) => [name, webp(data).data]));
  const count = 384 * 384;
  for (const [palette, colors] of Object.entries(kit.palettes).filter(([, colors]) => colors)) {
    const svg = kit.render(result.source, "Oval", palette, { blink: false }).replace(/<g data-layer="eyes"[\s\S]*?<\/g>/, "").replace('width="256" height="256"', 'width="384" height="384"');
    const reference = pixels(svg).data;
    let sum = 0;
    const worst = [];
    for (let n = 0; n < count; n++) {
      let rgb = [0, 0, 0], alpha = 0;
      for (const [name, tint] of [["shell", colors[0]], ["accent", colors[1]], ["paper", colors[2]], ["shade"], ["rest"]]) {
        const layer = layers[name];
        if (!layer) continue;
        const a = layer[n * 4 + 3] / 255;
        const top = tint ? hex(tint) : [0, 1, 2].map((c) => layer[n * 4 + c] / 255);
        rgb = rgb.map((c, i) => top[i] * a + c * (1 - a));
        alpha = a + alpha * (1 - a);
      }
      let peak = 0;
      for (let c = 0; c < 4; c++) {
        const diff = Math.abs((c < 3 ? rgb[c] : alpha) * 255 - reference[n * 4 + c]);
        sum += diff;
        peak = Math.max(peak, diff);
      }
      worst.push(peak);
    }
    worst.sort((a, b) => a - b);
    const mean = sum / (count * 4), p999 = worst[Math.floor(count * 0.999)];
    // The limits of mobile/scripts/check-botkins-layers.py.
    assert.ok(mean <= 0.5 && p999 <= 8, `${palette}: mean ${mean.toFixed(3)}, p99.9 ${p999.toFixed(2)}`);
  }
});

test("validates and normalizes a strict drawing", () => {
  const raw = fixture();
  raw.name = "  Koi  ";
  raw.parts[0].fill = "#C47758";
  raw.parts[0].d = "M23 151 C24,124 41,99 63,87 L100.5 0 Z\nM1 1 Q2 2 3 3 Z";
  const drawing = validateAvatarDrawing(raw);
  assert.equal(drawing.name, "Koi");
  assert.equal(drawing.parts[0].fill, "#c47758");
  assert.equal(drawing.parts[0].d, "M23 151C24 124 41 99 63 87L100.5 0ZM1 1Q2 2 3 3Z");
  assert.deepEqual(JSON.parse(JSON.stringify(drawing)), drawing);
});

test("refuses malformed, unsafe and oversized drawings", () => {
  const with_ = (change) => { const value = fixture(); change(value); return value; };
  const path = (d) => with_((v) => { v.parts[0].d = d; });
  const cases = [
    [null, /JSON object/],
    [[], /JSON object/],
    [with_((v) => { v.svg = "<svg/>"; }), /unknown key "svg"/],
    [with_((v) => { v.parts[0].transform = "scale(2)"; }), /unknown key "transform"/],
    [with_((v) => { v.eyes.ink = "#000000"; }), /unknown key "ink"/],
    [with_((v) => { delete v.eyes; }), /missing "eyes"/],
    [with_((v) => { Object.defineProperty(v, "name", { get: () => "Koi", enumerable: true }); }), /plain data/],
    [with_((v) => { v.name = "<script>"; }), /letters, numbers/],
    [with_((v) => { v.name = "x".repeat(40); }), /1 to 32/],
    [with_((v) => { v.parts = v.parts.filter((p) => p.role !== "paper"); }), /"paper" part/],
    [with_((v) => { v.parts = v.parts.filter((p) => p.role !== "shell"); }), /"shell" part/],
    [with_((v) => { v.parts[0].role = "eyes"; }), /role must be/],
    [with_((v) => { v.parts[0].fill = "url(#x)"; }), /color like/],
    [with_((v) => { v.parts[0].fill = "red"; }), /color like/],
    [with_((v) => { v.parts = Array.from({ length: AVATAR_LIMITS.parts + 1 }, () => v.parts[0]); }), /2 to 24 parts/],
    [path("m23 151l1 1 2 0z"), /contains "m"/],
    [path("M0 0H10V10Z"), /contains "H"/],
    [path("M0 0A5 5 0 0 1 10 10Z"), /contains "A"/],
    [path("M0 0L10 0L10 10"), /close every contour/],
    [path("M0 0L10 0L10 10ZL5 5Z"), /start each contour with M/],
    [path("M0 0L10 0M5 5L6 6L7 5Z"), /before closing/],
    [path("M0 0L10 0 20 20Z"), /needs a command/],
    [path("M0 0L10 0L10Z"), /needs a number/],
    [path("M0 0L300 0L10 10Z"), /outside 0 to 256/],
    [path("M0 0L1e2 0L10 10Z"), /contains "e"/],
    [path("M-1 0L10 0L10 10Z"), /contains "-"/],
    [path("M0 0L.5 0L10 10Z"), /Write numbers/],
    [path("M0 0L1.2345 0L10 10Z"), /Write numbers/],
    [path("M0 0L1..5 0L10 10Z"), /Write numbers/],
    [path("M0,,0L10 0L10 10Z"), /Write numbers/],
    [path("M,0 0L10 0L10 10Z"), /Write numbers/],
    [path("M0 0L10\t0L10 10Z"), /contains "\\t"/],
    [path("M0 0L10 0Z"), /encloses no area/],
    [path(""), /is empty/],
    [path("M0 0L1 0L1 1Z".repeat(17)), /more than 16 contours/],
    [path("M0 0" + "L1 1".repeat(161) + "Z"), /more than 160 segments/],
    [path("M0 0L10 0L10 10Z" + " ".repeat(AVATAR_LIMITS.pathChars)), /longer than 4000/],
    [with_((v) => { v.eyes.left = "86"; }), /eyes.left must be a number/],
    [with_((v) => { v.eyes.y = 250; }), /eyes.y must be from 24 to 222/],
    [with_((v) => { v.eyes.right = v.eyes.left + 10; }), /22 to 120 units/],
  ];
  for (const [value, message] of cases) assert.throws(() => validateAvatarDrawing(value), message, JSON.stringify(value)?.slice(0, 120));
});

test("refuses a hidden shell or eyes the faceplate does not hold", async () => {
  const cases = [
    [(v) => { v.parts.push({ role: "paper", fill: "#fffadc", d: "M0 0L256 0L256 256L0 256Z" }); }, /visible shell/],
    // Eyes above the faceplate, on the shell.
    [(v) => { v.eyes.y = 100; }, /faceplate .* must cover the left eye/],
    // Eyes inside the canvas but off the drawing.
    [(v) => { v.eyes = { left: 20, right: 60, y: 40 }; }, /must cover the left eye/],
    // The right eye sits past the faceplate's edge.
    [(v) => { v.eyes = { left: 110, right: 150, y: 150 }; }, /must cover the right eye/],
    // A shell part drawn over the faceplate covers the eyes.
    [(v) => { v.parts.push({ role: "shell", fill: "#9e5c47", d: "M70 120L150 120L150 180L70 180Z" }); }, /must cover the left eye/],
    // A small accent over just the top of one eye.
    [(v) => { v.parts.push({ role: "accent", fill: "#e4bf91", d: "M124 128L136 128L136 136L124 136Z" }); }, /must cover the right eye/],
    // A faceplate too dark for the ink.
    [(v) => { for (const p of v.parts) if (p.role === "paper") p.fill = "#40281a"; }, /too dark for the eyes/],
  ];
  for (const [change, message] of cases) {
    const value = fixture();
    change(value);
    await assert.rejects(compileAvatarDrawing(value), message);
  }
});

test("new drawings pass the quality checks when they are well made, saved ones skip them", async () => {
  const good = [fixture(), ...avatarExamples.map(({ description: _, ...example }) => example)];
  // Lopsided but fine: the Koi pushed right and down, its eyes off-center on the faceplate.
  const moved = fixture();
  for (const part of moved.parts) part.d = part.d.replace(/(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)/g, (_, x, y) => `${Math.min(256, Number(x) + 14)} ${Math.min(256, Number(y) + 18)}`);
  Object.assign(moved.eyes, { left: 96, right: 144, y: 168 });
  good.push(moved);
  for (const value of good) {
    const checked = await compileAvatarDrawing(value, { checkQuality: true });
    assert.deepEqual(checked, await compileAvatarDrawing(value), `${value.name}: the check changes nothing it lets through`);
  }
});

test("refuses new drawings that are badly framed, lack a distinct shell or misplace the eyes", async () => {
  const scale = (v, k, dx, dy) => {
    for (const part of v.parts) part.d = part.d.replace(/(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)/g, (_, x, y) => `${Math.round(Number(x) * k + dx)} ${Math.round(Number(y) * k + dy)}`);
    v.eyes = { left: Math.round(v.eyes.left * k + dx), right: Math.round(v.eyes.left * k + dx) + Math.max(22, Math.round((v.eyes.right - v.eyes.left) * k)), y: Math.round(v.eyes.y * k + dy) };
  };
  const cases = [
    // The Koi at half size: valid eyes and faceplate, but a thumbnail in the box.
    [(v) => scale(v, 0.5, 64, 64), /too small/],
    // Pushed 40 units left, so its outline runs past the canvas edge and is cut off.
    [(v) => { for (const part of v.parts) part.d = part.d.replace(/(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)/g, (_, x, y) => `${Math.max(0, Number(x) - 40)} ${y}`); Object.assign(v.eyes, { left: 46, right: 90 }); }, /cut off at the left edge/],
    // Whole, but crowded into the top-left corner.
    [(v) => scale(v, 0.7, 0, 0), /off-center/],
    // Only a sliver of shell behind a faceplate that covers the head.
    [(v) => { v.parts = [{ role: "shell", fill: "#c47758", d: "M28 28L228 28L228 228L28 228Z" }, { role: "paper", fill: "#f4e3ca", d: "M30 30L226 30L226 226L30 226Z" }]; }, /Too little shell/],
    // A shell the same cream as the faceplate.
    [(v) => { for (const part of v.parts) if (part.role !== "paper") part.fill = "#efdcc2"; }, /blends into the shell/],
    // Eyes as close as the drawing allows, on a wide faceplate.
    [(v) => { v.eyes = { left: 86, right: 108, y: 150 }; }, /too close together/],
    // Eyes as far apart as the faceplate holds them.
    [(v) => { v.eyes = { left: 50, right: 145, y: 150 }; }, /too far apart/],
    // Eyes pushed against the faceplate's left side.
    [(v) => { v.eyes = { left: 52, right: 92, y: 150 }; }, /off to the left/],
    // A faceplate patch on the crown, with the eyes on it near the top of the head.
    [(v) => { v.parts.push({ role: "paper", fill: "#f4e3ca", d: "M60 50L200 50L200 100L60 100Z" }); v.eyes = { left: 105, right: 150, y: 72 }; }, /too high/],
  ];
  for (const [change, message] of cases) {
    const value = fixture();
    change(value);
    await assert.rejects(compileAvatarDrawing(value, { checkQuality: true }), (error) => error.name === "AvatarDrawingError" && message.test(error.message), String(change));
    await assert.doesNotReject(compileAvatarDrawing(value), "without the flag, the old rules alone apply");
  }
});
