import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("live voice: model entry survives empty or late suggestions and saves once per edit", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent('<main id="app"></main>');
  const { outputFiles } = await build({
    write: false, bundle: true, jsx: "automatic", loader: { ".css": "empty" },
    stdin: { loader: "tsx", resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { createRoot } from "react-dom/client";
      import { LiveModelField } from "./LiveModelField";
      const root = createRoot(document.getElementById("app"));
      window.saved = [];
      window.show = (provider, model, suggestions = [], botPlaceholder) => {
        const save = async (next) => { window.saved.push(next); return next !== "refused"; };
        root.render(<LiveModelField {...{ provider, model, suggestions, botPlaceholder, save }} />);
      };
      window.show("azure");` },
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  const deployment = page.getByLabel("Deployment name");
  await deployment.fill("my-voice-prod");
  await page.evaluate(() => window.show("azure", undefined, [{ id: "other", name: "Other" }]));
  await page.locator("datalist option").waitFor({ state: "attached" });
  assert.equal(await deployment.inputValue(), "my-voice-prod");
  assert.deepEqual(await page.evaluate(() => window.saved), []);
  await deployment.press("Enter");
  await deployment.blur();
  assert.deepEqual(await page.evaluate(() => window.saved), ["my-voice-prod"]);

  await page.evaluate(() => window.show("openai", "team/voice", [], "Same as Settings"));
  const model = page.getByLabel("Model", { exact: true });
  assert.equal(await model.inputValue(), "team/voice");
  await model.fill("refused");
  await model.blur();
  await page.waitForFunction(() => document.querySelector("input").value === "team/voice");
  await model.fill("");
  await model.blur();
  await page.evaluate(() => window.show("gemini"));
  await page.getByPlaceholder("Default").waitFor();
  await model.fill("models/next");
  await model.blur();
  assert.deepEqual(await page.evaluate(() => window.saved), ["my-voice-prod", "refused", "", "models/next"]);
  await page.evaluate(() => window.show("codex"));
  await model.waitFor({ state: "detached" });
});
