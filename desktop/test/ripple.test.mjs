// Ripple (src/Ripple.tsx): one incoming bubble for the entire working turn.
// 1. Tool calls, intermediate replies and Thinking never suppress it.
// 2. Its one timer (startRipple in src/shared/ripple.ts) runs only while the bubble is on screen,
//    the window is shown and focused, no sheet covers it and motion is on. Each step writes the
//    dots' styles directly, without a React render.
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

// The timing is the shared file's. Here a stand-in records each timer and its stop.
const timers = [];
globalThis.__ripple = {
  start(onPhase) {
    const timer = { onPhase, stopped: false };
    timers.push(timer);
    onPhase(1);
    return () => {
      timer.stopped = true;
      onPhase(0);
    };
  },
  lift: (phase, dot) => (phase === 0 ? 0 : [5, 2, 0][(dot + phase) % 3]),
};
const running = () => timers.filter((timer) => !timer.stopped);

await build({
  stdin: { contents: `export { Ripple, rippleMotion, rippleShows } from "./Ripple";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [{
    name: "stubs",
    setup(b) {
      b.onResolve({ filter: /\/shared\/ripple$/ }, () => ({ path: "ripple", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: "export const startRipple = (f) => globalThis.__ripple.start(f); export const rippleLift = (p, d) => globalThis.__ripple.lift(p, d);",
        loader: "js",
      }));
      b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
    },
  }],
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
  const props = new Map();
  const element = {
    style: { setProperty: (k, v) => props.set(k, v) },
    closest: (selector) => (inert && selector.includes("[inert]") ? element : null),
  };
  const dots = [0, 1, 2].map(() => ({ style: { transform: "", opacity: "" } }));
  return { element, dots };
}
const at = (dots) => dots.map((dot) => [dot.style.transform, dot.style.opacity]);
const resting = [["", ""], ["", ""], ["", ""]];

function reset() {
  timers.length = 0;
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

test("rippleMotion runs one timer only while the bubble is seen, and writes the dots directly", () => {
  reset();
  const { element, dots } = bubble();
  const stop = rippleMotion(element, dots, true);
  assert.equal(timers.length, 0, "offscreen until the observer says otherwise");
  intersection.show(element, true);
  assert.equal(running().length, 1);
  assert.deepEqual(at(dots), [["translateY(-2px)", ""], ["", "0.72"], ["translateY(-5px)", ""]]);
  timers[0].onPhase(2);
  assert.deepEqual(at(dots), [["", "0.72"], ["translateY(-5px)", ""], ["translateY(-2px)", ""]]);
  intersection.show(element, true);
  assert.equal(timers.length, 1, "seen again starts no second timer");

  intersection.show(element, false);
  assert.equal(running().length, 0, "scrolled away");
  assert.deepEqual(at(dots), resting);

  intersection.show(element, true);
  document.visibilityState = "hidden";
  document.fire("visibilitychange");
  assert.equal(running().length, 0, "window hidden");
  document.visibilityState = "visible";
  document.fire("visibilitychange");
  assert.equal(running().length, 1);

  stop();
  assert.equal(running().length, 0, "unmounted");
  assert.deepEqual(at(dots), resting);
  assert.equal(win.count("focus") + win.count("blur"), 0, "no listeners left behind");
  assert.ok(mutations.every((m) => !m.on));
});

test("the composer can cover a still-intersecting bubble; a resize replaces its observer and rejects late callbacks", () => {
  reset();
  const { element, dots } = bubble();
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
  const stop = rippleMotion(element, dots, true);
  const windowObserver = intersection;
  windowObserver.show(element, true);
  const original = intersection;
  assert.equal(original.options.rootMargin, "0px 0px -138px 0px", "the centered tool does not cover the left side");
  const show = (observer, ratio) => observer.callback([{ target: element, intersectionRatio: ratio }], observer);
  show(original, 0.5);
  assert.equal(running().length, 0);
  show(original, 1);
  assert.equal(running().length, 1);
  rail.getBoundingClientRect = () => ({ top: 609, left: 36, right: 420 });
  resize();
  assert.equal(intersection.options.rootMargin, "0px 0px -195px 0px", "the wider tool overlaps the bubble");
  show(intersection, 0);
  show(original, 1);
  assert.equal(running().length, 0, "a stale observation cannot restart the timer");
  show(intersection, 1);
  assert.equal(running().length, 1);
  windowObserver.show(element, false);
  show(intersection, 1);
  assert.equal(running().length, 0);
  stop();
  delete globalThis.ResizeObserver;
});

test("an inline confirmation leaves Ripple running, but a modal alert stops it", t => {
  reset();
  const { element, dots } = bubble();
  const alert = { contains: () => false };
  let modal = false;
  t.mock.method(document, "querySelectorAll", selector => {
    const matches = selector.includes('[role="alertdialog"]') || (modal && selector.includes('[aria-modal="true"]'));
    return matches ? [alert] : [];
  });
  const stop = rippleMotion(element, dots, true);
  t.after(stop);
  intersection.show(element, true);
  assert.equal(running().length, 1, "an inline alertdialog is part of the transcript");
  const observer = mutations.find(m => m.on);
  modal = true;
  observer.sheetOpened();
  assert.equal(running().length, 0);
  modal = false;
  observer.sheetOpened();
  assert.equal(running().length, 1, "one clock resumes when the modal closes");
});

test("rippleMotion rests while the window is inactive or a sheet covers the chat", () => {
  reset();
  const { element, dots } = bubble();
  const stop = rippleMotion(element, dots, true);
  intersection.show(element, true);
  assert.equal(running().length, 1);

  page.focused = false;
  window.fire("blur");
  assert.equal(running().length, 0, "another app is in front");
  page.focused = true;
  window.fire("focus");
  assert.equal(running().length, 1);

  page.sheets = [{ contains: () => false }];
  mutations.find((m) => m.on).sheetOpened();
  assert.equal(running().length, 0, "a sheet covers it");
  assert.deepEqual(at(dots), resting);
  page.sheets = [];
  mutations.find((m) => m.on).sheetOpened();
  assert.equal(running().length, 1);
  stop();

  const inert = bubble({ inert: true });
  const release = rippleMotion(inert.element, inert.dots, true);
  intersection.show(inert.element, true);
  assert.equal(running().length, 0, "an inert view behind a modal");
  release();
});

test("rippleMotion holds the dots still with animations off or Reduce Motion", () => {
  reset();
  const off = bubble();
  const release = rippleMotion(off.element, off.dots, false);
  intersection.show(off.element, true);
  assert.equal(timers.length, 0, "avatar animations off");
  assert.deepEqual(at(off.dots), resting);
  release();

  page.reduced = true;
  const { element, dots } = bubble();
  const stop = rippleMotion(element, dots, true);
  intersection.show(element, true);
  assert.equal(timers.length, 0, "Reduce Motion");
  page.reduced = false;
  motion.fire("change");
  assert.equal(running().length, 1);
  page.reduced = true;
  motion.fire("change");
  assert.equal(running().length, 0);
  assert.deepEqual(at(dots), resting);
  stop();
});

test("ChatView puts one Ripple under the working turn and chat.css draws the bubble", () => {
  const view = readFileSync(new URL("ChatView.tsx", new URL(srcDir, "file:")), "utf8");
  assert.equal((view.match(/<Ripple\b/g) ?? []).length, 1);
  assert.ok(view.indexOf("<Ripple ") > view.lastIndexOf("<LiveReply "), "the bubble follows both stream renderers");
  assert.match(view, /!transcriptWindow\.hasNewer && rippleShows\(latest, busy, turnWaits/);
  assert.match(view, /<Ripple [^>]*onScreen[^>]*avatarAnimations !== false/);
  const css = readFileSync(new URL("chat.css", new URL(srcDir, "file:")), "utf8");
  const rule = css.slice(css.indexOf(".ripple {"), css.indexOf("}", css.indexOf(".ripple {")));
  assert.match(rule, /width: 76px;/);
  assert.match(rule, /height: 42px;/);
  assert.match(rule, /border-radius: 6px 21px 21px 21px;/);
  assert.match(rule, /gap: 5px;/);
  assert.match(css, /\.ripple > i \{[^}]*width: 8px;[^}]*height: 8px;/);
});
