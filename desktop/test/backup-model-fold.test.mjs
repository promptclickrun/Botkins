// Edit bot › Intelligence keeps a bot's backup model under a closed fold. A saved level the model no longer has, or a
// model that is gone, opens it: a problem is never folded away (DESIGN.md, Settings and management pages).
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const models = [{ id: "quick", name: "Quick One", provider: "codex", providerName: "ChatGPT", available: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" }];

test("a backup model that no longer works opens its fold", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css'; import './settings.css';
        import ModelPicker from './ModelPicker';
        import { More } from './SettingsRows';
        import { ModelPickerState } from './ModelPickerHost';
        const root = createRoot(document.getElementById('app'));
        const bot = (backupModel) => ({ id: 'pip', name: 'Pip', backupModel });
        window.show = (choice) => root.render(<ModelPickerState.Provider value={{ settings: {}, bots: [bot(choice)], chats: [] }}>
          <More key={JSON.stringify(choice)} label="Backup model" value={choice.model}><ModelPicker scope="botBackup" id="pip" value={choice} bot={bot(choice)} /></More>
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

  const open = () => page.locator("details.set-more").evaluate((fold) => fold.open);
  const show = async (choice) => {
    await page.evaluate((c) => window.show(c), choice);
    await page.locator(".mp-option", { hasText: "Quick One" }).first().waitFor({ state: "attached" });
  };
  await show({ model: "quick", provider: "codex", reasoningEffort: "high" });
  assert.equal(await open(), false, "one that works stays folded");
  await show({ model: "quick", provider: "codex", reasoningEffort: "ultra" });
  await page.getByRole("alert").first().waitFor();
  assert.equal(await open(), true, "a level it lost is in sight");
  await show({ model: "gone", provider: "codex" });
  await page.getByRole("alert").first().waitFor();
  assert.equal(await open(), true, "and so is a model that is gone");
  assert.deepEqual(errors, []);
});
