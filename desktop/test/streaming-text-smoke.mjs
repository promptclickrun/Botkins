// Run with node test/streaming-text-smoke.mjs. Control animation frames independently
// of React commits so rapid appends cannot hide a cancelled frame behind a fast CPU.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: "tsx",
    contents: `import { StreamingText } from './src/StreamingText';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      const root = createRoot(document.querySelector('main'));
      window.feed = (text, done = false) => flushSync(() => root.render(<StreamingText text={text} done={done}/>));
      window.frame = cb => flushSync(() => cb(performance.now()));`,
  },
  // The view's own imports bring a stylesheet and two sounds.
  bundle: true, write: false, outdir: "out", loader: { ".wav": "dataurl" }, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "plain-body", setup(b) {
    // main-chat-smoke covers the actual Markdown renderer. Here we need exact visible lengths.
    b.onResolve({ filter: /^\.\/RichText$/ }, () => ({ path: "body", namespace: "plain" }));
    b.onLoad({ filter: /.*/, namespace: "plain" }, () => ({ contents: "export const RichBody=({text})=>text, OpenCodeBlock=({code})=>code" }));
  } }],
});

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  await page.setContent("<main></main>");
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
  const result = await page.evaluate(() => {
    const pending = new Map();
    let id = 0;
    window.requestAnimationFrame = cb => { pending.set(++id, cb); return id; };
    window.cancelAnimationFrame = handle => pending.delete(handle);
    const read = () => document.querySelector("main").textContent;
    let text = "See ";
    for (const char of "/workspace/replies/streaming.txt") {
      window.feed(text += char);
      if (read() !== text) throw new Error("held an ordinary fragment");
    }
    window.feed(text += " word".repeat(200));
    const first = id;
    for (let n = 0; n < 12; n++) window.feed(text += " next");
    if (pending.size !== 1 || !pending.has(first)) throw new Error("appends restarted the burst clock");
    let frames = 0;
    while (pending.size && frames++ < 100) {
      const [handle, cb] = pending.entries().next().value;
      pending.delete(handle);
      const before = read();
      window.frame(cb);
      if (read().length <= before.length || !text.startsWith(read())) throw new Error("frame did not advance");
    }
    const caughtUp = read() === text;
    window.feed("short");
    window.feed("z".repeat(1500));
    window.feed("done", true);
    return { caughtUp, frames, final: read(), pending: pending.size };
  });
  assert.ok(result.caughtUp && result.frames > 1 && result.frames < 100);
  assert.equal(result.final, "done");
  assert.equal(result.pending, 0);
  console.log("StreamingText: 32 immediate path fragments, one burst clock, no pending frame after completion");
} finally { await browser.close(); }
