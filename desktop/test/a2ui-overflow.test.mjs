// A2UI cards must never let text run past their edges. This renders every Botkins and Basic catalog
// component with long words, long sentences, URLs and numbers through the real desktop A2uiSurface
// and its real stylesheets, lays them out in headless Chromium at a narrow chat-column width and a
// regular one, and fails on any element whose box crosses its parent's left or right edge.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { applyA2uiMessages } from "../desktop/link/a2ui.mjs";
import { overflowCases } from "./fixtures/a2ui-overflow-cases.mjs";

globalThis.window ??= { botkins: {} };

const BOTKINS = "https://botkins.app/a2ui/catalog/v1.json";
const WIDTHS = [320, 520];
const chromeBin = findChromiumExecutable();
const srcDir = new URL("../src/", import.meta.url).pathname;
const fixturesDir = new URL("./fixtures/a2ui-recipes/", import.meta.url).pathname;

async function loadSurface() {
  const outFile = join(new URL(".", import.meta.url).pathname, `.a2ui-overflow-bundle-${process.pid}.mjs`);
  await build({
    stdin: { contents: `export { default as A2uiSurface } from "./A2uiSurface";`, resolveDir: srcDir, loader: "ts" },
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
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `import React from "react";
export function BotAvatar({ size }) {
  return React.createElement("span", { className: "bot-avatar-stub", style: { display: "inline-block", width: size || 44, height: size || 44 } });
}`,
            loader: "js",
          }));
        },
      },
    ],
  });
  try {
    return (await import(pathToFileURL(outFile).href)).A2uiSurface;
  } finally {
    try {
      unlinkSync(outFile);
    } catch {}
  }
}

function css() {
  return ["tokens.css", "a2uiSurface.css", "a2uiEditorial.css", "a2uiQuestionCard.css", "decisionPages.css"]
    .map((f) => readFileSync(join(srcDir, f), "utf8"))
    .join("\n");
}

// Runs in the page: every element that sticks out of its parent, unless an ancestor scrolls or clips.
// Runs in the page: every element that sticks out of the nearest visible container around it (a box
// with a background or border, or the card itself), or whose own text overflows it. Content inside a
// scrolling or clipping box is skipped: that is the box's job.
const MEASURE = `(() => {
  const out = [];
  const visual = (el, card) => {
    for (let a = el.parentElement; a; a = a.parentElement) {
      if (a === card) return a;
      const cs = getComputedStyle(a);
      if (cs.display === "contents") continue;
      const bg = cs.backgroundColor;
      const hasBg = bg && bg !== "transparent" && !/rgba\\(.*,\\s*0\\)$/.test(bg);
      const hasBorder = ["Left", "Right", "Top", "Bottom"].some((s) => parseFloat(cs["border" + s + "Width"]) > 0 && cs["border" + s + "Style"] !== "none");
      if (hasBg || hasBorder) return a;
    }
    return card;
  };
  for (const card of document.querySelectorAll("[data-case]")) {
    const name = card.getAttribute("data-case");
    for (const el of card.querySelectorAll("*")) {
      if (el.closest("svg") && el.tagName.toLowerCase() !== "svg") continue;
      const cs = getComputedStyle(el);
      if (cs.position === "absolute" || cs.position === "fixed" || cs.display === "none" || cs.display === "contents") continue;
      // Text that overflows its own box shows on top of its neighbours, clipped ancestor or not.
      const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (ownText && cs.overflowX === "visible" && cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1 && cs.display !== "inline") {
        out.push(name + " :: " + el.tagName.toLowerCase() + "." + String(el.className).split(" ").join(".") + " text overflows its box by " + (el.scrollWidth - el.clientWidth) + "px [" + (el.textContent || "").trim().slice(0, 32) + "]");
        continue;
      }
      let clipped = false;
      for (let a = el.parentElement; a && a !== card; a = a.parentElement) {
        const o = getComputedStyle(a).overflowX;
        if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") { clipped = true; break; }
      }
      if (clipped) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 && ownText && (el.textContent || "").trim().length > 2) {
        out.push(name + " :: " + el.tagName.toLowerCase() + "." + String(el.className).split(" ").join(".") + " squeezed to " + Math.round(r.width) + "px [" + (el.textContent || "").trim().slice(0, 32) + "]");
        continue;
      }
      if (r.width === 0) continue;
      const box = visual(el, card).getBoundingClientRect();
      const over = Math.round(Math.max(r.right - box.right, box.left - r.left));
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      const self = hasText && cs.overflowX === "visible" && el.scrollWidth > el.clientWidth + 1 ? el.scrollWidth - el.clientWidth : 0;
      if (over > 1 || self > 1) {
        out.push(name + " :: " + el.tagName.toLowerCase() + "." + String(el.className).split(" ").join(".") + " " + Math.max(over, self) + "px [" + (el.textContent || "").trim().slice(0, 32) + "]");
      }
    }
  }
  return JSON.stringify(out);
})()`;

async function measure(html, width) {
  const dir = mkdtempSync(join(process.env.BOTKINS_TEST_SCRATCH || tmpdir(), "a2ui-overflow-"));
  try {
    const page = join(dir, "page.html");
    writeFileSync(page, html);
    if (process.env.A2UI_OVERFLOW_KEEP) writeFileSync(process.env.A2UI_OVERFLOW_KEEP + "-" + width + ".html", html);
    const runner = join(dir, "measure.html");
    writeFileSync(
      runner,
      `<!doctype html><meta charset="utf-8"><iframe id="f" src="page.html" style="width:${width}px;height:20000px;border:0"></iframe>
<script>document.getElementById("f").onload = () => { const w = document.getElementById("f").contentWindow; document.title = "R:" + w.eval(${JSON.stringify(MEASURE)}); };</script>`,
    );
    const args = [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--allow-file-access-from-files",
      `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=4000",
      "--dump-dom",
      pathToFileURL(runner).href,
    ];
    const dom = await new Promise((resolve, reject) =>
      execFile(chromeBin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
    const m = String(dom).match(/<title>R:([\s\S]*?)<\/title>/);
    assert.ok(m, `Chromium did not report a measurement at ${width}px`);
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function page(A2uiSurface, surfaces, width) {
  const cards = surfaces
    .map(([name, surface]) => {
      const body = renderToStaticMarkup(React.createElement(A2uiSurface, { chatId: "c-overflow", surface, rich: true, onAction: async () => {} }));
      return `<div data-case="${name.replace(/"/g, "")}" style="width:${width}px;margin:0 0 24px">${body}</div>`;
    })
    .join("\n");
  return `<!doctype html><html data-mode="dark"><head><meta charset="utf-8"><style>${css()}
html,body{margin:0;padding:0;background:#111;color:#eee;font:15px/1.45 system-ui,sans-serif}
</style></head><body>${cards}</body></html>`;
}

async function check(surfaces) {
  const A2uiSurface = await loadSurface();
  const problems = [];
  for (const width of WIDTHS) {
    for (const p of await measure(page(A2uiSurface, surfaces, width), width)) problems.push(`@${width}px ${p}`);
  }
  return problems;
}

test(
  "no A2UI component lets long text run past the card edge on desktop",
  { skip: !chromeBin ? "Chromium or Google Chrome is not installed" : false, timeout: 180_000 },
  async () => {
    const surfaces = overflowCases().map(([name, components, dataModel]) => [
      name,
      { surfaceId: name.replace(/\W+/g, "-"), catalogId: BOTKINS, components, dataModel, sendDataModel: false },
    ]);
    const problems = await check(surfaces);
    assert.deepEqual(problems, [], `\n${problems.slice(0, 80).join("\n")}`);
  },
);

test(
  "golden A2UI recipes fit a narrow desktop chat column",
  { skip: !chromeBin ? "Chromium or Google Chrome is not installed" : false, timeout: 180_000 },
  async () => {
    const { readdirSync } = await import("node:fs");
    const surfaces = readdirSync(fixturesDir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((file) => {
        const recipe = JSON.parse(readFileSync(join(fixturesDir, file), "utf8"));
        const created = applyA2uiMessages([], recipe.messages, { now: 1 });
        return [file, [...created.surfaces.values()][0]];
      });
    const problems = await check(surfaces);
    assert.deepEqual(problems, [], `\n${problems.slice(0, 80).join("\n")}`);
  },
);
