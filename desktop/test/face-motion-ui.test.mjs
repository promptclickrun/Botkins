// useFaceMotion in a real page (src/face/useFaceMotion.ts, src/visibleAnimation.ts): true only while
// the element is on screen, its window is in front, nothing covers it and motion is allowed. Off
// stops frame callbacks, not just drawing.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const bundle = () => build({
  stdin: { loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), contents: `
    import { useEffect, useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { useFaceMotion } from './face/useFaceMotion';
    import { observeVisibleAnimation } from './visibleAnimation';
    window.frames = {};
    window.on = {};
    window.work = {};
    function Loop({ id, enabled }) {
      const ref = useRef(null);
      const moves = useFaceMotion(ref, enabled);
      window.on[id] = moves;
      useEffect(() => {
        if (!moves) return;
        let frame = requestAnimationFrame(function tick() { window.frames[id] = (window.frames[id] ?? 0) + 1; frame = requestAnimationFrame(tick); });
        return () => cancelAnimationFrame(frame);
      }, [moves]);
      return <div ref={ref} id={id} style={{ height: 100 }}>{id}</div>;
    }
    function App() {
      const [enabled, setEnabled] = useState(true);
      window.setEnabled = setEnabled;
      useEffect(() => observeVisibleAnimation(document.getElementById('work'), (state, visible, known) => { window.work = { state, visible, known }; }), []);
      return <>
        <div id="scroller" style={{ height: 300, overflow: 'auto' }}><Loop id="top" enabled={enabled} /><div style={{ height: 2000 }} /><Loop id="low" enabled={enabled} /></div>
        <dialog id="modal"><Loop id="inside" enabled={enabled} /></dialog>
        <div id="sheet" role="dialog" hidden><Loop id="sheeted" enabled={enabled} /></div>
        <div id="work">work</div>
      </>;
    }
    createRoot(document.getElementById('app')).render(<App />);
` },
  bundle: true, write: false, jsx: "automatic", outdir: "out", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "placeholder", setup(b) {
    b.onResolve({ filter: /^\.\.\/Avatar$/ }, () => ({ path: "avatar", namespace: "placeholder" }));
    b.onLoad({ filter: /.*/, namespace: "placeholder" }, () => ({ contents: "export const useAvatarAnimations = () => true" }));
  } }],
});

test("an element moves only while the person can see it in the front window", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 400, height: 500 }, reducedMotion: "no-preference" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent('<main id="app"></main>');
  // The page can't take real focus or be minimized here, so the two browser answers are set by hand.
  await page.evaluate(() => {
    window.front = true;
    window.shown = "visible";
    document.hasFocus = () => window.front;
    Object.defineProperty(document, "visibilityState", { get: () => window.shown });
    // Counts how many loop frames each element ran over the next 12 frames.
    window.count = async () => {
      const before = { ...window.frames };
      for (let i = 0; i < 12; i++) await new Promise((done) => setTimeout(done, 16));
      return Object.fromEntries(["top", "low", "inside", "sheeted"].map((id) => [id, (window.frames[id] ?? 0) - (before[id] ?? 0) > 0]));
    };
  });
  await page.addScriptTag({ content: (await bundle()).outputFiles[0].text });
  const moving = async (...ids) => {
    const want = Object.fromEntries(["top", "low", "inside", "sheeted"].map((id) => [id, ids.includes(id)]));
    await page.waitForFunction((w) => Object.entries(w).every(([id, on]) => window.on[id] === on), want);
    assert.deepEqual(await page.evaluate(() => window.count()), want, "frame callbacks match");
  };
  const work = () => page.evaluate(() => window.work);

  await moving("top");
  await page.waitForFunction(() => window.work.known);
  assert.deepEqual(await work(), { state: "running", visible: true, known: true });

  // Scrolled away, then back.
  await page.evaluate(() => { document.getElementById("scroller").scrollTop = 5000; });
  await moving("low");
  await page.evaluate(() => { document.getElementById("scroller").scrollTop = 0; });
  await moving("top");

  // Another window in front. Work that only needs the element on screen goes on.
  await page.evaluate(() => { window.front = false; window.dispatchEvent(new Event("blur")); });
  await moving();
  assert.deepEqual(await work(), { state: "paused", visible: true, known: true });
  await page.evaluate(() => { window.front = true; window.dispatchEvent(new Event("focus")); });
  await moving("top");

  // Minimized or hidden.
  await page.evaluate(() => { window.shown = "hidden"; document.dispatchEvent(new Event("visibilitychange")); });
  await moving();
  assert.equal((await work()).visible, false);
  await page.evaluate(() => { window.shown = "visible"; document.dispatchEvent(new Event("visibilitychange")); });
  await moving("top");

  // A modal dialog, then an aria-modal sheet: only what is on top moves.
  await page.evaluate(() => document.getElementById("modal").showModal());
  await moving("inside");
  await page.evaluate(() => document.getElementById("modal").close());
  await moving("top");
  await page.evaluate(() => { const sheet = document.getElementById("sheet"); sheet.hidden = false; sheet.setAttribute("aria-modal", "true"); });
  await moving("sheeted");
  await page.evaluate(() => { const sheet = document.getElementById("sheet"); sheet.hidden = true; sheet.removeAttribute("aria-modal"); });
  await moving("top");

  // An inert page, and an element another drawing stands in for.
  for (const name of ["inert", "data-motion-held"]) {
    await page.evaluate((n) => document.getElementById("scroller").setAttribute(n, ""), name);
    await moving();
    await page.evaluate((n) => document.getElementById("scroller").removeAttribute(n), name);
    await moving("top");
  }

  // Reduce Motion, and the element's own switch.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await moving();
  assert.equal((await work()).state, "reduced");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await moving("top");
  await page.evaluate(() => window.setEnabled(false));
  await moving();
  assert.deepEqual(errors, []);
});
