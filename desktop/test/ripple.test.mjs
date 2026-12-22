// Ripple (src/Ripple.tsx): one incoming bubble for the entire working turn.
// 1. Tool calls, intermediate replies and Thinking never suppress it.
// 2. The dots loop in CSS, with no rest or timer, only while the bubble has `data-moving`: on
//    screen, the window shown and focused, no sheet over it and motion on.
// 3. With avatar animations off or Reduce Motion, the dots rest.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const outFile = join(new URL(".", import.meta.url).pathname, `.ripple-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { Ripple, rippleMotion, rippleShows } from "./Ripple";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}
const { Ripple, rippleMotion, rippleShows } = mod;

// A window just big enough for observeVisibleAnimation and the cover and focus checks.
function listeners() {
  const map = new Map();
  return {
    addEventListener: (type, f) => map.set(type, [...(map.get(type) ?? []), f]),
    removeEventListener: (type, f) => map.set(type, (map.get(type) ?? []).filter((g) => g !== f)),
    fire: (type) => (map.get(type) ?? []).forEach((f) => f()),
    count: (type) => (map.get(type) ?? []).length,
  };
}
const page = { focused: true, sheets: [], reduced: false };
const doc = listeners();
const win = listeners();
const motion = Object.defineProperty(listeners(), "matches", { get: () => page.reduced });
let intersection;
const mutations = [];
globalThis.document = Object.assign(doc, {
  visibilityState: "visible",
  hasFocus: () => page.focused,
  querySelectorAll: () => page.sheets,
  body: {},
});
globalThis.window = Object.assign(win, { matchMedia: () => motion });
globalThis.IntersectionObserver = class {
  constructor(callback, options) { this.callback = callback; this.options = options; intersection = this; }
  observe() {}
  unobserve() {}
  disconnect() {}
  show(element, isIntersecting) { this.callback([{ target: element, isIntersecting }], this); }
};
globalThis.MutationObserver = class {
  constructor(callback) { this.callback = callback; this.on = false; mutations.push(this); }
  observe() { this.on = true; }
  disconnect() { this.on = false; }
  sheetOpened() { this.callback([{ type: "attributes", addedNodes: [], removedNodes: [] }]); }
};

function bubble({ inert = false } = {}) {
  const element = {
    moving: false,
    toggleAttribute(name, on) {
      assert.equal(name, "data-moving");
      this.moving = on;
    },
    style: { setProperty() {} },
    closest: (selector) => (inert && selector.includes("[inert]") ? element : null),
  };
  return element;
}

function reset() {
  page.focused = true;
  page.sheets = [];
  page.reduced = false;
  document.visibilityState = "visible";
}

test("Ripple follows turn lifetime, including the stream before a run and tool gaps after replies", () => {
  const working = { status: "Working", steps: [{ id: "s", name: "Read", status: "Running", started: 1 }] };
  assert.equal(rippleShows(working, false, false), true, "a tool is running after an interim reply");
  assert.equal(rippleShows(working, true, false), true, "reply streaming");
  assert.equal(rippleShows(undefined, true, false), true, "stream arrived before the run");
  assert.equal(rippleShows(working, true, true), false, "waiting for a person");
  for (const status of ["Completed", "Failed", "Stopped"]) assert.equal(rippleShows({ status }, false, false), false);
  assert.equal(rippleShows(undefined, false, false), false);
});

test("Ripple is one hidden bubble of three dots, so the rail stays the only status", () => {
  const html = renderToStaticMarkup(React.createElement(Ripple, { animate: true }));
  assert.equal(html, '<div class="ripple" aria-hidden="true"><i></i><i></i><i></i></div>');
});

test("the dots move only while the bubble is seen", () => {
  reset();
  const element = bubble();
  const stop = rippleMotion(element, true);
  assert.equal(element.moving, false, "offscreen until the observer says otherwise");
  intersection.show(element, true);
  assert.equal(element.moving, true);
  intersection.show(element, false);
  assert.equal(element.moving, false, "scrolled away");
  intersection.show(element, true);
  document.visibilityState = "hidden";
  document.fire("visibilitychange");
  assert.equal(element.moving, false, "window hidden");
  document.visibilityState = "visible";
  document.fire("visibilitychange");
  assert.equal(element.moving, true);

  stop();
  assert.equal(element.moving, false, "unmounted");
  assert.equal(win.count("focus") + win.count("blur"), 0, "no listeners left behind");
  assert.ok(mutations.every((m) => !m.on));
});

test("the composer can cover a still-intersecting bubble; a resize replaces its observer and rejects late callbacks", () => {
  reset();
  const element = bubble();
  const rail = { getBoundingClientRect: () => ({ top: 609, left: 310, right: 480 }) };
  const area = {
    offsetHeight: 195,
    getBoundingClientRect: () => ({ top: 605, bottom: 800 }),
    querySelector: selector => selector === ".cw-rail-capsule" ? rail : { getBoundingClientRect: () => ({ top: 662 }) },
  };
  element.getBoundingClientRect = () => ({ left: 20, right: 96 });
  element.closest = selector => selector === ".chat-main" ? { querySelector: () => area } : selector === ".messages" ? {} : null;
  let resize;
  globalThis.ResizeObserver = class {
    constructor(f) { resize = f; }
    observe() { resize(); }
    unobserve() {}
    disconnect() {}
  };
  const stop = rippleMotion(element, true);
  const windowObserver = intersection;
  windowObserver.show(element, true);
  const original = intersection;
  assert.equal(original.options.rootMargin, "0px 0px -138px 0px", "the centered tool does not cover the left side");
  const show = (observer, ratio) => observer.callback([{ target: element, intersectionRatio: ratio }], observer);
  show(original, 0.5);
  assert.equal(element.moving, false);
  show(original, 1);
  assert.equal(element.moving, true);
  rail.getBoundingClientRect = () => ({ top: 609, left: 36, right: 420 });
  resize();
  assert.equal(intersection.options.rootMargin, "0px 0px -195px 0px", "the wider tool overlaps the bubble");
  show(intersection, 0);
  show(original, 1);
  assert.equal(element.moving, false, "a stale observation cannot restart the dots");
  show(intersection, 1);
  assert.equal(element.moving, true);
  windowObserver.show(element, false);
  show(intersection, 1);
  assert.equal(element.moving, false);
  stop();
  delete globalThis.ResizeObserver;
});

test("an inline confirmation leaves Ripple running, but a modal alert stops it", t => {
  reset();
  const element = bubble();
  const alert = { contains: () => false };
  let modal = false;
  t.mock.method(document, "querySelectorAll", selector => {
    const matches = selector.includes('[role="alertdialog"]') || (modal && selector.includes('[aria-modal="true"]'));
    return matches ? [alert] : [];
  });
  const stop = rippleMotion(element, true);
  t.after(stop);
  intersection.show(element, true);
  assert.equal(element.moving, true, "an inline alertdialog is part of the transcript");
  const observer = mutations.find(m => m.on);
  modal = true;
  observer.sheetOpened();
  assert.equal(element.moving, false);
  modal = false;
  observer.sheetOpened();
  assert.equal(element.moving, true, "the dots resume when the modal closes");
});

test("rippleMotion rests while the window is inactive or a sheet covers the chat", () => {
  reset();
  const element = bubble();
  const stop = rippleMotion(element, true);
  intersection.show(element, true);
  assert.equal(element.moving, true);

  page.focused = false;
  window.fire("blur");
  assert.equal(element.moving, false, "another app is in front");
  page.focused = true;
  window.fire("focus");
  assert.equal(element.moving, true);

  page.sheets = [{ contains: () => false }];
  mutations.find((m) => m.on).sheetOpened();
  assert.equal(element.moving, false, "a sheet covers it");
  page.sheets = [];
  mutations.find((m) => m.on).sheetOpened();
  assert.equal(element.moving, true);
  stop();

  const inert = bubble({ inert: true });
  const release = rippleMotion(inert, true);
  intersection.show(inert, true);
  assert.equal(inert.moving, false, "an inert view behind a modal");
  release();
});

test("rippleMotion holds the dots still with animations off or Reduce Motion", () => {
  reset();
  const off = bubble();
  const release = rippleMotion(off, false);
  intersection.show(off, true);
  assert.equal(off.moving, false, "avatar animations off");
  release();

  page.reduced = true;
  const element = bubble();
  const stop = rippleMotion(element, true);
  intersection.show(element, true);
  assert.equal(element.moving, false, "Reduce Motion");
  page.reduced = false;
  motion.fire("change");
  assert.equal(element.moving, true);
  page.reduced = true;
  motion.fire("change");
  assert.equal(element.moving, false);
  stop();
});

test("ChatView puts one Ripple under the working turn and chat.css draws the bubble", () => {
  const view = readFileSync(new URL("ChatView.tsx", new URL(srcDir, "file:")), "utf8");
  assert.equal((view.match(/<Ripple\b/g) ?? []).length, 1);
  assert.ok(view.indexOf("<Ripple ") > view.lastIndexOf("<LiveReply "), "the bubble follows both stream renderers");
  assert.match(view, /!transcriptWindow\.hasNewer && rippleShows\(latest, busy, turnWaits/);
  assert.match(view, /<Ripple [^>]*onScreen[^>]*avatarAnimations !== false/);
  const css = readFileSync(new URL("chat.css", new URL(srcDir, "file:")), "utf8");
  const rule = css.match(/^\.ripple \{[^}]*\}/m)?.[0] ?? "";
  assert.match(rule, /width: 76px;/);
  assert.match(rule, /height: 42px;/);
  assert.match(rule, /border-radius: 6px 21px 21px 21px;/);
  assert.match(rule, /gap: 5px;/);
  assert.match(css, /\.ripple > i \{[^}]*width: 8px;[^}]*height: 8px;/);
  assert.match(css, /\.ripple\[data-moving\] > i \{[^}]*animation: ripple-wave 1\.2s ease-in-out infinite;/);
  // The marks have no clock of their own: they move only while the dots do.
  const marks = readFileSync(new URL("live-tool.css", new URL(srcDir, "file:")), "utf8");
  const moving = [...marks.matchAll(/^([^\n{}]+) \{[^}]*\b(?:animation|transition):/gm)].map((match) => match[1]);
  assert.equal(moving.length, 3);
  for (const selector of moving) assert.match(selector, /^\.ripple\[data-moving\]/);
});
