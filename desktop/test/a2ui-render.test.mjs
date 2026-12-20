// Desktop A2uiSurface Button label rendering and theme contrast regression tests.
// Verifies that:
// 1. A Button whose label comes from a child Text component renders visible text inside <button>,
//    as inline <span> rather than a block <p>, for default, primary, and borderless variants.
// 2. a2uiSurface.css gives .a2ui-btn.primary var(--on-accent), .a2ui-btn.borderless var(--accent-text),
//    and forces child .a2ui-text inside .a2ui-btn to inherit color so labels are never invisible
//    against the button background in any light or dark theme (e.g. Ink dark where --accent and --ink are both #FFFFFF).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { setDataAtPointer } from "../desktop/link/a2ui.mjs";

globalThis.window ??= { botkins: {} };

const outFile = join(new URL(".", import.meta.url).pathname, `.a2ui-render-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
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
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `import React from "react";
export function BotAvatar({ bot, state, size, animated }) {
  return React.createElement("span", {
    className: "bot-avatar-stub",
    "data-bot-id": bot?.id || "",
    "data-state": state || "idle",
    "data-size": String(size || 44),
    "data-animated": String(!!animated),
  });
}`,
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

const { A2uiSurface } = mod;

test("A2UI Button renders its child Text label visibly for default, primary, and borderless variants", () => {
  const surface = {
    surfaceId: "botkins-smoke-20261127",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    dataModel: {},
    components: [
      { id: "root", component: "Row", children: ["btn-primary", "btn-default", "btn-borderless"] },
      {
        id: "btn-primary",
        component: "Button",
        variant: "primary",
        child: "lbl-primary",
        action: { event: { name: "smoke_click" } },
      },
      { id: "lbl-primary", component: "Text", text: "Test A2UI click" },
      {
        id: "btn-default",
        component: "Button",
        variant: "default",
        child: "lbl-default",
        action: { event: { name: "default_click" } },
      },
      { id: "lbl-default", component: "Text", text: "Default action" },
      {
        id: "btn-borderless",
        component: "Button",
        variant: "borderless",
        child: "lbl-borderless",
        action: { event: { name: "borderless_click" } },
      },
      { id: "lbl-borderless", component: "Text", text: "Borderless action" },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "chat-1",
      surface,
      rich: true,
      onAction: async () => {},
    }),
  );

  assert.match(html, /<button[^>]*class="a2ui-btn primary"[^>]*><span class="a2ui-text body">Test A2UI click<\/span><\/button>/);
  assert.match(html, /<button[^>]*class="a2ui-btn default"[^>]*><span class="a2ui-text body">Default action<\/span><\/button>/);
  assert.match(html, /<button[^>]*class="a2ui-btn borderless"[^>]*><span class="a2ui-text body">Borderless action<\/span><\/button>/);
});

test("a2uiSurface.css enforces accessible button foreground tokens and child Text color inheritance across all themes", () => {
  const css = readFileSync(new URL("../src/a2uiSurface.css", import.meta.url), "utf8");
  assert.match(css, /\.a2ui-btn\.primary\s*\{[^}]*color:\s*var\(--on-accent\)/s, "primary button uses --on-accent instead of hardcoded #fff");
  assert.match(css, /\.a2ui-btn\.borderless\s*\{[^}]*color:\s*var\(--accent-text\)/s, "borderless button uses --accent-text");
  assert.match(css, /\.a2ui-btn\s+\.a2ui-text[^{]*\{[^}]*color:\s*inherit/s, "child Text inside .a2ui-btn inherits the button color");

  // Verify every theme's light and dark palettes have distinct button background/foreground colors.
  const catalog = JSON.parse(readFileSync(new URL("../desktop/themes.json", import.meta.url), "utf8"));
  for (const theme of catalog.themes) {
    for (const mode of ["light", "dark"]) {
      const palette = theme[mode];
      assert.notEqual(palette.accent.toLowerCase(), palette.onAccent.toLowerCase(), `${theme.id} ${mode}: primary button accent != onAccent`);
      assert.notEqual(palette.sunken.toLowerCase(), palette.ink.toLowerCase(), `${theme.id} ${mode}: default button sunken != ink`);
      assert.notEqual(palette.surface.toLowerCase(), palette.accentText.toLowerCase(), `${theme.id} ${mode}: borderless button surface != accentText`);
    }
  }
});

test("A2UI BotAvatar renders the animated bot face with expression, bot lookup, and interactive action button", () => {
  const surface = {
    surfaceId: "avatar-ssr-test",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    dataModel: {},
    components: [
      { id: "root", component: "Column", children: ["av_wave", "av_idle"] },
      {
        id: "av_wave",
        component: "BotAvatar",
        botId: "bot-alfie",
        name: "Alfie",
        role: "Chief of Staff",
        status: "online",
        expression: "wave",
        size: "lg",
        action: { event: { name: "wave_back" } },
      },
      {
        id: "av_idle",
        component: "BotAvatar",
        name: "Gordie",
        status: "offline",
        size: "sm",
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "chat-1",
      surface,
      bots: [
        { id: "bot-alfie", name: "Alfie", role: "Chief of Staff" },
        { id: "bot-gordie", name: "Gordie", role: "Household" },
      ],
      rich: true,
      onAction: async () => {},
    }),
  );

  assert.match(html, /<button[^>]*class="a2ui-bot-avatar a2ui-bot-avatar-action lg"/);
  assert.match(html, /data-bot-id="bot-alfie"[^>]*data-state="wave"[^>]*data-size="64"[^>]*data-animated="true"/);
  assert.match(html, /data-bot-id="bot-gordie"[^>]*data-state="sleeping"[^>]*data-size="32"[^>]*data-animated="false"/);
});

// ── Interactive Desktop A2uiSurface & SpacePage tests ──────────────────────
// Uses a lightweight React hook + createPortal test harness bundled with esbuild so
// component state, effects, portals, clicks, and Escape key handling run directly in node:test.

const interactiveOutFile = join(new URL(".", import.meta.url).pathname, `.a2ui-interactive-bundle-${process.pid}.mjs`);
const hookRuntime = `
let __hooks = [];
let __idx = 0;
let __effects = [];
let __cleanups = [];
let __portals = [];

export function __resetHooks() {
  for (const fn of __cleanups) { try { fn(); } catch {} }
  __hooks = [];
  __idx = 0;
  __effects = [];
  __cleanups = [];
  __portals = [];
}

export function __beginRender() {
  __idx = 0;
  __effects = [];
  __portals = [];
}

export function __flushEffects() {
  const pending = __effects.slice();
  __effects = [];
  for (const { slot, fn, deps } of pending) {
    const prev = __hooks[slot];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
    if (changed) {
      if (prev && typeof prev.cleanup === "function") prev.cleanup();
      const cleanup = fn();
      __hooks[slot] = { deps, cleanup };
      if (typeof cleanup === "function") __cleanups.push(cleanup);
    }
  }
}

export function __getPortals() { return __portals; }

export function useState(init) {
  const slot = __idx++;
  if (!(slot in __hooks)) __hooks[slot] = typeof init === "function" ? init() : init;
  const setState = (next) => {
    __hooks[slot] = typeof next === "function" ? next(__hooks[slot]) : next;
  };
  return [__hooks[slot], setState];
}

export function useRef(init) {
  const slot = __idx++;
  if (!(slot in __hooks)) __hooks[slot] = { current: init };
  return __hooks[slot];
}

export function useMemo(fn, deps) {
  const slot = __idx++;
  const prev = __hooks[slot];
  const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
  if (changed) __hooks[slot] = { value: fn(), deps };
  return __hooks[slot].value;
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}

export function useEffect(fn, deps) {
  const slot = __idx++;
  __effects.push({ slot, fn, deps });
}

export function createPortal(children, container) {
  __portals.push({ children, container });
  return { $$portal: true, container, children };
}
`;

await build({
  stdin: {
    contents: `
import Surface from "./A2uiSurface";
// The hook harness renders the body selected by the surface dispatcher.
export function A2uiSurface(props) {
  const body = Surface(props);
  return body.type(body.props);
}
export { __resetHooks, __beginRender, __flushEffects, __getPortals } from "virtual-hooks";
`,
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: interactiveOutFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react/jsx-runtime"],
  plugins: [
    {
      name: "interactive-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^virtual-hooks$/ }, () => ({ path: "virtual-hooks", namespace: "vh" }));
        b.onLoad({ filter: /.*/, namespace: "vh" }, () => ({ contents: hookRuntime, loader: "js" }));
        b.onResolve({ filter: /^react$/, namespace: "rshim" }, () => ({ path: "react", external: true }));
        b.onResolve({ filter: /^react$/ }, () => ({ path: "react-hook-shim", namespace: "rshim" }));
        b.onLoad({ filter: /.*/, namespace: "rshim" }, () => ({
          contents: `import * as hooks from "virtual-hooks";
export { lazy, Suspense } from "react";
export const { useState, useEffect, useMemo, useRef, useCallback } = hooks;
export const useLayoutEffect = hooks.useEffect;
export const useImperativeHandle = () => {};
export const useId = () => "test-id";
export const createContext = (def) => ({ _def: def });
export const useContext = (ctx) => ctx?._def;
export const forwardRef = (fn) => fn;
export const memo = (component) => component;
export const createElement = (type, props, ...children) => ({
  type,
  props: { ...(props || {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) },
});
export const Fragment = Symbol.for("react.fragment");
export default {
  ...hooks,
  useLayoutEffect,
  useImperativeHandle,
  useId,
  createContext,
  useContext,
  forwardRef,
  createElement,
  Fragment,
};`,
          loader: "js",
        }));
        b.onResolve({ filter: /^react-dom$/ }, () => ({ path: "react-dom-shim", namespace: "rdshim" }));
        b.onLoad({ filter: /.*/, namespace: "rdshim" }, () => ({
          contents: `export { createPortal } from "virtual-hooks";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "astub" }));
        b.onLoad({ filter: /.*/, namespace: "astub" }, () => ({
          contents: `export function BotAvatar() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

let interactiveMod;
try {
  interactiveMod = await import(pathToFileURL(interactiveOutFile).href);
} finally {
  try { unlinkSync(interactiveOutFile); } catch {}
}

function walkElements(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit);
    return;
  }
  if (node.$$portal) {
    walkElements(node.children, visit);
    return;
  }
  visit(node);
  if (node.props && node.props.children !== undefined) walkElements(node.props.children, visit);
}

function collectText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node && typeof node === "object") {
    if (node.$$portal) return collectText(node.children);
    if (node.props && node.props.children !== undefined) return collectText(node.props.children);
  }
  return "";
}

function findElements(tree, pred) {
  const out = [];
  walkElements(tree, (el) => {
    if (pred(el)) out.push(el);
  });
  return out;
}

test("Desktop A2uiSurface Modal Button trigger opens dialog portaled into document.body and Escape closes it", async () => {
  const listeners = new Map();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const fakeBody = { nodeName: "BODY" };
  globalThis.document = { body: fakeBody };
  globalThis.window = {
    botkins: {},
    addEventListener: (type, fn) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };

  try {
    const actions = [];
    const surface = {
      surfaceId: "desk-modal-repro",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      dataModel: {},
      components: [
        { id: "root", component: "Card", child: "col" },
        { id: "col", component: "Column", children: ["m1", "m2"] },
        { id: "m1", component: "Modal", trigger: "btn_open", content: "brief_txt" },
        { id: "btn_open", component: "Button", variant: "primary", child: "lbl_open", action: { event: { name: "open_brief" } } },
        { id: "lbl_open", component: "Text", text: "Open brief" },
        { id: "brief_txt", component: "Text", text: "Morning brief dialog content" },
        { id: "m2", component: "Modal", trigger: "btn_noop", content: "noop_txt" },
        { id: "btn_noop", component: "Button", child: "lbl_noop", action: { event: { name: "noop" } } },
        { id: "lbl_noop", component: "Text", text: "Preview only" },
        { id: "noop_txt", component: "Text", text: "Noop modal body" },
      ],
    };

    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      onAction: async (_chatId, payload) => {
        actions.push(payload);
      },
    };

    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface(props);
      interactiveMod.__flushEffects();
      return tree;
    };

    let tree = render();
    assert.equal(interactiveMod.__getPortals().length, 0, "Modal should be closed initially");
    // Button trigger should NOT be wrapped inside .a2ui-modal-trigger
    assert.equal(findElements(tree, (el) => el.props?.className === "a2ui-modal-trigger").length, 0);

    // Click the Button trigger with event action -> opens modal in document.body portal AND dispatches action
    const openBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Open brief")[0];
    assert.ok(openBtn, "Open brief trigger button must render");
    openBtn.props.onClick();
    await Promise.resolve();
    tree = render();

    const portals = interactiveMod.__getPortals();
    assert.equal(portals.length, 1, "Modal backdrop must be portaled to document.body");
    assert.equal(portals[0].container, fakeBody, "Portal target must be document.body");
    assert.match(collectText(portals[0].children), /Morning brief dialog content/);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].name, "open_brief");

    // Pressing Escape closes the open Modal
    for (const fn of listeners.get("keydown") ?? []) fn({ key: "Escape", preventDefault() {} });
    tree = render();
    assert.equal(interactiveMod.__getPortals().length, 0, "Escape key must close the open modal");

    // Clicking a Button trigger with noop action opens the modal WITHOUT firing onAction
    const noopBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Preview only")[0];
    assert.ok(noopBtn);
    noopBtn.props.onClick();
    await Promise.resolve();
    tree = render();
    assert.equal(interactiveMod.__getPortals().length, 1);
    assert.match(collectText(interactiveMod.__getPortals()[0].children), /Noop modal body/);
    assert.equal(actions.length, 1, "Noop trigger action must not dispatch an event to the bot");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test("Desktop A2uiSurface openSpace enforces ACL, works in readOnly mode, and routes botkins://space deep links", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { botkins: {} };
  try {
    const opened = [];
    const spaces = [
      { id: "s_mf5nguxqz5", name: "Today", builtin: "today", mine: true, can: "own" },
      { id: "s_team", name: "Launch Ops", mine: false, can: "view" },
      { id: "s_forbidden", name: "Private Vault", mine: false, can: null },
    ];
    const surface = {
      surfaceId: "gordie-card-desktop",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {},
      components: [
        { id: "root", component: "Column", children: ["b_ok", "b_name", "b_deep", "b_forb", "b_miss"] },
        {
          id: "b_ok",
          component: "Button",
          variant: "primary",
          child: "t_ok",
          action: { functionCall: { "@call": "openSpace", args: { space: "s_mf5nguxqz5", panel: "morning-brief" } } },
        },
        { id: "t_ok", component: "Text", text: "Open today's brief" },
        {
          id: "b_name",
          component: "Button",
          child: "t_name",
          action: { functionCall: { "@call": "openSpace", args: { space: "Launch Ops", panel: "metrics" } } },
        },
        { id: "t_name", component: "Text", text: "Open Launch Ops" },
        {
          id: "b_deep",
          component: "Button",
          child: "t_deep",
          action: { functionCall: { "@call": "openUrl", args: { url: "botkins://space/s_mf5nguxqz5?panel=morning-brief" } } },
        },
        { id: "t_deep", component: "Text", text: "Open via deep link" },
        {
          id: "b_forb",
          component: "Button",
          child: "t_forb",
          action: { functionCall: { "@call": "openSpace", args: { space: "s_forbidden" } } },
        },
        { id: "t_forb", component: "Text", text: "Forbidden" },
        {
          id: "b_miss",
          component: "Button",
          child: "t_miss",
          action: { functionCall: { "@call": "openSpace", args: { space: "s_nonexistent" } } },
        },
        { id: "t_miss", component: "Text", text: "Missing" },
      ],
    };

    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      readOnly: true,
      spaces,
      openSpace: (spaceId, panelKey) => opened.push({ spaceId, panelKey }),
    };

    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface(props);
      interactiveMod.__flushEffects();
      return tree;
    };

    let tree = render();
    const clickBtn = async (label) => {
      const btn = findElements(tree, (el) => el.type === "button" && collectText(el) === label)[0];
      assert.ok(btn, `Button "${label}" must exist`);
      assert.equal(btn.props.disabled, false, `Navigation button "${label}" must stay enabled even when readOnly`);
      await btn.props.onClick();
      tree = render();
    };

    await clickBtn("Open today's brief");
    assert.deepEqual(opened, [{ spaceId: "s_mf5nguxqz5", panelKey: "morning-brief" }]);

    await clickBtn("Open Launch Ops");
    assert.deepEqual(opened[1], { spaceId: "s_team", panelKey: "metrics" });

    await clickBtn("Open via deep link");
    assert.deepEqual(opened[2], { spaceId: "s_mf5nguxqz5", panelKey: "morning-brief" });

    // Forbidden space -> inline .a2ui-error, never navigates
    await clickBtn("Forbidden");
    assert.equal(opened.length, 3);
    const errEl1 = findElements(tree, (el) => el.props?.className === "a2ui-error")[0];
    assert.ok(errEl1, "Forbidden space must show inline error on the card");
    assert.match(collectText(errEl1), /s_forbidden/);

    // Unknown space -> inline .a2ui-error, never navigates
    await clickBtn("Missing");
    assert.equal(opened.length, 3);
    const errEl2 = findElements(tree, (el) => el.props?.className === "a2ui-error")[0];
    assert.ok(errEl2, "Unknown space must show inline error on the card");
    assert.match(collectText(errEl2), /s_nonexistent/);
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("Desktop spaces.css defines .panel-highlighted and a2uiSurface.css elevates .a2ui-modal-backdrop", () => {
  const a2uiCss = readFileSync(new URL("../src/a2uiSurface.css", import.meta.url), "utf8");
  assert.match(a2uiCss, /\.a2ui-modal-backdrop\s*\{[^}]*z-index:\s*1100/s);
  assert.match(a2uiCss, /\.a2ui-modal-backdrop\s*\{[^}]*backdrop-filter:\s*blur\(12px\)/s);
  assert.match(a2uiCss, /\.a2ui-metric\.tone-warning\s*\{/);
  assert.match(a2uiCss, /\.a2ui-checkbox-mark\s*\{/);
  const spacesCss = readFileSync(new URL("../src/spaces.css", import.meta.url), "utf8");
  assert.match(spacesCss, /\.today-panel\.panel-highlighted\s*\{[^}]*box-shadow:[^;]*var\(--accent\)/s);
});

test("one-tap decisions restore the recorded outcome without offering the other answer", () => {
  const surface = {
    surfaceId: "decisions", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [
      { id: "root", component: "Column", children: ["row", "approval"] },
      { id: "row", component: "ActionRow", title: "Reminder", status: "pending", actions: [
        { id: "later", label: "Later", nextStatus: "dismissed", action: { event: { name: "snooze" } } },
      ] },
      { id: "approval", component: "ApprovalCard", title: "Book?", approveAction: { event: { name: "book" } }, rejectAction: { event: { name: "cancel" } } },
    ],
    acted: { "decisions:row:later:snooze:0": { route: "bot" }, "decisions:approval:reject:cancel:0": { route: "bot" } },
  };
  for (const rich of [true, false]) {
    const html = renderToStaticMarkup(React.createElement(A2uiSurface, { surface, chatId: "chat", rich }));
    assert.match(html, /dismissed/i);
    assert.match(html, /rejected/i);
    assert.doesNotMatch(html, /<button/);
  }
});

test("a saved option and its Send receipt stay scoped to the answered list item", async () => {
  const surface = {
    surfaceId: "survey", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: { rows: [{}, {}] },
    components: [
      { id: "root", component: "List", children: { path: "/rows", componentId: "row" } },
      { id: "row", component: "Column", children: ["choice", "send"] },
      { id: "choice", component: "OptionList", options: [{ id: "a", title: "Alpha" }] },
      { id: "send", component: "Button", labelTemplate: "Send", action: { event: { name: "answer" } } },
    ],
  };
  const open = () => {
    interactiveMod.__resetHooks();
    interactiveMod.__beginRender();
    const tree = interactiveMod.A2uiSurface({ chatId: "chat", rich: true, surface: structuredClone(surface),
      onPatchData: async (_, { path, value }) => { surface.dataModel = setDataAtPointer(surface.dataModel, path, value); },
    });
    interactiveMod.__flushEffects();
    return findElements(tree, el => el.type === "button");
  };
  open()[2].props.onClick();
  await Promise.resolve();
  surface.acted = { "survey:send:answer:1": { route: "bot" } };
  const [first, firstSend, second, secondSend] = open();
  assert.equal(first.props["aria-checked"], false);
  assert.equal(second.props["aria-checked"], true);
  assert.equal(firstSend.props.disabled, false);
  assert.equal(secondSend.props.disabled, true);
  assert.match(secondSend.props.className, /is-sent/);
});

test("Desktop A2uiSurface Phase 1: root Card unwrap, equal-width Metric row, zero-LLM CheckBox/ChoicePicker sync, and optimistic ApprovalCard", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { botkins: {} };
  try {
    const patches = [];
    const actions = [];
    let resolveApprove;
    const surface = {
      surfaceId: "desk-phase1",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      sendDataModel: true,
      dataModel: { done: false, filter: ["all"] },
      components: [
        { id: "root", component: "Card", child: "col" },
        { id: "col", component: "Column", children: ["tag", "warning", "metrics", "chk", "picker", "ap"] },
        { id: "tag", component: "Badge", label: "Needs review", tone: "warning" },
        { id: "warning", component: "StatusBadge", label: "Limit approaching", tone: "warning" },
        { id: "metrics", component: "Row", children: ["m1", "m2"] },
        { id: "m1", component: "Metric", label: "Ready", value: "4", tone: "positive" },
        { id: "m2", component: "Metric", label: "Needs you", value: "2", tone: "warning" },
        { id: "chk", component: "CheckBox", label: "Review PR", value: { "@path": "/done" } },
        {
          id: "picker",
          component: "ChoicePicker",
          variant: "mutuallyExclusive",
          displayStyle: "chips",
          value: { "@path": "/filter" },
          options: [
            { label: "All", value: "all" },
            { label: "Urgent", value: "urgent" },
          ],
        },
        {
          id: "ap",
          component: "ApprovalCard",
          title: "Deploy prod",
          status: "pending",
          risk: "medium",
          approveAction: { event: { name: "approve_deploy" } },
          rejectAction: { event: { name: "reject_deploy" } },
        },
      ],
    };

    // SSR check: root Card unwrapped (no .a2ui-card wrapper), equal-width metric row, warning tone, custom CheckBox SVG
    const html = renderToStaticMarkup(
      React.createElement(A2uiSurface, {
        chatId: "chat-1",
        surface,
        rich: true,
        onAction: async () => {},
        onPatchData: async () => {},
      }),
    );
    assert.doesNotMatch(html, /class="a2ui-card"/, "Root Card must unwrap to avoid double-bordered nesting");
    assert.match(html, /class="a2ui-row a2ui-metrics-row"/, "All-Metric Row gets equal-width grid class");
    assert.match(html, /class="a2ui-metric tone-warning"/, "Warning metric carries semantic tone class");
    assert.match(html, /class="a2ui-badge tone-accent"[^>]*>Needs review/);
    assert.match(html, /class="a2ui-badge a2ui-status-badge tone-warning"/);
    assert.match(html, /class="a2ui-badge tone-warning">medium risk/);
    assert.match(html, /class="a2ui-checkbox-mark"/, "CheckBox renders custom animated SVG checkmark");

    // Interactive check: CheckBox and ChoicePicker call onPatchData (zero LLM turns) and ApprovalCard updates optimistically
    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      onPatchData: async (_chatId, payload) => {
        patches.push(payload);
      },
      onAction: async (_chatId, payload) => {
        actions.push(payload);
        await new Promise((r) => {
          resolveApprove = r;
        });
      },
    };

    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface(props);
      interactiveMod.__flushEffects();
      return tree;
    };

    let tree = render();
    const checkInput = findElements(tree, (el) => el.type === "input" && el.props?.type === "checkbox")[0];
    assert.ok(checkInput);
    checkInput.props.onChange({ target: { checked: true } });
    await Promise.resolve();
    tree = render();
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0], { version: "1.0", surfaceId: "desk-phase1", path: "/done", value: true });
    assert.equal(actions.length, 0, "CheckBox mutation must not call onAction");
    assert.ok(findElements(tree, (el) => typeof el.props?.className === "string" && el.props.className.includes("a2ui-checkbox is-checked")).length > 0);

    const urgentChip = findElements(tree, (el) => el.type === "button" && collectText(el) === "Urgent")[0];
    assert.ok(urgentChip);
    urgentChip.props.onClick();
    await Promise.resolve();
    tree = render();
    assert.equal(patches.length, 2);
    assert.deepEqual(patches[1], { version: "1.0", surfaceId: "desk-phase1", path: "/filter", value: ["urgent"] });
    assert.equal(actions.length, 0, "ChoicePicker mutation must not call onAction");

    // Optimistic ApprovalCard flips immediately before the action resolves
    const approveBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Approve")[0];
    assert.ok(approveBtn);
    approveBtn.props.onClick();
    tree = render();
    assert.equal(actions.length, 1);
    assert.ok(
      findElements(tree, (el) => typeof el.props?.className === "string" && el.props.className.includes("a2ui-approval-card status-approved")).length > 0,
      "ApprovalCard should transition immediately to optimistic approved state",
    );
    resolveApprove?.();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface renders NutritionFacts as a label with bold, indented and %DV rows", () => {
  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "chat-1",
      surface: {
        surfaceId: "nf-desk",
        catalogId: "https://botkins.app/a2ui/catalog/v1.json",
        dataModel: {},
        components: [
          {
            id: "root",
            component: "NutritionFacts",
            servingSize: "50 g",
            calories: 222,
            nutrients: [
              { name: "Total Fat", amount: "22.4 g", dailyValue: 29 },
              { name: "Saturated Fat", amount: "3.1 g", dailyValue: 16, indent: 1 },
            ],
          },
        ],
      },
    }),
  );
  assert.match(html, /class="a2ui-nf"/);
  assert.match(html, /Nutrition Facts/);
  assert.match(html, /a2ui-nf-calories-value">222</);
  assert.match(html, /a2ui-nf-row indent-0 is-bold"><span class="a2ui-nf-row-name"><span class="a2ui-nf-row-label">Total Fat/);
  assert.match(html, /a2ui-nf-row indent-1">.*Saturated Fat.*16%/);
  assert.match(html, /2,000 calories a day/);
});

test("Desktop A2uiSurface Phase 2: all 8 living-card primitives, live labelTemplate, zero-LLM patches, and two-step confirm", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { botkins: {} };

  try {
    const patches = [];
    const actions = [];
    const surface = {
      surfaceId: "desk-phase2",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {
        activeEvent: "e1",
        tasks: [
          { id: "t1", label: "Review PR", checked: false },
          { id: "t2", label: "Update docs", checked: true },
        ],
        mergeStatus: "pending",
        pipeline: [
          { id: "s1", label: "Build", status: "done", progress: 100 },
          { id: "s2", label: "Tests", status: "running", progress: 50 },
        ],
        inbox: [
          {
            id: "i1",
            title: "Sam Chen",
            subtitle: "Budget spreadsheet ready",
            status: "open",
            actions: [{ id: "arch", label: "Archive", resolveStatus: "archived" }],
            reply: { draft: "Thanks Sam!" },
          },
        ],
        devices: [
          { id: "lock", kind: "confirmToggle", label: "Front Door Lock", value: true, onLabel: "Locked", offLabel: "Unlocked" },
          { id: "therm", kind: "stepper", label: "Thermostat", value: 70, min: 65, max: 75, step: 1, unit: "°F" },
          { id: "water", kind: "counter", label: "Water", value: 16, goal: 64, step: 8, unit: " oz", incrementLabel: "+8 oz" },
        ],
        selectedPlan: "pro",
        selectedPlanLabel: "Pro",
        selectedSlot: "2026-04-19T10:00",
        selectedSlotLabel: "Tue 10:00 AM",
      },
      components: [
        {
          id: "root",
          component: "Column",
          children: ["sched", "chk", "arow", "pipe", "triage", "ctrl", "cmp", "slots", "prog", "cta", "delBtn"],
        },
        {
          id: "sched",
          component: "ScheduleStrip",
          title: "Today",
          activeId: { "@path": "/activeEvent" },
          items: [
            { id: "e1", time: "9:00 AM", title: "Sync", tone: "lavender" },
            { id: "e2", time: "1:00 PM", title: "Demo", tone: "sage" },
          ],
        },
        { id: "chk", component: "Checklist", title: "Tasks", items: { "@path": "/tasks" } },
        {
          id: "arow",
          component: "ActionRow",
          title: "Merge PR #489",
          status: { "@path": "/mergeStatus" },
          actions: [
            {
              id: "merge",
              label: "Merge",
              variant: "primary",
              confirm: { prompt: "Confirm merge to main?", confirmLabel: "Merge now", tone: "warning" },
              action: { event: { name: "merge_pr" } },
            },
          ],
        },
        { id: "pipe", component: "PipelineStepper", title: "CI", steps: { "@path": "/pipeline" } },
        { id: "triage", component: "TriageList", title: "Inbox", items: { "@path": "/inbox" } },
        { id: "ctrl", component: "ControlGrid", title: "Home", tiles: { "@path": "/devices" } },
        {
          id: "cmp",
          component: "CompareCards",
          title: "Plans",
          selected: { "@path": "/selectedPlan" },
          labelPath: "/selectedPlanLabel",
          options: [
            { id: "pro", title: "Pro", price: "$24", specs: ["Fast"] },
            { id: "max", title: "Max", price: "$49", specs: ["Faster"] },
          ],
        },
        {
          id: "slots",
          component: "SlotGrid",
          title: "Available slots",
          selected: { "@path": "/selectedSlot" },
          labelPath: "/selectedSlotLabel",
          days: [
            {
              label: "Tue",
              slots: [
                { id: "s1", label: "10:00 AM", value: "2026-04-19T10:00" },
                { id: "s2", label: "2:30 PM", value: "2026-04-19T14:30" },
              ],
            },
          ],
        },
        { id: "prog", component: "Progress", label: "Dining", value: 640, max: 800, tone: "warning", valueLabel: "$640" },
        {
          id: "cta",
          component: "Button",
          variant: "primary",
          labelTemplate: "Confirm {{selectedSlotLabel}}",
          action: { event: { name: "confirm_slot" } },
        },
        {
          id: "delBtn",
          component: "Button",
          variant: "default",
          labelTemplate: "Delete workspace",
          action: { event: { name: "delete_workspace" } },
        },
      ],
    };

    // SSR verifies all 8 primitives, Progress.valueLabel, and interpolated Button.labelTemplate render cleanly
    const html = renderToStaticMarkup(
      React.createElement(A2uiSurface, {
        chatId: "chat-1",
        surface,
        rich: true,
        onAction: async () => {},
        onPatchData: async () => {},
      }),
    );
    assert.match(html, /a2ui-schedule-strip/);
    assert.match(html, /a2ui-checklist/);
    assert.match(html, /1\/2/);
    assert.match(html, /a2ui-action-row/);
    assert.match(html, /a2ui-pipeline/);
    assert.match(html, /a2ui-triage-list/);
    assert.match(html, /a2ui-control-grid/);
    assert.match(html, /a2ui-compare-grid/);
    assert.match(html, /a2ui-slot-grid/);
    assert.match(html, /\$640/);
    assert.match(html, /Confirm Tue 10:00 AM/);

    // Interactive tests
    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      onPatchData: async (_chatId, payload) => {
        patches.push(payload);
      },
      onAction: async (_chatId, payload) => {
        actions.push(payload);
      },
    };

    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface(props);
      interactiveMod.__flushEffects();
      return tree;
    };

    let tree = render();

    // 1. Checklist toggle patches /tasks/0/checked with zero LLM turn and updates counter to 2/2
    const taskToggle = findElements(tree, (el) => el.type === "button" && el.props?.role === "checkbox")[0];
    assert.ok(taskToggle);
    taskToggle.props.onClick();
    await Promise.resolve();
    tree = render();
    assert.deepEqual(patches.at(-1), { version: "1.0", surfaceId: "desk-phase2", path: "/tasks/0/checked", value: true });
    assert.equal(actions.length, 0);
    assert.ok(collectText(tree).includes("2/2"), "Checklist counter should update live to 2/2");

    // 2. SlotGrid selection patches both selected & selectedLabelPath and live-rewrites Button.labelTemplate
    const slot230 = findElements(tree, (el) => el.type === "button" && collectText(el) === "2:30 PM")[0];
    assert.ok(slot230);
    slot230.props.onClick();
    await Promise.resolve();
    tree = render();
    assert.equal(actions.length, 0);
    assert.ok(
      findElements(tree, (el) => el.type === "button" && collectText(el) === "Confirm Tue 2:30 PM").length === 1,
      "Button labelTemplate must rewrite live to Confirm Tue 2:30 PM",
    );

    // 3. ActionRow two-step confirm: first click opens confirm bar without calling onAction; second click fires action
    const mergeBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Merge")[0];
    assert.ok(mergeBtn);
    mergeBtn.props.onClick();
    tree = render();
    assert.equal(actions.length, 0, "First click on confirmed ActionRow must not fire action immediately");
    const confirmMergeBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Merge now")[0];
    assert.ok(confirmMergeBtn, "Inline confirmation button should appear");
    confirmMergeBtn.props.onClick();
    await Promise.resolve();
    tree = render();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].name, "merge_pr");

    // 4. Destructive Button ("Delete workspace") enforces implicit two-step confirmation
    const delBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Delete workspace")[0];
    assert.ok(delBtn);
    delBtn.props.onClick();
    tree = render();
    assert.equal(actions.length, 1, "Destructive button must ask for confirmation before firing");
    const confirmDelBtn = findElements(tree, (el) => el.type === "button" && el.props?.className?.includes("tone-negative"))[0];
    assert.ok(confirmDelBtn);
    confirmDelBtn.props.onClick();
    await Promise.resolve();
    assert.equal(actions.length, 2);
    assert.equal(actions[1].name, "delete_workspace");

    // 5. ControlGrid confirmToggle (Front Door Lock) requires inline confirm before patching
    const lockSwitch = findElements(tree, (el) => el.type === "button" && el.props?.role === "switch")[0];
    assert.ok(lockSwitch);
    const patchesBeforeLock = patches.length;
    lockSwitch.props.onClick();
    tree = render();
    assert.equal(patches.length, patchesBeforeLock, "confirmToggle must not flip lock on first press");
    const confirmUnlockBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Unlocked")[0];
    assert.ok(confirmUnlockBtn);
    confirmUnlockBtn.props.onClick();
    await Promise.resolve();
    assert.equal(patches.length, patchesBeforeLock + 1);
    assert.deepEqual(patches.at(-1), { version: "1.0", surfaceId: "desk-phase2", path: "/devices/0/value", value: false });

    // 6. ControlGrid counter increments water by +8 oz via zero-LLM patch
    const waterBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "+8 oz")[0];
    assert.ok(waterBtn);
    waterBtn.props.onClick();
    await Promise.resolve();
    assert.deepEqual(patches.at(-1), { version: "1.0", surfaceId: "desk-phase2", path: "/devices/2/value", value: 24 });
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface Phase 2 review fixes: lock-like toggle confirm, fallback confirm, List template scope isolation, null array srcIdx, and TriageList draft preservation", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { botkins: {} };

  try {
    // 1) Plain toggle tile with "Front door" + set_lock + default "On"/"Off" must still require two-step confirmation
    const lockPatches = [];
    const lockActions = [];
    const lockSurface = {
      surfaceId: "desk-lock-confirm",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {
        devices: [
          null,
          { id: "front-door", kind: "toggle", label: "Front door", value: false, action: { event: { name: "set_lock" } } },
        ],
        tasks: [
          null,
          { id: "t1", label: "Real task", done: false },
        ],
      },
      components: [
        { id: "root", component: "Column", children: ["ctrl", "chk"] },
        { id: "ctrl", component: "ControlGrid", tiles: { "@path": "/devices" } },
        { id: "chk", component: "Checklist", items: { "@path": "/tasks" } },
      ],
    };

    interactiveMod.__resetHooks();
    const renderLock = () => {
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface({
        chatId: "chat-1",
        surface: lockSurface,
        rich: true,
        onPatchData: async (_cid, p) => lockPatches.push(p),
        onAction: async (_cid, a) => lockActions.push(a),
      });
      interactiveMod.__flushEffects();
      return tree;
    };

    let tree = renderLock();
    const doorSwitch = findElements(tree, (el) => el.type === "button" && el.props?.role === "switch")[0];
    assert.ok(doorSwitch);
    doorSwitch.props.onClick();
    await Promise.resolve();
    tree = renderLock();
    assert.equal(lockActions.length, 0, "Front door toggle must not fire set_lock on first click");
    assert.equal(lockPatches.length, 0, "Front door toggle must not patch on first click");
    const confirmOnBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "On")[0];
    assert.ok(confirmOnBtn, "Inline confirm button for Front door toggle must appear");
    confirmOnBtn.props.onClick();
    await Promise.resolve();
    assert.equal(lockActions.length, 1);
    assert.equal(lockActions[0].name, "set_lock");
    // Item 6: null entry at index 0 means Front door is at source index 1
    assert.deepEqual(lockPatches[0], { version: "1.0", surfaceId: "desk-lock-confirm", path: "/devices/1/value", value: true });

    // Item 6: Checklist with leading null entry patches source index 1
    const chkBtn = findElements(tree, (el) => el.type === "button" && el.props?.role === "checkbox")[0];
    assert.ok(chkBtn);
    chkBtn.props.onClick();
    await Promise.resolve();
    assert.deepEqual(lockPatches[1], { version: "1.0", surfaceId: "desk-lock-confirm", path: "/tasks/1/done", value: true });

    // 2) An unsupported component must not bypass ActionRow confirmation.
    const fbActions = [];
    const fbSurface = {
      surfaceId: "desk-fb-confirm",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {},
      components: [
        { id: "root", component: "Column", children: ["arow", "future"] },
        { id: "future", component: "FutureWidget" },
        {
          id: "arow",
          component: "ActionRow",
          title: "Front door",
          status: "pending",
          actions: [
            { id: "unlock", label: "Unlock", variant: "primary", action: { event: { name: "unlock_door" } } },
          ],
        },
      ],
    };
    interactiveMod.__resetHooks();
    const renderFb = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface({
        chatId: "chat-1",
        surface: fbSurface,
        rich: false,
        onAction: async (_cid, a) => fbActions.push(a),
      });
      interactiveMod.__flushEffects();
      return t;
    };
    tree = renderFb();
    const fbUnlock = findElements(tree, (el) => el.type === "button" && collectText(el) === "Unlock")[0];
    assert.ok(fbUnlock, "Fallback Unlock button should render");
    fbUnlock.props.onClick();
    await Promise.resolve();
    tree = renderFb();
    assert.equal(fbActions.length, 0, "Fallback Unlock button must require two-step confirmation");
    const fbConfirm = findElements(tree, (el) => el.type === "button" && el.props?.className?.includes("a2ui-btn primary a2ui-btn-sm"))[0];
    assert.ok(fbConfirm, "Fallback inline confirmation button must appear");
    fbConfirm.props.onClick();
    await Promise.resolve();
    assert.equal(fbActions.length, 1);
    assert.equal(fbActions[0].name, "unlock_door");

    // 5) List template rows isolate armedConfirm per row via scopePath
    const listActions = [];
    const listSurface = {
      surfaceId: "desk-list-scope",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {
        rows: [
          { title: "PR #1", status: "pending" },
          { title: "PR #2", status: "pending" },
        ],
      },
      components: [
        { id: "root", component: "List", children: { componentId: "row_tpl", path: "/rows" } },
        {
          id: "row_tpl",
          component: "ActionRow",
          title: { "@path": "title" },
          status: { "@path": "status" },
          actions: [{ id: "del", label: "Delete", action: { event: { name: "delete_pr" } } }],
        },
      ],
    };
    interactiveMod.__resetHooks();
    const renderList = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface({
        chatId: "chat-1",
        surface: listSurface,
        rich: true,
        onAction: async (_cid, a) => listActions.push(a),
      });
      interactiveMod.__flushEffects();
      return t;
    };
    tree = renderList();
    const deleteBtns = findElements(tree, (el) => el.type === "button" && collectText(el) === "Delete");
    assert.equal(deleteBtns.length, 2);
    deleteBtns[0].props.onClick();
    tree = renderList();
    const confirmBars = findElements(tree, (el) => el.props?.role === "alertdialog");
    assert.equal(confirmBars.length, 1, "Arming confirmation on row 0 must NOT arm row 1");
    assert.equal(findElements(tree, (el) => el.type === "button" && collectText(el) === "Cancel").length, 1, "Only row 0 should show a Cancel confirm button");

    // 7) TriageList draft stays preserved across incoming server surface.updatedAt sync while typing
    const triagePatches = [];
    let triageSurface = {
      surfaceId: "desk-triage-draft",
      version: "1.0",
      updatedAt: 1,
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {
        inbox: [
          {
            id: "m1",
            title: "Alex",
            status: "open",
            draft: "",
            actions: [{ id: "reply", kind: "reply", label: "Reply" }],
            replyAction: { event: { name: "send_reply" } },
          },
        ],
      },
      components: [
        { id: "root", component: "TriageList", items: { "@path": "/inbox" } },
      ],
    };
    interactiveMod.__resetHooks();
    const renderTriage = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface({
        chatId: "chat-1",
        surface: triageSurface,
        rich: true,
        onPatchData: async (_cid, p) => triagePatches.push(p),
      });
      interactiveMod.__flushEffects();
      return t;
    };
    tree = renderTriage();
    const replyBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Reply")[0];
    assert.ok(replyBtn);
    replyBtn.props.onClick();
    tree = renderTriage();
    const textarea = findElements(tree, (el) => el.type === "textarea")[0];
    assert.ok(textarea);
    textarea.props.onChange({ target: { value: "In-progress reply text" } });
    tree = renderTriage();
    // Simulate a server dataModel sync arriving while the user is typing
    triageSurface = { ...triageSurface, updatedAt: 2, dataModel: structuredClone(triageSurface.dataModel) };
    tree = renderTriage();
    const textareaAfterSync = findElements(tree, (el) => el.type === "textarea")[0];
    assert.equal(textareaAfterSync.props.value, "In-progress reply text", "Server sync must not wipe unsaved TriageList draft");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface Phase 3: CardDeck progression, HeroArtifact all 8 variants + tones, OptionList inline & sheet picker", async () => {
  // Verify Light, Mesh, and Dark CSS tokens exist for CardDeck, HeroArtifact tones, and OptionList sheet
  const css = readFileSync(new URL("../src/a2uiSurface.css", import.meta.url), "utf8");
  for (const selector of [
    ".a2ui-deck-entry",
    ".a2ui-deck-done-card",
    ".a2ui-hero-artifact.hero-tone-lavender",
    ".a2ui-hero-artifact.hero-tone-sage",
    ".a2ui-hero-artifact.hero-tone-peach",
    ".a2ui-hero-artifact.hero-tone-blue",
    ".a2ui-hero-artifact.hero-tone-neutral",
    ':root[data-backdrop]:not([data-backdrop="clean"]):not([data-mode="dark"]) .a2ui-hero-artifact.hero-tone-lavender',
    ':root[data-mode="dark"] .a2ui-hero-artifact.hero-tone-lavender',
    ".a2ui-option-sheet-backdrop",
    ".a2ui-option-chip.is-selected",
  ]) {
    assert.ok(css.includes(selector), `a2uiSurface.css must define ${selector}`);
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { body: { nodeType: 1 }, addEventListener() {}, removeEventListener() {} };
  globalThis.window = {
    location: { origin: "http://127.0.0.1:4321" },
    open() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const patches = [];
    const actions = [];
    const surface = {
      surfaceId: "desk-phase3-deck",
      version: "1.0",
      updatedAt: 1,
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      dataModel: {
        deck: { activeIndex: 0, completed: {} },
        slot: "thu_10",
        slotLabel: "Thu 10:00 AM",
        mergeMode: "squash",
        prStatus: "pending",
      },
      components: [
        {
          id: "root",
          component: "CardDeck",
          title: "Morning Focus Deck",
          subtitle: "2 items",
          activeIndex: { "@path": "/deck/activeIndex" },
          completedPath: "/deck/completed",
          allowSkip: true,
          completeTitle: "All done!",
          completeSubtitle: "Everything resolved.",
          steps: [
            { id: "cal", label: "Calendar", icon: "calendar", child: "step1" },
            { id: "pr", label: "PR #491", icon: "checkCircle", child: "step2" },
          ],
        },
        { id: "step1", component: "Column", children: ["hero_cal", "sheet_opt", "live_btn"] },
        {
          id: "hero_cal",
          component: "HeroArtifact",
          variant: "calendar",
          tone: "lavender",
          eyebrow: "Tue Apr 21",
          title: "Design sync conflict",
          items: [
            { id: "c1", time: "2:00 PM", label: "Design sync", status: "conflict" },
            { id: "c2", time: "4:00 PM", label: "Open slot", status: "open" },
          ],
        },
        {
          id: "sheet_opt",
          component: "OptionList",
          presentation: "sheet",
          title: "Pick a new slot",
          subtitle: "Everyone is free",
          triggerLabelTemplate: "Choose time ({{slotLabel}})",
          confirmLabelTemplate: "Move to {{slotLabel}}",
          selected: { "@path": "/slot" },
          labelPath: "/slotLabel",
          options: [
            { id: "o1", value: "thu_10", title: "Thu 10:00 AM", subtitle: "Best match", badge: "Best" },
            { id: "o2", value: "fri_14", title: "Fri 2:00 PM", subtitle: "Open", badge: "Open" },
          ],
          action: { event: { name: "move_meeting" } },
        },
        {
          id: "live_btn",
          component: "Button",
          variant: "default",
          labelTemplate: "Booked: {{slotLabel}}",
          action: { event: { name: "noop" } },
        },
        {
          id: "step2",
          component: "Column",
          children: ["hero_pr", "hero_weather", "hero_bill", "hero_home", "hero_habits", "hero_team", "hero_metric", "inline_opt", "pr_row"],
        },
        {
          id: "hero_pr",
          component: "HeroArtifact",
          variant: "pr-checks",
          tone: "sage",
          title: "Phase 3 PR",
          additions: 240,
          deletions: 12,
          items: [{ id: "k1", label: "Tests", status: "pass" }],
        },
        { id: "hero_weather", component: "HeroArtifact", variant: "weather", tone: "peach", title: "Clear skies", value: "74°" },
        { id: "hero_bill", component: "HeroArtifact", variant: "receipt", tone: "peach", title: "Fiber Internet", value: "$79.00" },
        { id: "hero_home", component: "HeroArtifact", variant: "home-scene", tone: "sage", title: "Workday", items: [{ id: "d1", label: "Office", status: "on" }] },
        { id: "hero_habits", component: "HeroArtifact", variant: "habit-rings", tone: "sage", title: "Habits", items: [{ id: "h1", label: "Steps", progress: 75 }] },
        { id: "hero_team", component: "HeroArtifact", variant: "bot-team", tone: "blue", title: "Team", items: [{ id: "b1", label: "Glory", subtitle: "Partner" }] },
        { id: "hero_metric", component: "HeroArtifact", variant: "metric-hero", tone: "neutral", title: "Focus", value: "92%", delta: "+4%" },
        {
          id: "inline_opt",
          component: "OptionList",
          presentation: "inline",
          title: "Merge method",
          selected: { "@path": "/mergeMode" },
          options: [
            { id: "sq", value: "squash", title: "Squash" },
            { id: "rb", value: "rebase", title: "Rebase" },
          ],
        },
        {
          id: "pr_row",
          component: "ActionRow",
          title: "Approve PR",
          status: { "@path": "/prStatus" },
          actions: [{ id: "ok", label: "Approve", variant: "primary", action: { event: { name: "approve_pr" } } }],
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(A2uiSurface, { chatId: "chat-1", surface, rich: true, onAction: async () => {}, onPatchData: async () => {} }),
    );
    assert.match(html, /a2ui-deck-list/);
    assert.match(html, /hero-tone-lavender/);
    assert.match(html, /variant-pr-checks/);
    assert.match(html, /variant-habit-rings/);
    assert.match(html, /Choose time \(Thu 10:00 AM\)/);
    assert.match(html, /Booked: Thu 10:00 AM/);

    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      onPatchData: async (_cid, p) => patches.push(p),
      onAction: async (_cid, a) => actions.push(a),
    };
    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface(props);
      interactiveMod.__flushEffects();
      return t;
    };

    let tree = render();

    // 1. Open OptionList sheet picker, choose Fri 2:00 PM (staging updates CTA live), and confirm
    const openSheetBtn = findElements(tree, (el) => el.type === "button" && collectText(el).includes("Choose time (Thu 10:00 AM)"))[0];
    assert.ok(openSheetBtn);
    openSheetBtn.props.onClick();
    tree = render();
    assert.ok(findElements(tree, (el) => el.props?.role === "dialog").length === 1, "Sheet OptionList must open a dialog picker");

    const friOpt = findElements(tree, (el) => el.type === "button" && el.props?.role === "radio" && collectText(el).includes("Fri 2:00 PM"))[0];
    assert.ok(friOpt);
    friOpt.props.onClick();
    tree = render();

    const confirmSheetBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Move to Fri 2:00 PM")[0];
    assert.ok(confirmSheetBtn, "Sheet CTA must update live to Move to Fri 2:00 PM");
    await confirmSheetBtn.props.onClick();
    tree = render();

    // Confirmed sheet patches /slot + /slotLabel, updates live Button.labelTemplate, fires action, and auto-advances deck to step 2
    assert.ok(patches.some((p) => Array.isArray(p.patches) && p.patches.some((x) => x.path === "/slot" && x.value === "fri_14")));
    assert.ok(patches.some((p) => Array.isArray(p.patches) && p.patches.some((x) => x.path === "/deck/activeIndex" && x.value === 1)));
    assert.equal(actions.length, 1);
    assert.equal(actions[0].name, "move_meeting");
    assert.ok(collectText(tree).includes("Booked: Fri 2:00 PM"), "External Button.labelTemplate must update live after sheet confirm");

    // 2. Complete final step via ActionRow -> All done! summary card appears
    const approveBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Approve")[0];
    assert.ok(approveBtn);
    approveBtn.props.onClick();
    await Promise.resolve();
    await Promise.resolve();
    tree = render();
    assert.ok(collectText(tree).includes("All done!"), "Completing every step must show the All done! summary card");

    // 3. Review steps restores both entries in one list.
    const reviewBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Review steps")[0];
    assert.ok(reviewBtn);
    reviewBtn.props.onClick();
    tree = render();
    assert.equal(findElements(tree, el => el.props?.className === "a2ui-deck-entry").length, 2);
  } finally {
    interactiveMod.__resetHooks();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface Phase 3 review fixes: confirmations, fresh model on commit, failed action gating, continuous decks, pr-checks status, and P2 parity", async () => {
  const css = readFileSync(new URL("../src/a2uiSurface.css", import.meta.url), "utf8");
  assert.match(css, /\.a2ui-hero-check-pill\.is-neutral/, "pr-checks neutral status must have muted styling");

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = undefined;
  globalThis.window = {
    botkins: {},
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    // 1. P1 #1 + #2 + #3 + #5 + #6 + P2 #7 + #9 + #10 + #11 + #12
    let failAction = true;
    const events = [];
    const patches = [];
    let surface = {
      surfaceId: "p3-review-desk",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      sendDataModel: true,
      updatedAt: 1,
      components: [
        {
          id: "root",
          component: "CardDeck",
          title: "Critical deck",
          activeIndex: { "@path": "/deck/activeIndex" },
          completedPath: "/deck/completed",
          confirm: { prompt: "Finalize destructive run?", confirmLabel: "Yes, finalize", tone: "negative" },
          completeActionLabel: "Delete temp",
          completeAction: { event: { name: "delete_temp" } },
          steps: [
            { id: "s1", label: "First", status: "pending", child: "step1" },
            { id: "s2", label: "Second", status: "pending", child: "step2" },
            { id: "s3", label: "Third", status: "pending", child: "step3" },
          ],
        },
        {
          id: "step1",
          component: "Column",
          children: ["hero_pr", "hero_habits", "hero_cal", "hero_bots", "hero_metric", "sheet_with_btn", "inline_confirm_opt", "list_wrap"],
        },
        {
          id: "hero_pr",
          component: "HeroArtifact",
          variant: "pr-checks",
          tone: "blue",
          title: "PR checks",
          items: [
            null,
            { id: "c1", label: "Unit", status: "negative" },
            { id: "c2", label: "Lint", status: "error" },
            { id: "c3", label: "Build", status: "pass" },
            { id: "c4", label: "Custom", status: "skipped" },
          ],
        },
        {
          id: "hero_habits",
          component: "HeroArtifact",
          variant: "habit-rings",
          tone: "sage",
          items: [
            { id: "h1", label: "Water", progress: 75 },
            { id: "h2", label: "Steps", value: 4000, max: 8000 },
          ],
        },
        { id: "hero_cal", component: "HeroArtifact", variant: "calendar", tone: "lavender", title: "Calendar Title Only", items: [] },
        { id: "hero_bots", component: "HeroArtifact", variant: "bot-team", tone: "blue", title: "Bot Team Title Only", items: [] },
        { id: "hero_metric", component: "HeroArtifact", variant: "metric-hero", tone: "neutral", title: "Metric Title Only", value: "42" },
        {
          id: "sheet_trigger_btn",
          component: "Button",
          child: "sheet_trigger_txt",
          action: { event: { name: "must_never_fire_on_trigger" } },
        },
        { id: "sheet_trigger_txt", component: "Text", text: "Open sheet button" },
        {
          id: "sheet_with_btn",
          component: "OptionList",
          presentation: "sheet",
          title: "Pick target",
          trigger: "sheet_trigger_btn",
          selected: { "@path": "/choice" },
          labelPath: "/choiceLabel",
          completeStep: true,
          options: [
            { id: "d1", title: "Disabled First", value: "dis_1", disabled: true },
            { id: "e1", title: "Enabled Second", value: "en_2" },
          ],
          action: {
            event: {
              name: "commit_choice",
              context: { boundChoice: { "@path": "/choice" } },
            },
          },
        },
        {
          id: "inline_confirm_opt",
          component: "OptionList",
          presentation: "inline",
          title: "Danger mode",
          selected: { "@path": "/danger" },
          confirm: { prompt: "Delete cluster?", confirmLabel: "Confirm delete", tone: "negative" },
          options: [{ id: "nuke", title: "Delete prod", value: "prod" }],
          action: { event: { name: "delete_cluster" } },
        },
        {
          id: "list_wrap",
          component: "List",
          children: { componentId: "list_item_row", path: "/items" },
        },
        {
          id: "list_item_row",
          component: "ActionRow",
          title: { "@path": "name" },
          actions: [{ id: "go", label: "List Done", variant: "primary", action: { event: { name: "list_done" } } }],
        },
        {
          id: "step2",
          component: "Text",
          text: "Second slide body",
        },
        {
          id: "step3",
          component: "Text",
          text: "Third slide body",
        },
      ],
      dataModel: {
        deck: { activeIndex: 0, completed: {} },
        choice: "old_val",
        choiceLabel: "Old Label",
        danger: "",
        items: [{ name: "Row 0" }],
      },
    };

    const makeProps = () => ({
      chatId: "chat-p3-rev",
      surface,
      rich: true,
      onPatchData: async (_c, payload) => {
        patches.push(payload);
      },
      onAction: async (_c, payload) => {
        events.push(payload);
        if (failAction) throw new Error("Simulated failure");
      },
    });

    interactiveMod.__resetHooks();
    const render = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface(makeProps());
      interactiveMod.__flushEffects();
      return t;
    };

    let tree = render();

    const entries = findElements(tree, el => el.props?.className === "a2ui-deck-entry");
    assert.equal(entries.filter(el => !el.props.inert && !el.props["aria-hidden"]).length, 3);

    // P1 #6: pr-checks renders negative/error as is-fail, pass as is-pass, unknown as is-neutral
    const checkPills = findElements(tree, (el) => typeof el.props?.className === "string" && el.props.className.includes("a2ui-hero-check-pill"));
    const pillClassFor = (lbl) => checkPills.find((el) => collectText(el).includes(lbl))?.props?.className || "";
    assert.ok(pillClassFor("Unit").includes("is-fail"), "negative status must render as is-fail");
    assert.ok(pillClassFor("Lint").includes("is-fail"), "error status must render as is-fail");
    assert.ok(pillClassFor("Build").includes("is-pass"), "pass status must render as is-pass");
    assert.ok(pillClassFor("Custom").includes("is-neutral"), "unknown status must render as is-neutral, not green");

    // P2 #12: habit-rings supports both progress and value/max; titles render without eyebrow
    const txtAll = collectText(tree);
    assert.ok(txtAll.includes("75%"), "habit-rings must support progress");
    assert.ok(txtAll.includes("50%"), "habit-rings must support value/max");
    assert.ok(txtAll.includes("Calendar Title Only"), "calendar title must render without eyebrow");
    assert.ok(txtAll.includes("Bot Team Title Only"), "bot-team title must render without eyebrow");
    assert.ok(txtAll.includes("Metric Title Only"), "metric-hero title must render without eyebrow");

    // P1 #1: Inline OptionList destructive/confirm action arms confirmation before dispatching
    const nukeOptBtn = findElements(tree, (el) => el.type === "button" && el.props?.role === "radio" && collectText(el).includes("Delete prod"))[0];
    assert.ok(nukeOptBtn);
    nukeOptBtn.props.onClick();
    tree = render();
    assert.equal(events.length, 0, "Inline OptionList with confirm must not dispatch on first click");
    assert.ok(collectText(tree).includes("Delete cluster?"), "Inline OptionList must show inline confirmation prompt");
    const cancelInlineBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Cancel")[0];
    cancelInlineBtn.props.onClick();
    tree = render();

    // P1 #1: Sheet Button trigger ONLY opens sheet and NEVER fires its own action; P2 #10 picks enabled default
    const trigBtn = findElements(tree, (el) => el.type === "button" && collectText(el).includes("Open sheet button"))[0];
    assert.ok(trigBtn);
    trigBtn.props.onClick();
    tree = render();
    assert.equal(events.length, 0, "Button used as OptionList sheet trigger must never fire its own event action");
    assert.ok(findElements(tree, (el) => el.props?.role === "dialog").length === 1);
    const sheetConfirmBtn = findElements(tree, (el) => el.type === "button" && el.props?.className === "a2ui-option-sheet-cta")[0];
    assert.ok(sheetConfirmBtn);
    assert.ok(collectText(sheetConfirmBtn).includes("Enabled Second"), "Sheet must pick enabled option as default, skipping disabled first option");

    // P1 #3: When triggerAction fails, Desktop OptionList must NOT complete CardDeck step
    await sheetConfirmBtn.props.onClick();
    tree = render();
    assert.equal(events.length, 1);
    assert.equal(
      patches.some((p) => Array.isArray(p.patches) && p.patches.some((x) => x.path === "/deck/activeIndex" && x.value === 1)),
      false,
      "Failed OptionList action must not advance or complete CardDeck step",
    );

    // P1 #2: When action succeeds, OptionList sends UPDATED dataModel and @path context (not stale old_val)
    failAction = false;
    await sheetConfirmBtn.props.onClick();
    tree = render();
    const lastEv = events[events.length - 1];
    assert.equal(lastEv.name, "commit_choice");
    assert.equal(lastEv.context.boundChoice, "en_2", "Action @path context must see updated selection, not stale model");
    assert.equal(lastEv.dataModel.choice, "en_2", "sendDataModel must see updated selection, not stale model");
    // P2 #7: Step 1 completed in completedPath overrides literal status: "pending" -> advanced to step 2
    assert.ok(
      patches.some((p) => Array.isArray(p.patches) && p.patches.some((x) => x.path === "/deck/activeIndex" && x.value === 1)),
      "Successful OptionList commit must complete step 1 even with literal status: pending",
    );

    // P2 #8: Live server dataModel update resolving active step 2 auto-advances activeIndex to 2 (step 3)
    surface = {
      ...surface,
      updatedAt: 2,
      dataModel: {
        ...surface.dataModel,
        deck: { activeIndex: 1, completed: { s1: "done", s2: "done" } },
      },
    };
    render(); // flushes surface.dataModel sync effect
    render(); // flushes CardDeck live auto-advance effect
    assert.ok(
      patches.some(
        (p) =>
          (p.path === "/deck/activeIndex" && p.value === 2) ||
          (Array.isArray(p.patches) && p.patches.some((x) => x.path === "/deck/activeIndex" && x.value === 2)),
      ),
      "Live dataModel resolving active step 2 must auto-advance activeIndex to step 3",
    );

    // Resolving final step 3 shows All done! and arms completeAction confirm (P1 #1)
    surface = {
      ...surface,
      updatedAt: 3,
      dataModel: {
        ...surface.dataModel,
        deck: { activeIndex: 2, completed: { s1: "done", s2: "done", s3: "done" } },
      },
    };
    render();
    tree = render();
    assert.ok(collectText(tree).includes("All done!"), "Live dataModel resolving final step must show All done! summary");
    const completeBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Delete temp")[0];
    assert.ok(completeBtn);
    const prevCount = events.length;
    completeBtn.props.onClick();
    tree = render();
    assert.equal(events.length, prevCount, "CardDeck completeAction with confirm must not fire on first click");
    assert.ok(collectText(tree).includes("Finalize destructive run?"));
    const confirmCompleteBtn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Yes, finalize")[0];
    assert.ok(confirmCompleteBtn);
    confirmCompleteBtn.props.onClick();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(events.length, prevCount + 1);
    assert.equal(events[events.length - 1].name, "delete_temp");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface editorial polish: single-shell framing, HeroArtifact calendar single title, and frameless single-HTML render_card", () => {
  const renderOnce = (surface) => {
    interactiveMod.__resetHooks();
    interactiveMod.__beginRender();
    const t = interactiveMod.A2uiSurface({ chatId: "chat-ed", surface, rich: true });
    interactiveMod.__flushEffects();
    return t;
  };

  try {
    // 1) Self-contained root HeroArtifact (including wrapped in root Card) uses frameless outer shell and prints calendar title once
    const calSurface = {
      surfaceId: "desk-cal-single",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      components: [
        { id: "root", component: "Card", child: "hero_cal" },
        {
          id: "hero_cal",
          component: "HeroArtifact",
          variant: "calendar",
          eyebrow: "Thursday",
          title: "Afternoon schedule",
          items: [{ id: "e1", time: "2:00 PM", label: "Design review", subtitle: "Studio" }],
        },
      ],
    };
    const calTree = renderOnce(calSurface);
    assert.equal(calTree.props["data-frameless"], "true");
    assert.ok(String(calTree.props.className).includes("is-frameless"));
    assert.equal(findElements(calTree, (el) => el.props?.className === "a2ui-card").length, 0, "Root Card wrapping HeroArtifact must not render a nested .a2ui-card");
    const allCalText = collectText(calTree);
    const occurrences = allCalText.split("Afternoon schedule").length - 1;
    assert.equal(occurrences, 1, "HeroArtifact calendar with both eyebrow and title must render title exactly once");
    assert.equal(
      findElements(calTree, (el) => el.props?.className === "a2ui-hero-caption" && collectText(el) === "Afternoon schedule").length,
      0,
      "HeroArtifact calendar must not duplicate title as .a2ui-hero-caption",
    );

    // 2) Root CardDeck uses frameless shell and unwraps Card inside a slide
    const deckSurface = {
      surfaceId: "desk-deck-single",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      components: [
        {
          id: "root",
          component: "CardDeck",
          title: "Briefing",
          steps: [{ id: "s1", label: "Step 1", child: "slide_card" }],
        },
        { id: "slide_card", component: "Card", child: "slide_txt" },
        { id: "slide_txt", component: "Text", text: "Inside slide" },
      ],
    };
    const deckTree = renderOnce(deckSurface);
    assert.equal(deckTree.props["data-frameless"], "true");
    assert.equal(findElements(deckTree, (el) => el.props?.className === "a2ui-card").length, 0, "CardDeck slide Card must be unwrapped");

    // 3) Root NutritionFacts uses frameless shell, while standard root Column keeps the outer card shell
    const nfSurface = {
      surfaceId: "desk-nf-single",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      components: [{ id: "root", component: "NutritionFacts", title: "Nutrition Facts", calories: 210 }],
    };
    const nfTree = renderOnce(nfSurface);
    assert.equal(nfTree.props["data-frameless"], "true");

    const colSurface = {
      surfaceId: "desk-col-standard",
      version: "1.0",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      components: [
        { id: "root", component: "Column", children: ["t1"] },
        { id: "t1", component: "Text", text: "Standard card" },
      ],
    };
    const colTree = renderOnce(colSurface);
    assert.equal(colTree.props["data-frameless"], undefined);
    assert.ok(!String(colTree.props.className).includes("is-frameless"));

    // 4) Frameless single-HTML render_card renderer & CSS contract
    const activitySrc = readFileSync(new URL("../src/ChatActivity.tsx", import.meta.url), "utf8");
    const styleSrc = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
    assert.ok(activitySrc.includes("chat-card-html-only"), "ChatActivity.tsx must mark single-HTML render_cards with chat-card-html-only");
    assert.ok(styleSrc.includes(".chat-card.chat-card-html-only"), "style.css must style .chat-card.chat-card-html-only framelessly");
  } finally {
    interactiveMod.__resetHooks();
  }
});

test("Desktop asks about the named host workflow even if the button label says something else", async () => {
  const prevWin = globalThis.window;
  const decisions = [], prompts = [];
  const surface = { surfaceId: "sample", catalogId: "https://botkins.app/a2ui/catalog/v1.json", updatedAt: 1, dataModel: {}, components: [
    { id: "root", component: "Button", child: "label", action: { event: { name: "request_flow" } } },
    { id: "label", component: "Text", text: "Preview" },
  ] };
  try {
    for (const approved of [false, true]) {
      globalThis.window = { addEventListener() {}, removeEventListener() {},
        confirm: prompt => { prompts.push(prompt); return approved; },
        botkins: {
          "chat.a2uiAction": async () => ({ route: "recipeWorkflow", request: { token: "ticket", name: "Check deliveries", id: "local-id" } }),
          "chat.confirmRecipeWorkflow": async (...args) => { decisions.push(args); return { started: approved }; },
        },
      };
      interactiveMod.__resetHooks();
      interactiveMod.__beginRender();
      const tree = interactiveMod.A2uiSurface({ chatId: "chat", surface, rich: true });
      interactiveMod.__flushEffects();
      await findElements(tree, el => el.type === "button" && collectText(el).includes("Preview"))[0].props.onClick();
      await Promise.resolve();
    }
    assert.deepEqual(decisions, [["chat", "ticket", false], ["chat", "ticket", true]]);
    for (const prompt of prompts) assert.match(prompt, /Check deliveries[\s\S]*local-id/);
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("Desktop A2uiSurface preview mode strictly blocks all host fallbacks while supporting in-memory state and reset", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNav = globalThis.navigator;
  const hostCalls = [];
  const clipboardCalls = [];
  const openCalls = [];
  globalThis.document = undefined;
  globalThis.window = {
    botkins: {
      "chat.a2uiAction": async (...args) => { hostCalls.push(["chat.a2uiAction", args]); },
      "chat.a2uiPatchData": async (...args) => { hostCalls.push(["chat.a2uiPatchData", args]); },
      "chat.a2uiFunctionResponse": async (...args) => { hostCalls.push(["chat.a2uiFunctionResponse", args]); },
      "shell.openExternal": async (...args) => { hostCalls.push(["shell.openExternal", args]); },
    },
    open: (...args) => { openCalls.push(args); return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => { clipboardCalls.push(txt); },
      },
    },
  });

  try {
    const surface = {
      surfaceId: "recipe-preview-interactive",
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      updatedAt: 1,
      components: [
        { id: "root", component: "Column", children: ["chk", "sendBtn", "copyBtn", "urlBtn", "spaceBtn"] },
        { id: "chk", component: "CheckBox", label: "Local toggle", value: { "@path": "/done" } },
        { id: "sendBtn", component: "Button", child: "sendLbl", action: { event: { name: "host_turn" } } },
        { id: "sendLbl", component: "Text", text: "Send to bot" },
        { id: "copyBtn", component: "Button", child: "copyLbl", action: { functionCall: { call: "copyToClipboard", args: { text: "secret" } } } },
        { id: "copyLbl", component: "Text", text: "Copy text" },
        { id: "urlBtn", component: "Button", child: "urlLbl", action: { functionCall: { call: "openUrl", args: { url: "https://example.com" } } } },
        { id: "urlLbl", component: "Text", text: "Open link" },
        { id: "spaceBtn", component: "Button", child: "spaceLbl", action: { functionCall: { call: "openSpace", args: { space: "today" } } } },
        { id: "spaceLbl", component: "Text", text: "Open Today" },
      ],
      dataModel: { done: false },
    };

    let resetKey = 0;
    const render = () => {
      interactiveMod.__beginRender();
      const t = interactiveMod.A2uiSurface({
        chatId: "preview",
        surface,
        rich: true,
        preview: true,
        previewResetKey: resetKey,
      });
      interactiveMod.__flushEffects();
      return t;
    };

    interactiveMod.__resetHooks();
    let tree = render();

    // Toggle checkbox in memory -> checked becomes true, zero host patch RPC
    const input = findElements(tree, (el) => el.type === "input" && el.props?.type === "checkbox")[0];
    assert.ok(input);
    assert.equal(input.props.checked, false);
    input.props.onChange({ target: { checked: true } });
    tree = render();
    const inputAfter = findElements(tree, (el) => el.type === "input" && el.props?.type === "checkbox")[0];
    assert.equal(inputAfter.props.checked, true);
    assert.equal(hostCalls.length, 0, "Preview checkbox must not call chat.a2uiPatchData");

    // Click every host-touching button -> zero host RPC, zero clipboard, zero window.open
    for (const label of ["Send to bot", "Copy text", "Open link", "Open Today"]) {
      const btn = findElements(tree, (el) => el.type === "button" && collectText(el).includes(label))[0];
      assert.ok(btn, `Expected button "${label}"`);
      await btn.props.onClick();
      tree = render();
    }
    assert.equal(hostCalls.length, 0, "Preview mode must never fall back to host RPCs");
    assert.equal(clipboardCalls.length, 0, "Preview mode must never write to clipboard");
    assert.equal(openCalls.length, 0, "Preview mode must never open external URLs");
    assert.match(collectText(tree), /preview/i, "Preview mode should show a local notice when host actions are tapped");

    // Incrementing previewResetKey resets in-memory state back to initial sampleData
    resetKey = 1;
    render();
    tree = render();
    const inputReset = findElements(tree, (el) => el.type === "input" && el.props?.type === "checkbox")[0];
    assert.equal(inputReset.props.checked, false, "Resetting previewResetKey must restore initial sampleData");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
  }
});

// ---- Host URL policy (urlPolicy / onUrlBlocked) runtime renderer tests ----
const URL_POLICY_CATALOG = "https://botkins.app/a2ui/catalog/v1.json";
const PROXY_PREFIX = "https://proxy.botkins.test/m?u=";

test("A2UI panel Markdown never exposes a raw web target for browser navigation", () => {
  const surface = { surfaceId: "markdown", dataModel: {}, components: [{ id: "root", component: "Text",
    text: "[Docs](https://docs.example/test?SECRET) ![Photo](https://cdn.example/photo?SECRET)" }] };
  const html = renderToStaticMarkup(React.createElement(A2uiSurface, { chatId: "", panel: "markdown", surface, readOnly: true }));
  assert.equal(html.match(/role="link"/g)?.length, 2);
  assert.doesNotMatch(html, /SECRET|href=|src=/);
});

// Renders nested function components inline (InlineMediaPlayer etc.) so their hooks and effects run in the harness.
function expandTree(node) {
  if (Array.isArray(node)) return node.map(expandTree);
  if (!node || typeof node !== "object") return node;
  if (node.$$portal) return { ...node, children: expandTree(node.children) };
  if (typeof node.type === "function") return expandTree(node.type(node.props ?? {}));
  if (node.props && node.props.children !== undefined) {
    return { ...node, props: { ...node.props, children: expandTree(node.props.children) } };
  }
  return node;
}

function policyHarness(getProps) {
  interactiveMod.__resetHooks();
  return () => {
    interactiveMod.__beginRender();
    const tree = expandTree(interactiveMod.A2uiSurface(getProps()));
    interactiveMod.__flushEffects();
    return tree;
  };
}

// Mount and let effects (warnings) settle: render, flush, render again.
function settle(render, times = 3) {
  let tree;
  for (let i = 0; i < times; i++) tree = render();
  return tree;
}

function assertRedacted(text, secrets, label) {
  for (const s of secrets) assert.ok(!String(text).includes(s), `${label} must not leak "${s}": ${text}`);
}

function assertBlockedIssue(issue, severity, secrets) {
  assert.equal(issue.code, "URL_BLOCKED");
  assert.equal(issue.severity, severity);
  assert.equal(typeof issue.context, "string");
  assert.ok(issue.context.length > 0, "issue.context must be set");
  assert.equal(typeof issue.message, "string");
  assert.ok(issue.message.length > 0, "issue.message must be set");
  // F-CORE-47 retains only the normalized origin in these local diagnostics.
  assert.ok(secrets.some(host => issue.message === `Blocked ${issue.context} URL: https://${host}`));
  assert.doesNotMatch(JSON.stringify(issue), /SECRET|uid=|token=|pixel\.png|poster\.jpg|clip\.mp4|track\.mp3/);
  assertRedacted(issue.context, secrets, "issue.context");
}

function denyHosts(hosts, log) {
  return {
    sanitize: (url, context) => {
      log?.push({ url, context });
      return hosts.some((h) => url.includes(h)) ? null : url;
    },
  };
}

function mediaAttrs(tree) {
  return findElements(tree, (el) => typeof el.type === "string" && (el.props?.src !== undefined || el.props?.poster !== undefined || el.props?.href !== undefined))
    .map((el) => ({ type: el.type, src: el.props.src, poster: el.props.poster, href: el.props.href }));
}

test("urlPolicy: host-denied media and blocked posters never reach the DOM or an external fallback, and warn once redacted", async () => {
  const prevWin = globalThis.window;
  const hostOpens = [];
  globalThis.window = { botkins: { openLink: (u) => hostOpens.push(u) }, addEventListener() {}, removeEventListener() {} };
  const secrets = ["tracker.example", "cdn.example", "uid=42", "SECRET1", "SECRET2"];
  try {
    const surface = {
      surfaceId: "url-policy-media",
      catalogId: URL_POLICY_CATALOG,
      dataModel: {},
      components: [
        { id: "root", component: "Column", children: ["img", "vid", "aud", "okvid"] },
        { id: "img", component: "Image", url: "https://tracker.example/pixel.png?uid=42" },
        { id: "vid", component: "Video", url: "https://cdn.example/clip.mp4?sig=SECRET1", posterUrl: "https://cdn.example/poster.jpg" },
        { id: "aud", component: "AudioPlayer", url: "https://cdn.example/track.mp3?sig=SECRET2" },
        { id: "okvid", component: "Video", url: "https://media.ok.example/ok.mp4", posterUrl: "https://tracker.example/poster.jpg?uid=42" },
      ],
    };
    const log = [];
    const issues = [];
    const opened = [];
    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      urlPolicy: denyHosts(["tracker.example", "cdn.example"], log),
      onUrlBlocked: (issue) => issues.push(issue),
      onOpenLink: (u) => opened.push(u),
    };

    // Real React SSR: nothing denied lands in markup, no external "Open link" fallback for denied media.
    const html = renderToStaticMarkup(React.createElement(A2uiSurface, props));
    assertRedacted(html, secrets, "SSR markup");
    assert.ok(!html.includes("<img"), "denied Image must not render an <img>");
    assert.ok(!html.includes("<audio"), "denied AudioPlayer must not render an <audio>");
    assert.ok(!/Open link/.test(html), "denied media must not offer an external Open link fallback");
    assert.ok(html.includes('src="https://media.ok.example/ok.mp4"'), "allowed video still renders inline");
    assert.ok(!/poster=/.test(html), "blocked poster must not be set on the allowed video");
    assert.ok(log.some((c) => c.url === "https://cdn.example/clip.mp4?sig=SECRET1" && c.context === "media"), "media URLs are checked with context 'media'");
    assert.ok(log.every((c) => ["navigation", "media", "embed"].includes(c.context)));

    // Mounted harness: effects run, warnings flush, still no denied attrs or fallback buttons.
    const render = policyHarness(() => props);
    let tree = settle(render);
    for (const a of mediaAttrs(tree)) assertRedacted(JSON.stringify(a), secrets, `${a.type} attrs`);
    const okVideo = findElements(tree, (el) => el.type === "video")[0];
    assert.ok(okVideo, "allowed video must mount");
    assert.equal(okVideo.props.src, "https://media.ok.example/ok.mp4");
    assert.ok(!okVideo.props.poster, "blocked poster must not reach the mounted <video>");
    assert.equal(findElements(tree, (el) => el.type === "button" && /Open link/.test(collectText(el))).length, 0);
    assert.equal(opened.length + hostOpens.length, 0);

    assert.equal(issues.length, 5, "one warning for each denied image, clip, track and poster");
    for (const issue of issues) assertBlockedIssue(issue, "warning", secrets);
    const settledCount = issues.length;
    tree = settle(render);
    assert.equal(issues.length, settledCount, "re-rendering unchanged input must not repeat warnings");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("urlPolicy: rewritten URLs are used as returned and never sanitized twice", async () => {
  const prevWin = globalThis.window;
  const hostOpens = [];
  globalThis.window = { botkins: { openLink: (u) => hostOpens.push(u) }, addEventListener() {}, removeEventListener() {} };
  try {
    const log = [];
    const rewrite = (u) => PROXY_PREFIX + encodeURIComponent(u);
    const urlPolicy = { sanitize: (url, context) => { log.push({ url, context }); return rewrite(url); } };
    const issues = [];
    const opened = [];
    const surface = {
      surfaceId: "url-policy-rewrite",
      catalogId: URL_POLICY_CATALOG,
      dataModel: {},
      components: [
        { id: "root", component: "Column", children: ["img", "vid", "btn"] },
        { id: "img", component: "Image", url: "https://images.example/a.png" },
        { id: "vid", component: "Video", url: "https://media.example/v.mp4", posterUrl: "https://media.example/p.jpg" },
        { id: "btn", component: "Button", child: "lbl", action: { functionCall: { "@call": "openUrl", args: { url: "https://docs.example/page" } } } },
        { id: "lbl", component: "Text", text: "Read docs" },
      ],
    };
    const props = { chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: (i) => issues.push(i), onOpenLink: (u) => opened.push(u) };

    const html = renderToStaticMarkup(React.createElement(A2uiSurface, props));
    const attr = (u) => rewrite(u).replaceAll("&", "&amp;");
    assert.ok(html.includes(`src="${attr("https://images.example/a.png")}"`), "img uses the rewritten URL");
    assert.ok(html.includes(`src="${attr("https://media.example/v.mp4")}"`), "video uses the rewritten URL");
    assert.ok(html.includes(`poster="${attr("https://media.example/p.jpg")}"`), "poster uses the rewritten URL");

    const render = policyHarness(() => props);
    let tree = settle(render);
    const img = findElements(tree, (el) => el.type === "img")[0];
    const video = findElements(tree, (el) => el.type === "video")[0];
    assert.equal(img?.props.src, rewrite("https://images.example/a.png"));
    assert.equal(video?.props.src, rewrite("https://media.example/v.mp4"));
    assert.equal(video?.props.poster, rewrite("https://media.example/p.jpg"));

    const btn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Read docs")[0];
    assert.ok(btn);
    await btn.props.onClick();
    tree = render();
    assert.deepEqual(opened, [rewrite("https://docs.example/page")], "openUrl opens the rewritten URL exactly once");
    assert.equal(hostOpens.length, 0);
    assert.ok(log.some((c) => c.url === "https://docs.example/page" && c.context === "navigation"), "openUrl is checked with context 'navigation'");
    assert.ok(!log.some((c) => c.url.startsWith(PROXY_PREFIX)), "a rewritten URL must not be passed back through sanitize");
    assert.equal(issues.length, 0);
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("urlPolicy: a blocked user-activated openUrl has no host side effects and shows a redacted error", async () => {
  const prevWin = globalThis.window;
  const hostCalls = [];
  const windowOpens = [];
  globalThis.window = {
    botkins: {
      openLink: (...a) => hostCalls.push(["openLink", a]),
      "shell.openExternal": async (...a) => hostCalls.push(["shell.openExternal", a]),
      "chat.a2uiAction": async (...a) => hostCalls.push(["chat.a2uiAction", a]),
      "chat.a2uiFunction": async (...a) => hostCalls.push(["chat.a2uiFunction", a]),
    },
    open: (...a) => { windowOpens.push(a); return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  const secrets = ["evil.example", "SECRET3", "token="];
  try {
    const issues = [];
    const opened = [];
    const actions = [];
    const rpcs = [];
    const surface = {
      surfaceId: "url-policy-open",
      catalogId: URL_POLICY_CATALOG,
      dataModel: {},
      components: [
        { id: "root", component: "Column", children: ["btn"] },
        { id: "btn", component: "Button", child: "lbl", action: { functionCall: { "@call": "openUrl", args: { url: "https://evil.example/leak?token=SECRET3" } } } },
        { id: "lbl", component: "Text", text: "Open report" },
      ],
    };
    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      urlPolicy: denyHosts(["evil.example"]),
      onUrlBlocked: (i) => issues.push(i),
      onOpenLink: (u) => opened.push(u),
      onAction: async (...a) => { actions.push(a); },
      onFunctionRpc: async (...a) => { rpcs.push(a); return null; },
    };
    const render = policyHarness(() => props);
    let tree = settle(render);
    const btn = findElements(tree, (el) => el.type === "button" && collectText(el) === "Open report")[0];
    assert.ok(btn);
    await btn.props.onClick();
    tree = settle(render);

    assert.deepEqual(opened, [], "onOpenLink must not run");
    assert.deepEqual(hostCalls, [], "no host bridge calls");
    assert.deepEqual(windowOpens, [], "no window.open");
    assert.deepEqual(actions, [], "no bot action");
    assert.deepEqual(rpcs, [], "no function RPC");

    const err = findElements(tree, (el) => el.props?.className === "a2ui-error")[0];
    assert.ok(err, "blocked openUrl must show an inline error");
    assertRedacted(collectText(err), secrets, "inline error");
    assert.equal(issues.length, 1, "one URL_BLOCKED report per blocked activation");
    assertBlockedIssue(issues[0], "error", secrets);
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("urlPolicy: a pending host openUrl without user activation is refused with USER_ACTIVATION_REQUIRED", async () => {
  const prevWin = globalThis.window;
  const hostOpens = [];
  globalThis.window = { botkins: { openLink: (u) => hostOpens.push(u) }, addEventListener() {}, removeEventListener() {} };
  try {
    const rpcs = [];
    const opened = [];
    const log = [];
    const surface = {
      surfaceId: "url-policy-pending",
      catalogId: URL_POLICY_CATALOG,
      dataModel: {},
      pendingRendererCalls: [
        { surfaceId: "url-policy-pending", functionCallId: "rc-open-1", callFunction: { "@call": "openUrl", catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", args: { url: "https://botkins.app/faq" } } },
      ],
      components: [{ id: "root", component: "Text", text: "Pending" }],
    };
    const props = {
      chatId: "chat-1",
      surface,
      rich: true,
      urlPolicy: { sanitize: (url, context) => { log.push({ url, context }); return url; } },
      onUrlBlocked: () => {},
      onOpenLink: (u) => opened.push(u),
      onFunctionRpc: async (_chatId, payload) => { rpcs.push(payload); return null; },
    };
    const render = policyHarness(() => props);
    settle(render);
    await new Promise(setImmediate);
    settle(render);

    assert.deepEqual(opened, [], "unactivated openUrl must not open");
    assert.deepEqual(hostOpens, []);
    const resp = rpcs.find((p) => p?.kind === "rendererFunctionResponse")?.response;
    assert.ok(resp, "renderer must answer the pending call");
    assert.equal(resp.functionCallId, "rc-open-1");
    assert.equal(resp.error?.code, "USER_ACTIVATION_REQUIRED");
    assert.equal(rpcs.filter((p) => p?.kind === "rendererFunctionResponse").length, 1, "answered once");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});

test("urlPolicy: dynamic data and policy updates re-check media URLs", async () => {
  const prevWin = globalThis.window;
  globalThis.window = { botkins: { openLink() {} }, addEventListener() {}, removeEventListener() {} };
  const secrets = ["blocked.example", "SECRET4"];
  try {
    const issues = [];
    const components = [
      { id: "root", component: "Column", children: ["vid"] },
      { id: "vid", component: "Video", url: { "@path": "/clip" }, posterUrl: { "@path": "/poster" } },
    ];
    let surface = {
      surfaceId: "url-policy-dynamic",
      catalogId: URL_POLICY_CATALOG,
      updatedAt: 1,
      components,
      dataModel: { clip: "https://media.ok.example/a.mp4", poster: "https://media.ok.example/a.jpg" },
    };
    let urlPolicy = denyHosts(["blocked.example"]);
    const render = policyHarness(() => ({ chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: (i) => issues.push(i) }));
    const videos = (t) => findElements(t, (el) => el.type === "video");

    let tree = settle(render);
    assert.equal(videos(tree)[0]?.props.src, "https://media.ok.example/a.mp4");
    assert.equal(videos(tree)[0]?.props.poster, "https://media.ok.example/a.jpg");
    assert.equal(issues.length, 0);

    // Data update to a denied clip and poster
    surface = { ...surface, updatedAt: 2, dataModel: { clip: "https://blocked.example/b.mp4?sig=SECRET4", poster: "https://blocked.example/b.jpg" } };
    tree = settle(render);
    assert.ok(videos(tree).every((v) => !v.props.src), "denied clip must not stay on a <video>");
    for (const a of mediaAttrs(tree)) assertRedacted(JSON.stringify(a), secrets, `${a.type} attrs`);
    assert.equal(findElements(tree, (el) => el.type === "button" && /Open link/.test(collectText(el))).length, 0);
    assert.ok(issues.length >= 1, "denied update must warn");
    for (const issue of issues) assertBlockedIssue(issue, "warning", secrets);

    // Data update back to an allowed clip
    surface = { ...surface, updatedAt: 3, dataModel: { clip: "https://media.ok.example/c.mp4", poster: "https://media.ok.example/c.jpg" } };
    tree = settle(render);
    assert.equal(videos(tree)[0]?.props.src, "https://media.ok.example/c.mp4");
    assert.equal(videos(tree)[0]?.props.poster, "https://media.ok.example/c.jpg");

    // Policy update now denies the same clip
    const before = issues.length;
    urlPolicy = denyHosts(["media.ok.example"]);
    tree = settle(render);
    assert.ok(videos(tree).every((v) => !v.props.src), "a new policy must re-check already rendered media");
    for (const a of mediaAttrs(tree)) assertRedacted(JSON.stringify(a), ["media.ok.example"], `${a.type} attrs`);
    assert.ok(issues.length > before, "policy change that blocks media must warn");
  } finally {
    interactiveMod.__resetHooks();
    globalThis.window = prevWin;
  }
});
