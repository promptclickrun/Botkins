// Desktop Settings → Model providers → GitHub Copilot with a host that reports the runtime beside the SDK.
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const outFile = join(new URL(".", import.meta.url).pathname, `.copilot-runtime-settings-${process.pid}.mjs`);
const hookRuntime = `
  let hooks = [];
  let idx = 0;
  export function __reset() { hooks = []; idx = 0; }
  export function __begin() { idx = 0; }
  export function useState(init) {
    const slot = idx++;
    if (!(slot in hooks)) hooks[slot] = typeof init === "function" ? init() : init;
    return [hooks[slot], (next) => { hooks[slot] = typeof next === "function" ? next(hooks[slot]) : next; }];
  }
  export function useEffect() { idx++; }
  export function useRef(init) { const slot = idx++; if (!(slot in hooks)) hooks[slot] = { current: init }; return hooks[slot]; }
  export function useMemo(fn) { idx++; return fn(); }
  export function useCallback(fn) { idx++; return fn; }
`;
await build({
  stdin: { contents: `export { default as ProviderSettings } from "./ProviderSettings"; export { __reset, __begin } from "virtual-hooks";`, resolveDir: new URL("../src/", import.meta.url).pathname, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["lucide-react"],
  plugins: [
    {
      name: "stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^virtual-hooks$/ }, () => ({ path: "h", namespace: "vh" }));
        b.onLoad({ filter: /.*/, namespace: "vh" }, () => ({ contents: hookRuntime, loader: "js" }));
        b.onResolve({ filter: /^react$/ }, () => ({ path: "r", namespace: "rshim" }));
        b.onLoad({ filter: /.*/, namespace: "rshim" }, () => ({
          contents: `import * as h from "virtual-hooks"; export const { useState, useEffect, useMemo, useRef, useCallback } = h;
            export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } });
            export const Fragment = Symbol.for("react.fragment"); export default { useState, useEffect, useMemo, useRef, useCallback, createElement, Fragment };`,
          loader: "js",
        }));
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: "j", namespace: "jshim" }));
        b.onLoad({ filter: /.*/, namespace: "jshim" }, () => ({ contents: `export const Fragment = Symbol.for("react.fragment"); export const jsx = (type, props) => ({ type, props: props ?? {} }); export const jsxs = jsx;`, loader: "js" }));
        b.onResolve({ filter: /^\.\/providers$/ }, () => ({ path: "p", namespace: "pstub" }));
        b.onLoad({ filter: /.*/, namespace: "pstub" }, () => ({
          contents: `
            export const useProviderUsage = () => ({ usage: [], loading: false, refresh: async () => {} });
            export const useProviders = () => ({ providers: globalThis.__PROVIDERS__, loading: false, error: undefined, reload: async () => {} });
            export const useModelCatalog = () => ({ models: [] });
            export const describe = () => "";
            export const inSetupOrder = (list) => list;
            export const plainError = (e) => String(e?.message ?? e);
            export const redeemBankedReset = async () => ({});
            export const refreshModels = async () => [];
            export const updateProviderCli = async (...args) => { globalThis.__UPDATES__.push(args); return globalThis.__RESULT__; };
            export const reloadProviders = async () => {};
            export const signInLabel = () => "Sign in";
            export const toolName = () => "the Copilot SDK";
          `,
          loader: "js",
        }));
        for (const name of ["Pages", "ProviderIcon", "ProviderSetup", "ProviderKeyed", "SettingsRows", "Welcome", "ProviderLimits"]) {
          b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
        }
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            export const useAsk = () => ({ ask: async (q) => { globalThis.__ASKED__.push(q.title); return globalThis.__CONFIRM__; }, node: null });
            export default function Stub() { return null; }
            export const ago = () => "just now";
            export const errorText = e => String(e?.message ?? e);
            export const useNow = () => 0;
            export const ProviderInstall = () => null;
            export const ProviderToken = () => null;
            export const ProviderKeyed = () => null;
            export const useUnfold = () => {};
            export const Group = ({ children }) => ({ type: "div", props: { children } });
            export const More = ({ children }) => ({ type: "details", props: { children } });
            export const ValueRow = ({ label, value }) => ({ type: "div", props: { children: [label, value] } });
            export const SwitchRow = ({ label, checked, onChange, disabled }) => ({ type: "SwitchRow", props: { label, checked, onChange, disabled, children: label } });
            export const COPILOT_PLANS = "";
            export const GitHubMark = () => null;
            export const useProviderSignIn = () => ({ waiting: "", problem: null, signIn: async () => {}, cancel: () => {} });
          `,
          loader: "js",
        }));
      },
    },
  ],
});
globalThis.window ??= {};
globalThis.window.botkins ??= {};
globalThis.window.botkins.auth = async () => ({});
globalThis.window.botkins.subscribe ??= () => () => {};
let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}


const expand = (node) => {
  if (node == null || typeof node === "boolean") return null;
  if (typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === "function") return expand(node.type(node.props ?? {}));
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
};
const text = (node, out = []) => {
  if (node == null || typeof node === "boolean") return out;
  if (typeof node !== "object") return out.push(String(node)), out;
  if (Array.isArray(node)) return node.forEach((n) => text(n, out)), out;
  return text(node.props?.children, out);
};
const find = (node, test) => {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = find(item, test);
      if (hit) return hit;
    }
    return null;
  }
  return test(node) ? node : find(node.props?.children, test);
};
const button = (tree, label) => find(tree, (n) => n.type === "button" && text(n).join("").includes(label));

const runtime = { installedVersion: "1.0.1", latestVersion: "1.0.2", source: "system", channel: "stable", updateAvailable: true };
const provider = (cliUpdate) => ({ id: "copilot", name: "GitHub Copilot", enabled: true, installed: true, connected: true, signIn: "browser", signOut: true, cliUpdate });
function open(cliUpdate) {
  globalThis.__PROVIDERS__ = [provider(cliUpdate)];
  globalThis.__UPDATES__ = [];
  globalThis.__ASKED__ = [];
  mod.__reset();
  const render = () => {
    mod.__begin();
    return expand({ type: mod.ProviderSettings, props: { setup: true, windows: false } });
  };
  button(render(), "GitHub Copilot").props.onClick();
  return render;
}

test("the Copilot page shows SDK and runtime versions, source, and makes a runtime-only update installable", async () => {
  const render = open({ binarySource: "bundled", canUpdate: false, updateAvailable: true, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1, runtime });
  const page = text(render()).join("");
  assert.match(page, /GitHub Copilot SDK 2\.0\.1/);
  assert.match(page, /Copilot runtime 1\.0\.1 · Copilot CLI on this computer/);
  assert.match(page, /Runtime update available/);
  assert.match(page, /Runtime 1\.0\.1 → 1\.0\.2/);
  assert.match(page, /newer runtime/);
  assert.doesNotMatch(page, /Updates with Botkins/);
  globalThis.__RESULT__ = { id: "copilot", name: "GitHub Copilot", state: "idle", runtime: { ...runtime, installedVersion: "1.0.2", updateAvailable: false } };
  await button(render(), "Install when idle").props.onClick();
  assert.deepEqual(globalThis.__UPDATES__, [["copilot", undefined]]);
  assert.match(text(render()).join(""), /Runtime 1\.0\.2 is running/);
});

test("prerelease runtimes need confirmation, and stable goes back without asking", async () => {
  const render = open({ binarySource: "bundled", canUpdate: true, updateAvailable: false, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1, runtime: { ...runtime, latestVersion: "1.0.1", updateAvailable: false } });
  assert.match(text(render()).join(""), /SDK and runtime are up to date/);
  const toggle = () => find(render(), (n) => n.type === "SwitchRow");
  assert.equal(toggle().props.checked, false);
  globalThis.__RESULT__ = { id: "copilot", name: "GitHub Copilot", state: "waiting-for-idle" };
  globalThis.__CONFIRM__ = false;
  await toggle().props.onChange(true);
  assert.deepEqual(globalThis.__ASKED__, ["Use prerelease Copilot runtimes?"]);
  assert.deepEqual(globalThis.__UPDATES__, [], "declining sends nothing");
  globalThis.__CONFIRM__ = true;
  await toggle().props.onChange(true);
  assert.deepEqual(globalThis.__UPDATES__, [["copilot", { channel: "prerelease" }]]);
  await toggle().props.onChange(false);
  assert.deepEqual(globalThis.__UPDATES__.at(-1), ["copilot", { channel: "stable" }]);
  assert.equal(globalThis.__ASKED__.length, 2);
});

test("a prerelease preference does not label the stable fallback as a running preview", () => {
  const render = open({ binarySource: "bundled", canUpdate: true, updateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1,
    runtime: { ...runtime, latestVersion: "1.0.1", source: "bundled", channel: "prerelease", updateAvailable: false, fallbackReason: "No compatible prerelease is available." } });
  const page = text(render()).join("");
  assert.match(page, /Copilot runtime 1\.0\.1 · Bundled with the SDK/);
  assert.match(page, /Prerelease channel/);
  assert.match(page, /No compatible prerelease is available/);
  assert.doesNotMatch(page, /up to date/);
  assert.equal(find(render(), n => n.type === "SwitchRow").props.checked, true);
});

test("errors and progress come from the host; older hosts keep the SDK-only page", async () => {
  const busy = open({ binarySource: "bundled", canUpdate: true, updateAvailable: true, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", state: "updating", message: "Installing Copilot runtime 1.0.2…", runtime });
  const busyText = text(busy()).join("");
  assert.match(busyText, /Updating…/);
  assert.match(busyText, /Installing Copilot runtime 1\.0\.2…/);
  assert.equal(button(busy(), "Install when idle"), null);

  const failing = open({ binarySource: "bundled", canUpdate: true, updateAvailable: true, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", runtime });
  globalThis.__RESULT__ = { id: "copilot", name: "GitHub Copilot", state: "error", message: "The runtime didn't start. Botkins kept 1.0.1." };
  await button(failing(), "Install when idle").props.onClick();
  assert.match(text(failing()).join(""), /The runtime didn't start\. Botkins kept 1\.0\.1\./);

  const legacy = open({ binarySource: "bundled", canUpdate: true, updateAvailable: true, installedVersion: "2.0.1", latestVersion: "2.1.0", checkedAt: 1 });
  const legacyText = text(legacy()).join("");
  assert.match(legacyText, /SDK update available · 2\.1\.0/);
  assert.doesNotMatch(legacyText, /Copilot runtime|Prerelease runtimes/);
  globalThis.__RESULT__ = { id: "copilot", name: "GitHub Copilot", state: "waiting-for-idle" };
  await button(legacy(), "Install when idle").props.onClick();
  assert.deepEqual(globalThis.__UPDATES__, [["copilot", undefined]]);
});
