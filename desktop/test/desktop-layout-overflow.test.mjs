// Regression checks for desktop layout overflow, truncation, and overlap fixes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const srcDir = new URL("../src/", import.meta.url).pathname;
const outFile = join(new URL(".", import.meta.url).pathname, `.glisse-ui-bundle-${process.pid}.mjs`);

await build({
  stdin: {
    contents: `export { tabWidthFor, tabWidthCss } from "./GlisseUI";`,
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react/jsx-runtime", "glisse"],
});

let tabWidthFor, tabWidthCss;
try {
  ({ tabWidthFor, tabWidthCss } = await import(pathToFileURL(outFile).href));
} finally {
  try { unlinkSync(outFile); } catch {}
}

const settingsCss = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8");
const studyCss = readFileSync(new URL("../src/settingsStudy.css", import.meta.url), "utf8");
const modelsCss = readFileSync(new URL("../src/models.css", import.meta.url), "utf8");
const wikiCss = readFileSync(new URL("../src/wiki.css", import.meta.url), "utf8");
const fleetCss = readFileSync(new URL("../src/fleet.css", import.meta.url), "utf8");
const teamCss = readFileSync(new URL("../src/team.css", import.meta.url), "utf8");

test("tabWidthFor and tabWidthCss size multi-tab controls and clamp to container width", () => {
  const two = tabWidthFor(["Canvas", "Bubbles"]);
  assert.ok(two >= 80, `expected roomy 2-tab width, got ${two}`);

  const five = tabWidthFor(["Model", "Profile", "Tools", "Capabilities", "Memory"]);
  assert.ok(five >= 100 && five <= 114, `expected 5-tab width capped cleanly, got ${five}`);

  const css = tabWidthCss(["Model", "Profile", "Tools", "Capabilities", "Memory"]);
  assert.match(css, /^clamp\(\d+px, calc\(\(100cqi - 8px\) \/ 5\), calc\(\d+px \* var\(--text-scale, 1\)\)\)$/);
});

test("Settings message preview bubble expands to fit its full label", () => {
  // One preview, at the top of Appearance: a bubble is as wide as its text, up to a share of the card.
  assert.match(settingsCss, /\.appearance-studio\s+article\.user\s*\{[^}]*?max-width:\s*70%/);
  assert.match(settingsCss, /\.appearance-studio\s+\.agent-msg-preview\s*\{[^}]*?max-width:\s*78%/);
  assert.match(studyCss, /\.studio-chat\s+\.agent-msg-preview\s*\{[^}]*?width:\s*fit-content[^}]*?overflow-wrap:\s*anywhere/);
});

test("Settings pane reserves clearance for floating close button and wraps narrow controls", () => {
  assert.match(settingsCss, /\.set-pane\s*\{[\s\S]*?container-type:\s*inline-size/);
  assert.match(settingsCss, /@container\s*\(max-width:\s*840px\)\s*\{[\s\S]*?\.set-page\s*\{[\s\S]*?padding-right:\s*max\(var\(--page-pad-x\),\s*54px\)/);
  assert.match(settingsCss, /@container\s*\(max-width:\s*680px\)\s*\{[\s\S]*?\.set-row:has\(\.lg-segmented\)/);
  assert.match(fleetCss, /\.fleet-foot\s*\{[\s\S]*?flex-wrap:\s*wrap/);
  assert.match(teamCss, /\.team-name-row\s*\{[\s\S]*?flex-wrap:\s*wrap/);
});

test("ModelPicker filters scroll without shrinking and Wiki footer actions wrap cleanly", () => {
  const sheetCss = readFileSync(new URL("../src/modelSheet.css", import.meta.url), "utf8");
  assert.match(sheetCss, /\.mp-filters\s*\{[\s\S]*?overflow-x:\s*auto/);
  assert.match(sheetCss, /\.mp-chip\s*\{[\s\S]*?flex:\s*none/);
  assert.match(wikiCss, /\.wiki-nav-foot\s*\{[\s\S]*?flex-wrap:\s*wrap/);
});
