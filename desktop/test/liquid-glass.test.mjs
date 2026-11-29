// Desktop & cross-platform parity tests for the Botkins Liquid Glass UI kit.
// 1. Verifies desktop/src/ui/liquid-glass and mobile/src/ui/liquid-glass share identical types.ts
//    and matching exported component/constant names (when both folders are present in the checkout).
// 2. Verifies SSR rendering, accessibility roles, flicker-free loader delay, loading states,
//    clamping helpers, and reduced-motion / reduced-transparency CSS rules.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const desktopKitDir = new URL("../src/ui/liquid-glass/", import.meta.url).pathname;
const mobileKitDir = new URL("../../mobile/src/ui/liquid-glass/", import.meta.url).pathname;
const outFile = join(new URL(".", import.meta.url).pathname, `.liquid-glass-bundle-${process.pid}.mjs`);

await build({
  stdin: {
    contents: `export * from "./index";`,
    resolveDir: desktopKitDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react"],
  plugins: [
    {
      name: "css-stub",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
      },
    },
  ],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}

const {
  LiquidSurface,
  LiquidOrbLoader,
  LiquidPulseDots,
  LiquidProgressBar,
  LiquidSkeleton,
  LiquidButton,
  LiquidIconButton,
  LiquidChip,
  LiquidField,
  LiquidSearchField,
  LiquidToggle,
  LiquidSegmented,
  LiquidSlider,
  LIQUID_LOADER_DELAY_MS,
  clampProgress,
  clampSliderValue,
} = mod;

test("cross-platform contract parity: desktop and mobile liquid-glass types.ts and exports match", () => {
  if (!existsSync(mobileKitDir)) return;
  const desktopTypes = readFileSync(join(desktopKitDir, "types.ts"), "utf8");
  const mobileTypes = readFileSync(join(mobileKitDir, "types.ts"), "utf8");
  assert.equal(desktopTypes, mobileTypes, "desktop and mobile liquid-glass/types.ts must stay identical");

  const expectedSymbols = [
    "LiquidSurface",
    "LiquidOrbLoader",
    "LiquidPulseDots",
    "LiquidProgressBar",
    "LiquidSkeleton",
    "LiquidButton",
    "LiquidIconButton",
    "LiquidChip",
    "LiquidField",
    "LiquidSearchField",
    "LiquidToggle",
    "LiquidSegmented",
    "LiquidSlider",
    "LIQUID_LOADER_DELAY_MS",
    "LIQUID_RADIUS",
    "LIQUID_SPRING",
    "clampProgress",
    "clampSliderValue",
  ];
  const desktopIndex = readFileSync(join(desktopKitDir, "index.ts"), "utf8");
  const mobileIndex = readFileSync(join(mobileKitDir, "index.ts"), "utf8");
  for (const sym of expectedSymbols) {
    assert.match(desktopIndex, new RegExp(`\\b${sym}\\b`), `desktop index exports ${sym}`);
    assert.match(mobileIndex, new RegExp(`\\b${sym}\\b`), `mobile index exports ${sym}`);
  }
});

test("shared math helpers clamp progress and snap slider steps cleanly", () => {
  assert.equal(clampProgress(-12), 0);
  assert.equal(clampProgress(42.5), 42.5);
  assert.equal(clampProgress(140), 100);
  assert.equal(clampProgress(Number.NaN), 0);

  assert.equal(clampSliderValue(3.4, 0, 10, 0.5), 3.5);
  assert.equal(clampSliderValue(15, 0, 10, 1), 10);
  assert.equal(clampSliderValue(-4, 0, 10, 1), 0);
  assert.equal(clampSliderValue(Number.NaN, 2, 8, 1), 2);
});

test("LiquidOrbLoader honors 120ms default delay and renders accessible status when delay=0", () => {
  assert.equal(LIQUID_LOADER_DELAY_MS, 120);
  assert.equal(renderToStaticMarkup(React.createElement(LiquidOrbLoader, null)), "");

  const html = renderToStaticMarkup(
    React.createElement(LiquidOrbLoader, { delay: 0, size: "lg", tone: "accent", caption: "Syncing" }),
  );
  assert.match(html, /role="status"/);
  assert.match(html, /aria-label="Loading"/);
  assert.match(html, /data-size="lg"/);
  assert.match(html, /Syncing/);
});

test("LiquidPulseDots, LiquidProgressBar, and LiquidSkeleton render accessible markup", () => {
  const dots = renderToStaticMarkup(React.createElement(LiquidPulseDots, { size: "sm" }));
  assert.equal((dots.match(/class="blg-dot"/g) ?? []).length, 3);

  const prog = renderToStaticMarkup(
    React.createElement(LiquidProgressBar, { value: 64, label: "Upload", showValue: true }),
  );
  assert.match(prog, /role="progressbar"/);
  assert.match(prog, /aria-valuenow="64"/);
  assert.match(prog, /width:64%/);
  assert.match(prog, /64%/);

  const indet = renderToStaticMarkup(
    React.createElement(LiquidProgressBar, { indeterminate: true, label: "Thinking" }),
  );
  assert.match(indet, /blg-progress-indeterminate/);
  assert.doesNotMatch(indet, /aria-valuenow=/);

  const skel = renderToStaticMarkup(React.createElement(LiquidSkeleton, { variant: "text", lines: 3 }));
  assert.equal((skel.match(/class="blg-skeleton"/g) ?? []).length, 3);
  assert.match(skel, /width:68%/);
});

test("LiquidSurface, LiquidButton, LiquidIconButton, and LiquidChip render glass states", () => {
  const surface = renderToStaticMarkup(
    React.createElement(LiquidSurface, { material: "elevated", interactive: true, radius: "xl" }, "Hello"),
  );
  assert.match(surface, /data-material="elevated"/);
  assert.match(surface, /data-interactive="true"/);
  assert.match(surface, /border-radius:26px/);

  const btn = renderToStaticMarkup(
    React.createElement(LiquidButton, { title: "Save", variant: "accent", loading: true }),
  );
  assert.match(btn, /aria-busy="true"/);
  assert.match(btn, /disabled=""/);
  assert.match(btn, /blg-btn-loader/);
  assert.match(btn, /data-hidden="true"/);

  const iconBtn = renderToStaticMarkup(
    React.createElement(LiquidIconButton, { icon: React.createElement("span", null, "+"), label: "New", badge: true }),
  );
  assert.match(iconBtn, /aria-label="New"/);
  assert.match(iconBtn, /blg-icon-badge/);

  const chip = renderToStaticMarkup(
    React.createElement(LiquidChip, { label: "Unread", selected: true, count: 4 }),
  );
  assert.match(chip, /aria-pressed="true"/);
  assert.match(chip, /blg-chip-count">4</);
});

test("LiquidField, LiquidSearchField, LiquidToggle, LiquidSegmented, and LiquidSlider render semantic controls", () => {
  const field = renderToStaticMarkup(
    React.createElement(LiquidField, {
      label: "API Key",
      value: "abc",
      onChangeText: () => {},
      clearable: true,
      error: "Invalid key",
    }),
  );
  assert.match(field, /data-floated="true"/);
  assert.match(field, /aria-invalid="true"/);
  assert.match(field, /aria-label="Clear text"/);
  assert.match(field, /role="alert">Invalid key</);

  const search = renderToStaticMarkup(
    React.createElement(LiquidSearchField, { value: "bot", onChangeText: () => {}, loading: true }),
  );
  assert.match(search, /blg-orb/);
  assert.match(search, /aria-label="Clear search"/);

  const toggle = renderToStaticMarkup(
    React.createElement(LiquidToggle, { checked: true, onChange: () => {}, label: "Liquid Glass" }),
  );
  assert.match(toggle, /role="switch"/);
  assert.match(toggle, /aria-checked="true"/);
  assert.match(toggle, /Liquid Glass/);

  const seg = renderToStaticMarkup(
    React.createElement(LiquidSegmented, {
      options: [
        { value: "day", label: "Day" },
        { value: "week", label: "Week", badge: 2 },
      ],
      value: "week",
      onChange: () => {},
    }),
  );
  assert.match(seg, /role="tablist"/);
  assert.match(seg, /aria-selected="true"/);
  assert.match(seg, /blg-seg-badge">2</);

  const slider = renderToStaticMarkup(
    React.createElement(LiquidSlider, {
      value: 75,
      min: 0,
      max: 100,
      step: 5,
      onChange: () => {},
      label: "Opacity",
      formatValue: (v) => `${v}%`,
    }),
  );
  assert.match(slider, /aria-label="Opacity"/);
  assert.match(slider, /aria-valuenow="75"/);
  assert.match(slider, /aria-valuetext="75%"/);
  assert.match(slider, /blg-slider-bubble[^>]*>75%</);
});

test("liquid-glass.css covers light/dark modes, reduced motion, and reduced transparency", () => {
  const css = readFileSync(join(desktopKitDir, "liquid-glass.css"), "utf8");
  assert.match(css, /:root\[data-mode="light"\]/);
  assert.match(css, /:root\[data-mode="dark"\]/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\)/);
  assert.match(css, /@keyframes blg-orb-breathe/);
  assert.match(css, /@keyframes blg-dot-wave/);
  assert.match(css, /@keyframes blg-glint-sweep/);
});
