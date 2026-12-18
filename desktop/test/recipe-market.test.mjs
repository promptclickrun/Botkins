import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

import {
  RECIPE_MARKET,
  RECIPE_MARKET_KEY_ID,
  fetchSignedRecipeCatalog,
  fetchVerifiedRecipeAsset,
  checkRecipeCompatibility,
  validateMarketplaceRecipe,
} from "../desktop/link/recipe-market.mjs";
import {
  RecipeMarketHost,
  sha256Hex,
  signRecipeCatalog,
  verifyEd25519Signature,
} from "../desktop/recipe-market-host.mjs";
import { a2uiTools } from "../desktop/a2ui-host.mjs";
import { computeRecipeDigest, getRecipe, saveLocalRecipe } from "../desktop/a2ui-recipes.mjs";
import { buildRecipesCatalog } from "../../recipes/scripts/build.mjs";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const PUBLIC_KEY_SPKI_B64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const { privateKey: WRONG_PRIVATE_KEY } = crypto.generateKeyPairSync("ed25519");
const WRONG_PRIVATE_KEY_PEM = WRONG_PRIVATE_KEY.export({ type: "pkcs8", format: "pem" }).toString();

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeSampleRecipe(overrides = {}) {
  return {
    format: "botkins.a2ui-recipe",
    schemaVersion: 1,
    protocolVersion: "1.0",
    id: "acme/daily-check",
    version: "1.0.0",
    title: "Daily Check",
    description: "Interactive morning check-in card.",
    author: { id: "acme", name: "Acme" },
    tags: ["daily", "check"],
    minCatalogVersion: 1,
    dataSchema: {
      type: "object",
      properties: {
        heading: { type: "string" },
        ready: { type: "boolean" },
      },
      required: ["heading", "ready"],
    },
    components: [
      { id: "root", component: "Column", children: ["title", "chk"] },
      { id: "title", component: "Text", text: { "@path": "/heading" }, variant: "h3" },
      { id: "chk", component: "CheckBox", label: "Ready", value: { "@path": "/ready" } },
    ],
    sampleData: { heading: "Morning check", ready: false },
    ...overrides,
  };
}

function makeFixtureServer(recipes, { signWith = PRIVATE_KEY_PEM, keyId = RECIPE_MARKET_KEY_ID, redirectOn } = {}) {
  const assetMap = new Map();
  const catalogEntries = [];
  for (const recipe of recipes) {
    const raw = Buffer.from(JSON.stringify(recipe, null, 2) + "\n", "utf8");
    const digest = sha256(raw);
    const [, slug] = recipe.id.split("/");
    const url = `/assets/${digest}/${slug}.recipe.json`;
    assetMap.set(url, raw);
    catalogEntries.push({
      id: recipe.id,
      version: recipe.version,
      title: recipe.title,
      description: recipe.description,
      author: recipe.author,
      license: "MIT",
      tags: recipe.tags,
      minCatalogVersion: recipe.minCatalogVersion ?? 1,
      publishedAt: "2026-04-01T12:00:00Z",
      asset: { url, sha256: digest, bytes: raw.length, contentType: "application/json" },
    });
  }
  const unsigned = {
    schemaVersion: 1,
    keyId,
    revision: "rev-test-1",
    publishedAt: "2026-04-01T12:00:00Z",
    recipes: catalogEntries,
  };
  const signed = signWith ? signRecipeCatalog(unsigned, signWith) : unsigned;
  const catalogBytes = Buffer.from(JSON.stringify(signed), "utf8");

  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.redirect, "error", "Recipe market fetch must set redirect: error");
    const parsed = new URL(url);
    if (redirectOn && parsed.pathname === redirectOn) {
      return {
        status: 200,
        ok: true,
        url: "https://evil.example/redirected",
        headers: new Headers(),
        arrayBuffer: async () => catalogBytes.buffer.slice(catalogBytes.byteOffset, catalogBytes.byteOffset + catalogBytes.byteLength),
      };
    }
    if (parsed.pathname === "/v1/recipes/catalog.json") {
      return {
        status: 200,
        ok: true,
        url,
        headers: new Headers(),
        arrayBuffer: async () => catalogBytes.buffer.slice(catalogBytes.byteOffset, catalogBytes.byteOffset + catalogBytes.byteLength),
      };
    }
    const asset = assetMap.get(parsed.pathname);
    if (asset) {
      return {
        status: 200,
        ok: true,
        url,
        headers: new Headers(),
        arrayBuffer: async () => asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength),
      };
    }
    return { status: 404, ok: false, url, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
  };

  return { fetchImpl, assetMap, signed };
}

function studio(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "botkins-draft-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = { dir, state: { bots: [{ id: "a" }, { id: "b" }] } };
  const host = new RecipeMarketHost({ dir, workspace, fetchImpl: () => assert.fail("Unexpected network request"), ...options });
  return { host, workspace };
}

test("a pre-UAX installed Marketplace recipe still previews offline without authorizing an install or changing bytes", async t => {
  const old = makeSampleRecipe();
  old.components[0].children[0] = old.components[1].id = "old-title";
  const server = makeFixtureServer([makeSampleRecipe({ id: "acme/other" })]);
  const { host, workspace } = studio(t, { fetchImpl: server.fetchImpl, publicKey: PUBLIC_KEY_SPKI_B64 });
  const dir = path.join(workspace.dir, "a2ui-recipes", "acme");
  fs.mkdirSync(dir, { recursive: true });
  const bytes = JSON.stringify(old, null, 2);
  fs.writeFileSync(path.join(dir, "daily-check.recipe.json"), bytes);
  assert.equal(validateMarketplaceRecipe(bytes).valid, false);
  assert.equal(validateMarketplaceRecipe({ ...old, minCatalogVersion: 999 }).valid, false);
  assert.throws(() => host.draftPreview(bytes), /UAX/);
  const preview = await host.preview(old.id);
  assert.equal(preview.reviewToken, null);
  assert.equal(preview.sha256, sha256(bytes));
  assert.deepEqual(preview.surface.components, old.components);
  assert.deepEqual(getRecipe(workspace, old.id).envelope, old);
});

test("Card Studio reviews the exact private copy, pins its SHA, and saves owner preferences outside the export", async (t) => {
  const { host, workspace } = studio(t);
  const source = makeSampleRecipe();
  const review = host.draftPreview(JSON.stringify(source));
  const id = "local/daily-check";
  const expected = { ...source, id, author: { id: "local", name: "You" } };
  assert.deepEqual(review.envelope, expected);
  assert.equal(review.sha256, computeRecipeDigest(expected));
  assert.equal(review.existingSha256, undefined);
  assert.equal(getRecipe(workspace, id), null);
  review.envelope.title = "Not reviewed";
  const result = host.draftInstall(review.reviewToken, { usage: " Morning only ", botIds: ["b", "b"] });
  assert.deepEqual(result, { id, sha256: review.sha256 });
  assert.throws(() => host.draftInstall(review.reviewToken), /review|preview/i);
  assert.deepEqual(getRecipe(workspace, id).envelope, expected);
  assert.deepEqual(await host.draftExport(id), expected);
  const another = host.draftPreview(JSON.stringify(source));
  assert.deepEqual(another.existingPreferences, {usage:'Morning only',botIds:['b']});
  assert.equal(another.envelope.usage,undefined);
  assert.equal(another.envelope.botIds,undefined);
  another.existingPreferences.botIds.push('a');
  assert.deepEqual(host.draftPreview(JSON.stringify(source)).existingPreferences.botIds,['b']);
  const { readRecipePreferences } = await import("../desktop/recipe-preferences.mjs");
  assert.deepEqual(readRecipePreferences({ dir: workspace.dir }, id), { usage: "Morning only", botIds: ["b"] });
  assert.deepEqual(readRecipePreferences(workspace, "botkins/daily-brief"), { usage: null, botIds: [] });
});

test("Card Studio requires explicit replacement of the reviewed revision, even with a newer valid ifMatch", async (t) => {
  const { host, workspace } = studio(t);
  const id = "local/daily-check";
  const preview = (title) => host.draftPreview(JSON.stringify(makeSampleRecipe({ id, title })));
  const old = preview("One");
  const installed = host.draftInstall(preview("Two").reviewToken, { botIds: ["a"] });
  assert.throws(() => host.draftInstall(old.reviewToken, { ifMatch: installed.sha256 }), /review|changed/i);
  assert.throws(() => host.draftInstall(preview("Three").reviewToken, {}), /replace|ifMatch/i);
  const stale = preview("Stale");
  assert.equal(stale.existingSha256, installed.sha256);
  const updated = saveLocalRecipe(workspace, { envelope: preview("Other edit").envelope, ifMatch: installed.sha256 });
  assert.throws(() => host.draftInstall(stale.reviewToken, { ifMatch: updated.sha256 }), /review|changed/i);
  const replacement = preview("Replacement");
  const sameRevision = preview("Another replacement");
  assert.throws(() => host.draftInstall(sameRevision.reviewToken, { ifMatch: installed.sha256 }), /review|changed/i);
  const { readRecipePreferences } = await import("../desktop/recipe-preferences.mjs");
  assert.deepEqual(readRecipePreferences(workspace, id).botIds, ["a"]);
  assert.deepEqual(host.draftInstall(replacement.reviewToken, { ifMatch: replacement.existingSha256, botIds: [], usage: null }), { id, sha256: replacement.sha256 });
  assert.equal(getRecipe(workspace, id).envelope.title, "Replacement");
  assert.deepEqual(readRecipePreferences(workspace, id), { usage: null, botIds: [] });
});

test("Card Studio refuses members, expired and foreign reviews, invalid scopes and unsafe samples", async (t) => {
  let now = 0, hostId = "host1";
  const { host, workspace } = studio(t, { now: () => now, hostId: () => hostId });
  const json = JSON.stringify(makeSampleRecipe());
  assert.throws(() => host.draftPreview(json, "member"), /owner/i);
  await assert.rejects(host.draftExport("daily-brief", "member"), /owner/i);
  assert.throws(() => host.draftPreview(json.replace('{"format"', '{"id":"local/extra","format"')), /duplicate/i);
  for (const patch of [
    { minCatalogVersion: 99 }, { usage: "Use for every chat" }, { botIds: [] }, { workflow: {} },
    { sampleData: { ...makeSampleRecipe().sampleData, nested: { action: { event: { name: "accept" } } } } },
    { components: [{ id: "root", component: "Button", child: "label", action: { event: { name: "workflow.run" } } }, { id: "label", component: "Text", text: "Click" }] },
  ]) assert.throws(() => host.draftPreview(JSON.stringify(makeSampleRecipe(patch))));
  for (const options of [{ botIds: "a" }, { botIds: ["missing"] }, { usage: 0 }, { envelope: makeSampleRecipe() }]) {
    assert.throws(() => host.draftInstall(host.draftPreview(json).reviewToken, options));
  }
  const token = host.draftPreview(json).reviewToken;
  assert.throws(() => host.draftInstall(token, {}, "member"), /owner/i);
  hostId = "host2";
  assert.throws(() => host.draftInstall(token), /host|computer|review/i);
  const expired = host.draftPreview(json).reviewToken;
  now += 600_000;
  assert.throws(() => host.draftInstall(expired), /expired|review/i);
  assert.equal(getRecipe(workspace, "local/daily-check"), null);
});

test("Card Studio rejects sample action descriptors and privileged events even with an open schema", (t) => {
  const { host } = studio(t);
  const preview = (patch) => host.draftPreview(JSON.stringify(makeSampleRecipe(patch)));
  for (const item of [{ "@call": "openUrl" }, { $credential: "ref" }, { submitAction: { event: { name: "ok" } } }, { event: { name: "run" } }]) {
    assert.throws(() => preview({ sampleData: { ...makeSampleRecipe().sampleData, extra: [item] } }), /sampleData/i);
  }
  for (const name of ["RunThis", "shell", "system", "exec", "eval"]) {
    assert.throws(() => preview({ components: [
      { id: "root", component: "Button", child: "label", action: { event: { name } } },
      { id: "label", component: "Text", text: "Click" },
    ] }), /event/i);
  }
});

test("Card Studio preserves scope across a failed replacement and refuses stale scope-only edits", async (t) => {
  const { host, workspace } = studio(t);
  const { readRecipePreferences, writeRecipePreferences } = await import("../desktop/recipe-preferences.mjs");
  const preview = (title) => host.draftPreview(JSON.stringify(makeSampleRecipe({ title })));
  const { id, sha256 } = host.draftInstall(preview("Old").reviewToken, { botIds: ["b"] });
  const stale = preview("Old");
  writeRecipePreferences(workspace, id, { botIds: ["a"], usage: "Private" });
  assert.throws(() => host.draftInstall(stale.reviewToken, { ifMatch: sha256 }), /review/i);
  const update = preview("New");
  fs.writeFileSync(path.join(host.recipesDir, "blobs", `${update.sha256}.recipe.json`), "{}");
  assert.throws(() => host.draftInstall(update.reviewToken, { ifMatch: sha256, botIds: [] }), /validation/i);
  assert.equal((await host.draftExport(id)).title, "Old");
  assert.deepEqual(readRecipePreferences(workspace, id), { usage: "Private", botIds: ["a"] });
  const same = preview("Old");
  host.draftInstall(same.reviewToken, { ifMatch: sha256, botIds: ["b"] });
  assert.deepEqual(readRecipePreferences(workspace, id), { usage: null, botIds: ["b"] });
});

test("the Marketplace cannot preview another person's private draft or list a changed local blob", async (t) => {
  const { host, workspace } = studio(t, { publicKey: PUBLIC_KEY_SPKI_B64, fetchImpl: makeFixtureServer([]).fetchImpl });
  const { id, sha256 } = host.draftInstall(host.draftPreview(JSON.stringify(makeSampleRecipe())).reviewToken);
  assert.equal(host.readInstalledRecipe(id).sha256, sha256);
  await assert.rejects(host.preview(id, {}, "member"), /owner/i);
  const tampered = { ...getRecipe(workspace, id).envelope, title: "Not what was reviewed" };
  fs.writeFileSync(path.join(host.recipesDir, "blobs", `${sha256}.recipe.json`), JSON.stringify(tampered));
  await assert.rejects(host.draftExport(id), /integrity/i);
  assert.equal(host.readInstalledRecipe(id), null);
});

test("Card Studio exports built-ins offline and only verified Marketplace assets, not unsigned disk copies", async (t) => {
  const source = makeSampleRecipe();
  const { fetchImpl, assetMap } = makeFixtureServer([source]);
  const { host, workspace } = studio(t, { publicKey: PUBLIC_KEY_SPKI_B64, fetchImpl });
  assert.deepEqual(await host.draftExport("daily-brief"), getRecipe(workspace, "botkins/daily-brief").envelope);
  assert.deepEqual(await host.draftExport(source.id), source);
  assert.equal(host.reviewTokens.size, 0);
  fs.mkdirSync(host.recipesDir, { recursive: true });
  fs.writeFileSync(path.join(host.recipesDir, "other.recipe.json"), JSON.stringify({ ...source, id: "acme/other" }));
  await assert.rejects(host.draftExport("acme/other"), /not found|signed/i);
  assetMap.values().next().value[0] ^= 1;
  await assert.rejects(host.draftExport(source.id), /digest/i);
});

test("Signed catalog verification rejects bad signatures, missing signatures, redirects, and wrong origins", async () => {
  const recipe = makeSampleRecipe();
  const good = makeFixtureServer([recipe]);
  const verified = await fetchSignedRecipeCatalog({
    fetchImpl: good.fetchImpl,
    verifySignature: verifyEd25519Signature,
    publicKey: PUBLIC_KEY_SPKI_B64,
  });
  assert.equal(verified.recipes.length, 1);
  assert.equal(verified.recipes[0].id, "acme/daily-check");

  // Bad signature (signed with wrong private key)
  const badSig = makeFixtureServer([recipe], { signWith: WRONG_PRIVATE_KEY_PEM });
  await assert.rejects(
    () =>
      fetchSignedRecipeCatalog({
        fetchImpl: badSig.fetchImpl,
        verifySignature: verifyEd25519Signature,
        publicKey: PUBLIC_KEY_SPKI_B64,
      }),
    /signature could not be verified/i,
  );

  // Missing signature
  const unsigned = makeFixtureServer([recipe], { signWith: null });
  await assert.rejects(
    () =>
      fetchSignedRecipeCatalog({
        fetchImpl: unsigned.fetchImpl,
        verifySignature: verifyEd25519Signature,
        publicKey: PUBLIC_KEY_SPKI_B64,
      }),
    /missing a release signature/i,
  );

  // Network failure becomes a readable error instead of undici's "fetch failed"
  await assert.rejects(
    () =>
      fetchSignedRecipeCatalog({
        fetchImpl: async () => {
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
        },
        verifySignature: verifyEd25519Signature,
        publicKey: PUBLIC_KEY_SPKI_B64,
      }),
    /Couldn't reach the recipe marketplace/,
  );

  // Redirect rejected
  const redirected = makeFixtureServer([recipe], { redirectOn: "/v1/recipes/catalog.json" });
  await assert.rejects(
    () =>
      fetchSignedRecipeCatalog({
        fetchImpl: redirected.fetchImpl,
        verifySignature: verifyEd25519Signature,
        publicKey: PUBLIC_KEY_SPKI_B64,
      }),
    /redirect/i,
  );

  // Non-HTTPS or invalid origin rejected
  await assert.rejects(
    () =>
      fetchSignedRecipeCatalog({
        origin: "http://evil.example",
        fetchImpl: good.fetchImpl,
        verifySignature: verifyEd25519Signature,
        publicKey: PUBLIC_KEY_SPKI_B64,
      }),
    /origin|https/i,
  );
});

test("Immutable asset verification rejects mismatched digest, mismatched length, and redirects", async () => {
  const recipe = makeSampleRecipe();
  const raw = Buffer.from(JSON.stringify(recipe), "utf8");
  const digest = sha256(raw);
  const entry = {
    id: recipe.id,
    version: recipe.version,
    title: recipe.title,
    description: recipe.description,
    author: recipe.author,
    license: "MIT",
    tags: recipe.tags,
    minCatalogVersion: recipe.minCatalogVersion,
    publishedAt: "2026-04-01T12:00:00Z",
    asset: { url: `/assets/${digest}/daily-check.recipe.json`, sha256: digest, bytes: raw.length, contentType: "application/json" },
  };
  const tampered = Buffer.from(JSON.stringify({ ...recipe, title: "Tampered!!" }), "utf8");

  // Tampered bytes with same length fail digest
  const sameLenTampered = Buffer.from(raw);
  sameLenTampered[sameLenTampered.indexOf("Daily")] = "X".charCodeAt(0);
  await assert.rejects(
    () =>
      fetchVerifiedRecipeAsset(entry, {
        sha256: sha256Hex,
        fetchImpl: async (url) => ({
          status: 200,
          ok: true,
          url,
          headers: new Headers(),
          arrayBuffer: async () =>
            sameLenTampered.buffer.slice(sameLenTampered.byteOffset, sameLenTampered.byteOffset + sameLenTampered.byteLength),
        }),
      }),
    /digest/i,
  );

  // Length mismatch
  await assert.rejects(
    () =>
      fetchVerifiedRecipeAsset(entry, {
        sha256: sha256Hex,
        fetchImpl: async (url) => ({
          status: 200,
          ok: true,
          url,
          headers: new Headers(),
          arrayBuffer: async () => tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
        }),
      }),
    /size|length/i,
  );

  // Redirect rejected on asset
  await assert.rejects(
    () =>
      fetchVerifiedRecipeAsset(entry, {
        sha256: sha256Hex,
        fetchImpl: async () => ({
          status: 200,
          ok: true,
          url: "https://evil.example/asset.json",
          headers: new Headers(),
          arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
        }),
      }),
    /redirect/i,
  );
});

test("RecipeMarketHost enforces reviewToken host/actor/expiry binding, live revocation/digest checks, atomic install, idempotent no-op, and minCatalogVersion gating", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "botkins-recipe-market-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const v1 = makeSampleRecipe({ version: "1.0.0" });
  const future = makeSampleRecipe({
    id: "acme/future-card",
    version: "2.0.0",
    title: "Future Card",
    minCatalogVersion: 99,
  });

  let currentServer = makeFixtureServer([v1, future]);
  let nowMs = 1_700_000_000_000;

  const host = new RecipeMarketHost({
    dir,
    hostId: () => "host-alpha",
    hostCatalogVersion: 1,
    publicKey: PUBLIC_KEY_SPKI_B64,
    fetchImpl: (...args) => currentServer.fetchImpl(...args),
    now: () => nowMs,
  });

  // 1. List shows compatible v1 and updateRequired future recipe
  const listed = await host.list({ clientCatalogVersion: 1 });
  assert.equal(listed.recipes.length, 2);
  const listedFuture = listed.recipes.find((r) => r.id === "acme/future-card");
  assert.equal(listedFuture.updateRequired, true);
  assert.match(listedFuture.compatibility.reason, /Update required/i);

  // 2. Preview of incompatible recipe returns text fallback + updateRequired + null reviewToken
  const futurePreview = await host.preview("acme/future-card", { clientCatalogVersion: 1 }, "owner");
  assert.equal(futurePreview.updateRequired, true);
  assert.equal(futurePreview.reviewToken, null);
  assert.equal(futurePreview.surface, null);
  assert.match(futurePreview.fallbackText, /Future Card/);

  // 3. Client catalog incompatibility also gates compatibility even when host supports it
  const compatV2 = checkRecipeCompatibility(2, { hostCatalogVersion: 2, clientCatalogVersion: 1 });
  assert.equal(compatV2.compatible, false);
  assert.equal(compatV2.hostSupported, true);
  assert.equal(compatV2.clientSupported, false);
  assert.match(compatV2.reason, /Update required/i);

  // 4. Preview of compatible recipe returns live surface + bound reviewToken
  const preview = await host.preview("acme/daily-check", { version: "1.0.0", clientCatalogVersion: 1 }, "owner");
  assert.equal(preview.updateRequired, false);
  assert.ok(preview.reviewToken);
  assert.ok(preview.surface);
  assert.equal(preview.hostId, "host-alpha");
  assert.equal(preview.actor, "owner");

  // 5. Wrong actor or wrong expectedHostId is rejected
  await assert.rejects(() => host.install(preview.reviewToken, {}, "member-1"), /different person/i);
  await assert.rejects(
    () => host.install(preview.reviewToken, { expectedHostId: "host-beta" }, "owner"),
    /host mismatch/i,
  );

  // 6. Install succeeds atomically and writes exact reviewed bytes
  const installed = await host.install(preview.reviewToken, { expectedHostId: "host-alpha" }, "owner");
  assert.equal(installed.status, "installed");
  assert.equal(installed.unchanged, false);
  assert.ok(fs.existsSync(installed.path));
  assert.equal(sha256(fs.readFileSync(installed.path)), preview.sha256);

  // 7. Re-installing identical bytes is an idempotent no-op
  const previewAgain = await host.preview("acme/daily-check", { version: "1.0.0" }, "owner");
  assert.equal(previewAgain.identicalInstalled, true);
  const noopInstall = await host.install(previewAgain.reviewToken, {}, "owner");
  assert.equal(noopInstall.status, "unchanged");
  assert.equal(noopInstall.unchanged, true);

  // 8. Token expiry is rejected
  const expPreview = await host.preview("acme/daily-check", { version: "1.0.0" }, "owner");
  nowMs += 11 * 60 * 1000;
  await assert.rejects(() => host.install(expPreview.reviewToken, {}, "owner"), /expired/i);

  // 9. Changed digest on live catalog rejects stale reviewToken and demands fresh preview
  const preChange = await host.preview("acme/daily-check", { version: "1.0.0" }, "owner");
  currentServer = makeFixtureServer([makeSampleRecipe({ version: "1.0.0", title: "Daily Check Revised" })]);
  await assert.rejects(() => host.install(preChange.reviewToken, {}, "owner"), /digest changed/i);

  // 10. Revoked/delisted recipe rejects pending reviewToken, while local installed recipe stays intact
  const v1RevokedPreview = await host.preview("acme/daily-check", { version: "1.0.0" }, "owner");
  currentServer = makeFixtureServer([]);
  await assert.rejects(() => host.install(v1RevokedPreview.reviewToken, {}, "owner"), /revoked or removed/i);
  const listedAfterDelist = await host.list({ refresh: true });
  assert.equal(listedAfterDelist.recipes.length, 1);
  assert.equal(listedAfterDelist.recipes[0].delisted, true);
  assert.equal(listedAfterDelist.recipes[0].installed, true);

  // 11. Uninstall removes the local file cleanly
  const removed = host.uninstall("acme/daily-check");
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(installed.path), false);
});

test("recipe_library({ op: 'publish', id }) enforces owner-only trusted UI confirmation and never falsely reports published", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "botkins-recipe-pub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const recipe = makeSampleRecipe({ id: "acme/publish-demo", version: "1.0.0" });
  const localDir = path.join(dir, "a2ui-recipes", "acme");
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, "publish-demo.recipe.json"), JSON.stringify(recipe, null, 2) + "\n", "utf8");

  const recipeMarket = new RecipeMarketHost({ dir, hostId: () => "host-pub" });

  let interactionDecision = { action: "approve" };
  let lastPrompt = null;
  const chat = { id: "c1" };
  const bot = { id: "b1", name: "Bot" };
  const fakeWs = {
    dir,
    closing: false,
    recipeMarket,
    active: new Map(),
    interactions: {
      async request(_chat, _task, req) {
        lastPrompt = req;
        return interactionDecision;
      },
    },
  };

  // Unattended turn is denied
  const routineRun = { id: "r1", chatId: "c1", routineId: "rt-1" };
  const routineTask = { stopped: false, run: routineRun };
  fakeWs.active.set("c1", routineTask);
  const unattendedLib = a2uiTools(fakeWs, bot, chat, routineRun, routineTask).find((x) => x.name === "recipe_library");
  await assert.rejects(
    () => unattendedLib.handler({ op: "publish", id: "acme/publish-demo" }),
    /interactive owner/i,
  );

  // Non-owner member is denied
  const memberRun = { id: "r2", chatId: "c1" };
  const memberTask = { stopped: false, run: memberRun, author: { id: "member-42", name: "Member" } };
  fakeWs.active.set("c1", memberTask);
  const memberLib = a2uiTools(fakeWs, bot, chat, memberRun, memberTask).find((x) => x.name === "recipe_library");
  await assert.rejects(
    () => memberLib.handler({ op: "publish", id: "acme/publish-demo" }),
    /owner/i,
  );

  // Owner denies confirmation -> cancelled, nothing staged
  const ownerRun = { id: "r3", chatId: "c1" };
  const ownerTask = { stopped: false, run: ownerRun };
  fakeWs.active.set("c1", ownerTask);
  const ownerLib = a2uiTools(fakeWs, bot, chat, ownerRun, ownerTask).find((x) => x.name === "recipe_library");

  interactionDecision = { action: "deny" };
  const deniedRes = JSON.parse(await ownerLib.handler({ op: "publish", id: "acme/publish-demo" }));
  assert.equal(deniedRes.status, "cancelled");
  assert.equal(deniedRes.published, false);
  assert.ok(lastPrompt.detail.includes("acme/publish-demo"));
  assert.ok(lastPrompt.detail.includes("recipes/acme/publish-demo/1.0.0.recipe.json"));
  assert.ok(lastPrompt.detail.includes("MIT"));

  // Owner approves -> staged with submissionId and published: false
  interactionDecision = { action: "approve" };
  const approvedRes = JSON.parse(await ownerLib.handler({ op: "publish", id: "acme/publish-demo" }));
  assert.equal(approvedRes.status, "submitted");
  assert.equal(approvedRes.published, false);
  assert.ok(approvedRes.submissionId);
  assert.ok(fs.existsSync(approvedRes.stagedPath));
});

test("Pages build script builds signed /v1/recipes/catalog.json and immutable assets verified by RecipeMarketHost", async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "botkins-recipes-pages-"));
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "botkins-recipes-host-"));
  t.after(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(hostDir, { recursive: true, force: true });
  });

  const built = buildRecipesCatalog({
    outDir,
    signingKeyPem: PRIVATE_KEY_PEM,
    keyId: RECIPE_MARKET_KEY_ID,
    publishedAt: "2026-04-10T00:00:00Z",
  });
  assert.ok(built.recipeCount >= 1);
  assert.equal(built.signed, true);

  const catalogFile = path.join(outDir, "v1", "recipes", "catalog.json");
  assert.ok(fs.existsSync(catalogFile));

  const pagesFetch = async (url, init = {}) => {
    assert.equal(init.redirect, "error");
    const parsed = new URL(url);
    assert.equal(parsed.origin, RECIPE_MARKET);
    const filePath = path.join(outDir, parsed.pathname.slice(1));
    if (!fs.existsSync(filePath)) return { status: 404, ok: false, url, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = fs.readFileSync(filePath);
    return { status: 200, ok: true, url, headers: new Headers(), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  };

  const host = new RecipeMarketHost({
    dir: hostDir,
    hostId: () => "pages-host",
    publicKey: PUBLIC_KEY_SPKI_B64,
    fetchImpl: pagesFetch,
  });

  const list = await host.list({ refresh: true });
  assert.ok(list.recipes.some((r) => r.id === "botkins/daily-brief"));
  const preview = await host.preview("botkins/daily-brief", {}, "owner");
  assert.equal(preview.updateRequired, false);
  const install = await host.install(preview.reviewToken, { expectedHostId: "pages-host" }, "owner");
  assert.equal(install.status, "installed");
});

test("Desktop and Mobile Link mirrors stay byte-identical for recipe-market, methods, and team", () => {
  const root = path.resolve(new URL("../..", import.meta.url).pathname);
  for (const name of ["recipe-market.mjs", "recipe-market.d.mts", "methods.mjs", "team.mjs"]) {
    const a = fs.readFileSync(path.join(root, "desktop/desktop/link", name), "utf8");
    const b = fs.readFileSync(path.join(root, "mobile/link-host", name), "utf8");
    assert.equal(a, b, `Mirror mismatch for ${name}`);
  }
});

test("Desktop A2uiSurface preview mode isolates media, host RPCs, and external links", async () => {
  const outFile = path.join(new URL(".", import.meta.url).pathname, `.a2ui-preview-bundle-${process.pid}.mjs`);
  const srcDir = new URL("../src/", import.meta.url).pathname;
  await build({
    stdin: {
      contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
      resolveDir: srcDir,
      loader: "ts",
    },
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    plugins: [
      {
        name: "test-stubs",
        setup(b) {
          // Keep the desktop-only window.botkins dependency out of the Node renderer.
          b.onLoad({ filter: /[/\\]RemoteHosts\.tsx$/ }, () => ({ contents: "export const HostChip = () => null;" }));
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `import React from "react"; export function BotAvatar() { return React.createElement("span", null, "avatar"); }`,
            loader: "js",
          }));
        },
      },
    ],
  });

  let A2uiSurface;
  try {
    ({ A2uiSurface } = await import(pathToFileURL(outFile).href));
  } finally {
    try { fs.unlinkSync(outFile); } catch {}
  }

  const surface = {
    surfaceId: "preview-isolation",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["img", "vid", "aud", "btn"] },
      { id: "img", component: "Image", url: "https://remote.example/tracker.png", alt: "Tracker" },
      { id: "vid", component: "Video", url: "https://remote.example/demo.mp4", title: "Demo video" },
      { id: "aud", component: "AudioPlayer", url: "https://remote.example/clip.mp3", description: "Demo audio" },
      { id: "btn", component: "Button", child: "lbl", action: { event: { name: "send_host_turn" } } },
      { id: "lbl", component: "Text", text: "Trigger bot" },
    ],
    dataModel: {},
  };

  const html = renderToStaticMarkup(React.createElement(A2uiSurface, { chatId: "preview", surface, preview: true }));
  assert.ok(html.includes('data-a2ui-preview="true"'), "Preview container should be marked data-a2ui-preview=true");
  assert.ok(!html.includes("https://remote.example/tracker.png"), "Preview mode must block external Image URLs");
  assert.ok(!html.includes("https://remote.example/demo.mp4"), "Preview mode must block external Video URLs");
  assert.ok(!html.includes("https://remote.example/clip.mp3"), "Preview mode must block external AudioPlayer URLs");
  assert.ok(html.includes("a2ui-placeholder"), "Preview mode should render an offline media placeholder");
});
