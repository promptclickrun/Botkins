// Run with node test/streaming-text-smoke.mjs. The live reply in a real browser, with its real Markdown and
// styles: what shows when, that nothing moves while words fade, and that nothing runs afterward.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: "tsx",
    contents: `import { StreamingText } from './src/StreamingText';
      import './src/markdown.css';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      const root = createRoot(document.querySelector('main'));
      window.feed = (text, { done = false, animate = true } = {}) => flushSync(() => root.render(<StreamingText text={text} done={done} animate={animate}/>));`,
  },
  bundle: true, write: false, outdir: "out", jsx: "automatic", logLevel: "error", logOverride: { "empty-import-meta": "silent" },
  loader: { ".wav": "dataurl", ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const css = outputFiles.filter((file) => file.path.endsWith(".css")).map((file) => file.text).join("\n");
const js = outputFiles.find((file) => file.path.endsWith(".js")).text;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function open(reducedMotion = "no-preference") {
  const page = await browser.newPage({ reducedMotion });
  await page.setContent(`<style>${css}</style><main style="width:420px"></main>`);
  await page.addScriptTag({ content: js });
  await page.evaluate(() => {
    window.read = () => document.querySelector("main").textContent.trim();
    window.wait = (ms) => new Promise((done) => setTimeout(done, ms));
  });
  return page;
}
try {
  const page = await open();
  const result = await page.evaluate(async () => {
    const { feed, read, wait } = window;
    let text = "See ";
    feed(text);
    await wait(60);
    for (const char of "/workspace/replies/streaming.txt") {
      feed((text += char));
      if (read() !== text.trim()) throw new Error("held an ordinary fragment: " + read());
    }
    await wait(700);
    // One long batch.
    const steps = new Set();
    const tops = new Map();
    let moved = 0;
    const start = performance.now();
    feed((text += " word".repeat(160)));
    let arrived;
    while (performance.now() - start < 1200) {
      steps.add(read().length);
      if (read() === text) arrived ??= performance.now() - start;
      // A word stays where it was first drawn while it, and those after it, fade in.
      for (const span of document.querySelectorAll(".ink-word")) {
        const { top, left } = span.getBoundingClientRect(), key = top + ":" + left;
        if ((tops.get(span) ?? key) !== key) moved++;
        tops.set(span, key);
      }
      await new Promise(requestAnimationFrame);
    }
    const running = document.getAnimations().length;
    feed("short");
    const changed = read();
    feed("short " + "z ".repeat(700));
    feed("done", { done: true });
    const final = read();
    feed("done, and " + "more ".repeat(200), { animate: false });
    return { steps: steps.size, arrived, moved, words: tops.size, running, changed, final, off: read().length, spans: document.querySelectorAll(".ink-word").length };
  });
  assert.ok(result.steps > 2, "a long batch comes in steps: " + result.steps);
  assert.ok(result.arrived < 600, "and is all there soon: " + result.arrived);
  assert.ok(result.words > 5);
  assert.equal(result.moved, 0, "no word moves while it fades");
  assert.equal(result.running, 0, "nothing runs once the words are in");
  assert.deepEqual([result.changed, result.final, result.off, result.spans], ["short", "done", 1009, 0]);

  const still = await open("reduce");
  assert.deepEqual(await still.evaluate(() => {
    const text = "word ".repeat(300).trim();
    window.feed("");
    window.feed(text);
    return [window.read() === text, document.querySelectorAll(".ink-word").length];
  }), [true, 0], "Reduce Motion shows text as it arrives");
  console.log(`StreamingText: one long batch in ${result.steps - 1} steps over ${Math.round(result.arrived)} ms, ${result.words} fades, nothing moved, nothing left running`);
} finally { await browser.close(); }
