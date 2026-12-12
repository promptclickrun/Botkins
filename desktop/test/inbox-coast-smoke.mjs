// Run with node test/inbox-coast-smoke.mjs. Sample actual compositor transforms,
// including replacement loops that are already paused on their first frame.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundle = await build({
  write: false, bundle: true, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { InboxCoast } from "./InboxCoast";
    const root = createRoot(document.querySelector('main'));
    window.draw = (sunX, active = true) => {
      const frame = {
        sky: [sunX === 0.55 ? '#83bde4' : '#85bee4', '#ffb477', '#ffdf98'], water: '#477ca7', ridge: '#455979', shore: '#253e55', light: '#fff9ce',
        sunX, sunY: 1 - sunX / 2, daylight: 1, stars: 0, cloud: 0.7, fog: 0, rain: 1, snow: 0, hail: 0, storm: 0, wind: 0.4, direction: 90,
      };
      flushSync(() => root.render(<InboxCoast frame={frame} active={active} />));
    };
    window.rain = () => document.getAnimations().find(a => a.effect.getTiming().duration === 470);
    ` },
});

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function mount(t, reducedMotion) {
  const page = await browser.newPage({ reducedMotion });
  page.setDefaultTimeout(5000);
  t.after(() => page.close());
  await page.setContent('<main style="position:relative;width:680px;height:185px"></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => window.draw(0.55));
  await page.waitForFunction(state => window.rain()?.playState === state, reducedMotion === "reduce" ? "paused" : "running");
  return page;
}

async function resize(page) {
  await page.evaluate(() => { document.querySelector('main').style.width = '910px'; });
  await page.waitForFunction(() => document.querySelector('svg').getBoundingClientRect().width === 910);
}

try {
  for (const reduced of [true, false]) await test(`ambient phase holds with ${reduced ? "Reduce Motion" : "active=false"}`, async t => {
    const page = await mount(t, reduced ? "reduce" : "no-preference");
    if (!reduced) {
      await page.waitForFunction(() => window.rain().currentTime > 50);
      await page.evaluate(() => window.draw(0.55, false));
    }
    const sample = () => page.evaluate(() => {
      const rain = window.rain();
      return [rain.currentTime, getComputedStyle(rain.effect.target).transform, rain.playState];
    });
    const before = await sample();
    const color = () => page.locator("stop").first().getAttribute("stop-color");
    const oldColor = await color();
    const pausedAt = await page.evaluate(() => document.timeline.currentTime);
    await page.waitForFunction(start => document.timeline.currentTime > start + 100, pausedAt);
    await page.evaluate(active => window.draw(0.551, active), reduced);
    const tick = await sample();
    assert.notEqual(await color(), oldColor, "the sky should update while motion is paused");
    await resize(page);
    assert.deepEqual([tick, await sample()], [before, before]);
    const resumeAt = await page.evaluate(() => document.timeline.currentTime);
    if (reduced) await page.emulateMedia({ reducedMotion: "no-preference" });
    else await page.evaluate(() => window.draw(0.551));
    await page.waitForFunction(time => window.rain().currentTime > time, before[0]);
    const origin = await page.evaluate(() => window.rain().startTime);
    assert.ok(origin + before[0] >= resumeAt - 0.01, "resuming counted the inactive interval");
  });

  await test("a resize keeps the disk and reflection on the opacity timeline", async t => {
    const page = await mount(t, "no-preference");
    await page.evaluate(() => window.draw(0.87));
    await page.waitForFunction(() => document.getAnimations().some(a => a.effect.getTiming().iterations === 1 && a.currentTime > 350));
    await resize(page);
    const times = await page.evaluate(() => document.getAnimations().filter(a => a.effect.getTiming().iterations === 1).map(a => a.currentTime));
    assert.equal(times.length, 7, "opacity and the sun plus two reflection layers in each picture");
    assert.ok(Math.min(...times) >= 350, "resize restarted the fade");
    assert.ok(Math.max(...times) - Math.min(...times) < 1, `fade times: ${times}`);
  });
} finally {
  await browser.close();
}
