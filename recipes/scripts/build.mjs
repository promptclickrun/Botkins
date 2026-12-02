#!/usr/bin/env node
/**
 * Build and validate the static Botkins Marketplace A2UI Recipes Pages bundle.
 *
 * Mirrors `avatars/scripts/build.py` conventions:
 * - Reads `recipes/<publisher>/<slug>/<version>.recipe.json`
 * - Validates every recipe with the shared `recipe-market.mjs` schema + preview expansion
 * - Emits immutable `/assets/<sha256>/<slug>.recipe.json` files
 * - Emits `/v1/recipes/catalog.json` (signed with Ed25519 when a signing key is supplied)
 *
 * Usage:
 *   node recipes/scripts/build.mjs [--source <dir>] [--out <dir>] [--validate-only]
 *     [--signing-key <path>] [--key-id <id>] [--published-at <iso>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  A2UI_RECIPE_SCHEMA_VERSION,
  RECIPE_MARKET_KEY_ID,
  expandRecipeToPreviewSurface,
  parseRecipeId,
  validateMarketplaceRecipe,
} from "../../desktop/desktop/link/recipe-market.mjs";
import { signRecipeCatalog } from "../../desktop/desktop/recipe-market-host.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RECIPES_ROOT = path.resolve(__dirname, "..");
const SEGMENT_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function requireCond(cond, message) {
  if (!cond) throw new Error(message);
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function compareSemver(a, b) {
  const pa = String(a).split("-")[0].split(".").map(Number);
  const pb = String(b).split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(a).localeCompare(String(b));
}

function listRecipeFiles(sourceDir) {
  const found = [];
  if (!fs.existsSync(sourceDir)) return found;
  for (const publisherEntry of fs.readdirSync(sourceDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!publisherEntry.isDirectory()) continue;
    const publisher = publisherEntry.name;
    if (publisher === "scripts" || publisher === "dist" || publisher.startsWith(".")) continue;
    requireCond(SEGMENT_RE.test(publisher), `Invalid publisher folder name: ${publisher}`);
    const pubDir = path.join(sourceDir, publisher);
    for (const slugEntry of fs.readdirSync(pubDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!slugEntry.isDirectory()) continue;
      const slug = slugEntry.name;
      requireCond(SEGMENT_RE.test(slug), `Invalid recipe slug folder name: ${publisher}/${slug}`);
      const slugDir = path.join(pubDir, slug);
      for (const fileEntry of fs.readdirSync(slugDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!fileEntry.isFile()) continue;
        if (!fileEntry.name.endsWith(".recipe.json")) {
          throw new Error(`Unexpected file in ${publisher}/${slug}: ${fileEntry.name}`);
        }
        const version = fileEntry.name.slice(0, -".recipe.json".length);
        requireCond(SEMVER_RE.test(version), `Invalid recipe version filename: ${publisher}/${slug}/${fileEntry.name}`);
        found.push({
          publisher,
          slug,
          version,
          id: `${publisher}/${slug}`,
          filePath: path.join(slugDir, fileEntry.name),
        });
      }
    }
  }
  return found;
}

export function buildRecipesCatalog({
  sourceDir = RECIPES_ROOT,
  outDir = path.join(RECIPES_ROOT, "dist"),
  validateOnly = false,
  signingKeyPem = null,
  keyId = RECIPE_MARKET_KEY_ID,
  publishedAt = new Date().toISOString(),
} = {}) {
  const files = listRecipeFiles(sourceDir);
  const recipes = [];
  const assets = [];

  for (const item of files) {
    const raw = fs.readFileSync(item.filePath);
    const rawText = raw.toString("utf8");
    const sha256 = sha256Hex(raw);
    const checked = validateMarketplaceRecipe(rawText);
    if (!checked.valid || !checked.recipe) {
      const details = checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
      throw new Error(`${item.filePath}: validation failed (${details})`);
    }
    const validated = checked.recipe;
    requireCond(validated.id === item.id, `${item.filePath}: id "${validated.id}" does not match folder "${item.id}"`);
    requireCond(validated.version === item.version, `${item.filePath}: version "${validated.version}" does not match filename "${item.version}"`);
    requireCond(parseRecipeId(validated.id) !== null, `${item.filePath}: invalid id "${validated.id}"`);

    const preview = expandRecipeToPreviewSurface(validated);
    requireCond(
      preview.updateRequired || (Array.isArray(preview.surface?.components) && preview.surface.components.length > 0),
      `${item.filePath}: empty preview surface`,
    );

    const assetUrl = `/assets/${sha256}/${item.slug}.recipe.json`;
    assets.push({ url: assetUrl, bytes: raw, sha256 });
    recipes.push({
      id: validated.id,
      version: validated.version,
      title: validated.title,
      description: validated.description,
      author: validated.author,
      license: "MIT",
      tags: validated.tags,
      minCatalogVersion: validated.minCatalogVersion,
      publishedAt,
      asset: {
        url: assetUrl,
        sha256,
        bytes: raw.length,
        contentType: "application/json",
      },
    });
  }

  recipes.sort((a, b) => a.id.localeCompare(b.id) || compareSemver(b.version, a.version));
  const revision = sha256Hex(Buffer.from(JSON.stringify(recipes), "utf8")).slice(0, 16);
  let catalog = {
    schemaVersion: A2UI_RECIPE_SCHEMA_VERSION,
    keyId,
    revision,
    publishedAt,
    recipes,
  };
  if (signingKeyPem) {
    catalog = signRecipeCatalog(catalog, signingKeyPem);
  }

  if (!validateOnly) {
    fs.mkdirSync(outDir, { recursive: true });
    for (const asset of assets) {
      const target = path.join(outDir, asset.url.slice(1));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, asset.bytes);
    }
    const catalogPath = path.join(outDir, "v1", "recipes", "catalog.json");
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + "\n", "utf8");
  }

  const distinctIds = new Set(recipes.map((r) => r.id));
  return {
    catalog,
    recipeCount: distinctIds.size,
    versionCount: recipes.length,
    assetCount: assets.length,
    signed: Boolean(signingKeyPem),
  };
}

function parseArgs(argv) {
  const opts = { validateOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-only") opts.validateOnly = true;
    else if (arg === "--source" && argv[i + 1]) opts.sourceDir = path.resolve(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === "--signing-key" && argv[i + 1]) opts.signingKeyPath = path.resolve(argv[++i]);
    else if (arg === "--key-id" && argv[i + 1]) opts.keyId = argv[++i];
    else if (arg === "--published-at" && argv[i + 1]) opts.publishedAt = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const keyPem = opts.signingKeyPath
    ? fs.readFileSync(opts.signingKeyPath, "utf8")
    : (process.env.BOTKINS_RECIPES_SIGNING_KEY_PEM || null);
  const res = buildRecipesCatalog({
    sourceDir: opts.sourceDir || RECIPES_ROOT,
    outDir: opts.outDir || path.join(RECIPES_ROOT, "dist"),
    validateOnly: opts.validateOnly,
    signingKeyPem: keyPem,
    keyId: opts.keyId || process.env.BOTKINS_RECIPES_KEY_ID || RECIPE_MARKET_KEY_ID,
    publishedAt: opts.publishedAt || new Date().toISOString(),
  });
  process.stdout.write(
    `${opts.validateOnly ? "Validated" : "Built"} ${res.recipeCount} recipe(s) (${res.versionCount} version(s), revision ${res.catalog.revision}${res.signed ? ", signed" : ", unsigned"}).\n`,
  );
}
