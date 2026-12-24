// Settings › Tools and context › Claude artifacts: stopping a bot that publishes without asking needs a yes; starting one saves at once.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("Publish without asking: off confirms first, on saves at once, and nothing is offered without a plan", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import { ClaudeArtifactsSettings } from './ClaudeArtifactsSettings';
        const root = createRoot(document.getElementById('app'));
        window.show = (revision) => root.render(<ClaudeArtifactsSettings providerRevision={revision} bots={[{ id: 'ada', name: 'Ada' }, { id: 'ben', name: 'Ben' }]} fail={(e) => window.failures.push(String(e))} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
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
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  const saved = [];
  const status = { available: true, installed: true, signedIn: true, plan: "Pro", model: "haiku", grants: [{ botId: "ada" }] };
  await page.exposeFunction("hostCall", (name, args) => {
    if (name === "claudeArtifacts.setBotApproval") {
      saved.push(args);
      const [botId, allowed] = args;
      status.grants = [...status.grants.filter((g) => g.botId !== botId), ...(allowed ? [{ botId }] : [])];
    }
    return name.startsWith("claudeArtifacts.") ? { ...status } : null;
  });
  await page.evaluate(() => {
    window.failures = [];
    window.botkins = new Proxy({}, { get: (_, name) => name === "subscribe" ? () => () => {} : (...args) => window.hostCall(String(name), args) });
  });
  await page.addScriptTag({ content: outputFiles.find((f) => f.path.endsWith(".js")).text });

  await page.evaluate(() => window.show(1));
  await page.getByRole("button", { name: /Publish without asking.*1 bot/ }).click();
  await page.getByRole("switch", { name: "Ben" }).click();
  await assert.doesNotReject(page.getByRole("button", { name: /2 bots/, includeHidden: true }).waitFor({ state: "attached" }));
  assert.deepEqual(saved, [["ben", true]]);

  // Saying no keeps the bot on.
  await page.getByRole("switch", { name: "Ada" }).click();
  await page.getByText("Stop Ada publishing without asking?").waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(saved, [["ben", true]]);
  await page.getByRole("switch", { name: "Ada" }).click();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: /1 bot$/, includeHidden: true }).waitFor({ state: "attached" });
  assert.deepEqual(saved, [["ben", true], ["ada", false]]);

  // Signed out, with no bot allowed: only the state and the way back.
  Object.assign(status, { available: false, signedIn: false, grants: [], reason: "Sign in to Claude Code." });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.evaluate(() => window.show(2));
  await page.getByRole("button", { name: "Check again", exact: true }).waitFor();
  assert.equal(await page.getByText("Publish without asking").count(), 0);
  assert.equal(await page.getByText("Artifact model").count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.failures), []);
});
