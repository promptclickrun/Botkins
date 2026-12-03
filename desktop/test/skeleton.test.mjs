// Desktop Skeleton (src/Skeleton.tsx): placeholder rows for a chip or filter press.
// 1. Nothing before 120ms by default, so a fast switch never flashes.
// 2. With delay 0: one "Loading" status region, rows of an avatar and text bars, hidden from screen readers.
// 3. skeleton.css stills the band under reduced motion and steps it otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const outFile = join(new URL(".", import.meta.url).pathname, `.skeleton-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { Skeleton } from "./Skeleton";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [{ name: "css-stub", setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" })); } }],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}
const { Skeleton } = mod;

test("Skeleton renders nothing before its 120ms delay", () => {
  assert.equal(renderToStaticMarkup(React.createElement(Skeleton, null)), "");
});

test("Skeleton draws the asked rows in one hidden block inside a Loading status region", () => {
  const html = renderToStaticMarkup(React.createElement(Skeleton, { delay: 0, rows: 3, lines: 2, avatar: 40 }));
  assert.match(html, /^<div class="skeleton" role="status" aria-label="Loading" aria-live="polite"><div aria-hidden="true">/);
  assert.equal((html.match(/class="skeleton-row"/g) ?? []).length, 3);
  assert.equal((html.match(/skeleton-avatar/g) ?? []).length, 3);
  assert.match(html, /width:40px;height:40px/);
  assert.equal((html.match(/skeleton-line"/g) ?? []).length, 6, "two lines a row");
  const bare = renderToStaticMarkup(React.createElement(Skeleton, { delay: 0, rows: 2, avatar: 0 }));
  assert.doesNotMatch(bare, /skeleton-avatar/);
});

test("skeleton.css steps one shared band and stills it under reduced motion", () => {
  const css = readFileSync(new URL("../src/skeleton.css", import.meta.url), "utf8");
  assert.match(css, /background-attachment: fixed/, "every bone paints the same window-fixed band");
  assert.match(css, /steps\(12, end\)/);
  assert.match(css, /animation-play-state: var\(--visible-animation-state, paused\)/, "paused until observeVisibleAnimation says it is seen");
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.skeleton-bone \{\s*animation: none;\s*background-image: none;/);
});
