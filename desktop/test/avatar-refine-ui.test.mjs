import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { avatarExamples } from "../desktop/avatar-examples.mjs";
import { compileAvatarDrawing } from "../desktop/avatar-drawing.mjs";

test("Studio keeps the selected preview during refinement and can save the original", async t => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 580, height: 690 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const { outputFiles } = await build({
    stdin: { loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), contents: `
      import { createRoot } from 'react-dom/client';
      import { GenerateAvatar, avatarHost } from './GenerateAvatar';
      const root = createRoot(document.getElementById('app'));
      window.show = (caps) => {
        const host = avatarHost({ using: { id: 'computer', state: 'online', capabilities: caps } });
        root.render(<GenerateAvatar key={caps.length} host={host} look={{}} saved={item => window.saved = item} cancel={() => root.unmount()} />);
      };` },
    bundle: true, write: false, jsx: "automatic", outdir: "out",
    plugins: [{ name: "placeholder", setup(b) {
      b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar", namespace: "placeholder" }));
      b.onLoad({ filter: /.*/, namespace: "placeholder" }, () => ({ contents: "export const BotAvatar = () => null" }));
    }}],
  });
  await page.setContent('<main id="app"></main>');
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const { description, ...drawing } = avatarExamples[0];
  const { preview } = await compileAvatarDrawing(drawing);
  await page.evaluate(preview => {
    window.jobs = [];
    window.discarded = [];
    const entry = token => ({ name: "Bee " + token, id: "face-" + token.repeat(64) });
    window.botkins = {
      "avatars.generate": async input => ({ token: String(window.jobs.push(input)) }),
      "avatars.result": async ({ token }) => {
        if (token === "3") return new Promise(resolve => { window.finish = () => resolve({ ...entry(token), preview }); });
        if (token === "4") throw Error("Rejected drawing");
        return { ...entry(token), preview };
      },
      "avatars.cancel": async ({ token }) => window.discarded.push(token),
      "avatars.save": async ({ token }) => entry(token),
      "avatars.read": async ({ id }) => ({ id }),
      renderGeneratedFace: async id => ({ id, generated: true }),
    };
    window.show(["generated-avatars-v1"]);
  }, "data:image/png;base64," + preview);
  const button = name => page.getByRole("button", { name, exact: true });
  const start = async () => {
    await page.getByLabel("Description", { exact: true }).fill(description);
    await button("Generate").click();
    await button("Use this").or(page.getByRole("alert")).first().waitFor();
    assert.deepEqual(await page.getByRole("alert").allTextContents(), []);
  };
  await start();
  assert.equal(await button("Refine").count(), 0);
  await page.evaluate(() => window.show(["generated-avatars-v1", "avatar-generation-v2"]));
  await start();
  await page.getByLabel("Description", { exact: true }).fill("different subject");
  await button("Refine").click();
  await page.waitForFunction(() => !!window.finish);
  assert.equal(await page.locator(".avatar-portrait img").getAttribute("alt"), "Bee 2");
  await button("Stop").click();
  await page.evaluate(() => window.finish());
  assert.deepEqual(await page.evaluate(() => window.discarded), ["1", "3"]);
  await button("Refine").click();
  await page.getByText("Rejected drawing").waitFor();
  await button("Refine").click();
  await button("Try 1 of 2, Bee 2").click();
  await button("Use this").click();
  await page.waitForFunction(() => !!window.saved);
  assert.equal(await page.evaluate(() => window.saved.name), "Bee 2");
  assert.deepEqual(await page.evaluate(() => window.jobs.slice(2)), Array(3).fill({ hostId: "computer", refine: "2" }));
  assert.deepEqual(errors, []);
});
