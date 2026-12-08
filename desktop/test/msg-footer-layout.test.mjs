// The reply footer (variant 1D): the receipt or folded line and its rail sit in one left group that
// takes the whole row, and the message actions float in at its right end on hover or focus.
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { parseCss } from "../scripts/gates/css.mjs";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.msg-footer-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { MessageFooter, TimelineFold } from "./ChatActivity";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\/(A2uiSurface|ConnectCard|McpAppCard|RichText|Today)$/ }, (args) => ({ path: args.path, namespace: "stub-ui" }));
        b.onLoad({ filter: /.*/, namespace: "stub-ui" }, () => ({
          contents: `export default function Stub() { return null; }
export const ConnectCard = Stub; export const McpAppCard = Stub; export const RichText = Stub; export const Block = Stub;`,
          loader: "js",
        }));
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
const { MessageFooter, TimelineFold } = mod;

const actions = React.createElement("div", { className: "msg-actions", role: "toolbar" }, React.createElement("button", null, "Copy"));
const fold = (props) => renderToStaticMarkup(React.createElement(TimelineFold, { line: "Worked 42s", count: "9 steps", ...props }));

test("the inline fold puts its line and rail in the left group and the actions after it", () => {
  const html = fold({ inline: true, inlineActions: actions, todoRail: React.createElement("span", { className: "rail" }, "Todos 1/2") });
  const row = html.match(/<div class="turn-rails msg-footer"><div class="msg-footer-main">(.*?)<\/div><div class="msg-actions"/);
  assert.ok(row, "msg-footer holds msg-footer-main, then msg-actions as its own child: " + html);
  assert.match(row[1], /class="timeline-fold-line"/);
  assert.match(row[1], /class="rail"/);
  assert.doesNotMatch(row[1], /msg-actions/, "the actions are not in the left group");
});

test("a receipt sits in the left group and the actions are the row's own right child", () => {
  const receipt = React.createElement("div", { className: "island-slot done inline" }, "Worked 42s · 9 steps");
  const html = renderToStaticMarkup(React.createElement(MessageFooter, { actions }, receipt));
  assert.equal(html, '<div class="msg-footer"><div class="msg-footer-main"><div class="island-slot done inline">Worked 42s · 9 steps</div></div><div class="msg-actions" role="toolbar"><button>Copy</button></div></div>');
});

test("a reply with no receipt keeps the same row: an empty left group, then the actions", () => {
  const html = renderToStaticMarkup(React.createElement(MessageFooter, { actions }));
  assert.equal(html, '<div class="msg-footer"><div class="msg-footer-main"></div><div class="msg-actions" role="toolbar"><button>Copy</button></div></div>');
});

test("a fold that is not inline keeps its plain rail row and no footer", () => {
  const html = fold({ inlineActions: actions });
  assert.match(html, /<div class="turn-rails"><button/);
  assert.doesNotMatch(html, /msg-footer|msg-actions/);
});

const rules = (file) => parseCss(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"));
const decls = (list, selector, media) =>
  Object.fromEntries(list.filter((r) => r.selectors.includes(selector) && (media === undefined ? !r.atRules.length : r.atRules.some((m) => m.includes(media)))).flatMap((r) => r.decls.map((d) => [d.prop, d.value.trim()])));

test("the footer row reserves nothing for the actions: they sit absolutely at its right edge", () => {
  const canvas = rules("canvas.css");
  assert.equal(decls(canvas, ".msg-footer").position, "relative");
  const main = decls(canvas, ".msg-footer-main");
  assert.equal(main.flex, "1");
  assert.equal(main["min-width"], "0");
  const acts = decls(canvas, ".msg-footer > .msg-actions");
  assert.equal(acts.position, "absolute");
  assert.equal(acts.right, "0");
  assert.equal(decls(rules("island.css"), ".island-slot.inline").flex, "1");
});

test("hover and focus-within both mask the row's end, and Reduce Motion drops the fade", () => {
  const canvas = rules("canvas.css");
  const masked = (sel) => decls(canvas, sel)["mask-image"];
  const hover = masked("article:hover .msg-footer > .msg-footer-main");
  const focus = masked("article:focus-within .msg-footer > .msg-footer-main");
  assert.match(hover ?? "", /linear-gradient/);
  assert.equal(focus, hover, "the keyboard twin masks the same way");
  assert.equal(decls(canvas, ".msg-actions", "prefers-reduced-motion").transition, "none");
});
