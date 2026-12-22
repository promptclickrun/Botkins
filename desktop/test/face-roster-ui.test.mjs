// Face Home's animation work (src/face/FaceHome.tsx, src/shared/faceMoves.ts) in a real page: the
// same six visible bots cost the same in a roster of 6, 30 or 100, and a roster nobody can see costs
// nothing. Timers and frames run on a stepped clock, so a minute takes no time.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const MINUTE = 60_000;

test("only the faces in view do any work, however long the roster is", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { build } = await import("vite");
  const { output } = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), configLoader: "runner", logLevel: "error",
    plugins: [{ name: "browser-kit", enforce: "pre", transform: (code, id) => id.includes("virtual:botkins-kit") ? code.replaceAll("typeof module", "typeof undefined") : undefined }],
    build: { write: false, rollupOptions: { input: fileURLToPath(new URL("fixtures/face-roster-page.tsx", import.meta.url)), output: { inlineDynamicImports: true } } },
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  // Six 80-point bands, the last one cut by the edge.
  const page = await browser.newPage({ viewport: { width: 400, height: 470 }, reducedMotion: "no-preference" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.install();
  await page.setContent('<!doctype html><style>body{margin:0}#root{height:100vh}</style><div id="root"></div>');
  await page.evaluate(() => {
    window.front = true;
    window.shown = "visible";
    document.hasFocus = () => window.front;
    Object.defineProperty(document, "visibilityState", { get: () => window.shown });
    window.work = { frames: 0, timers: 0, moves: {} };
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const id = this.closest("[data-face-band]")?.dataset.faceBand ?? "other";
      window.work.moves[id] = (window.work.moves[id] ?? 0) + 1;
      return animate.apply(this, args);
    };
    const later = window.setTimeout, frame = window.requestAnimationFrame;
    window.setTimeout = (run, ms, ...rest) => later(() => { window.work.timers++; run(...rest); }, ms);
    window.requestAnimationFrame = (run) => frame((now) => { window.work.frames++; run(now); });
  });
  for (const file of output.filter((f) => f.fileName.endsWith(".css"))) await page.addStyleTag({ content: String(file.source) });
  await page.addScriptTag({ type: "module", content: output.find((f) => f.isEntry).code });

  await page.waitForFunction(() => window.show);

  // Lets the browser's own observers answer, which the stepped clock doesn't drive.
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await page.screenshot();
      await page.clock.runFor(400);
    }
  };
  const minute = async () => {
    await settle();
    await page.evaluate(() => { window.work = { frames: 0, timers: 0, moves: {} }; });
    await page.clock.runFor(MINUTE);
    return page.evaluate(() => window.work);
  };
  const nothing = { frames: 0, timers: 0, moves: {} };
  const seen = {};
  for (const count of [6, 30, 100]) {
    await page.evaluate((n) => window.show(n), count);
    assert.equal(await page.locator("[data-face-band]").count(), count);
    assert.deepEqual(await page.locator(".face-name").allTextContents(), Array.from({ length: count }, (_, i) => "Bot " + i), "every bot, in order");
    seen[count] = await minute();
    const drawn = await page.locator(".face-art .bot-avatar").count();
    assert.ok(drawn >= 6 && drawn <= 14, `${drawn} of ${count} faces are drawn`);

    // Another window in front, a hidden window and a sheet over Home: no timer, frame or animation.
    const off = {
      blur: [() => { window.front = false; dispatchEvent(new Event("blur")); }, () => { window.front = true; dispatchEvent(new Event("focus")); }],
      hidden: [() => { window.shown = "hidden"; document.dispatchEvent(new Event("visibilitychange")); }, () => { window.shown = "visible"; document.dispatchEvent(new Event("visibilitychange")); }],
      sheet: [() => { const d = document.body.appendChild(document.createElement("dialog")); d.showModal(); }, () => document.querySelector("dialog").remove()],
    };
    for (const [name, [cover, uncover]] of Object.entries(off)) {
      await page.evaluate(cover);
      assert.deepEqual(await minute(), nothing, `${count} bots, ${name}`);
      // Named, so a failure says what kept going.
      const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").map((a) => `${a.effect.target.className} ${a.animationName ?? a.transitionProperty ?? "script"}`));
      assert.deepEqual(running, [], `${count} bots, ${name}`);
      await page.evaluate(uncover);
      await settle();
    }
    await page.evaluate(() => window.clear());
  }
  t.diagnostic("a minute of six visible bots: " + JSON.stringify(seen[6]));
  const total = ({ moves }) => Object.values(moves).reduce((a, b) => a + b, 0);
  for (const count of [30, 100]) {
    assert.deepEqual(Object.keys(seen[count].moves).sort(), Object.keys(seen[6].moves).sort(), "the same faces move");
    // A minute can begin just before or just after a blink, so each face may differ by one pass.
    for (const [id, n] of Object.entries(seen[6].moves)) assert.ok(Math.abs(seen[count].moves[id] - n) <= 4, `${id}: ${n} and ${seen[count].moves[id]}`);
    assert.equal(seen[count].frames, seen[6].frames);
    assert.ok(Math.abs(seen[count].timers - seen[6].timers) <= 8, `${seen[count].timers} and ${seen[6].timers} timers`);
  }
  assert.equal(seen[6].frames, 0, "no frame loop");
  assert.ok(total(seen[6]) > 0);
  assert.equal(seen[6].moves.bot5, undefined, "a sleeping face is still");
  assert.deepEqual(errors, []);

  // Scrolled away, only what is now in view moves; and Home comes back where it was.
  await page.evaluate(() => window.show(100));
  await settle();
  await page.evaluate(() => { document.querySelector(".face-home").scrollTop = 4000; });
  const later = await minute();
  const ids = Object.keys(later.moves).map((id) => Number(id.slice(3)));
  assert.ok(ids.length >= 3 && ids.length <= 7 && Math.min(...ids) >= 48 && Math.max(...ids) <= 56, ids.join());
  await page.evaluate(() => window.clear());
  await page.evaluate(() => window.show(100, {}, "bot50"));
  await settle();
  assert.equal(await page.evaluate(() => document.activeElement.dataset.faceBand), "bot50");
  assert.ok(Math.abs(await page.evaluate(() => document.querySelector(".face-home").scrollTop) - 4000) < 2, "the scroll place is kept");

  // Finishing while watched smiles once, then rests. Finishing unseen just shows the result.
  await page.evaluate(() => window.clear());
  const pose = () => page.locator('[data-face-band="bot0"] .bot-avatar').getAttribute("data-state");
  await page.evaluate(() => window.show(6));
  await settle();
  await page.evaluate(() => window.show(6, { bot0: "idle" }));
  assert.equal(await pose(), "completed");
  await page.clock.runFor(2000);
  assert.equal(await pose(), "idle");
  await page.evaluate(() => window.show(6));
  await settle();
  await page.evaluate(() => { window.front = false; dispatchEvent(new Event("blur")); });
  await page.evaluate(() => window.show(6, { bot0: "idle" }));
  assert.equal(await pose(), "idle");
  await page.evaluate(() => { window.front = true; dispatchEvent(new Event("focus")); });
  await settle();
  assert.equal(await pose(), "idle", "no late celebration");
  assert.deepEqual(errors, []);
});

