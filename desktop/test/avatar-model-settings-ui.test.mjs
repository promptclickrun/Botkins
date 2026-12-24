// Settings › Model defaults › Avatar generation ("avatar-generation-v2"): the owner's Bot Studio drawing model.
// The row says Automatic when unset, the picker lists regular models only (no Router), saves the model with its own
// thinking level to the selected computer, clears back to Automatic, and is hidden on older computers and for members.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const CAPS = ["avatar-generation-v2", "generated-avatars-v1", "model-router-v1"];
const models = [
  { id: "quick", name: "Quick One", provider: "codex", providerName: "ChatGPT", available: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "router", name: "Botkins Router", provider: "botkins-router", providerName: "Botkins Router", available: true, efforts: [] },
];

test("Model defaults: Avatar generation is the owner's, Automatic by default, and saves to the selected computer", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css';
        import { SettingsModels } from './SettingsModels';
        import { ModelPickerState } from './ModelPickerHost';
        const root = createRoot(document.getElementById('app'));
        window.show = (state) => root.render(<ModelPickerState.Provider value={state}>
          <SettingsModels page="defaults" state={state} bots={[]} preferences={{ appearance: {}, notifications: undefined }} change={async () => {}} open={() => {}} fail={(e) => window.failures.push(String(e))} />
        </ModelPickerState.Provider>);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    // Avatars come from Vite's kit (virtual:botkins-kit); this page draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 1000 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  const calls = [];
  await page.exposeFunction("hostCall", (name, args) => {
    calls.push([name, ...args]);
    if (name === "models") return models;
    if (name === "providers") return [{ id: "codex", name: "ChatGPT", enabled: true, connected: true, default: true }];
    if (name === "subscribe") return null;
    return name === "modelHolds" || name === "providerUsage" ? [] : null;
  });
  await page.evaluate(() => {
    window.failures = [];
    const call = (name) => (...args) => window.hostCall(name, args);
    window.botkins = new Proxy({}, { get: (_t, name) => name === "subscribe" ? () => () => {} : call(String(name)) });
  });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });

  const model = { model: "gpt-5", provider: "codex" };
  const state = (settings, remote) => ({ settings: { model, ...settings }, bots: [], chats: [], ...(remote && { remote }) });
  const remote = (capabilities, extra = {}) => ({ localName: "Here", hosts: [], using: { id: "studio", name: "Studio", state: "online", capabilities, ...extra } });
  const row = page.locator(".set-row-link", { hasText: "Avatar generation" });

  // The owner of a current computer: the row is there, Automatic, and says what Automatic does.
  await page.evaluate((s) => window.show(s), state({}, remote(CAPS)));
  await row.waitFor();
  assert.match(await row.innerText(), /Automatic/);
  assert.match(await row.innerText(), /Low reasoning/);

  // The picker: Automatic in force, no Router, and picking a model with its own thinking level saves it to this computer.
  await row.click();
  const dialog = page.getByRole("dialog", { name: "Avatar generation" });
  const automatic = dialog.getByRole("button", { name: /^Automatic/ });
  await automatic.waitFor();
  assert.equal(await automatic.getAttribute("aria-pressed"), "true");
  await dialog.getByRole("option", { name: /Quick One/ }).waitFor();
  assert.equal(await dialog.getByRole("option", { name: /Botkins Router/ }).count(), 0, "Router is never the avatar model");
  await dialog.getByRole("option", { name: /Quick One/ }).click();
  const level = dialog.getByRole("slider", { name: "Reasoning" });
  await level.press("Home");
  assert.equal(await level.getAttribute("aria-valuetext"), "Low");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(calls.filter(([name]) => name === "setModel"), [["setModel", "avatar", null, { model: "quick", provider: "codex", reasoningEffort: "low" }]]);
  assert.equal(calls.some(([name, scope]) => name === "setModel" && scope !== "avatar"), false, "chat defaults never change");

  // Saved: the row names it. Choosing Automatic clears it with null.
  await page.evaluate((s) => window.show(s), state({ avatarModel: { model: "quick", provider: "codex", reasoningEffort: "low" } }, remote(CAPS)));
  await page.waitForFunction(() => /Quick One/.test([...document.querySelectorAll(".set-row-link")].find((el) => /Avatar generation/.test(el.textContent))?.textContent ?? ""));
  await row.click();
  await automatic.click();
  await dialog.getByRole("button", { name: "Apply" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(calls.filter(([name]) => name === "setModel").at(-1), ["setModel", "avatar", null, null]);

  // An older computer, one without generated avatars, and a member never see the row.
  for (const [label, s] of [
    ["older", state({}, remote(["generated-avatars-v1"]))],
    ["no generated avatars", state({}, remote(["avatar-generation-v2"]))],
    ["member", state({}, remote(CAPS, { member: true }))],
  ]) {
    await page.evaluate((v) => window.show(v), s);
    await page.locator(".set-row-link", { hasText: "Default model" }).first().waitFor();
    assert.equal(await row.count(), 0, label);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.failures), []);
});
