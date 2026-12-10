#!/usr/bin/env node
// The contrast gate: every theme of the desktop app (desktop/themes.json with the tokens made
// from it in src/tokens.css) and of the phone app (../mobile/src/ui/themes.ts), in light and in
// dark, is checked against WCAG 2: text on its background reads at 4.5:1, a focus ring at 3:1.
// `color-mix()` and see-through colors are worked out the way the browser draws them
// (scripts/gates/color.mjs).
//
// The colourful backdrops (src/shared/backdropVeil.ts) are checked too: on dark Mesh and Botkins
// the chat's text sits on the brightest backdrop colour under its 22% veil, so ink, muted, danger,
// success and info are measured there ("<platform>:veiled-<theme>:dark").
//
// The pairs are the explicit list below. A pair that fails today is in
// scripts/gates/baselines/contrast.json; a failure not in that file fails the check. When a
// listed failure reads now, the check says so: run with --update to take it out.
//
//   node scripts/check-contrast.mjs            checks
//   node scripts/check-contrast.mjs --update   writes the baseline from what fails today
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contrastRatio, over, parseColor, toHex } from "./gates/color.mjs";
import { readRules } from "./gates/css.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
export const BASELINE = join(here, "gates/baselines/contrast.json");

export const TEXT_MIN = 4.5;
export const FOCUS_MIN = 3;

// Text: [ink, background]. A background that is see-through (--rail, --hover, a -soft step) is
// drawn over --canvas first.
const TEXT_PAIRS = [
  ["--ink", "--canvas"],
  ["--ink", "--surface"],
  ["--ink", "--sunken"],
  ["--ink", "--raised"],
  ["--ink", "--rail", "desktop"],
  ["--ink", "--hover", "desktop"],
  ["--ink", "--active", "desktop"],
  ["--ink-2", "--canvas"],
  ["--ink-2", "--surface"],
  ["--ink-2", "--rail", "desktop"],
  ["--muted", "--canvas"],
  ["--muted", "--surface"],
  ["--muted", "--sunken"],
  ["--muted", "--raised"],
  ["--muted", "--rail", "desktop"],
  ["--muted", "--hover", "desktop"],
  ["--accent-text", "--canvas"],
  ["--accent-text", "--surface"],
  ["--accent-text", "--accent-soft"],
  ["--on-accent", "--accent"],
  ["--on-primary", "--primary", "mobile"],
  ["--on-bubble", "--bubble"],
  ["--success", "--success-soft"],
  ["--warning", "--warning-soft"],
  ["--danger", "--danger-soft"],
  ["--info", "--info-soft"],
  ["--success", "--canvas"],
  ["--warning", "--canvas"],
  ["--danger", "--canvas"],
  ["--info", "--canvas"],
];

// Focus rings: [ring, background]. The desktop draws `outline: 2px solid var(--accent)` on
// controls and var(--ring) in a few places; the phone has no ring of its own and uses the accent.
const FOCUS_PAIRS = [
  ["--accent", "--canvas"],
  ["--accent", "--surface"],
  ["--accent", "--sunken"],
  ["--accent", "--raised"],
  ["--ring", "--canvas", "desktop"],
  ["--ring", "--surface", "desktop"],
  ["--ring", "--raised", "desktop"],
];

/** A theme key as its custom property, the way src/themes.ts names it: ink2 → --ink-2. */
const RENAMED = { shadow: "--shadow-color" };
export const cssName = (key) => RENAMED[key] ?? "--" + key.replace(/[A-Z0-9]+/g, (upper) => "-" + upper.toLowerCase());
const asVars = (colors) => Object.fromEntries(Object.entries(colors).map(([k, v]) => [cssName(k), v]));

/** The custom properties set by the rules of tokens.css that match `test`. */
function tokenVars(rules, test) {
  const out = {};
  for (const rule of rules) {
    if (!rule.selectors.some(test)) continue;
    for (const { prop, value } of rule.decls) if (prop.startsWith("--")) out[prop] = value;
  }
  return out;
}

/** Every palette to check: { platform, theme, mode, lookup }. */
export async function palettes() {
  const out = [];
  const catalog = JSON.parse(readFileSync(join(root, "desktop/themes.json"), "utf8"));
  const rules = readRules(join(root, "src/tokens.css")).filter((r) => !r.atRules.length);
  const base = tokenVars(rules, (s) => s === ":root");
  const dark = tokenVars(rules, (s) => s === ':root[data-mode="dark"]');
  for (const theme of catalog.themes) {
    for (const mode of ["light", "dark"]) {
      // The theme's colors are set inline on <html> (src/appearance.ts) and win over the sheet.
      const vars = { ...base, ...(mode === "dark" ? dark : {}), ...asVars(theme[mode]) };
      out.push({ platform: "desktop", theme: theme.id, mode, vars });
    }
  }
  const mobileThemes = join(root, "../mobile/src/ui/themes.ts");
  if (existsSync(mobileThemes)) {
    // The phone's package has no "type": "module", so Node warns once that it reparsed the file.
    const emit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => (String(rest[0]?.code ?? rest[1] ?? "").includes("MODULE_TYPELESS") ? undefined : emit.call(process, warning, ...rest));
    const { THEMES } = await import(pathToFileURL(mobileThemes).href).finally(() => (process.emitWarning = emit));
    for (const theme of THEMES) for (const mode of ["light", "dark"]) out.push({ platform: "mobile", theme: theme.id, mode, vars: asVars(theme[mode]) });
  }
  // Text on a veiled colourful backdrop: the brightest backdrop colour under the veil is the
  // "canvas", and the chat's colours are the ones the apps draw there (veiledColors).
  const { MESH_BRIGHTEST, VEIL, VEILED_COLORS } = await import(pathToFileURL(join(root, "src/shared/backdropVeil.ts")).href);
  const veiled = toHex(over(parseColor(VEIL), parseColor(MESH_BRIGHTEST)));
  for (const palette of out.filter((p) => p.mode === "dark" && !p.theme.startsWith("veiled-"))) {
    const ink = palette.vars["--ink"];
    if (!ink) continue;
    const colors = { "--canvas": veiled, "--ink": ink, "--muted": VEILED_COLORS.muted, "--danger": VEILED_COLORS.danger, "--success": VEILED_COLORS.success, "--info": ink };
    out.push({ platform: palette.platform, theme: "veiled-" + palette.theme, mode: "dark", vars: colors });
  }
  return out;
}

/** Every pair of every palette with its ratio: [{ id, ratio, min, fg, bg }]. */
export async function measure() {
  const results = [];
  for (const palette of await palettes()) {
    const lookup = (name) => palette.vars[name];
    const color = (name) => parseColor(`var(${name})`, lookup);
    const canvas = color("--canvas");
    const pairs = [...TEXT_PAIRS.map((p) => [...p, TEXT_MIN, "text"]), ...FOCUS_PAIRS.map((p) => [...p, FOCUS_MIN, "focus"])];
    for (const [fgName, bgName, only, min, kind] of pairs.map((p) => (p.length === 4 ? [p[0], p[1], undefined, p[2], p[3]] : p))) {
      if (only && only !== palette.platform) continue;
      if (!(fgName in palette.vars) || !(bgName in palette.vars)) continue;
      let bg = color(bgName);
      if (bg.a < 1) bg = over(bg, canvas);
      const fg = color(fgName);
      const ratio = contrastRatio(fg, bg);
      results.push({ id: `${palette.platform}:${palette.theme}:${palette.mode}:${kind}:${fgName.slice(2)}/${bgName.slice(2)}`, ratio, min, fg: toHex(fg), bg: toHex(bg) });
    }
  }
  return results;
}

/** Failures, new failures (not in the baseline) and baseline entries that read now. */
export async function check(baselinePath = BASELINE) {
  const results = await measure();
  const failing = results.filter((r) => r.ratio < r.min);
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { failures: {} };
  const allowed = baseline.failures ?? {};
  const failingIds = new Set(failing.map((r) => r.id));
  return {
    checked: results.length,
    failing,
    added: failing.filter((r) => !(r.id in allowed)),
    fixed: Object.keys(allowed).filter((id) => !failingIds.has(id)),
  };
}

export function baselineFor(failing) {
  return {
    note: "Theme color pairs below WCAG today (text 4.5:1, focus ring 3:1). Written by `node scripts/check-contrast.mjs --update`. This list may only shrink.",
    failures: Object.fromEntries(failing.map((r) => [r.id, Number(r.ratio.toFixed(2))]).sort(([a], [b]) => a.localeCompare(b))),
  };
}

async function main() {
  const result = await check();
  if (process.argv.includes("--update")) {
    writeFileSync(BASELINE, JSON.stringify(baselineFor(result.failing), null, 2) + "\n");
    console.log(`contrast: wrote ${result.failing.length} known failures to ${BASELINE}`);
    return;
  }
  console.log(`contrast: ${result.checked} pairs checked, ${result.failing.length} below the bar (${result.failing.length - result.added.length} in the baseline)`);
  if (result.fixed.length) console.log(`contrast: ${result.fixed.length} baseline entries read now. Run \`node scripts/check-contrast.mjs --update\` to lower the baseline:\n  ${result.fixed.join("\n  ")}`);
  if (result.added.length) {
    console.error("contrast: new failures:");
    for (const r of result.added) console.error(`  ${r.id}  ${r.ratio.toFixed(2)}:1 < ${r.min}:1  (${r.fg} on ${r.bg})`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
