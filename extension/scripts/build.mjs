// Bundles the MV3 service worker (src/background.mjs -> dist/background.js) and the
// content-side DOM driver (src/dom-driver.mjs -> dist/dom-driver.js) using esbuild.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(root, "..");

// Reuse esbuild already installed in profiles/ or desktop/ so extension/ needs no extra install step.
function loadEsbuild() {
  for (const candidate of [
    join(root, "node_modules/esbuild"),
    join(repo, "profiles/node_modules/esbuild"),
    join(repo, "desktop/node_modules/esbuild"),
    join(repo, "mobile/node_modules/esbuild"),
  ]) {
    if (existsSync(candidate)) {
      const req = createRequire(import.meta.url);
      return req(candidate);
    }
  }
  throw new Error("esbuild not found. Run `npm ci` in profiles/ or desktop/ first.");
}

const esbuild = loadEsbuild();
mkdirSync(join(root, "dist"), { recursive: true });

// Resolve @noble/* crypto dependencies from mobile/ or desktop/ node_modules when bundling client/crypto.ts.
const nodePaths = [
  join(root, "node_modules"),
  join(repo, "desktop/node_modules"),
  join(repo, "mobile/node_modules"),
  join(repo, "profiles/node_modules"),
].filter((p) => existsSync(p));

// Both MV3 contexts need the shared engine helpers inlined. A packaged extension
// cannot resolve desktop files at runtime.
const execution = join(repo, "desktop/desktop/browser/execution.mjs");
const bundles = await Promise.all([
  esbuild.build({
    metafile: true,
    entryPoints: [join(root, "src/background.mjs")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome116",
    nodePaths,
    outfile: join(root, "dist/background.js"),
    legalComments: "none",
  }),
  esbuild.build({
    metafile: true,
    entryPoints: [join(root, "src/dom-driver.mjs")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome116",
    outfile: join(root, "dist/dom-driver.js"),
    legalComments: "none",
  }),
]);

for (const { metafile } of bundles) {
  for (const [file, output] of Object.entries(metafile.outputs)) {
    if (!Object.entries(output.inputs).some(([path, input]) => resolve(path) === execution && input.bytesInOutput > 0)) {
      throw new Error(`Missing shared browser execution.mjs in ${file}`);
    }
  }
}

console.log("Built extension/dist/background.js and extension/dist/dom-driver.js");
