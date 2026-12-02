import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

import {
  applyA2uiMessages,
  hasUnsupportedA2uiComponent,
} from "../desktop/link/a2ui.mjs";
import {
  expandRecipeToA2uiMessages,
  parseRecipeJsonStrict,
  validateRecipe,
} from "../desktop/link/a2ui-recipe.mjs";
import {
  checkRecipeCompatibility,
  fetchSignedRecipeCatalog,
  fetchVerifiedRecipeAsset,
} from "../desktop/link/recipe-market.mjs";
import {
  sha256Hex,
  verifyEd25519Signature,
} from "../desktop/recipe-market-host.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, "..");
const repoRoot = resolve(desktopRoot, "..");
const confirmRecipePath = join(repoRoot, "recipes/botkins/purchase-confirmation/1.0.0.recipe.json");
const completeRecipePath = join(repoRoot, "recipes/botkins/purchase-complete/1.0.0.recipe.json");

let cachedDesktopSurfaceMod = null;
async function loadDesktopA2uiSurface() {
  if (cachedDesktopSurfaceMod) return cachedDesktopSurfaceMod;
  globalThis.window ??= { botkins: {} };
  const outfile = join(__dirname, `.a2ui-purchase-recipes-ssr-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
      resolveDir: join(desktopRoot, "src"),
      loader: "ts",
    },
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    plugins: [
      {
        name: "stub-css-and-avatar",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "avatar" }));
          b.onLoad({ filter: /.*/, namespace: "avatar" }, () => ({
            contents: `import React from "react"; export function BotAvatar() { return React.createElement("span", { className: "avatar-stub" }); } export default BotAvatar;`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  cachedDesktopSurfaceMod = {
    A2uiSurface: mod.A2uiSurface,
    cleanup() {
      rmSync(outfile, { force: true });
    },
  };
  return cachedDesktopSurfaceMod;
}

test.after(() => {
  cachedDesktopSurfaceMod?.cleanup?.();
});

test("Marketplace recipe botkins/purchase-confirmation validates, expands, and renders approve/make changes/deny on Desktop SSR", async () => {
  const raw = readFileSync(confirmRecipePath, "utf8");
  const parsed = parseRecipeJsonStrict(raw);
  assert.equal(parsed.ok, true, `strict JSON parse failed: ${JSON.stringify(parsed.errors)}`);

  const validated = validateRecipe(parsed.value, { allowBuiltinPublisher: true });
  assert.equal(validated.valid, true, `validateRecipe failed: ${JSON.stringify(validated.errors)}`);
  assert.equal(validated.recipe.id, "botkins/purchase-confirmation");
  assert.equal(validated.recipe.minCatalogVersion, 1);
  assert.equal(checkRecipeCompatibility(1, { hostCatalogVersion: 3, clientCatalogVersion: 1 }).compatible, true);

  const expanded = expandRecipeToA2uiMessages(validated.recipe, validated.recipe.sampleData, {
    surfaceId: "market-purchase-confirmation",
    allowBuiltinPublisher: true,
    sendDataModel: true,
  });
  const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
  const surface = applied.surfaces.get("market-purchase-confirmation");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const { A2uiSurface } = await loadDesktopA2uiSurface();
  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "preview",
      surface,
      preview: true,
    }),
  );

  assert.match(html, /Fieldcraft Supply/);
  assert.match(html, /Confirm order before checkout/);
  assert.match(html, /\$148\.50/);
  assert.match(html, /Order details/);
  assert.match(html, /Request changes/);
  assert.match(html, /Approve · \$148\.50/);
  assert.match(html, /Make changes/);
  assert.match(html, /Deny/);
});

test("Marketplace recipe botkins/purchase-complete validates, expands, and renders order details and arrival estimate on Desktop SSR", async () => {
  const raw = readFileSync(completeRecipePath, "utf8");
  const parsed = parseRecipeJsonStrict(raw);
  assert.equal(parsed.ok, true, `strict JSON parse failed: ${JSON.stringify(parsed.errors)}`);

  const validated = validateRecipe(parsed.value, { allowBuiltinPublisher: true });
  assert.equal(validated.valid, true, `validateRecipe failed: ${JSON.stringify(validated.errors)}`);
  assert.equal(validated.recipe.id, "botkins/purchase-complete");
  assert.equal(validated.recipe.minCatalogVersion, 1);
  assert.equal(checkRecipeCompatibility(1, { hostCatalogVersion: 3, clientCatalogVersion: 1 }).compatible, true);

  const expanded = expandRecipeToA2uiMessages(validated.recipe, validated.recipe.sampleData, {
    surfaceId: "market-purchase-complete",
    allowBuiltinPublisher: true,
    sendDataModel: true,
  });
  const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
  const surface = applied.surfaces.get("market-purchase-complete");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const { A2uiSurface } = await loadDesktopA2uiSurface();
  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "preview",
      surface,
      preview: true,
    }),
  );

  assert.match(html, /Fieldcraft Supply/);
  assert.match(html, /Order #FC-88412/);
  assert.match(html, /Confirmed/);
  assert.match(html, /Estimated arrival/);
  assert.match(html, /Dec 5 to Dec 8/);
  assert.match(html, /Delivery estimate/);
  assert.match(html, /Order details/);
  assert.match(html, /Track shipment/);
  assert.match(html, /View receipt/);
  assert.match(html, /Got it/);
});

test("Marketplace build script signs catalog containing purchase-confirmation and purchase-complete", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "botkins-purchase-market-build-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privPemPath = join(tmpDir, "signing.pem");
  writeFileSync(privPemPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pubSpkiB64 = Buffer.from(publicKey.export({ type: "spki", format: "der" })).toString("base64");

  const outDir = join(tmpDir, "dist");
  execFileSync(
    process.execPath,
    [join(repoRoot, "recipes/scripts/build.mjs"), "--out", outDir, "--signing-key", privPemPath],
    { cwd: repoRoot, stdio: "pipe" },
  );

  const origin = "https://recipes.botkins.app";
  const mockFetch = async (url) => {
    const parsedUrl = new URL(url);
    const localPath = join(outDir, parsedUrl.pathname.replace(/^\/+/, ""));
    const buf = readFileSync(localPath);
    return {
      ok: true,
      status: 200,
      url,
      redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => buf.toString("utf8"),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };

  const catalog = await fetchSignedRecipeCatalog({
    origin,
    publicKey: pubSpkiB64,
    verifySignature: verifyEd25519Signature,
    fetchImpl: mockFetch,
  });

  for (const expectedId of ["botkins/purchase-confirmation", "botkins/purchase-complete"]) {
    const entry = catalog.recipes.find((r) => r.id === expectedId);
    assert.ok(entry, `catalog should include ${expectedId}`);
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.minCatalogVersion, 1);
    assert.equal(entry.asset.sha256.length, 64);

    const asset = await fetchVerifiedRecipeAsset(entry, {
      origin,
      sha256: sha256Hex,
      fetchImpl: mockFetch,
    });
    assert.equal(asset.recipe.id, expectedId);
  }
});
