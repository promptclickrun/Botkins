// Mount just the island, so every one-second interval belongs to its card or clock.
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from 'react-dom/client';
    import { ActivityIsland } from './ActivityIsland';
    const root = createRoot(document.getElementById('root'));
    window.showIsland = expanded => root.render(<ActivityIsland key={String(expanded)} expanded={expanded}
      who="Pip" thoughts={false} waiting={false} run={{id: String(expanded), time: Date.now(), steps: []}} />);` },
  write: false, bundle: true, jsx: "automatic", loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "omit-unmounted-components", setup(b) {
    b.onResolve({ filter: /^\.\/(Avatar|Pages|Backdrop|RichText)$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const BotAvatar = null, useAsk = null, Backdrop = null, BackdropPreview = null, RichText = null;" }));
  } }],
});
const browser = await chromium.launch({ executablePath: chromium.executablePath() });
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.on("pageerror", error => console.error(error));
  await page.route("http://island.test/", route => route.fulfill({ contentType: "text/html", body: '<main id="root"></main><div style="height:200vh"></div>' }));
  await page.goto("http://island.test/");
  await page.evaluate(() => {
    window.botkins = {};
    const active = new Set();
    const start = window.setInterval, stop = window.clearInterval;
    window.setInterval = (...args) => {
      const id = start(...args);
      if (args[1] === 1000) active.add(id);
      return id;
    };
    window.clearInterval = id => { active.delete(id); stop(id); };
    window.timerCount = () => active.size;
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  for (const expanded of [false, true]) {
    await page.evaluate(value => window.showIsland(value), expanded);
    const timerCount = () => page.evaluate(() => window.timerCount());
    const visibleCount = expanded ? 2 : 1;
    await expect.poll(timerCount).toBe(visibleCount);
    const clock = page.locator(expanded ? '.island-clock' : '.island-chip-meta');
    await expect(clock).not.toHaveText(await clock.innerText());
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect.poll(timerCount).toBe(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(timerCount).toBe(visibleCount);
    // Headless Chromium keeps its page foregrounded. Supply the event sent when a real window hides.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(timerCount).toBe(0);
    await page.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(timerCount).toBe(visibleCount);
  }
  console.log('Reduced motion: chip and card clocks tick while visible and stop off-screen or hidden.');
} finally {
  await browser.close();
}
