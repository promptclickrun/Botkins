import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const outFile = join(new URL(".", import.meta.url).pathname, `.loading-grid-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: `export { LoadingGrid, LOADING_GRID_DELAY_MS } from "./LoadingGrid";`,
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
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

const { LoadingGrid, LOADING_GRID_DELAY_MS } = mod;

test("desktop LoadingGrid defaults to 120ms delay and hides initial markup before threshold", () => {
  assert.equal(LOADING_GRID_DELAY_MS, 120);
  const initial = renderToStaticMarkup(React.createElement(LoadingGrid, null));
  assert.equal(initial, "", "default 120ms delay renders nothing synchronously so fast switches never flash");
});

test("compact transitions show a decorative Beacon and preserve the status caption", () => {
  const html = renderToStaticMarkup(React.createElement(LoadingGrid, { delay: 0, compact: true, caption: 'Loading files' }));
  assert.match(html, /role="status"/);
  assert.match(html, /aria-label="Loading"/);
  assert.match(html, /loading-grid-region compact/);
  assert.match(html, /class="cove-beacon" aria-hidden="true"/);
  assert.match(html, />Loading files</);
  assert.doesNotMatch(html, /crew-launch/);
});

test("launch shows the three faces instead of the Beacon", () => {
  const html = renderToStaticMarkup(React.createElement(LoadingGrid, { delay: 0, launch: true, label: 'Opening Botkins' }));
  assert.match(html, /aria-label="Opening Botkins"/);
  assert.match(html, /class="crew-launch-art" aria-hidden="true"/);
  assert.doesNotMatch(html, /cove-beacon/);
});

test("Cove motion pauses when hidden and stops for reduced motion", () => {
  const css = readFileSync(new URL("../src/loading-grid.css", import.meta.url), "utf8");
  assert.match(css, /animation-play-state: paused/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none/);
});
