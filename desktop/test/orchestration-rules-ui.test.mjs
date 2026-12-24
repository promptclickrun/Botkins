// Settings › Model defaults › Orchestration rules ("orchestration-rules-v1") on the computer: the list with who
// saved each rule, the editor's catalog choices, the computer's preview of a draft, saving the whole list,
// removing with a confirmation, and the Update line on an older computer.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const MODELS = [
  { id: "model-a", name: "Model A", provider: "p1", providerName: "Provider One", available: true, efforts: ["low", "medium", "high", "xhigh"] },
  { id: "model-a-mini", name: "Model A Mini", provider: "p1", providerName: "Provider One", available: true, efforts: ["low", "medium"] },
  { id: "model-b", name: "Model B", provider: "p2", providerName: "Provider Two", available: true, efforts: [] },
];
const BOTS = [{ id: "b1", name: "Pip" }];
const SAVED = [
  { id: "r1", provider: "p1", family: "model-a", defaultEffort: "medium", allowedEfforts: ["medium", "high"], by: { kind: "bot", id: "b1", name: "Pip" }, updatedAt: 1 },
  { id: "r2", role: "review", preferredModel: "p2/model-b", by: { kind: "person", id: "owner" }, updatedAt: 2 },
];

test("Settings: orchestration rules list, edit with catalog choices, preview, save and remove", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css';
        import './settings.css';
        import './integrations.css';
        import { OrchestrationRules } from './OrchestrationRules';
        const root = createRoot(document.getElementById('app'));
        window.show = (rules, supported = true) => root.render(<OrchestrationRules rules={rules} models={window.MODELS} bots={window.BOTS} supported={supported} hostName="Studio"
          save={(next) => window.hostCall('save', [next]).then(() => window.show(next, supported))} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty", ".woff2": "empty" },
    // The thinking slider's characters come from Vite's kit (virtual:botkins-kit); this page draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({ contents: "export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false;", loader: "js" }));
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
    if (name === "previewOrchestration") {
      const [input] = args;
      const hit = input.rules.filter((r) => (!r.provider || r.provider === input.provider) && (!r.role || r.role === input.role));
      return { provider: input.provider, model: input.model, effort: hit.findLast((r) => r.defaultEffort)?.defaultEffort, matched: hit.map((r) => r.id) };
    }
    return null;
  });
  await page.evaluate(({ MODELS, BOTS }) => {
    Object.assign(window, { MODELS, BOTS });
    window.confirm = () => window.confirmAnswer ?? true;
    const call = (name) => (...args) => window.hostCall(name, args);
    window.botkins = new Proxy({}, { get: (_t, name) => call(String(name)) });
  }, { MODELS, BOTS });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });

  // The list: each rule in words, and who saved it when a bot did.
  await page.evaluate((rules) => window.show(rules), SAVED);
  const first = page.getByRole("button", { name: "Edit rule: Provider One Model A family" });
  await first.waitFor();
  assert.match(await first.textContent(), /Medium by default · Allows Medium, High/);
  assert.match(await first.textContent(), /Saved by Pip/);
  const second = page.getByRole("button", { name: "Edit rule: Router reviews" });
  assert.match(await second.textContent(), /Use Provider Two Model B/);
  assert.doesNotMatch(await second.textContent(), /Saved by/);

  if (process.env.OUT) await page.screenshot({ path: process.env.OUT + "/orchestration-rules-list.png" });
  // A new rule: thinking choices follow the catalog of the model it covers; the preview is the computer's.
  await page.getByRole("button", { name: "Add rule" }).click();
  const sheet = page.getByRole("dialog", { name: "New rule" });
  await sheet.getByLabel("Work", { exact: true }).selectOption("subagent");
  await sheet.getByLabel("Provider").selectOption("p1");
  await sheet.getByLabel("Model match").selectOption("model");
  await sheet.getByRole("slider", { name: "Default thinking" }).press("Home");
  await sheet.getByRole('button', { name: 'Save' }).click();
  await sheet.getByRole('alert').filter({ hasText: /Choose a model/ }).waitFor();
  assert.equal(calls.filter(([name]) => name === 'save').length, 0);
  await sheet.getByLabel("Model", { exact: true }).selectOption("model-a-mini");
  const allowed = sheet.getByRole("group", { name: "Allowed thinking" });
  assert.deepEqual(await allowed.getByRole("checkbox").evaluateAll((boxes) => boxes.map((b) => b.parentElement.textContent.trim())), ["Low", "Medium"]);
  await allowed.getByLabel("Low").check();
  await allowed.getByLabel("Medium").check();
  await sheet.getByRole("slider", { name: "Default thinking" }).press("Home");
  await page.waitForFunction(() => /Runs on Provider One Model A Mini · Low · 2 rules apply/.test(document.querySelector(".orch-preview")?.textContent ?? ""));
  if (process.env.OUT) await page.screenshot({ path: process.env.OUT + "/orchestration-rule-editor.png", fullPage: true });
  // Right after a click the page can still show the line from before Medium was checked, so wait for the whole draft.
  const lastPreview = () => calls.findLast(([name]) => name === "previewOrchestration")[1];
  for (let i = 0; i < 80 && lastPreview().rules[2]?.allowedEfforts?.length !== 2; i++) await page.waitForTimeout(50);
  const preview = lastPreview();
  assert.equal(preview.rules.length, 3, "the draft is previewed with the saved rules");
  assert.deepEqual(preview.rules[2], { id: preview.rules[2].id, provider: "p1", model: "model-a-mini", role: "subagent", defaultEffort: "low", allowedEfforts: ["low", "medium"] });

  // A default outside the allowed levels is caught before saving.
  await allowed.getByLabel("Low").uncheck();
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.getByRole("alert").filter({ hasText: /must be one of the allowed/ }).waitFor();
  assert.equal(calls.filter(([name]) => name === "save").length, 0);
  await allowed.getByLabel("Low").check();
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.waitFor({ state: "detached" });
  const saved = calls.findLast(([name]) => name === "save")[1];
  assert.deepEqual(saved.slice(0, 2), SAVED, "untouched rules keep who saved them");
  assert.equal(saved.length, 3);

  // Editing a rule drops its stamp (the computer stamps it again); switching it off keeps it.
  await first.click();
  const edit = page.getByRole("dialog", { name: "Edit rule" });
  await edit.getByLabel("Rule is on").uncheck();
  await edit.getByRole("button", { name: "Save" }).click();
  await edit.waitFor({ state: "detached" });
  const off = calls.findLast(([name]) => name === "save")[1][0];
  assert.deepEqual(off, { id: "r1", enabled: false, provider: "p1", family: "model-a", defaultEffort: "medium", allowedEfforts: ["medium", "high"] });

  // Removing asks first; a no keeps it.
  await page.getByRole("button", { name: "Edit rule: Router reviews" }).click();
  const removing = page.getByRole("dialog", { name: "Edit rule" });
  await page.evaluate(() => { window.confirmAnswer = false; });
  const savesBefore = calls.filter(([name]) => name === "save").length;
  await removing.getByRole("button", { name: "Remove rule" }).click();
  assert.equal(calls.filter(([name]) => name === "save").length, savesBefore);
  await page.evaluate(() => { window.confirmAnswer = true; });
  await removing.getByRole("button", { name: "Remove rule" }).click();
  await removing.waitFor({ state: "detached" });
  assert.deepEqual(calls.findLast(([name]) => name === "save")[1].map((r) => r.id).includes("r2"), false);

  // No rules: one quiet line that says so, with the way to add one.
  await page.evaluate(() => window.show([], true));
  await page.getByText("No orchestration rules", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Add rule" }).count(), 1);

  // An older computer: no editor, the Update line.
  await page.evaluate(() => window.show([], false));
  await page.getByText(/Update Studio to set orchestration rules|set orchestration rules/).first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Add rule" }).count(), 0);
  assert.deepEqual(errors, []);
});
