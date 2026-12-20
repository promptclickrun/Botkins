// Local Botkins A2UI Recipe Library registry.
// Manages read-only built-in recipes shipped under desktop/desktop/a2ui-recipes/
// and immutable SHA-256 content-addressed local recipes under <ws.dir>/a2ui-recipes/.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecipePreferences } from "./recipe-preferences.mjs";
import {
  canonicalRecipeJson,
  formatRecipeErrors,
  isBuiltinRecipeId,
  isLocalRecipeId,
  parseRecipeId,
  validateRecipe,
} from "./link/a2ui-recipe.mjs";

const BUILTIN_RECIPES_DIR = fileURLToPath(new URL("./a2ui-recipes/", import.meta.url));
const INDEX_SCHEMA_VERSION = 1;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

let cachedBuiltins = null;

// Keep the stored layout and its pin on data-only updates across the ID-only changes in #1194.
const preUaxBuiltinDigests = new Map([
  ["botkins/contact-card", "b798c62f1de0918f3fba94bacddd2c39dd917c024e4aec6aa5732f8150c5f96b"],
  ["botkins/daily-brief", "4cef323f581371980eff84ef85997a92711e7380d27d57fa47dcd49dca86ab24"],
  ["botkins/flight-status", "40a39259035f2487aa92aeda089aba8552e7a9ec6175b7389d15fef57710682c"],
  ["botkins/recipe-card", "7979881944d75870ffb76de5397567f4044b0455ff55d7b371acafccc895b485"],
  ["botkins/track-list", "9a962419724d06f3599a4e858eb8cdfa880596bcc6323aef93a667b6f91bc51f"],
  ["botkins/trip-day", "81abe8632e4ed167fdc04fc0da939378d2e9b603e306e604e65f23a06f0e00a0"],
]);

// Unlike bundled starters, installed files can change without a version bump. Require both
// canonical envelope digests (not the raw download hash) for each Marketplace transition.
const marketplaceIdPatches = new Map([
  ["botkins/question-card", {
    from: "1.0.0", before: "459f08212f8879c467fb99a949155de7e5b57013603bef29885cd7376a291d2c",
    to: "1.0.1", after: "9c809764805d07c24a641137dc1e8bee6fbd3f101471441851a024dbc85d50ba",
  }],
  ["botkins/approval-request", {
    from: "1.0.0", before: "7ebf65a8d9740f62a1f93136e66c2554843b544fd304e18ec7fa26785bb97ecf",
    to: "1.0.1", after: "05d9a4e0857f1097c09bf6f29a2ab2fd357763c302a22d125c0931cf63cc454c",
  }],
  ["botkins/package-tracker", {
    from: "1.0.0", before: "34cd29d73391444e3299708ef05c5195fe31e96812372c7ac2184338ab198278",
    to: "1.0.1", after: "ed52308a6d75f5fcd79fba3e5045a5bf2b9fd3afb2397b48b373a5b74413ebfa",
  }],
  ["botkins/morning-brief", {
    from: "1.0.0", before: "165a6c4765d7be5456ac07b3e4936744b6d555048e5c45f7656ff368b80b42af",
    to: "1.0.1", after: "0d58cfd6ec11b152c9908dc48c1753fc58d55e797bcd119566a544184f54efb4",
  }],
  ["botkins/home-scene", {
    from: "1.0.0", before: "d3d48b10a7772685a6c0e1ceff2567553ddaea33600a5347b54a1bf4169e90b0",
    to: "1.0.1", after: "dfbeaebe3f44a97c3c55d5f9f1a34fa7744480f7e59a5d8981520f4b910d5b39",
  }],
  ["coltcoan/calendar-brief", {
    from: "1.1.0", before: "91197e24983726a31c81add3b2c040e6ad23ebb2ee6f495ef7613ae982eecaec",
    to: "1.1.1", after: "732c857a53d2e5d27b184fb5c85ff1376c91e86effec852b4e5d7e6be92802fd",
  }],
]);

export function matchesPreUaxPin(record, pin) {
  if (pin?.recipeId !== record.id) return false;
  if (record.source === "builtin") {
    return record.version === "1.0.1" && pin.version === "1.0.0" &&
      preUaxBuiltinDigests.has(record.id) && pin.sha256 === preUaxBuiltinDigests.get(record.id);
  }
  const patch = marketplaceIdPatches.get(record.id);
  return record.source === "marketplace" && !!patch && pin.version === patch.from && pin.sha256 === patch.before &&
    record.version === patch.to && record.sha256 === patch.after;
}

/** Computes the deterministic SHA-256 hex digest of a canonical recipe envelope. */
export function computeRecipeDigest(envelope) {
  return createHash("sha256").update(canonicalRecipeJson(envelope), "utf8").digest("hex");
}

/** Resolves a recipe reference; bare slugs like "daily-brief" map to "botkins/daily-brief". */
export function resolveRecipeId(rawId) {
  if (typeof rawId !== "string") return "";
  const trimmed = rawId.trim().toLowerCase();
  if (!trimmed) return "";
  if (!trimmed.includes("/")) return `botkins/${trimmed}`;
  return trimmed;
}

/** Loads and validates all read-only built-in recipes shipped with Botkins. */
export function loadBuiltinRecipes() {
  if (cachedBuiltins) return cachedBuiltins;
  const map = new Map();
  if (existsSync(BUILTIN_RECIPES_DIR)) {
    const files = readdirSync(BUILTIN_RECIPES_DIR)
      .filter((f) => f.endsWith(".recipe.json"))
      .sort();
    for (const file of files) {
      const fullPath = join(BUILTIN_RECIPES_DIR, file);
      const rawText = readFileSync(fullPath, "utf8");
      const check = validateRecipe(rawText, { allowedPublishers: ["botkins"] });
      if (!check.valid || !check.recipe) {
        throw new Error(`Invalid built-in recipe ${file}: ${formatRecipeErrors(check.errors)}`);
      }
      const recipe = check.recipe;
      if (map.has(recipe.id)) {
        throw new Error(`Duplicate built-in recipe id "${recipe.id}" in ${file}.`);
      }
      const sha256 = computeRecipeDigest(recipe);
      map.set(recipe.id, Object.freeze({
        id: recipe.id,
        version: recipe.version,
        sha256,
        source: "builtin",
        visibility: "builtin",
        readOnly: true,
        envelope: recipe,
      }));
    }
  }
  cachedBuiltins = map;
  return map;
}

function storeDirFor(ws) {
  const base = ws?.dir;
  if (typeof base !== "string" || !base.trim()) return null;
  return join(base, "a2ui-recipes");
}

function blobsDirFor(storeDir) {
  return join(storeDir, "blobs");
}

function indexPathFor(storeDir) {
  return join(storeDir, "index.json");
}

function atomicWriteFile(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

function readLocalIndex(storeDir) {
  if (!storeDir) return { schemaVersion: INDEX_SCHEMA_VERSION, recipes: {} };
  const idxPath = indexPathFor(storeDir);
  if (!existsSync(idxPath)) return { schemaVersion: INDEX_SCHEMA_VERSION, recipes: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(idxPath, "utf8"));
  } catch (err) {
    throw new Error(`Corrupted local a2ui-recipes index.json: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.recipes !== "object" || Array.isArray(parsed.recipes)) {
    return { schemaVersion: INDEX_SCHEMA_VERSION, recipes: {} };
  }
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    recipes: { ...parsed.recipes },
  };
}

function writeLocalIndex(storeDir, index) {
  const payload = JSON.stringify(
    {
      schemaVersion: INDEX_SCHEMA_VERSION,
      recipes: index.recipes || {},
    },
    null,
    2,
  ) + "\n";
  atomicWriteFile(indexPathFor(storeDir), payload);
}

function readBlobChecked(storeDir, expectedDigest) {
  if (!SHA256_HEX_RE.test(String(expectedDigest || ""))) {
    throw new Error(`Invalid recipe digest "${expectedDigest}".`);
  }
  const blobPath = join(blobsDirFor(storeDir), `${expectedDigest}.recipe.json`);
  if (!existsSync(blobPath)) {
    throw new Error(`Missing content-addressed recipe blob for digest ${expectedDigest}.`);
  }
  const rawText = readFileSync(blobPath, "utf8");
  const check = validateRecipe(rawText, { stored: true });
  if (!check.valid || !check.recipe) {
    throw new Error(`Stored recipe blob ${expectedDigest} failed validation: ${formatRecipeErrors(check.errors)}`);
  }
  const actualDigest = computeRecipeDigest(check.recipe);
  if (actualDigest !== expectedDigest) {
    throw new Error(`Recipe blob integrity mismatch: expected ${expectedDigest}, got ${actualDigest}.`);
  }
  return check.recipe;
}

function writeImmutableBlob(storeDir, recipe, digest) {
  const blobPath = join(blobsDirFor(storeDir), `${digest}.recipe.json`);
  if (existsSync(blobPath)) {
    // Verify existing content-addressed file matches digest; never overwrite immutable blobs.
    readBlobChecked(storeDir, digest);
    return blobPath;
  }
  const canonical = canonicalRecipeJson(recipe);
  atomicWriteFile(blobPath, canonical);
  return blobPath;
}

// Host management calls omit botId. Agent callers must always pass the running bot,
// never a value from tool arguments. A restriction applies to every version of the id.
export function recipeAccess(ws, id, opts) {
  if (!Object.hasOwn(opts, "botId")) return {};
  if (!opts.botId) return null;
  const { botIds, usage } = readRecipePreferences(ws, id) ?? {};
  if (botIds != null && (!Array.isArray(botIds) || (botIds.length && !botIds.includes(opts.botId)))) return null;
  // Hints are searchable tool-result data, never model instructions or public recipe bytes.
  const hint = opts.includeUsage && typeof usage === "string"
    ? usage.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 500) : "";
  return hint ? { usage: hint } : {};
}

// Cheap shortlist for an owner turn. Use only the local index and owner hints,
// never load sample values or scan the full Marketplace on the prompt path.
export function matchingLocalCards(ws, botId, prompt) {
  const dir = storeDirFor(ws);
  if (!botId || !dir || !existsSync(indexPathFor(dir))) return [];
  const words = text => new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter(w => !common.has(w)).map(w => w.length > 4 ? w.replace(/ies$/, 'y').replace(/(?<!s)s$/, '') : w));
  const common = new Set('about and any are bot can card for from give have how into like mine now only please recipe show that the this use what when where with would you your'.split(' '));
  const terms = words(prompt);
  if (!terms.size) return [];
  const matches = [];
  for (const [id, item] of Object.entries(readLocalIndex(dir).recipes)) {
    const meta = item?.versions?.[item.activeVersion];
    if (!meta?.digest || !parseRecipeId(id) || !isLocalRecipeId(id)) continue;
    const access = recipeAccess(ws, id, {botId, includeUsage:true});
    if (!access) continue;
    const topic = words([id.slice(6), meta.title, ...(meta.tags ?? [])].join(' '));
    const hints = words(access.usage ?? '');
    const description = words(meta.description ?? '');
    let score = 0;
    for (const term of terms) score += (hints.has(term) ? 4 : 0) + (topic.has(term) ? 3 : 0) + (description.has(term) ? 1 : 0);
    if (score >= 3) matches.push({id,score});
  }
  return matches.sort((a,b) => b.score-a.score || a.id.localeCompare(b.id)).slice(0,3).map(m=>m.id);
}

function matchesQuery(entry, query) {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (entry.id.toLowerCase().includes(q)) return true;
  if (entry.title.toLowerCase().includes(q)) return true;
  if (entry.description.toLowerCase().includes(q)) return true;
  if (entry.usage?.toLowerCase().includes(q)) return true;
  if (Array.isArray(entry.tags) && entry.tags.some((t) => String(t).toLowerCase().includes(q))) return true;
  return false;
}

function scanInstalledDiskRecipes(storeDir) {
  const found = new Map();
  if (!storeDir || !existsSync(storeDir)) return found;
  const readOne = (filePath, metaPath) => {
    try {
      const rawText = readFileSync(filePath, "utf8");
      const check = validateRecipe(rawText, { stored: true });
      if (!check.valid || !check.recipe) return;
      let meta = null;
      if (metaPath && existsSync(metaPath)) {
        try {
          meta = JSON.parse(readFileSync(metaPath, "utf8"));
        } catch {
          meta = null;
        }
      }
      const sha256 = computeRecipeDigest(check.recipe);
      found.set(check.recipe.id, {
        id: check.recipe.id,
        version: check.recipe.version,
        sha256,
        source: String(meta?.source || "marketplace"),
        visibility: "installed",
        readOnly: true,
        envelope: check.recipe,
      });
    } catch {
      // ignore unreadable/invalid files
    }
  };
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "blobs") continue;
    const full = join(storeDir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".recipe.json")) {
      readOne(full, null);
    } else if (entry.isDirectory()) {
      for (const child of readdirSync(full, { withFileTypes: true })) {
        if (!child.isFile() || !child.name.endsWith(".recipe.json")) continue;
        const slug = child.name.slice(0, -".recipe.json".length);
        readOne(join(full, child.name), join(full, `${slug}.meta.json`));
      }
    }
  }
  return found;
}

/**
 * Lists visible built-in, local, and Marketplace-installed recipes with summary metadata.
 */
export function listRecipes(ws, opts = {}) {
  const query = typeof opts.query === "string" ? opts.query : "";
  const results = [];
  const seen = new Set();
  const add = (summary) => {
    const access = recipeAccess(ws, summary.id, opts);
    if (!access) return;
    Object.assign(summary, access);
    if (matchesQuery(summary, query)) results.push(summary);
  };

  const builtins = loadBuiltinRecipes();
  for (const item of builtins.values()) {
    seen.add(item.id);
    const summary = {
      id: item.id,
      version: item.version,
      sha256: item.sha256,
      title: item.envelope.title,
      description: item.envelope.description,
      tags: [...item.envelope.tags],
      minCatalogVersion: item.envelope.minCatalogVersion,
      source: item.source,
      visibility: item.visibility,
      readOnly: true,
    };
    add(summary);
  }

  const storeDir = storeDirFor(ws);
  if (storeDir) {
    const index = readLocalIndex(storeDir);
    for (const [id, rec] of Object.entries(index.recipes)) {
      if (!rec || typeof rec !== "object" || seen.has(id)) continue;
      const activeVersion = rec.activeVersion;
      const meta = rec.versions?.[activeVersion];
      if (!meta || !meta.digest) continue;
      seen.add(id);
      const summary = {
        id,
        version: String(meta.version || activeVersion),
        sha256: String(meta.digest),
        title: String(meta.title || id),
        description: String(meta.description || ""),
        tags: Array.isArray(meta.tags) ? [...meta.tags] : [],
        minCatalogVersion: Number(meta.minCatalogVersion || 1),
        source: String(rec.source || "local"),
        visibility: String(rec.visibility || "private"),
        readOnly: rec.source !== "local",
      };
      add(summary);
    }

    for (const item of scanInstalledDiskRecipes(storeDir).values()) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const summary = {
        id: item.id,
        version: item.version,
        sha256: item.sha256,
        title: item.envelope.title,
        description: item.envelope.description,
        tags: [...item.envelope.tags],
        minCatalogVersion: item.envelope.minCatalogVersion,
        source: item.source,
        visibility: item.visibility,
        readOnly: true,
      };
      add(summary);
    }
  }

  results.sort((a, b) => a.id.localeCompare(b.id));
  return results;
}

/**
 * Resolves and reads one recipe (built-in, local, or Marketplace-installed), verifying content-addressed integrity.
 */
export function getRecipe(ws, rawId, opts = {}) {
  const resolvedId = resolveRecipeId(rawId);
  if (!parseRecipeId(resolvedId)) return null;
  const access = recipeAccess(ws, resolvedId, opts);
  if (!access) return null;

  const builtins = loadBuiltinRecipes();
  if (builtins.has(resolvedId)) {
    const item = builtins.get(resolvedId);
    const envelope = JSON.parse(JSON.stringify(item.envelope));
    return {
      ...access,
      id: item.id,
      version: item.version,
      sha256: item.sha256,
      source: item.source,
      visibility: item.visibility,
      readOnly: true,
      dataSchema: envelope.dataSchema,
      sampleData: envelope.sampleData,
      envelope,
    };
  }

  const storeDir = storeDirFor(ws);
  if (!storeDir) return null;
  const index = readLocalIndex(storeDir);
  const rec = index.recipes[resolvedId];
  if (rec && typeof rec === "object") {
    const targetVersion = typeof opts.version === "string" && opts.version.trim()
      ? opts.version.trim()
      : rec.activeVersion;
    const verEntry = rec.versions?.[targetVersion];
    if (verEntry && verEntry.digest) {
      const envelope = readBlobChecked(storeDir, verEntry.digest);
      if (envelope.id !== resolvedId) throw new Error("Stored recipe id does not match the index.");
      return {
        ...access,
        id: resolvedId,
        version: envelope.version,
        sha256: verEntry.digest,
        source: String(rec.source || "local"),
        visibility: String(rec.visibility || "private"),
        readOnly: rec.source !== "local",
        dataSchema: envelope.dataSchema,
        sampleData: envelope.sampleData,
        envelope,
      };
    }
  }

  const installedDisk = scanInstalledDiskRecipes(storeDir).get(resolvedId);
  if (!installedDisk) return null;
  if (typeof opts.version === "string" && opts.version.trim() && installedDisk.version !== opts.version.trim()) {
    return null;
  }
  const envelope = JSON.parse(JSON.stringify(installedDisk.envelope));
  return {
    ...access,
    id: installedDisk.id,
    version: installedDisk.version,
    sha256: installedDisk.sha256,
    source: installedDisk.source,
    visibility: installedDisk.visibility,
    readOnly: true,
    dataSchema: envelope.dataSchema,
    sampleData: envelope.sampleData,
    envelope,
  };
}

// Display state belongs to the exact bytes that created the surface. A new save can
// reuse a version string, so do not load a replacement template by id alone.
export function pinnedStudioRecipe(ws, surface) {
  const { recipeId, version, sha256 } = surface.recipe;
  const opts = { botId: surface.ownerBotId, version };
  if (isLocalRecipeId(recipeId) && recipeAccess(ws, recipeId, opts)) {
    const envelope = readBlobChecked(storeDirFor(ws), sha256);
    if (envelope.id === recipeId && envelope.version === version) return envelope;
  } else if (!isLocalRecipeId(recipeId)) {
    const record = getRecipe(ws, recipeId, opts);
    if (record?.sha256 === sha256) return record.envelope;
  }
  throw new Error("This version of the recipe is not available.");
}

// Existing cards can still read their immutable display blobs, but no active digest
// remains to authorize a workflow request.
export function uninstallLocalRecipe(ws, id) {
  const dir = storeDirFor(ws);
  const index = readLocalIndex(dir);
  if (!isLocalRecipeId(id) || index.recipes[id]?.source !== "local") return false;
  delete index.recipes[id];
  writeLocalIndex(dir, index);
  return true;
}

/**
 * Validates and saves a private `local/<slug>` draft recipe into `<ws.dir>/a2ui-recipes/`.
 * Enforces read-only built-ins/installed releases, `ifMatch` digest locking on updates,
 * and rejects routines or callers attempting to write to a shared library.
 */
export function saveLocalRecipe(ws, opts = {}) {
  const { envelope, ifMatch, visibility, isRoutine = false } = opts;

  if (visibility !== undefined && visibility !== "private") {
    if (isRoutine) {
      throw new Error("Routines are not allowed to write to the shared recipe library.");
    }
    throw new Error('Only private "local/<slug>" drafts can be saved with recipe_library (visibility must be "private").');
  }
  if (isRoutine && opts.targetScope === "shared") {
    throw new Error("Routines are not allowed to write to the shared recipe library.");
  }

  const storeDir = storeDirFor(ws);
  if (!storeDir) {
    throw new Error("Workspace directory is unavailable for saving local recipes.");
  }

  const validated = validateRecipe(envelope);
  if (!validated.valid || !validated.recipe) {
    throw new Error(`Invalid recipe envelope: ${formatRecipeErrors(validated.errors)}`);
  }
  const recipe = validated.recipe;
  const parsed = parseRecipeId(recipe.id);
  if (!parsed || isBuiltinRecipeId(recipe.id) || !isLocalRecipeId(recipe.id)) {
    throw new Error(
      `Built-in and installed recipes are read-only; save edits under "local/<slug>" (got "${recipe.id}").`,
    );
  }

  if (!recipeAccess(ws, recipe.id, opts)) throw new Error("Recipe not available.");
  const builtins = loadBuiltinRecipes();
  if (builtins.has(recipe.id)) {
    throw new Error(`Built-in recipe "${recipe.id}" is read-only; save edits under "local/<slug>".`);
  }

  const index = readLocalIndex(storeDir);
  const existing = index.recipes[recipe.id];
  if ((existing && existing.source && existing.source !== "local") || (!existing && scanInstalledDiskRecipes(storeDir).has(recipe.id))) {
    throw new Error(`Installed recipe "${recipe.id}" is read-only; save edits under "local/<slug>".`);
  }

  const normalizedIfMatch = typeof ifMatch === "string" ? ifMatch.trim().toLowerCase() : "";
  if (existing) {
    const currentDigest = String(existing.activeDigest || "");
    if (!normalizedIfMatch) {
      throw new Error(
        `Updating existing recipe "${recipe.id}" requires ifMatch matching the current digest (${currentDigest}).`,
      );
    }
    if (normalizedIfMatch !== currentDigest) {
      throw new Error(
        `Recipe "${recipe.id}" digest conflict: expected ifMatch "${currentDigest}", received "${normalizedIfMatch}".`,
      );
    }
  } else if (normalizedIfMatch) {
    throw new Error(`ifMatch was provided for "${recipe.id}", but no existing local recipe was found.`);
  }

  const sha256 = computeRecipeDigest(recipe);
  writeImmutableBlob(storeDir, recipe, sha256);

  const now = Date.now();
  const prevVersions = existing?.versions && typeof existing.versions === "object" ? { ...existing.versions } : {};
  prevVersions[recipe.version] = {
    version: recipe.version,
    digest: sha256,
    source: "local",
    visibility: "private",
    title: recipe.title,
    description: recipe.description,
    tags: [...recipe.tags],
    minCatalogVersion: recipe.minCatalogVersion,
    savedAt: now,
  };

  index.recipes[recipe.id] = {
    id: recipe.id,
    activeVersion: recipe.version,
    activeDigest: sha256,
    source: "local",
    visibility: "private",
    updatedAt: now,
    versions: prevVersions,
  };

  writeLocalIndex(storeDir, index);

  return {
    id: recipe.id,
    version: recipe.version,
    sha256,
    source: "local",
    visibility: "private",
    updated: Boolean(existing),
    previousSha256: existing?.activeDigest || null,
  };
}
