// A view's page as Chromium draws it: the guard against frames inside shadow roots (the computer's
// and the phone's), and which colors a page ends up with in a light and a dark app. Skipped where
// no Chromium or Google Chrome is installed (as test/a2ui-overflow.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { framePage } from "../desktop/frames.mjs";
import { VIEW_GUARD, unshadow } from "../desktop/view-guard.mjs";
import { frameColors, framePage as phonePage, NESTED_FRAME_GUARD } from "../../mobile/src/ui/frame.ts";

const chromeBin = findChromiumExecutable();
const skip = !chromeBin ? "Chromium or Google Chrome is not installed" : false;

/** Loads each page in a frame and reads back what `probe` (run inside it) returns, in one Chromium. */
async function run(pages, probe, { dark = false, message = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "frame-render-"));
  try {
    pages.forEach((html, i) => writeFileSync(join(dir, `p${i}.html`), html));
    const runner = join(dir, "runner.html");
    writeFileSync(
      runner,
      `<!doctype html><meta charset="utf-8"><html style="color-scheme:${dark ? "dark" : "light"};background:${dark ? "#141414" : "#fff"}"><body>` +
        `<script>
const probe = ${probe.toString()};
const out = [];
let left = ${pages.length};
const done = () => { if (--left === 0) setTimeout(() => { for (let i = 0; i < ${pages.length}; i++) out[i] = probe(document.getElementById("f" + i).contentWindow); document.title = "R:" + JSON.stringify(out); }, 300); };
const message = ${JSON.stringify(message)};
// Set the listener before navigation, including when the local page loads during parsing.
for (let i = 0; i < ${pages.length}; i++) {
  const frame = document.createElement("iframe");
  frame.id = "f" + i;
  frame.style.cssText = "border:0;width:300px;height:200px";
  frame.addEventListener("load", () => { if (message) frame.contentWindow.postMessage(message, "*"); done(); }, { once: true });
  frame.src = "p" + i + ".html";
  document.body.append(frame);
}
</script></body></html>`,
    );
    const args = ["--headless=new", "--no-sandbox", "--disable-gpu", "--allow-file-access-from-files", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=4000", ...(dark ? ["--force-dark-mode", "--blink-settings=preferredColorScheme=0"] : ["--blink-settings=preferredColorScheme=1"]), "--dump-dom", pathToFileURL(runner).href];
    const dom = await new Promise((resolve, reject) => execFile(chromeBin, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
    const m = String(dom).match(/<title>R:([\s\S]*?)<\/title>/);
    assert.ok(m, "Chromium did not report");
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const shadowProbe = (w) => {
  const d = w.document;
  const host = d.getElementById("host");
  const t = host && host.querySelector("template");
  return { shadow: !!(host && host.shadowRoot), frame: !!d.querySelector("iframe") || !!(host && host.shadowRoot && host.shadowRoot.querySelector("iframe")), inert: t ? (t.content.querySelector("b") || {}).textContent || null : null, ok: w.ok ?? null, text: d.body.innerText.trim() };
};

const MARKUP = '<div id=host><template shadowrootmode="open"><iframe></iframe><b>in</b></template></div>';
const splits = [5, 12, 16, 22, 30, 38, 44];
const writes = (parts) => "<script>" + parts.map((part) => "document.write(" + JSON.stringify(part) + ");").join("") + "</script>";
const cases = [
  ["declarative markup", MARKUP],
  ["one write", writes([MARKUP])],
  ...splits.map((at) => ["write split at " + at, writes([MARKUP.slice(0, at), MARKUP.slice(at)])]),
  ["three writes", writes([MARKUP.slice(0, 14), MARKUP.slice(14, 27), MARKUP.slice(27)])],
  ["one character a write", "<script>for (const c of " + JSON.stringify(MARKUP) + ") document.write(c)</script>"],
  ["write then markup", `<div id=host><script>document.write('<template shadow')</script>rootmode="open"><iframe></iframe></template></div>`],
];

for (const [side, page] of [
  ["computer", (body) => "<!doctype html><script>" + VIEW_GUARD + "</script>" + unshadow(body)],
  ["phone", (body) => phonePage(body, null, { mode: "light", colors: {} })],
]) {
  test(`${side}: no frame survives in a shadow root made from markup, written whole or in pieces`, { skip, timeout: 120_000 }, async () => {
    const got = await run(cases.map(([, body]) => page(body)), shadowProbe);
    got.forEach((r, i) => {
      assert.equal(r.shadow, false, cases[i][0]);
      assert.equal(r.frame, false, cases[i][0]);
    });
    // The markup itself still parses as it was written: an inert template with its content.
    for (let i = 0; i < cases.length - 2; i++) assert.equal(got[i].inert, "in", cases[i][0]);
  });

  test(`${side}: a page's own use of shadowRoot, and the word in its text, still work`, { skip, timeout: 60_000 }, async () => {
    const body = '<div id=host></div><script>const el = document.getElementById("host"); el.attachShadow({ mode: "open" }); el.shadowRoot.textContent = "ready"; window.ok = el.shadowRoot.textContent;</script><p>shadowRoot</p>';
    const [r] = await run([page(body)], shadowProbe);
    assert.equal(r.ok, "ready");
    assert.equal(r.shadow, true);
    assert.match(r.text, /^shadowRoot$/m);
  });
}

// Light and dark: the page's text and ground as drawn, once the app has sent its colors.
const colorProbe = (w) => {
  const d = w.document;
  const css = (el, name) => w.getComputedStyle(el)[name];
  let ground = d.body;
  while (ground && css(ground, "backgroundColor") === "rgba(0, 0, 0, 0)") ground = ground.parentElement;
  return { text: css(d.getElementById("t"), "color"), ground: ground ? css(ground, "backgroundColor") : "none", token: d.getElementById("k") ? css(d.getElementById("k"), "color") : null };
};
const PAGES = {
  plain: '<p id=t>Plain</p>',
  ownHex: '<style>body{background:#fff}.box{border-color:var(--line)}</style><p id=t>Text</p>',
  ownVar: '<style>:root{--bg:#fff}body{background:var(--bg)}</style><p id=t>Text</p>',
  ownToken: '<style>body{background:#fff}</style><p id=t>Text</p><p id=k style="color:var(--success)">ok</p>',
};
const DARK_COLORS = { "--ink": "#f5f5f5", "--line": "#333333", "--success": "#7fd49a", "--surface": "#1e1e1e", "--canvas": "#141414" };
const lum = (rgb) => {
  const [r, g, b] = rgb.match(/\d+/g).map(Number);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
};

for (const mode of ["light", "dark"]) {
  test(`computer, ${mode} app: text is readable on its ground, and a page's own colors stay light`, { skip, timeout: 60_000 }, async () => {
    const names = Object.keys(PAGES);
    // The window sends the frame the app's theme once it is drawn (src/HtmlFrame.tsx).
    const message = { botkins: 1, type: "theme", mode, colors: mode === "dark" ? DARK_COLORS : {} };
    const got = await run(names.map((name) => framePage(PAGES[name], null)), colorProbe, { dark: mode === "dark", message });
    names.forEach((name, i) => {
      const { text, ground, token } = got[i];
      const contrast = Math.abs(lum(text) - (ground === "none" ? (mode === "dark" ? 0.08 : 1) : lum(ground)));
      assert.ok(contrast > 0.5, `${name}: ${text} on ${ground}`);
      if (name !== "plain") assert.equal(ground, "rgb(255, 255, 255)", name);
      if (token) assert.equal(token, "rgb(34, 92, 54)", "an own page keeps the light --success");
    });
  });

  test(`phone, ${mode} app: text is readable on its ground, and a page's own colors stay light`, { skip, timeout: 60_000 }, async () => {
    const names = Object.keys(PAGES);
    const theme = { mode, colors: frameColors(mode === "dark" ? { canvas: "#251E1A", surface: "#332820", sunken: "#1E1814", ink: "#FFF0D6", muted: "#D3BDA3", line: "#47382E", success: "#AEC99A" } : { canvas: "#FBF1DE", ink: "#42291F", line: "#E7D8BF", success: "#3F6B2B" }) };
    const got = await run(names.map((name) => phonePage(PAGES[name], null, theme)), colorProbe, { dark: mode === "dark" });
    names.forEach((name, i) => {
      const { text, ground, token } = got[i];
      const contrast = Math.abs(lum(text) - (ground === "none" ? (mode === "dark" ? 0.12 : 0.95) : lum(ground)));
      assert.ok(contrast > 0.5, `${name}: ${text} on ${ground}`);
      if (name !== "plain") assert.equal(ground, "rgb(255, 255, 255)", name);
      if (token) assert.equal(token, "rgb(34, 92, 54)", "an own page keeps the light --success");
    });
  });
}
