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
            export const describe = () => "ChatGPT models";
            export const inSetupOrder = (list) => list;
            export const plainError = (e) => String(e?.message ?? e);
            export const redeemBankedReset = async (opts) => globalThis.window.botkins.consumeProviderResetCredit(opts);
            export const reloadProviders = async () => {};
            export const signInLabel = () => "Sign in";
            export const toolName = () => "the Codex CLI";
          `,
          loader: "js",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            import React from "react";
            export const useAsk = () => ({ ask: async () => true, node: null });
            export default function ProviderIcon() { return null; }
            export const ProviderInstall = () => null;
            export const ProviderToken = () => null;
            export const ProviderKeyed = () => null;
            export const Group = ({ children }) => React.createElement("div", null, children);
            export const ValueRow = ({ label, value }) => React.createElement("div", null, label, value);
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

  // Owner with available banked resets sees count, expiry, and button on both screens.
  const limitsOwner = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: true }));
  assert.match(limitsOwner, /Banked resets: 2 available/);
  assert.match(limitsOwner, /Expires /);
  assert.match(limitsOwner, /Use banked reset/);

  const settingsOwner = renderToStaticMarkup(React.createElement(mod.ProviderSettings, { setup: true, windows: false, canRedeemResetCredits: true }));
  assert.match(settingsOwner, /Banked resets: 2 available/);
  assert.match(settingsOwner, /Expires /);
  assert.match(settingsOwner, /Use banked reset/);

  // Non-owner / unsupported host sees count and expiry, never the redeem button.
  const limitsBlocked = renderToStaticMarkup(React.createElement(mod.ProviderLimits, { canRedeemResetCredits: false }));
  assert.match(limitsBlocked, /Banked resets: 2 available/);
  assert.doesNotMatch(limitsBlocked, /Use banked reset/);

  const settingsBlocked = renderToStaticMarkup(React.createElement(mod.ProviderSettings, { setup: true, windows: false, canRedeemResetCredits: false }));
  assert.match(settingsBlocked, /Banked resets: 2 available/);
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
