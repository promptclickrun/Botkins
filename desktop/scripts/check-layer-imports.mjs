#!/usr/bin/env node
// The layer ratchet. The window's code (src/) and the desktop process (desktop/) are two layers,
// and an import from one into the other ties them together. This counts those imports:
//   renderer-to-host      src/ importing a file under desktop/
//   renderer-to-electron  src/ importing "electron" (or "electron/...")
//   host-to-renderer      desktop/ importing a file under src/
// The counts are in scripts/gates/baselines/layer-imports.json. A count above its baseline fails
// the check; a count below it passes and asks for the baseline to be lowered with --update.
//
//   node scripts/check-layer-imports.mjs            checks
//   node scripts/check-layer-imports.mjs --update   writes today's counts
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
export const BASELINE = join(here, "gates/baselines/layer-imports.json");

const CODE = /\.(m?[jt]sx?|cjs|cts|mts)$/;
const SKIP = new Set(["node_modules", "generated", "dist", "release"]);

function files(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (CODE.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const SPECIFIER = /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

/** The module specifiers a source file imports, comments taken out. */
export function specifiers(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  return [...text.matchAll(SPECIFIER)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
}

const inside = (path, dir) => path === dir || path.startsWith(dir + sep);

/** Each import that crosses a layer: [{ kind, file, specifier }]. */
export function scan(base = root) {
  const src = join(base, "src");
  const host = join(base, "desktop");
  const out = [];
  for (const file of files(src)) {
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec === "electron" || spec.startsWith("electron/")) out.push({ kind: "renderer-to-electron", file: relative(base, file), specifier: spec });
      else if (spec.startsWith(".") && inside(resolve(dirname(file), spec), host)) out.push({ kind: "renderer-to-host", file: relative(base, file), specifier: spec });
    }
  }
  for (const file of files(host)) {
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".") && inside(resolve(dirname(file), spec), src)) out.push({ kind: "host-to-renderer", file: relative(base, file), specifier: spec });
    }
  }
  return out;
}

export const KINDS = ["renderer-to-host", "renderer-to-electron", "host-to-renderer"];
export const count = (found) => Object.fromEntries(KINDS.map((k) => [k, found.filter((f) => f.kind === k).length]));

/** Compares counts with a baseline: { counts, over: [kind], under: [kind] }. */
export function compare(counts, baseline) {
  return {
    counts,
    over: KINDS.filter((k) => counts[k] > (baseline[k] ?? 0)),
    under: KINDS.filter((k) => counts[k] < (baseline[k] ?? 0)),
  };
}

function main() {
  const found = scan();
  const counts = count(found);
  if (process.argv.includes("--update")) {
    writeFileSync(BASELINE, JSON.stringify({ note: "Imports across the src/ and desktop/ layers. Written by `node scripts/check-layer-imports.mjs --update`. Counts may only go down.", counts }, null, 2) + "\n");
    console.log(`layer imports: wrote ${JSON.stringify(counts)} to ${BASELINE}`);
    return;
  }
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")).counts : {};
  const result = compare(counts, baseline);
  console.log(`layer imports: ${KINDS.map((k) => `${k} ${counts[k]}/${baseline[k] ?? 0}`).join(", ")}`);
  if (result.under.length) console.log(`layer imports: ${result.under.join(", ")} went down. Run \`node scripts/check-layer-imports.mjs --update\` to lower the baseline.`);
  if (result.over.length) {
    console.error(`layer imports: ${result.over.join(", ")} went up. Move shared code to src/shared/ (pure, no Electron) instead of importing across layers:`);
    for (const f of found.filter((f) => result.over.includes(f.kind))) console.error(`  ${f.kind}  ${f.file}  ${f.specifier}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
