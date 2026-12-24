// Shared banked-reset logic, host capability/owner gating, and Desktop UI rendering
// (ProviderLimits and ProviderSettings) for ChatGPT (Codex) banked resets.
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const sampleUsage = {
  provider: "codex",
  name: "ChatGPT",
  plan: "ChatGPT Pro",
  account: "subscription",
  ordinaryUsageAllowed: true,
  limits: [{ id: "weekly", label: "Weekly", window: "week", percentRemaining: 42, percentUsed: 58, resetAt: Date.now() + 86_400_000 }],
  resetCredits: {
    availableCount: 2,
    credits: [
      { id: "rc-1", resetType: "codexRateLimits", status: "available", grantedAt: Date.now() - 86_400_000, expiresAt: Date.now() + 10 * 86_400_000, title: "Full reset" },
      { id: "rc-2", resetType: "codexRateLimits", status: "available", grantedAt: Date.now() - 3600_000, expiresAt: Date.now() + 25 * 86_400_000, title: "Full reset" },
    ],
  },
  updatedAt: Date.now(),
  source: "Codex",
};

const sampleProvider = {
  id: "codex",
  name: "ChatGPT",
  enabled: true,
  installed: true,
  connected: true,
  signIn: "browser",
  signOut: true,
  account: "ada@example.com",
  plan: "ChatGPT Pro",
};

globalThis.window ??= {
  botkins: {
    consumeProviderResetCredit: async () => ({ outcome: "reset" }),
    providerUsage: async () => [sampleUsage],
    providers: async () => [sampleProvider],
    models: async () => [],
    subscribe: () => () => {},
    onProviderUsage: () => () => {},
  },
};

const outFile = join(new URL(".", import.meta.url).pathname, `.reset-credits-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: `
      export * from "./shared/resetCredits";
      export { canRedeemBankedResets } from "./providers";
      export { default as ProviderLimits } from "./ProviderLimits";
      export { default as ProviderSettings } from "./ProviderSettings";
    `,
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react"],
  plugins: [
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\/providers$/ }, (args) =>
          args.importer.endsWith("<stdin>") ? undefined : { path: "providers-stub", namespace: "providers-stub" },
        );
        for (const name of ["Pages", "ProviderIcon", "ProviderSetup", "ProviderKeyed", "SettingsRows", "Welcome"]) {
          b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
        }
        b.onLoad({ filter: /.*/, namespace: "providers-stub" }, () => ({
          contents: `
            export const useProviderUsage = () => ({ usage: globalThis.__TEST_USAGE__, loading: false, refreshing: false, error: undefined, refresh: async () => {} });
            export const useProviders = () => ({ providers: globalThis.__TEST_PROVIDERS__, loading: false, error: undefined, reload: async () => {} });
            export const useModelCatalog = () => ({ models: [{provider: 'codex', available: true}, {provider:'codex', available: false}, {provider:'claude', available: true}] });
            export const describe = () => "ChatGPT models";
            export const inSetupOrder = (list) => list;
            export const plainError = (e) => String(e?.message ?? e);
            export const redeemBankedReset = async (opts) => globalThis.window.botkins.consumeProviderResetCredit(opts);
            export const refreshModels = async () => { throw new Error("Unexpected model refresh"); };
            export const updateProviderCli = async () => { throw new Error("Unexpected CLI update"); };
            export const reloadProviders = async () => {};
            export const signInLabel = () => "Sign in";
            export const toolName = () => "the Codex CLI";
          `,
          loader: "js",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            export const useUnfold = () => {};
            import React from "react";
            export const useAsk = () => ({ ask: async () => true, node: null });
            export const errorText = e => String(e?.message ?? e);
            export default function ProviderIcon() { return null; }
            export const ProviderInstall = () => null;
            export const ProviderToken = () => null;
            export const ProviderKeyed = () => null;
            export const Group = ({ children }) => React.createElement("div", null, children);
            export const More = ({ children }) => React.createElement("details", null, children);
            export const ValueRow = ({ label, value }) => React.createElement("div", null, label, value);
            export const SwitchRow = ({ label }) => React.createElement("div", null, label);
            export const COPILOT_PLANS = "https://github.com/features/copilot/plans";
            export const GitHubMark = () => null;
            export const useProviderSignIn = () => ({ waiting: "", problem: null, signIn: async () => {}, cancel: () => {} });
          `,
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
  try {
    unlinkSync(outFile);
  } catch {}
}

test("shared resetCredits helpers format counts, expiries, confirmation copy, keys, and all 4 outcomes", () => {
  assert.deepEqual(mod.resetCreditFeedback("reset"), { outcome: "reset", message: "ChatGPT usage limits reset.", tone: "success" });
  assert.deepEqual(mod.resetCreditFeedback("nothingToReset"), { outcome: "nothingToReset", message: "Nothing to reset right now.", tone: "neutral" });
  assert.deepEqual(mod.resetCreditFeedback("noCredit"), { outcome: "noCredit", message: "No banked resets available.", tone: "warning" });
  assert.deepEqual(mod.resetCreditFeedback("alreadyRedeemed"), { outcome: "alreadyRedeemed", message: "That banked reset was already used.", tone: "warning" });

  assert.equal(mod.bankedResetsLabel(2), "Banked resets: 2 available");
  assert.equal(mod.bankedResetsLabel(0), "Banked resets: 0 available");

  const now = Date.UTC(2026, 10, 15);
  const dec1 = Date.UTC(2026, 11, 1, 12);
  const jan5 = Date.UTC(2027, 0, 5, 12);
  const past = Date.UTC(2026, 9, 1);
  const next = mod.nextResetCreditExpiry(
    {
      availableCount: 2,
      credits: [
        { id: "past", resetType: "codexRateLimits", status: "available", expiresAt: past },
        { id: "redeemed", resetType: "codexRateLimits", status: "redeemed", expiresAt: Date.UTC(2026, 10, 20) },
        { id: "later", resetType: "codexRateLimits", status: "available", expiresAt: jan5 },
        { id: "soonest", resetType: "codexRateLimits", status: "available", expiresAt: dec1 },
      ],
    },
    now,
  );
  assert.equal(next, dec1);
  assert.equal(mod.resetCreditExpiryText(dec1, { now, locale: "en-US", timeZone: "UTC" }), "Expires Dec 1");
  assert.equal(mod.resetCreditExpiryText(jan5, { now, locale: "en-US", timeZone: "UTC" }), "Expires Jan 5, 2027");
  assert.equal(mod.resetCreditExpiryText(past, { now, locale: "en-US", timeZone: "UTC" }), undefined);

  const single = mod.resetCreditConfirmCopy(1);
  assert.equal(single.confirm, "Use banked reset");
  assert.match(single.body, /1 banked reset left/);
  assert.match(single.body, /active ChatGPT usage limit window/);
  assert.match(mod.resetCreditConfirmCopy(3).body, /3 banked resets left/);

  const k1 = mod.makeResetCreditIdempotencyKey();
  const k2 = mod.makeResetCreditIdempotencyKey();
  assert.match(k1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(k1, k2);
});

test("canRedeemBankedResets enforces owner-only and chatgpt-banked-resets-v1 across local, remote, and unified hosts", () => {
  assert.equal(mod.canRedeemBankedResets({}), true);
  assert.equal(mod.canRedeemBankedResets({ team: { me: { memberId: "m1" }, team: { name: "Org" } } }), false);
  assert.equal(mod.canRedeemBankedResets({ remote: { using: { id: "h1", name: "Mac", member: false, capabilities: ["chatgpt-banked-resets-v1"] } } }), true);
  assert.equal(mod.canRedeemBankedResets({ remote: { using: { id: "h1", name: "Mac", member: false, capabilities: ["provider-usage-v1"] } } }), false);
  assert.equal(mod.canRedeemBankedResets({ remote: { using: { id: "h1", name: "Mac", member: true, capabilities: ["chatgpt-banked-resets-v1"] } } }), false);

  const unified = {
    remote: {
      unified: true,
      settingsHost: "host-a",
      unifiedHosts: [
        { id: "local", local: true, state: "online" },
        { id: "host-a", state: "online", member: false, capabilities: ["chatgpt-banked-resets-v1"] },
        { id: "host-old", state: "online", member: false, capabilities: ["provider-usage-v1"] },
        { id: "host-member", state: "online", member: true, capabilities: ["chatgpt-banked-resets-v1"] },
      ],
    },
  };
  assert.equal(mod.canRedeemBankedResets(unified), true);
  assert.equal(mod.canRedeemBankedResets(unified, "local"), true);
  assert.equal(mod.canRedeemBankedResets(unified, "host-old"), false);
  assert.equal(mod.canRedeemBankedResets(unified, "host-member"), false);
});

test("Desktop ProviderLimits and ProviderSettings display banked resets and gate the Use banked reset button on owner + count > 0", () => {
  globalThis.__TEST_USAGE__ = [sampleUsage];
  globalThis.__TEST_PROVIDERS__ = [sampleProvider];

  // The list must not expose private account data or actions before opening a provider.
  const limitsOwner = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: true }));
  assert.match(limitsOwner, /Banked resets: 2 available/);
  assert.match(limitsOwner, /Expires /);
  assert.match(limitsOwner, /Use banked reset/);

  const settingsOwner = renderToStaticMarkup(React.createElement(mod.ProviderSettings, { setup: true, windows: false, canRedeemResetCredits: true }));
  assert.match(settingsOwner, /1 model\b/);
  assert.doesNotMatch(settingsOwner, /Plans &amp; limits/, "plans have one page of their own, under Usage");
  assert.doesNotMatch(settingsOwner, /Use banked reset|ada@example|Sign out/);
  globalThis.__TEST_PROVIDERS__ = [{ ...sampleProvider, error: "private diagnostic" }];
  globalThis.__TEST_USAGE__ = [{ ...sampleUsage, error: "private diagnostic" }];
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(mod.ProviderSettings, { setup: true, windows: false })), /private diagnostic/);
  const stale = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: true }));
  assert.doesNotMatch(stale, /private diagnostic|Use banked reset/);
  assert.match(stale, /last known/i);
  globalThis.__TEST_USAGE__ = [sampleUsage];
  globalThis.__TEST_PROVIDERS__ = [sampleProvider];

  // Non-owner / unsupported host sees count and expiry, never the redeem button.
  const limitsBlocked = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: false }));
  assert.match(limitsBlocked, /Banked resets: 2 available/);
  assert.doesNotMatch(limitsBlocked, /Use banked reset/);

  const settingsBlocked = renderToStaticMarkup(React.createElement(mod.ProviderSettings, { setup: true, windows: false, canRedeemResetCredits: false }));
  assert.doesNotMatch(settingsBlocked, /Use banked reset/);

  // 0 available credits hides the button while still showing 0 available.
  globalThis.__TEST_USAGE__ = [{ ...sampleUsage, resetCredits: { availableCount: 0 } }];
  const limitsZero = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: true }));
  assert.match(limitsZero, /Banked resets: 0 available/);
  assert.doesNotMatch(limitsZero, /Use banked reset/);

  // API key accounts never show banked resets.
  globalThis.__TEST_USAGE__ = [{ ...sampleUsage, account: "api-key" }];
  const limitsKey = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: true }));
  assert.doesNotMatch(limitsKey, /Banked resets/);
});

test("Desktop ProviderLimits and ProviderSettings keep outcome feedback visible when refreshed usage omits resetCredits", async () => {
  const interactiveOut = join(new URL(".", import.meta.url).pathname, `.reset-credits-interactive-${process.pid}.mjs`);
  const hookRuntime = `
    let __hooks = [];
    let __idx = 0;
    export function __resetHooks() { __hooks = []; __idx = 0; }
    export function __beginRender() { __idx = 0; }
    export function useState(init) {
      const slot = __idx++;
      if (!(slot in __hooks)) __hooks[slot] = typeof init === "function" ? init() : init;
      return [__hooks[slot], (next) => { __hooks[slot] = typeof next === "function" ? next(__hooks[slot]) : next; }];
    }
    export function useEffect() { __idx++; }
    export function useRef(init) {
      const slot = __idx++;
      if (!(slot in __hooks)) __hooks[slot] = { current: init };
      return __hooks[slot];
    }
    export function useMemo(fn) { __idx++; return fn(); }
    export function useCallback(fn) { __idx++; return fn; }
  `;
  await build({
    stdin: {
      contents: `
        export { default as ProviderLimits } from "./ProviderLimits";
        export { default as ProviderSettings } from "./ProviderSettings";
        export { __resetHooks, __beginRender } from "virtual-hooks";
      `,
      resolveDir: srcDir,
      loader: "ts",
    },
    outfile: interactiveOut,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    external: ["lucide-react"],
    plugins: [
      {
        name: "interactive-test-stubs",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^virtual-hooks$/ }, () => ({ path: "virtual-hooks", namespace: "vh" }));
          b.onLoad({ filter: /.*/, namespace: "vh" }, () => ({ contents: hookRuntime, loader: "js" }));
          b.onResolve({ filter: /^react$/ }, () => ({ path: "react-shim", namespace: "rshim" }));
          b.onLoad({ filter: /.*/, namespace: "rshim" }, () => ({
            contents: `
              import * as h from "virtual-hooks";
              export const { useState, useEffect, useMemo, useRef, useCallback } = h;
              export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } });
              export const Fragment = Symbol.for("react.fragment");
              export default { useState, useEffect, useMemo, useRef, useCallback, createElement, Fragment };
            `,
            loader: "js",
          }));
          b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: "jsx-shim", namespace: "jshim" }));
          b.onLoad({ filter: /.*/, namespace: "jshim" }, () => ({
            contents: `
              export const Fragment = Symbol.for("react.fragment");
              export const jsx = (type, props) => ({ type, props: props ?? {} });
              export const jsxs = jsx;
            `,
            loader: "js",
          }));
          b.onResolve({ filter: /^\.\/providers$/ }, () => ({ path: "providers-stub", namespace: "providers-stub" }));
          b.onLoad({ filter: /.*/, namespace: "providers-stub" }, () => ({
            contents: `
              export const useProviderUsage = () => ({ usage: globalThis.__TEST_USAGE__, loading: false, refreshing: false, error: undefined, refresh: async () => {} });
              export const useProviders = () => ({ providers: globalThis.__TEST_PROVIDERS__, loading: false, error: undefined, reload: async () => {} });
              export const useModelCatalog = () => ({ models: [] });
              export const describe = () => "ChatGPT models";
              export const inSetupOrder = (list) => list;
              export const plainError = (e) => String(e?.message ?? e);
              export const redeemBankedReset = async (opts) => globalThis.__TEST_REDEEM__(opts);
              export const refreshModels = async () => { throw new Error("Unexpected model refresh"); };
              export const updateProviderCli = async () => { throw new Error("Unexpected CLI update"); };
              export const reloadProviders = async () => {};
              export const signInLabel = () => "Sign in";
              export const toolName = () => "the Codex CLI";
            `,
            loader: "js",
          }));
          for (const name of ["Pages", "ProviderIcon", "ProviderSetup", "ProviderKeyed", "SettingsRows", "Welcome"]) {
            b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
          }
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              export const useUnfold = () => {};
              export const useAsk = () => ({ ask: async () => globalThis.__CONFIRM__, node: null });
              export const errorText = e => String(e?.message ?? e);
              export default function ProviderIcon() { return null; }
              export const ProviderInstall = () => null;
              export const ProviderToken = () => null;
              export const ProviderKeyed = () => null;
              export const Group = ({ children }) => ({ type: "div", props: { children } });
              export const More = ({ children }) => ({ type: "details", props: { children } });
              export const ValueRow = ({ label, value }) => ({ type: "div", props: { children: [label, value] } });
              export const SwitchRow = ({ label, checked, onChange }) => ({ type: "SwitchRow", props: { label, checked, onChange, children: label } });
              export const COPILOT_PLANS = "https://github.com/features/copilot/plans";
              export const GitHubMark = () => null;
              export const useProviderSignIn = () => ({ waiting: "", problem: null, signIn: async () => {}, cancel: () => {} });
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  let imod;
  try {
    imod = await import(pathToFileURL(interactiveOut).href);
  } finally {
    try {
      unlinkSync(interactiveOut);
    } catch {}
  }

  const expand = (node) => {
    if (node == null || typeof node === "boolean") return null;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") return expand(node.type(node.props ?? {}));
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  };
  const collectText = (node, out = []) => {
    if (node == null || typeof node === "boolean") return out;
    if (typeof node === "string" || typeof node === "number") {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const child of node) collectText(child, out);
      return out;
    }
    collectText(node.props?.children, out);
    return out;
  };
  const findButton = (node, label) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findButton(item, label);
        if (hit) return hit;
      }
      return null;
    }
    if (node.type === "button" && collectText(node).join("").includes(label)) return node;
    return findButton(node.props?.children, label);
  };

  const withoutResetCredits = { ...sampleUsage, resetCredits: undefined };
  globalThis.__TEST_PROVIDERS__ = [sampleProvider];

  // 1. ProviderLimits: spending the last banked reset keeps "ChatGPT usage limits reset." visible when resetCredits becomes undefined.
  globalThis.__TEST_USAGE__ = [{ ...sampleUsage, resetCredits: { availableCount: 1 } }];
  let redemptions = 0;
  globalThis.__CONFIRM__ = false;
  globalThis.__TEST_REDEEM__ = async () => {
    redemptions++;
    globalThis.__TEST_USAGE__ = [withoutResetCredits];
    return { outcome: "reset", usage: withoutResetCredits };
  };
  imod.__resetHooks();
  imod.__beginRender();
  const limitsBefore = expand({ type: imod.ProviderLimits, props: { canRedeemResetCredits: true } });
  const limitsBtn = findButton(limitsBefore, "Use banked reset");
  assert.ok(limitsBtn, "ProviderLimits renders Use banked reset");
  await limitsBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(redemptions, 0, "cancellation sends nothing");
  globalThis.__CONFIRM__ = true;
  await limitsBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  imod.__beginRender();
  const limitsAfter = expand({ type: imod.ProviderLimits, props: { canRedeemResetCredits: true } });
  const limitsAfterText = collectText(limitsAfter).join(" ");
  assert.match(limitsAfterText, /ChatGPT usage limits reset\./);
  assert.equal(findButton(limitsAfter, "Use banked reset"), null);

  // 2. ProviderSettings: spending the last banked reset keeps "ChatGPT usage limits reset." visible when resetCredits becomes undefined.
  globalThis.__TEST_USAGE__ = [{ ...sampleUsage, resetCredits: { availableCount: 1 } }];
  imod.__resetHooks();
  imod.__beginRender();
  const renderSettings = (canRedeemResetCredits) => {
    imod.__beginRender();
    return expand({ type: imod.ProviderSettings, props: { setup: true, windows: false, canRedeemResetCredits } });
  };
  const list = renderSettings(true);
  assert.equal(findButton(list, "Use banked reset"), null);
  findButton(list, "ChatGPT").props.onClick();
  const unsupported = renderSettings(false);
  assert.match(collectText(unsupported).join(" "), /Banked resets: 1 available/);
  assert.equal(findButton(unsupported, "Use banked reset"), null);
  const settingsBefore = renderSettings(true);
  const settingsBtn = findButton(settingsBefore, "Use banked reset");
  assert.ok(settingsBtn, "ProviderSettings renders Use banked reset");
  globalThis.__CONFIRM__ = false;
  await settingsBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(redemptions, 1);
  globalThis.__CONFIRM__ = true;
  await settingsBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 0));
  imod.__beginRender();
  const settingsAfter = expand({ type: imod.ProviderSettings, props: { setup: true, windows: false, canRedeemResetCredits: true } });
  const settingsAfterText = collectText(settingsAfter).join(" ");
  assert.match(settingsAfterText, /ChatGPT usage limits reset\./);
  assert.equal(findButton(settingsAfter, "Use banked reset"), null);
  assert.equal(redemptions, 2);
  findButton(settingsAfter, "Back").props.onClick();
  assert.doesNotMatch(collectText(renderSettings(true)).join(" "), /ada@example/);
});
