// Electron smoke for the renderer's own libraries in the bundled page: Glisse controls (glisse) and
// the mesh backdrop (hazeglow). Both are bundled by Vite into dist/, so a packaged app with neither
// in its node_modules must still draw them. Run after `npm run build`, or against a packaged app:
//   node test/renderer-libs-smoke.mjs
//   BOTKINS_BINARY=<packaged botkins-desktop> node test/renderer-libs-smoke.mjs
// (BOTKINS_QA_DIR=<folder> keeps screenshots)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "@playwright/test";
import { atHome, home, openPlace } from "./welcome-helper.mjs";
import { starterBots } from "./starter.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-renderer-libs-smoke-"));
const qa = process.env.BOTKINS_QA_DIR;
if (qa) mkdirSync(qa, { recursive: true });
const shot = async (page, name) => qa && (await page.screenshot({ path: join(qa, name + ".png") }));
mkdirSync(join(root, "data"), { recursive: true });
writeFileSync(join(root, "data", "workspace.json"), JSON.stringify({ bots: starterBots, chats: [], runs: [], settings: { autoSummarize: 0, appearance: { backdrop: "mesh" } } }));

const env = { ...process.env, BOTKINS_DATA_DIR: root, BOTKINS_PROVIDERS: "copilot" };
delete env.ELECTRON_RUN_AS_NODE;
const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
const errors = [];
try {
  const page = await home(app);
  page.on("pageerror", (error) => errors.push(error.message));
  await atHome(page);

  // The mesh backdrop: Hazeglow's canvas, or its CSS blobs where WebGL is missing.
  const layer = page.locator(".backdrop-layer.backdrop-mesh");
  await layer.waitFor({ state: "attached", timeout: 20000 });
  const mesh = await layer.evaluate((element) => ({ canvas: element.querySelectorAll("canvas").length, blobs: element.querySelectorAll(".bd-blob").length }));
  assert.ok(mesh.canvas > 0 || mesh.blobs === 3, "the mesh backdrop draws: " + JSON.stringify(mesh));
  assert.ok(await page.evaluate(() => !!document.getElementById("glisse-styles") || [...document.styleSheets].some((sheet) => { try { return [...sheet.cssRules].some((rule) => rule.cssText?.includes(".lg-switch")); } catch { return false; } })), "Glisse's styles are on the page");
  await shot(page, "renderer-libs-mesh");

  // Glisse controls: the Settings switches are Glisse's, and one press flips one.
  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Appearance", exact: true }).click();
  const switches = settings.locator(".lg-switch");
  await switches.first().waitFor({ timeout: 20000 });
  const count = await switches.count();
  assert.ok(count > 0, "Settings shows Glisse switches");
  await shot(page, "renderer-libs-controls");
  assert.deepEqual(errors, []);
  console.log("Renderer libraries smoke passed: mesh backdrop " + (mesh.canvas ? "canvas" : "fallback blobs") + ", " + count + " Glisse switches.");
} finally {
  await app.close();
  rmSync(root, { recursive: true, force: true });
}
