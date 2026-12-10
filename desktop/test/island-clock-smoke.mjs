// The clock of the turn under way (direction C of the work display, 2026-12-09): the rail's live
// segment (src/LiveSegment.tsx), mounted alone, so every one-second interval is its clock. It ticks
// while a turn runs and the window shows, stops while the window is hidden, and leaves with the
// turn. (This file once checked the activity island's clocks, which the live segment replaced.)
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from 'react-dom/client';
    import { ContextRail, usePublishRailChat } from './ContextRail';
    import './LiveSegment';
    const root = createRoot(document.getElementById('root'));
    const chat = { id: 'c1', botId: 'pip', title: 'Turn', messages: [] };
    const stateOf = (status) => ({
      runs: [{ id: 'r1', chatId: 'c1', title: 'Turn', time: Date.now() - 42000, status, steps: [{ id: 's1', name: 'bash', label: 'npm test', status: 'Running', started: Date.now() - 5000 }] }],
      streams: status === 'Working' ? { c1: '' } : {}, requests: [], intents: {}, emotes: {}, typing: {}, speakers: {},
      bots: [{ id: 'pip', name: 'Pip' }], settings: { work: 'lines' },
    });
    function Chat({ status }) {
      usePublishRailChat(stateOf(status), chat, () => {});
      return <ContextRail chatId="c1" own={[]} />;
    }
    window.showTurn = (status) => root.render(<Chat status={status} />);` },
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
  await page.route("http://rail.test/", route => route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' }));
  await page.goto("http://rail.test/");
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
  const timerCount = () => page.evaluate(() => window.timerCount());
  await page.evaluate(() => window.showTurn("Working"));
  const segment = page.locator('.cw-rail-seg.live');
  await expect(segment).toBeVisible();
  await expect(segment).toHaveAttribute("aria-label", /^Pip is npm test, \d+ seconds, 1 step$/);
  // What it is doing (drawn twice while it shimmers, Shimmer.tsx: the line and its lit copy; the button's label is what is read).
  await expect(segment).toContainText("npm test");
  await expect.poll(timerCount).toBe(1);
  const clock = segment.locator(".cw-rail-clock");
  await expect(clock).not.toHaveText(await clock.innerText());
  // Headless Chromium keeps its page foregrounded. Supply the event sent when a real window hides.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(timerCount).toBe(0);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(timerCount).toBe(1);
  // The turn ends: the segment leaves the rail, and its clock with it.
  await page.evaluate(() => window.showTurn("Completed"));
  await expect(segment).toHaveCount(0);
  await expect.poll(timerCount).toBe(0);
  console.log("The rail's live segment: its clock ticks while the turn runs and the window shows, stops while hidden, and leaves with the turn.");
} finally {
  await browser.close();
}
