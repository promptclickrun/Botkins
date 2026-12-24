// The desktop's thinking slider: the Fast switch beside it, and the slider itself in a real page: the
// five styles, the keyboard, a click on a level, and Reduce Motion (a still drawing of the level).
// The scenes themselves are checked once, with the phone's (mobile/tests/thinking-slider.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { fastCanChange, fastFlip, heatOf, isOff, sliderIndex } from "../src/thinking.ts";

test("isOff recognizes none and off case-insensitively", () => {
  assert.equal(isOff("none"), true);
  assert.equal(isOff("OFF"), true);
  assert.equal(isOff(""), false);
  assert.equal(isOff("low"), false);
});

test("default lands on a real model stop without adding an effort to the scale", () => {
  const stops = ["lite", "balanced", "ultra"];
  assert.equal(sliderIndex(stops, "", "balanced"), 1);
  assert.equal(sliderIndex(stops, "ultra", "balanced"), 2);
  assert.equal(sliderIndex(stops, "unknown", "missing"), 0);
  assert.equal(sliderIndex(["low", "medium", "high"], "", "high"), 2);
  assert.equal(heatOf(0, 1), 0);
  assert.deepEqual(stops.map((_, i) => heatOf(i, stops.length)), [0, 0.5, 1]);
});

test("fastCanChange allows turning off even when model lacks fast support", () => {
  assert.equal(fastCanChange(true, "off"), true);
  assert.equal(fastCanChange(false, "off"), false);
  assert.equal(fastCanChange(false, "fast"), true);
  assert.equal(fastCanChange(false, "ultrafast"), true);
});

test("fastFlip toggles fast mode and collapses to inherit on non-global scopes", () => {
  assert.equal(fastFlip("off", undefined, "global"), "fast");
  assert.equal(fastFlip("fast", undefined, "global"), "off");
  assert.equal(fastFlip("off", "off", "bot"), "fast");
  assert.equal(fastFlip("fast", "off", "bot"), null);
  assert.equal(fastFlip("fast", "fast", "chat"), "off");
  assert.equal(fastFlip("off", "fast", "chat"), null);
  assert.equal(fastFlip("off", "off", "routines", "ultrafast"), "ultrafast");
});

test("the slider in a page: five styles, keys and clicks snap to a level, and Reduce Motion holds it still", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import './style.css';
        import { ThinkingSlider } from './ThinkingSlider';
        function Page({ style, levels }) {
          const [value, set] = useState(levels[1]);
          return <div style={{ width: 360, padding: 12 }}><ThinkingSlider preview={style} label="Reasoning" levels={levels} value={value} onChange={(v) => { window.changes.push(v); set(v); }} /></div>;
        }
        const root = createRoot(document.getElementById('app'));
        window.show = (style, levels) => root.render(<Page key={style + levels.length} style={style} levels={levels} />);`,
      loader: "tsx", resolveDir: src,
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({ contents: "export const botkinArt = () => () => {}; export const useAvatarAnimations = () => true;", loader: "js" }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 500, height: 300 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent('<html><body><main id="app"></main></body></html>');
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.evaluate(() => { window.changes = []; });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
  const slider = page.getByRole("slider", { name: "Reasoning" });
  const loops = () => page.evaluate(() => document.getAnimations().filter((a) => a.effect.getTiming().iterations === Infinity && a.playState === "running").length);
  const picture = () => page.locator(".ts-scene").innerHTML();

  const levels = ["off", "low", "medium", "high", "xhigh", "max", "ultra"];
  for (const style of ["bands", "peek", "crew", "juggle", "melt"]) {
    for (const count of [2, 7]) {
      await page.evaluate(([s, l]) => window.show(s, l), [style, levels.slice(0, count)]);
      // The slider of the count before may still be up: wait for this one.
      await page.waitForFunction(([s, max]) => document.querySelector('[role="slider"]')?.getAttribute("aria-valuemax") === max && !!document.querySelector(`.ts-scene[data-style="${s}"] .ts-n`), [style, String(count - 1)]);
      assert.equal(await slider.getAttribute("aria-valuemax"), String(count - 1));
      assert.equal((await slider.boundingBox()).height, 58, "every style is the same size");
      await slider.press("End");
      assert.equal(await slider.getAttribute("aria-valuenow"), String(count - 1));
      await slider.press("Home");
      assert.equal(await slider.getAttribute("aria-valuetext"), "Off");
      await slider.press("ArrowRight");
      assert.equal(await slider.getAttribute("aria-valuetext"), "Low");
      // A click snaps to the nearest level.
      const box = await slider.boundingBox();
      await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2);
      assert.equal(await slider.getAttribute("aria-valuenow"), String(count - 1));
    }
    await page.waitForFunction(() => document.querySelector(".ts-track.is-moving"));
    assert.ok(await loops() > 0, style + " moves");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector(".ts-track.is-moving"));
    assert.equal(await loops(), 0, style + " is still with Reduce Motion");
    const full = await picture();
    await slider.press("Home");
    assert.notEqual(await picture(), full, style + " draws each level");
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }
  assert.deepEqual(errors, []);
});
