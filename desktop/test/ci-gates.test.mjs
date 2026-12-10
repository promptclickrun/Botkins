// The three CI gates (scripts/check-contrast.mjs, scripts/check-touch-parity.mjs,
// scripts/check-layer-imports.mjs) run here, so `npm test` fails on a new failure, and the color
// math under the contrast gate is checked against known values.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contrastRatio, mixColors, oklabToSrgb, parseColor, srgbToOklab, toHex } from "../scripts/gates/color.mjs";
import { parseCss, readRules } from "../scripts/gates/css.mjs";
import * as contrast from "../scripts/check-contrast.mjs";
import * as parity from "../scripts/check-touch-parity.mjs";
import * as layers from "../scripts/check-layer-imports.mjs";

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test("WCAG contrast: black on white is 21, a color on itself is 1, and the known #767676 bar", () => {
  close(contrastRatio(parseColor("#000"), parseColor("#fff")), 21);
  close(contrastRatio(parseColor("#3366cc"), parseColor("#3366cc")), 1);
  close(contrastRatio(parseColor("#767676"), parseColor("#ffffff")), 4.54, 0.01);
  // A see-through ink is drawn over its background first.
  close(contrastRatio(parseColor("rgb(0 0 0 / 0.5)"), parseColor("#fff")), contrastRatio(parseColor("#808080"), parseColor("#fff")), 0.05);
});

test("sRGB to OKLab matches the reference values and comes back", () => {
  const [L, a, b] = srgbToOklab(parseColor("#ffffff"));
  close(L, 1);
  close(a, 0);
  close(b, 0);
  const red = srgbToOklab(parseColor("#ff0000"));
  close(red[0], 0.62796, 1e-4);
  close(red[1], 0.22486, 1e-4);
  close(red[2], 0.12585, 1e-4);
  assert.equal(toHex({ ...oklabToSrgb(srgbToOklab(parseColor("#923f26"))), a: 1 }), "#923f26");
});

test("color-mix() in oklab, oklch and srgb, with percentages and transparency", () => {
  // Halfway between black and white in OKLab is L 0.5, which is #636363 in sRGB.
  assert.equal(toHex(parseColor("color-mix(in oklab, black, white)")), "#636363");
  assert.equal(toHex(parseColor("color-mix(in srgb, black, white)")), "#808080");
  // One percentage gives the other the rest; 100% of one color is that color.
  assert.equal(toHex(parseColor("color-mix(in oklab, #923f26 100%, white)")), "#923f26");
  assert.equal(toHex(parseColor("color-mix(in oklab, #ff0000 25%, #0000ff)")), toHex(parseColor("color-mix(in oklab, #0000ff 75%, #ff0000)")));
  // Mixing with transparent keeps the color and lowers its alpha (premultiplied).
  const faded = parseColor("color-mix(in oklab, #ff0000 40%, transparent)");
  assert.equal(toHex({ ...faded, a: 1 }), "#ff0000");
  close(faded.a, 0.4);
  // Percentages under 100% in total make the result see-through.
  close(parseColor("color-mix(in srgb, #ff0000 30%, #0000ff 20%)").a, 0.5);
  // OKLCH takes the shorter way round the hue circle: red (29°) to magenta (328°) passes 0°, not green.
  const lch = srgbToOklab(mixColors(parseColor("#ff0000"), parseColor("#ff00ff"), 0.5, "oklch"));
  assert.ok(lch[1] > 0.15, "the mix stays on the red-magenta side");
  // var() and nested color-mix() resolve through the lookup.
  const vars = { "--ink": "#000000", "--canvas": "#ffffff", "--hover": "color-mix(in oklab, var(--ink) 6%, transparent)" };
  close(parseColor("var(--hover)", (n) => vars[n]).a, 0.06);
});

test("the CSS reader keeps @media around rules and nested selectors", () => {
  const rules = parseCss(`.a:hover .b { opacity: 1 } @media (hover: none) { .a .b { opacity: 1; } } .c { & .d { display: none } }`);
  assert.deepEqual(rules.map((r) => r.selectors[0]), [".a:hover .b", ".a .b", ".c", ".c .d"]);
  assert.deepEqual(rules[1].atRules, ["@media (hover: none)"]);
  assert.deepEqual(rules[3].decls, [{ prop: "display", value: "none" }]);
});

test("touch parity flags a hover-only reveal and passes one with touch and focus twins", () => {
  const rules = (css) => parseCss(css).map((r) => ({ ...r, file: "x.css" }));
  const bad = parity.findViolations(rules(`.row .menu { opacity: 0 } .row:hover .menu { opacity: 1 }`));
  assert.deepEqual(bad.map((v) => [v.selector, v.missing]), [[".row:hover .menu", ["touch", "focus"]]]);
  const good = parity.findViolations(
    rules(`.row .menu { opacity: 0 } .row:hover .menu, .row:focus-within .menu { opacity: 1 } @media (hover: none) { .row .menu { opacity: 1 } }`),
  );
  assert.deepEqual(good, []);
  // A hover kept to mice by @media (hover: hover) needs no touch twin.
  const mouse = parity.findViolations(rules(`@media (hover: hover) { .row:hover .menu { opacity: 1 } } .row:focus-visible .menu { opacity: 1 }`));
  assert.deepEqual(mouse, []);
});

test("layer ratchet counts imports across src/ and desktop/", () => {
  const dir = mkdtempSync(join(tmpdir(), "layers-"));
  try {
    mkdirSync(join(dir, "src/shared"), { recursive: true });
    mkdirSync(join(dir, "desktop/link"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), `import x from "../desktop/link/x.mjs";\nimport { ipcRenderer } from "electron";\nimport y from "./shared/y";\n// import z from "../desktop/z.mjs";\n`);
    writeFileSync(join(dir, "desktop/b.mjs"), `const s = await import("../src/shared/y.ts");\nimport fs from "node:fs";\n`);
    const counts = layers.count(layers.scan(dir));
    assert.deepEqual(counts, { "renderer-to-host": 1, "renderer-to-electron": 1, "host-to-renderer": 1 });
    assert.deepEqual(layers.compare(counts, { "renderer-to-host": 2, "renderer-to-electron": 0, "host-to-renderer": 1 }), {
      counts,
      over: ["renderer-to-electron"],
      under: ["renderer-to-host"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate: no theme color pair falls below WCAG beyond the baseline", async () => {
  const result = await contrast.check();
  assert.ok(result.checked > 500, `only ${result.checked} pairs checked`);
  assert.deepEqual(result.added.map((r) => `${r.id} ${r.ratio.toFixed(2)}:1`), [], "run `node scripts/check-contrast.mjs` for details");
});

test("gate: no new hover-only reveal in src/ styles", () => {
  const result = parity.check();
  assert.deepEqual(result.added.map((v) => `${v.file}:${v.line} ${v.selector} (no ${v.missing.join(", no ")})`), []);
});

test("gate: imports across the src/ and desktop/ layers do not go up", async () => {
  const { readFileSync } = await import("node:fs");
  const baseline = JSON.parse(readFileSync(layers.BASELINE, "utf8")).counts;
  const result = layers.compare(layers.count(layers.scan()), baseline);
  assert.deepEqual(result.over, [], `counts ${JSON.stringify(result.counts)} vs baseline ${JSON.stringify(baseline)}`);
});

test("carousel indicator dots stay readable (>= 3:1) on their pill track across every desktop theme", async () => {
  const rules = readRules(new URL("../src/markdown.css", import.meta.url));
  const valueOf = (selector, prop) =>
    rules
      .filter((r) => r.selectors.includes(selector))
      .flatMap((r) => r.decls)
      .findLast((d) => d.prop === prop)?.value;

  const pillBg = valueOf(".chat-carousel-dots", "background") ?? valueOf(".chat-carousel-dots", "background-color");
  const pillBorder = valueOf(".chat-carousel-dots", "border");
  const inactiveBg = valueOf(".chat-carousel-dot", "background") ?? valueOf(".chat-carousel-dot", "background-color");
  const inactiveOpacity = Number(valueOf(".chat-carousel-dot", "opacity") ?? "1");
  const hoverBg = valueOf(".chat-carousel-dot:hover", "background") ?? valueOf(".chat-carousel-dot:hover", "background-color");
  const hoverOpacity = Number(valueOf(".chat-carousel-dot:hover", "opacity") ?? "1");
  const activeBg = valueOf(".chat-carousel-dot.active", "background") ?? valueOf(".chat-carousel-dot.active", "background-color");
  const activeHoverBg = valueOf(".chat-carousel-dot.active:hover", "background") ?? valueOf(".chat-carousel-dot.active:hover", "background-color");

  assert.ok(pillBg, ".chat-carousel-dots must paint an opaque pill background");
  assert.ok(pillBorder && pillBorder !== "0" && pillBorder !== "none", ".chat-carousel-dots must paint a border");
  assert.ok(hoverBg, ".chat-carousel-dot:hover must declare background to beat global button:hover");
  assert.ok(activeHoverBg, ".chat-carousel-dot.active:hover must declare background to beat global button:hover");

  const failures = [];
  // The veiled backdrop palettes hold only the chat's text colours: the dots sit on their own opaque pill, which no veil changes.
  for (const palette of (await contrast.palettes()).filter((p) => p.platform === "desktop" && !p.theme.startsWith("veiled-"))) {
    const lookup = (name) => palette.vars[name];
    const track = parseColor(pillBg, lookup);
    assert.ok(track && track.a === 1, `${palette.theme} ${palette.mode}: pill track must be opaque`);
    const inactive = { ...parseColor(inactiveBg, lookup), a: inactiveOpacity };
    const hovered = { ...parseColor(hoverBg, lookup), a: hoverOpacity };
    const active = parseColor(activeBg, lookup);
    for (const [label, fg] of [["inactive", inactive], ["hover", hovered], ["active", active]]) {
      const ratio = contrastRatio(fg, track);
      if (ratio < contrast.FOCUS_MIN) failures.push(`${palette.theme} ${palette.mode} ${label}: ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});
