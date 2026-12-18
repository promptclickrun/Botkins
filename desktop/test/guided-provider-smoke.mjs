// Non-live smoke for guided provider setup on the desktop's first run (design B): an OpenAI-compatible
// server is set up in its own row (no Settings), a connected provider with no chat models keeps
// Continue hidden and offers Check models, and Continue appears once the computer lists a chat model.
// Providers and models are stand-ins in the main process: nothing signs in and no message is sent.
// Set FIRSTRUN_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { setUpHere, stubModels, stubProviders } from "./welcome-helper.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-guided-provider-"));
const shots = process.env.FIRSTRUN_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const errors = [];
const local = (keyed) => ({
  id: "openai-api", name: "OpenAI endpoint", description: "", enabled: true, installed: true, connected: true, signIn: "key", signOut: true,
  keyed: { fields: ["name", "baseUrl", "api", "models"], hasKey: false, keyOptional: true, config: { name: "Local server", baseUrl: "http://localhost:11434/v1" }, needs: null, ...keyed },
});
const subs = ["codex", "claude", "copilot"].map((id) => ({ id, name: { codex: "ChatGPT", claude: "Claude", copilot: "GitHub Copilot" }[id], description: "", enabled: false, installed: true, connected: false, signIn: "browser", signOut: false }));
let app;
try {
  const env = { ...process.env, BOTKINS_DATA_DIR: join(root, "data"), COPILOT_HOME: join(root, "home"), BOTKINS_PROVIDERS: "copilot" };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  const page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  await stubProviders(app, [...subs, local({})]);
  await stubModels(app, []);
  await page.reload();
  await page.waitForFunction(() => !!window.botkins);
  await setUpHere(page);
  const row = page.locator('[data-provider-row="openai-api"]');
  // Connected with a saved setup, but no chat model listed: never a dead end, never Continue.
  await row.getByRole("button", { name: "Set up OpenAI endpoint" }).click();
  await row.getByRole("group", { name: "OpenAI endpoint setup" }).waitFor();
  await row.getByText("No chat models found.", { exact: false }).waitFor();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  await expect(page.getByText("Set up in Settings")).toHaveCount(0);
  if (shots) await page.screenshot({ path: join(shots, "provider-no-models.png") });
  // The server now lists a model: Check models asks again and Continue appears.
  await app.evaluate(() => { globalThis.__models = [{ id: "llama3.2", name: "llama3.2", provider: "openai-api", providerName: "Local server", efforts: [], available: true }]; });
  await row.getByRole("button", { name: "Check models", exact: true }).click();
  await row.getByText("Chat model available").waitFor();
  await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
  if (shots) await page.screenshot({ path: join(shots, "provider-recovered.png") });
  // Chosen provider B with no chat models: a working provider A never opens Continue by itself.
  await app.evaluate(() => {
    globalThis.__providers = globalThis.__providers.map((p) => (p.id === "codex" ? { ...p, enabled: true, connected: true } : p));
    globalThis.__models = [{ id: "gpt-5.5", name: "GPT-5.5", provider: "codex", providerName: "ChatGPT", efforts: [], available: true }];
  });
  await page.reload();
  await setUpHere(page);
  await page.locator('[data-provider-row="openai-api"]').getByRole("button", { name: "Set up OpenAI endpoint" }).click();
  await page.locator('[data-provider-row="openai-api"]').getByRole("button", { name: "Set up OpenAI endpoint" }).click();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Use ChatGPT instead" }).waitFor();
  if (shots) await page.screenshot({ path: join(shots, "provider-chosen-gate.png") });
  // Switching explicitly to the working provider opens Continue.
  await page.getByRole("button", { name: "Use ChatGPT instead" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("guided provider smoke: ok");
} finally {
  await app?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
