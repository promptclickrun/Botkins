// Host-side signed Marketplace recipe discovery, short-lived reviewToken preview/install binding,
// atomic install into <ws.dir>/a2ui-recipes/, and owner-confirmed publish review bundle staging.
import { createHash, createPublicKey, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getRecipe, loadBuiltinRecipes, resolveRecipeId, uninstallLocalRecipe } from "./a2ui-recipes.mjs";
import { isLocalRecipeId, validateRecipe } from "./link/a2ui-recipe.mjs";
import { checkedRecipe, recipeDraftArgs, RecipeDraftReviews } from "./link/recipe-drafts.mjs";
import { readRecipeSettings, saveReviewedRecipe, writeRecipePreferences } from "./recipe-preferences.mjs";
import {
  CURRENT_A2UI_CATALOG_VERSION,
  RECIPE_MARKET,
  RECIPE_MARKET_PUBLIC_KEY,
  buildRecipePublishReviewBundle,
  canonicalCatalogPayload,
  checkRecipeCompatibility,
  expandRecipeToPreviewSurface,
  fetchSignedRecipeCatalog,
  fetchVerifiedRecipeAsset,
  parseRecipeId,
  validateMarketplaceRecipe,
} from "./link/recipe-market.mjs";

const REVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_REVIEW_TOKENS = 64;
const CATALOG_CACHE_TTL_MS = 60 * 1000;

export function sha256Hex(data) {
  return createHash("sha256").update(Buffer.from(data)).digest("hex");
}

/** Verifies an Ed25519 signature (base64url) over payload bytes using a pinned SPKI DER base64 public key. */
export function verifyEd25519Signature(payloadBytes, signatureB64u, spkiPublicKeyBase64 = RECIPE_MARKET_PUBLIC_KEY) {
  try {
    if (typeof signatureB64u !== "string" || !signatureB64u || typeof spkiPublicKeyBase64 !== "string" || !spkiPublicKeyBase64) {
      return false;
    }
    const keyObj = createPublicKey({
      key: Buffer.from(spkiPublicKeyBase64, "base64"),
      format: "der",
      type: "spki",
    });
    const sigBuf = Buffer.from(signatureB64u, "base64url");
    if (sigBuf.length !== 64) return false;
    return verify(null, Buffer.from(payloadBytes), keyObj, sigBuf);
  } catch {
    return false;
  }
}

/** Signs a recipe catalog object (without signature) using an Ed25519 private key (PEM or KeyObject). */
export function signRecipeCatalog(unsignedCatalog, privateKey) {
  const payload = Buffer.from(canonicalCatalogPayload(unsignedCatalog), "utf8");
  const sig = sign(null, payload, privateKey).toString("base64url");
  return { ...unsignedCatalog, signature: sig };
}

function atomicWriteFile(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function recipeStoragePaths(recipesDir, id) {
  const parsed = parseRecipeId(id);
  if (!parsed) throw new Error(`Invalid recipe id "${String(id)}".`);
  const baseDir = resolve(recipesDir, parsed.publisher);
  const rootResolved = resolve(recipesDir);
  if (!baseDir.startsWith(rootResolved + "/") && baseDir !== rootResolved) {
    throw new Error("Invalid recipe path.");
  }
  return {
    recipePath: join(baseDir, `${parsed.slug}.recipe.json`),
    metaPath: join(baseDir, `${parsed.slug}.meta.json`),
    flatPath: join(rootResolved, `${parsed.slug}.recipe.json`),
  };
}

function compareSemver(a, b) {
  const pa = String(a).split("-")[0].split(".").map(Number);
  const pb = String(b).split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(a).localeCompare(String(b));
}

export class RecipeMarketHost {
  constructor({
    dir,
    workspace = { dir },
    hostId = "local",
    origin = RECIPE_MARKET,
    publicKey = RECIPE_MARKET_PUBLIC_KEY,
    fetchImpl = fetch,
    hostCatalogVersion = CURRENT_A2UI_CATALOG_VERSION,
    now = () => Date.now(),
    submitPublish = null,
  } = {}) {
    if (!dir) throw new Error("RecipeMarketHost requires a workspace dir.");
    this.dir = dir;
    this.recipesDir = join(dir, "a2ui-recipes");
    this.submissionsDir = join(this.recipesDir, ".submissions");
    this._hostId = typeof hostId === "function" ? hostId : () => String(hostId || "local");
    this.origin = origin;
    this.publicKey = publicKey;
    this.fetchImpl = fetchImpl;
    this.hostCatalogVersion = hostCatalogVersion;
    this.now = now;
    this.submitPublish = submitPublish;
    this.workspace = workspace;
    this.draftReviews = new RecipeDraftReviews({
      hostId: () => this.hostId, now, catalogVersion: hostCatalogVersion,
      bots: () => workspace.state?.bots ?? [],
      workflows: () => workspace.workflows?.list() ?? [],
      current: (id) => {
        const current = getRecipe(workspace, id);
        if (!current) return null;
        if (current.readOnly || current.envelope.id !== id) throw new Error("Choose another name for this local recipe.");
        return { sha256: current.sha256, preferences: readRecipeSettings(workspace, id) };
      },
    });
    /** token -> { token, hostId, actor, id, version, sha256, bytes, rawBytes, entry, recipe, createdAt, expiresAt } */
    this.reviewTokens = new Map();
    /** cached signed catalog */
    this.catalogCache = null;
    this.catalogCachedAt = 0;
  }

  get hostId() {
    return String(this._hostId() || "local");
  }

  draftPreview(json, actor = "owner") {
    if (actor !== "owner") throw new Error("Only the owner can review a recipe draft.");
    return this.draftReviews.preview(json);
  }

  draftInstall(token, options, actor = "owner") {
    if (actor !== "owner") throw new Error("Only the owner can install a recipe draft.");
    return saveReviewedRecipe(this.workspace, this.draftReviews.take(token, options));
  }

  async draftExport(rawId, actor = "owner") {
    if (actor !== "owner") throw new Error("Only the owner can export a recipe.");
    recipeDraftArgs("market.recipeDraftExport", [rawId]);
    const id = resolveRecipeId(rawId);
    if (loadBuiltinRecipes().has(id) || isLocalRecipeId(id)) {
      const stored = getRecipe(this.workspace, id);
      if (!stored || stored.envelope.id !== id || (isLocalRecipeId(id) && stored.readOnly)) throw new Error("Local recipe not found.");
      return stored.envelope;
    }
    // An arbitrary installed file isn't proof of a signed release. Verify the live catalog and
    // asset without using the preview fallback for delisted files or issuing an install token.
    const catalog = await this.fetchCatalog({ forceRefresh: true });
    const entry = catalog.recipes.filter((r) => r.id === id && !r.revoked).sort((a, b) => compareSemver(b.version, a.version))[0];
    if (!entry) throw new Error("Signed recipe not found in the Marketplace.");
    const { rawText } = await this.verifiedAsset(entry);
    return checkedRecipe(rawText, this.hostCatalogVersion);
  }

  verifiedAsset(entry) {
    return fetchVerifiedRecipeAsset(entry, {
      fetchImpl: this.fetchImpl,
      sha256: sha256Hex,
      origin: this.origin,
      currentCatalogVersion: this.hostCatalogVersion,
    });
  }

  /** Scans <ws.dir>/a2ui-recipes/ (nested publisher/slug and flat *.recipe.json) for installed recipes. */
  listInstalled() {
    const installed = new Map();
    if (!existsSync(this.recipesDir)) return installed;

    const readOne = (filePath, metaPath, draft) => {
      try {
        const rawBytes = readFileSync(filePath);
        const rawText = rawBytes.toString("utf8");
        // Local blobs use the canonical library schema, including Studio display states.
        const checked = draft ? validateRecipe(rawText, { allowedPublishers: ["local"], stored: true })
          : validateMarketplaceRecipe(rawText, { currentCatalogVersion: this.hostCatalogVersion, stored: true });
        if (!checked.valid || !checked.recipe) return;
        const sha256 = sha256Hex(rawBytes);
        if (draft && (checked.recipe.id !== draft.id || sha256 !== draft.digest)) return;
        let meta = null;
        if (metaPath && existsSync(metaPath)) {
          try {
            meta = JSON.parse(readFileSync(metaPath, "utf8"));
          } catch {
            meta = null;
          }
        }
        installed.set(checked.recipe.id, {
          id: checked.recipe.id,
          version: checked.recipe.version,
          title: checked.recipe.title,
          description: checked.recipe.description,
          author: checked.recipe.author,
          tags: checked.recipe.tags,
          minCatalogVersion: checked.recipe.minCatalogVersion,
          sha256,
          bytes: rawBytes.length,
          path: filePath,
          source: meta?.source || "local",
          license: meta?.license || "MIT",
          installedAt: meta?.installedAt || "",
          recipe: checked.recipe,
        });
      } catch {
        // ignore unreadable/corrupted local entries during scan
      }
    };

    for (const entry of readdirSync(this.recipesDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "blobs") continue;
      const full = join(this.recipesDir, entry.name);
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

    // Also include active local drafts indexed by a2ui-recipes.mjs (index.json + blobs/<digest>.recipe.json)
    const indexPath = join(this.recipesDir, "index.json");
    if (existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
        const recipes = parsed && typeof parsed === "object" && parsed.recipes && typeof parsed.recipes === "object"
          ? parsed.recipes
          : {};
        for (const [id, rec] of Object.entries(recipes)) {
          if (installed.has(id) || !rec || typeof rec !== "object") continue;
          const activeVer = rec.activeVersion;
          const digest = rec.versions?.[activeVer]?.digest || rec.activeDigest;
          if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) continue;
          const blobPath = join(this.recipesDir, "blobs", `${digest}.recipe.json`);
          if (existsSync(blobPath)) readOne(blobPath, null, { id, digest });
        }
      } catch {
        // ignore malformed index.json during scan
      }
    }
    return installed;
  }

  readInstalledRecipe(id) {
    const map = this.listInstalled();
    return map.get(id) ?? null;
  }

  async fetchCatalog({ forceRefresh = false } = {}) {
    const ts = this.now();
    if (!forceRefresh && this.catalogCache && ts - this.catalogCachedAt < CATALOG_CACHE_TTL_MS) {
      return this.catalogCache;
    }
    const catalog = await fetchSignedRecipeCatalog({
      fetchImpl: this.fetchImpl,
      verifySignature: verifyEd25519Signature,
      origin: this.origin,
      publicKey: this.publicKey,
    });
    this.catalogCache = catalog;
    this.catalogCachedAt = ts;
    return catalog;
  }

  pruneTokens() {
    const ts = this.now();
    for (const [token, record] of this.reviewTokens.entries()) {
      if (record.expiresAt <= ts) this.reviewTokens.delete(token);
    }
    while (this.reviewTokens.size > MAX_REVIEW_TOKENS) {
      const oldest = this.reviewTokens.keys().next().value;
      if (!oldest) break;
      this.reviewTokens.delete(oldest);
    }
  }

  /**
   * Link RPC: `market.recipeList`
   * Returns available signed Marketplace recipes + installed state + compatibility against both host & client.
   */
  async list(opts = {}) {
    const clientCatalogVersion =
      typeof opts?.clientCatalogVersion === "number" && Number.isInteger(opts.clientCatalogVersion) && opts.clientCatalogVersion >= 1
        ? opts.clientCatalogVersion
        : this.hostCatalogVersion;
    const forceRefresh = opts?.refresh === true;
    const installedMap = this.listInstalled();

    let catalog = null;
    let catalogError = "";
    try {
      catalog = await this.fetchCatalog({ forceRefresh });
    } catch (err) {
      catalogError = err instanceof Error ? err.message : String(err);
    }

    // Group non-revoked catalog entries by id, choosing the newest SemVer as the primary listing.
    const latestById = new Map();
    const versionsById = new Map();
    for (const entry of catalog?.recipes ?? []) {
      if (entry.revoked) continue;
      const list = versionsById.get(entry.id) ?? [];
      list.push(entry.version);
      versionsById.set(entry.id, list);
      const cur = latestById.get(entry.id);
      if (!cur || compareSemver(entry.version, cur.version) > 0) {
        latestById.set(entry.id, entry);
      }
    }

    const items = [];
    for (const entry of latestById.values()) {
      const inst = installedMap.get(entry.id) ?? null;
      const compatibility = checkRecipeCompatibility(entry.minCatalogVersion, {
        hostCatalogVersion: this.hostCatalogVersion,
        clientCatalogVersion,
      });
      const identicalInstalled = Boolean(inst && inst.sha256 === entry.asset.sha256);
      const updateAvailable = Boolean(inst && !identicalInstalled);
      items.push({
        id: entry.id,
        publisher: entry.publisher,
        slug: entry.slug,
        version: entry.version,
        versions: (versionsById.get(entry.id) ?? [entry.version]).sort((a, b) => compareSemver(b, a)),
        title: entry.title,
        description: entry.description,
        author: entry.author,
        license: entry.license,
        tags: entry.tags,
        minCatalogVersion: entry.minCatalogVersion,
        publishedAt: entry.publishedAt,
        sha256: entry.asset.sha256,
        bytes: entry.asset.bytes,
        installed: Boolean(inst),
        installedVersion: inst?.version ?? null,
        installedSha256: inst?.sha256 ?? null,
        identicalInstalled,
        updateAvailable,
        delisted: false,
        compatible: compatibility.compatible,
        updateRequired: !compatibility.compatible,
        compatibility,
      });
    }

    // Delisted installed recipes remain visible as installed local entries without breaking existing cards.
    for (const inst of installedMap.values()) {
      if (latestById.has(inst.id)) continue;
      const parsed = parseRecipeId(inst.id);
      const compatibility = checkRecipeCompatibility(inst.minCatalogVersion, {
        hostCatalogVersion: this.hostCatalogVersion,
        clientCatalogVersion,
      });
      items.push({
        id: inst.id,
        publisher: parsed?.publisher ?? "local",
        slug: parsed?.slug ?? inst.id,
        version: inst.version,
        versions: [inst.version],
        title: inst.title,
        description: inst.description,
        author: inst.author,
        license: inst.license,
        tags: inst.tags,
        minCatalogVersion: inst.minCatalogVersion,
        publishedAt: inst.installedAt,
        sha256: inst.sha256,
        bytes: inst.bytes,
        installed: true,
        installedVersion: inst.version,
        installedSha256: inst.sha256,
        identicalInstalled: true,
        updateAvailable: false,
        delisted: inst.source === "marketplace",
        compatible: compatibility.compatible,
        updateRequired: !compatibility.compatible,
        compatibility,
      });
    }

    items.sort((a, b) => a.title.localeCompare(b.title));
    return {
      origin: catalog?.origin ?? this.origin,
      revision: catalog?.revision ?? "",
      publishedAt: catalog?.publishedAt ?? "",
      hostCatalogVersion: this.hostCatalogVersion,
      clientCatalogVersion,
      ...(catalogError ? { error: catalogError } : {}),
      recipes: items,
    };
  }

  /**
   * Link RPC: `market.recipePreview(id, versionOrOpts, actor)`
   * Fetches & verifies immutable recipe bytes, validates against canonical recipe schema,
   * expands an isolated preview surface (or text fallback if unsupported), and mints a
   * short-lived `reviewToken` bound to `(hostId, actor, id, version, sha256)`.
   */
  async preview(id, versionOrOpts = undefined, actor = "owner") {
    if (!parseRecipeId(id)) throw new Error(`Invalid recipe id "${String(id)}".`);
    if (isLocalRecipeId(id) && actor !== "owner") throw new Error("Only the owner can preview a private recipe.");
    const version =
      typeof versionOrOpts === "string"
        ? versionOrOpts
        : typeof versionOrOpts?.version === "string"
          ? versionOrOpts.version
          : undefined;
    const clientCatalogVersion =
      typeof versionOrOpts === "object" &&
      versionOrOpts !== null &&
      typeof versionOrOpts.clientCatalogVersion === "number" &&
      Number.isInteger(versionOrOpts.clientCatalogVersion) &&
      versionOrOpts.clientCatalogVersion >= 1
        ? versionOrOpts.clientCatalogVersion
        : this.hostCatalogVersion;

    // The owner must be able to inspect and remove a local workflow link offline.
    const catalog = isLocalRecipeId(id) ? { recipes: [] } : await this.fetchCatalog({ forceRefresh: false });
    const matching = catalog.recipes.filter((r) => r.id === id && (!version || r.version === version));
    if (!matching.length) {
      // Allow previewing an already-installed delisted/local recipe without issuing a marketplace install token.
      const inst = this.readInstalledRecipe(id);
      if (inst && (!version || inst.version === version)) {
        const expanded = expandRecipeToPreviewSurface(inst.recipe, {
          stored: true,
          hostCatalogVersion: this.hostCatalogVersion,
          clientCatalogVersion,
        });
        return {
          reviewToken: null,
          expiresAt: null,
          hostId: this.hostId,
          actor,
          id: inst.id,
          version: inst.version,
          title: inst.title,
          description: inst.description,
          author: inst.author,
          license: inst.license,
          tags: inst.tags,
          minCatalogVersion: inst.minCatalogVersion,
          sha256: inst.sha256,
          bytes: inst.bytes,
          recipe: inst.recipe,
          sampleData: structuredClone(inst.recipe.sampleData),
          surface: expanded.surface,
          updateRequired: expanded.updateRequired,
          compatibility: expanded.compatibility,
          fallbackText: expanded.fallbackText,
          installed: true,
          installedVersion: inst.version,
          installedSha256: inst.sha256,
          identicalInstalled: true,
          updateAvailable: false,
          delisted: inst.source === "marketplace",
        };
      }
      throw new Error(`Recipe "${id}"${version ? `@${version}` : ""} was not found in the Marketplace.`);
    }

    const active = matching.filter((r) => !r.revoked);
    if (!active.length) {
      throw new Error(`Recipe "${id}"${version ? `@${version}` : ""} has been revoked in the Marketplace.`);
    }
    active.sort((a, b) => compareSemver(b.version, a.version));
    const entry = active[0];

    const verified = await this.verifiedAsset(entry);

    const expanded = expandRecipeToPreviewSurface(verified.recipe, {
      hostCatalogVersion: this.hostCatalogVersion,
      clientCatalogVersion,
    });

    const inst = this.readInstalledRecipe(entry.id);
    const identicalInstalled = Boolean(inst && inst.sha256 === verified.sha256);
    const updateAvailable = Boolean(inst && !identicalInstalled);

    this.pruneTokens();
    let reviewToken = null;
    let expiresAt = null;
    if (!expanded.updateRequired) {
      const createdAt = this.now();
      expiresAt = createdAt + REVIEW_TOKEN_TTL_MS;
      reviewToken = `rvw_${randomBytes(24).toString("base64url")}`;
      this.reviewTokens.set(reviewToken, {
        token: reviewToken,
        hostId: this.hostId,
        actor: String(actor || "owner"),
        id: entry.id,
        version: entry.version,
        sha256: verified.sha256,
        bytes: verified.bytes,
        rawBytes: Buffer.from(verified.rawBytes),
        entry,
        recipe: verified.recipe,
        createdAt,
        expiresAt,
      });
    }

    return {
      reviewToken,
      expiresAt,
      hostId: this.hostId,
      actor: String(actor || "owner"),
      id: entry.id,
      version: entry.version,
      title: entry.title,
      description: entry.description,
      author: entry.author,
      license: entry.license,
      tags: entry.tags,
      minCatalogVersion: entry.minCatalogVersion,
      sha256: verified.sha256,
      bytes: verified.bytes,
      recipe: verified.recipe,
      sampleData: structuredClone(verified.recipe.sampleData),
      surface: expanded.surface,
      updateRequired: expanded.updateRequired,
      compatibility: expanded.compatibility,
      fallbackText: expanded.fallbackText,
      installed: Boolean(inst),
      installedVersion: inst?.version ?? null,
      installedSha256: inst?.sha256 ?? null,
      identicalInstalled,
      updateAvailable,
      delisted: false,
    };
  }

  /**
   * Link RPC: `market.recipeInstall(reviewToken, opts, actor)`
   * Commits the exact reviewed bytes atomically into `<ws.dir>/a2ui-recipes/`.
   * Enforces hostId, actor, non-expiry, fresh catalog non-revocation/digest match, and host compatibility.
   * Identical install is an idempotent no-op.
   */
  async install(reviewToken, opts = {}, actor = "owner") {
    if (typeof reviewToken !== "string" || !reviewToken.startsWith("rvw_")) {
      throw new Error("Preview the recipe first to obtain a valid review token.");
    }
    this.pruneTokens();
    const record = this.reviewTokens.get(reviewToken);
    if (!record) {
      throw new Error("That recipe preview expired or is no longer valid. Preview the recipe again.");
    }
    const caller = String(actor || "owner");
    if (record.hostId !== this.hostId) {
      throw new Error("That review token belongs to a different host. Preview the recipe on this host first.");
    }
    if (record.actor !== caller) {
      throw new Error("That review token was issued for a different person. Preview the recipe yourself first.");
    }
    if (opts?.expectedHostId && opts.expectedHostId !== this.hostId) {
      throw new Error("Selected host mismatch. Preview the recipe on the target host first.");
    }

    // Re-check live signed catalog so revoked or modified digests are rejected before committing.
    const liveCatalog = await this.fetchCatalog({ forceRefresh: true });
    const liveEntry = liveCatalog.recipes.find((r) => r.id === record.id && r.version === record.version);
    if (!liveEntry || liveEntry.revoked) {
      this.reviewTokens.delete(reviewToken);
      throw new Error("This recipe was revoked or removed from the Marketplace since your preview.");
    }
    if (liveEntry.asset.sha256 !== record.sha256 || liveEntry.asset.bytes !== record.bytes) {
      this.reviewTokens.delete(reviewToken);
      throw new Error("This recipe's digest changed since your preview. Preview the updated recipe again.");
    }

    const hostCompat = checkRecipeCompatibility(record.recipe.minCatalogVersion, {
      hostCatalogVersion: this.hostCatalogVersion,
      clientCatalogVersion: this.hostCatalogVersion,
    });
    if (!hostCompat.hostSupported) {
      throw new Error(hostCompat.reason);
    }

    // Verify exact reviewed bytes match digest before writing.
    if (sha256Hex(record.rawBytes) !== record.sha256) {
      this.reviewTokens.delete(reviewToken);
      throw new Error("Reviewed recipe bytes failed integrity verification.");
    }

    const existing = this.readInstalledRecipe(record.id);
    if (existing && existing.sha256 === record.sha256) {
      this.reviewTokens.delete(reviewToken);
      return {
        status: "unchanged",
        unchanged: true,
        id: record.id,
        version: record.version,
        sha256: record.sha256,
        bytes: record.bytes,
        path: existing.path,
      };
    }

    const { recipePath, metaPath } = recipeStoragePaths(this.recipesDir, record.id);
    atomicWriteFile(recipePath, record.rawBytes);
    const meta = {
      source: "marketplace",
      id: record.id,
      version: record.version,
      sha256: record.sha256,
      bytes: record.bytes,
      license: record.entry.license,
      origin: this.origin,
      installedAt: new Date(this.now()).toISOString(),
    };
    atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2) + "\n", "utf8"));
    this.reviewTokens.delete(reviewToken);

    return {
      status: existing ? "updated" : "installed",
      unchanged: false,
      id: record.id,
      version: record.version,
      sha256: record.sha256,
      bytes: record.bytes,
      path: recipePath,
    };
  }

  /**
   * Link RPC: `market.recipeUninstall(id, actor)`
   * Removes an installed recipe from `<ws.dir>/a2ui-recipes/` without affecting existing chat surfaces.
   */
  uninstall(id, actor = "owner") {
    if (!parseRecipeId(id)) throw new Error(`Invalid recipe id "${String(id)}".`);
    if (actor !== "owner") throw new Error("Only the owner can uninstall a recipe.");
    if (isLocalRecipeId(id)) {
      const preferences = readRecipeSettings(this.workspace, id);
      if (preferences.binding) writeRecipePreferences(this.workspace, id, preferences);
      if (uninstallLocalRecipe(this.workspace, id)) return { id, removed: true };
    }
    const { recipePath, metaPath, flatPath } = recipeStoragePaths(this.recipesDir, id);
    let removed = false;
    for (const target of [recipePath, metaPath]) {
      if (existsSync(target)) {
        rmSync(target, { force: true });
        removed = true;
      }
    }
    if (!removed && existsSync(flatPath)) {
      try {
        const parsed = JSON.parse(readFileSync(flatPath, "utf8"));
        if (parsed?.id === id) {
          rmSync(flatPath, { force: true });
          removed = true;
        }
      } catch {
        // ignore
      }
    }
    return { id, removed };
  }

  /**
   * Prepares a publish review bundle for a local recipe (`recipe_library({ op: "publish", id })`).
   * Never uploads or marks published before explicit owner confirmation in trusted UI.
   */
  async preparePublish(id, { license = "MIT", destination = "botkins-marketplace" } = {}) {
    const inst = this.readInstalledRecipe(id);
    if (!inst) {
      throw new Error(`Local recipe "${String(id)}" was not found in ${this.recipesDir}.`);
    }
    const reviewBundle = await buildRecipePublishReviewBundle(inst.recipe, {
      sha256: sha256Hex,
      license,
      destination,
      currentCatalogVersion: this.hostCatalogVersion,
    });
    return {
      status: "awaiting_confirmation",
      published: false,
      reviewBundle,
    };
  }

  /**
   * Executes a confirmed publish submission only after explicit owner confirmation of the exact review bundle digest.
   * Returns a submission ID and never falsely reports `published: true` until served in the signed catalog.
   */
  async submitConfirmedPublish(reviewBundle, { ownerConfirmed = false, confirmedSha256 = "" } = {}) {
    if (ownerConfirmed !== true) {
      throw new Error("Publishing a recipe requires explicit owner confirmation in trusted UI.");
    }
    if (!reviewBundle || typeof reviewBundle.publicJson !== "string" || typeof reviewBundle.sha256 !== "string") {
      throw new Error("A prepared recipe review bundle is required.");
    }
    const recomputed = sha256Hex(Buffer.from(reviewBundle.publicJson, "utf8"));
    if (recomputed !== reviewBundle.sha256 || (confirmedSha256 && confirmedSha256 !== recomputed)) {
      throw new Error("Recipe bytes changed after review. Prepare a fresh publish review bundle.");
    }
    const submissionId = `sub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const submittedAt = new Date(this.now()).toISOString();
    const record = {
      submissionId,
      status: "submitted",
      published: false,
      id: reviewBundle.id,
      version: reviewBundle.version,
      author: reviewBundle.author,
      license: reviewBundle.license,
      destination: reviewBundle.destination,
      targetPath: reviewBundle.targetPath,
      sha256: recomputed,
      bytes: reviewBundle.bytes,
      submittedAt,
      publicJson: reviewBundle.publicJson,
    };
    if (typeof this.submitPublish === "function") {
      const remote = await this.submitPublish(record);
      return {
        submissionId: remote?.submissionId || submissionId,
        status: "submitted",
        published: false,
        id: record.id,
        version: record.version,
        targetPath: record.targetPath,
        sha256: record.sha256,
        ...(remote?.prUrl ? { prUrl: remote.prUrl } : {}),
        message: "Submission queued for review. This recipe is not published until merged and served by the signed Marketplace catalog.",
      };
    }
    const stagedPath = join(this.submissionsDir, `${submissionId}.json`);
    atomicWriteFile(stagedPath, Buffer.from(JSON.stringify(record, null, 2) + "\n", "utf8"));
    return {
      submissionId,
      status: "submitted",
      published: false,
      id: record.id,
      version: record.version,
      targetPath: record.targetPath,
      sha256: record.sha256,
      stagedPath,
      message: "Submission bundle staged locally. Submit a PR adding targetPath to botkins-marketplace; this recipe is not published until served by the signed catalog.",
    };
  }
}
