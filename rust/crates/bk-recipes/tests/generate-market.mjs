// Vectors for link/recipe-market.mjs: the market's own recipe checks, its catalog and asset rules, and previews.
import { createPrivateKey, createPublicKey } from "node:crypto";
import * as market from "../../../../desktop/desktop/link/recipe-market.mjs";
import { sha256Hex, signRecipeCatalog, verifyEd25519Signature } from "../../../../desktop/desktop/recipe-market-host.mjs";
import { GENERAL, STUDIO, TEXTS } from "./generate-recipes.mjs";
import { BASES, apply, base, draft, hash, section, write } from "./lib.mjs";

/** The key tests sign catalogs with: a fixed seed, so the answers stay the same. */
export const SEED = Buffer.alloc(32, 7);
export const testKey = () => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), SEED]), format: "der", type: "pkcs8" });
export const testPublicKey = () => createPublicKey(testKey()).export({ type: "spki", format: "der" }).toString("base64");

/** A card without the moment it was made at. */
const untimed = ({ createdAt, updatedAt, ...rest }) => rest;

const MARKET_ONLY = [
  [["set", "/author/name", "x".repeat(81)]], [["set", "/author/id", "Bad_ID"]], [["set", "/tags", ["a", "a"]]], [["set", "/minCatalogVersion", 7]], [["set", "/minCatalogVersion", 2]],
  [["set", "/version", "1.0.0-beta_1"]], [["set", "/version", "1.0.0-beta.1+x.y"]], [["set", "/components/1/component", "Image"]], [["set", "/components/1/component", "FutureThing"]],
  [["set", "/components/1/text", "<meta http-equiv=x>"]], [["set", "/components/1/text", "<base href=x>"]], [["set", "/components/1/text", "onclick=x"]], [["set", "/components/2/action/event/name", "EXEC"]],
  [["set", "/components/2/action/event/name", "shell"]], [["set", "/components/1/allowMembers", true]], [["set", "/components/1/allowedCallers", "x"]],
  [["set", "/sampleData/show", "yes"]], [["set", "/sampleData/event", { name: "x" }]], [["set", "/sampleData/functionCall", [1]]], [["set", "/sampleData/sendDataModel", true]],
  [["set", "/dataSchema/properties/show/format", "date"]], [["set", "/dataSchema/properties/show", { type: "string", enum: [] }]], [["set", "/dataSchema/properties", { show: { type: "array" } }]],
  [["set", "/dataSchema/additionalProperties", false], ["set", "/sampleData/extra", 1]],
  [["set", "/dataSchema/properties/n", { type: "integer", minimum: 2, maximum: 4 }], ["set", "/sampleData/n", 1.5]], [["set", "/dataSchema/properties/n", { type: "integer", minimum: 2, maximum: 4 }], ["set", "/sampleData/n", 9]],
  [["set", "/dataSchema/properties/s", { type: "string", minLength: 3, maxLength: 5, format: "uri" }], ["set", "/sampleData/s", "ab"]],
  [["set", "/dataSchema/properties/s", { type: "string", minLength: 3, maxLength: 5, format: "uri" }], ["set", "/sampleData/s", "https://x.io"]],
  [["set", "/dataSchema/properties/s", { type: "string", enum: ["a", "b"], format: "date-time" }], ["set", "/sampleData/s", "c"]],
  [["set", "/dataSchema/properties/s", { type: "string", format: "date" }], ["set", "/sampleData/s", "2024-1-1"]],
  [["set", "/dataSchema/properties/l", { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3 }], ["set", "/sampleData/l", ["a"]]],
  [["set", "/dataSchema/properties/l", { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3 }], ["set", "/sampleData/l", ["a", "b", "c", "d"]]],
  [["set", "/dataSchema/properties/l", { type: "array" }]],
];

const URLS = ["https://example.org", "http://example.org", "https://user@example.org", "https://localhost", "https://a.local", "https://a.internal", "https://127.0.0.1/x", "https://127.1/", "https://10.1.2.3", "https://192.168.1.1", "https://172.16.0.1", "https://172.32.0.1", "https://169.254.1.1", "https://0.0.0.0", "https://[::1]/", "https://[fe80::1]/", "https://[fd00::1]/", "https://fc.example.org", "https://fd.example.org", "https://EXAMPLE.org", "not a url", "", "   ", 5, null, "https://example.org:8443/a?b#c", "https:example.org", "https://münchen.de", "https://localhost./", "https://xn--mnchen-3ya.de"];

section("market-validate", () => {
  const out = [];
  const run = (spec) => {
    const recipe = spec.b ? apply(base(spec.b), spec.o) : null;
    const input = spec.big ? `{"a":"${"a".repeat(spec.big)}"}` : spec.raw ?? (spec.text ? JSON.stringify(recipe) : recipe);
    const options = {};
    if (spec.current !== undefined) options.currentCatalogVersion = spec.current;
    if (spec.stored) options.stored = true;
    let result;
    try { result = market.validateMarketplaceRecipe(input, options); } catch (error) { result = { thrown: String(error?.message) }; }
    out.push({ ...spec, e: result.thrown ?? result.errors.map((e) => [e.path, e.message]), ok: result.valid ?? false, c: result.compatible ?? null, h: result.recipe ? hash(result.recipe) : null });
  };
  for (const b of BASES) {
    const mutations = b === "draft" ? [...GENERAL, ...STUDIO, ...MARKET_ONLY] : [...GENERAL.filter((_, i) => i % 6 === b.length % 6 || i < 2), ...MARKET_ONLY.filter((_, i) => i % 6 === b.length % 6)];
    for (const o of mutations) run({ b, o, text: b.length % 2 === 0 });
  }
  for (const b of BASES) for (const current of [1, 2, 3, 4]) run({ b, o: [], current });
  run({ b: "draft", o: [["set", "/minCatalogVersion", 9], ["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]], current: 3 });
  run({ b: "draft", o: [["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]], stored: true, text: true });
  run({ b: "draft", o: [["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]], text: true });
  for (const raw of [...TEXTS, 5, null, [], "[]"]) run({ raw });
  run({ big: 100000 });
  run({ raw: '{"a":1,"a":2,"__proto__":{"x":1}}' });
  run({ raw: '{"a":{"b":1,"b":2},"c":[{"d":1,"d":2}]}' });
  out.push({ kind: "urls", cases: URLS.map((u) => [u, market.isSafePublicHttpsUrl(u)]) });
  out.push({ kind: "compat", cases: [[undefined, {}], [3, {}], [4, {}], [0, {}], [1.5, {}], [2, { hostCatalogVersion: 1 }], [2, { clientCatalogVersion: 1 }], [5, { hostCatalogVersion: 4, clientCatalogVersion: 2 }], [2, { hostCatalogVersion: 0, clientCatalogVersion: 2.5 }], [3, { hostCatalogVersion: "9" }]].map(([m, o]) => [m ?? null, o, market.checkRecipeCompatibility(m, o)]) });
  write("market-validate", out);
});

section("market-preview", () => {
  const out = [];
  const run = (b, o, opts = {}) => {
    const recipe = apply(base(b), o);
    let result;
    try {
      const r = market.expandRecipeToPreviewSurface(recipe, opts);
      result = { ok: { surface: r.surface ? hash(untimed(r.surface)) : null, updateRequired: r.updateRequired, compatibility: r.compatibility, fallbackText: r.fallbackText, surfaceId: r.surface?.surfaceId } };
    } catch (error) { result = { err: String(error?.message) }; }
    out.push({ b, o, opts, ...result });
  };
  for (const b of BASES) {
    run(b, []);
    run(b, [["set", "/minCatalogVersion", 5]]);
    run(b, [["set", "/minCatalogVersion", 2]], { clientCatalogVersion: 1, surfaceId: "x" });
  }
  run("draft", [["del", "/studio"]]);
  run("draft", [["set", "/sampleData", { show: true }]]);
  run("draft", [["set", "/studio/conditions/0/op", "equals"]]);
  run("draft", [["set", "/components/0/children", ["ghost"]]]);
  run("draft", [["del", "/sampleData"]]);
  run("draft", [["set", "/sampleData", null]]);
  run("draft", [["set", "/id", "local/ids"], ["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]], { stored: true });
  write("market-preview", out);
});

const asset = (recipe) => { const text = JSON.stringify(recipe); const bytes = Buffer.from(text); return { text, sha: sha256Hex(bytes), bytes: bytes.length }; };
const ENTRY = (recipe, a, extra = {}) => ({
  id: recipe.id, version: recipe.version, title: recipe.title, description: recipe.description, author: { id: "acme", name: "Acme" }, tags: recipe.tags, minCatalogVersion: recipe.minCatalogVersion,
  license: "MIT", publishedAt: "2025-01-01T00:00:00Z", asset: { url: `/assets/${a.sha}/${recipe.id.split("/")[1]}.recipe.json`, sha256: a.sha, bytes: a.bytes, contentType: "application/json" }, ...extra,
});

section("market-entries", async () => {
  const out = [];
  const recipe = { ...draft(), id: "acme/parcel", author: { id: "acme", name: "Acme" } };
  const a = asset(recipe);
  const good = ENTRY(recipe, a);
  const cases = [
    {}, { id: "Bad" }, { id: 5 }, { version: "1.0" }, { version: "1.0.0-a_b" }, { title: "  " }, { title: "x".repeat(121) }, { description: "" }, { description: "d".repeat(501) },
    { author: null }, { author: { id: "BAD", name: "n" } }, { author: { id: "ok", name: " " } }, { author: { id: "ok", name: "n".repeat(81) } },
    { tags: ["A"] }, { tags: "x" }, { tags: new Array(13).fill("t") }, { minCatalogVersion: 0 }, { minCatalogVersion: 1.5 }, { license: "bad license" }, { license: "Apache-2.0" }, { license: 5 },
    { publishedAt: 5 }, { revoked: true }, { revoked: "yes" }, { asset: null }, { asset: { ...good.asset, sha256: "XYZ" } }, { asset: { ...good.asset, bytes: 0 } }, { asset: { ...good.asset, bytes: 98305 } },
    { asset: { ...good.asset, bytes: 1.5 } }, { asset: { ...good.asset, url: "/assets/x/parcel.recipe.json" } }, { asset: { ...good.asset, contentType: 5 } }, { asset: { ...good.asset, contentType: undefined } },
    { title: "  Padded  ", author: { id: "ok", name: "  Pad  " } },
  ];
  for (const extra of cases) {
    let result;
    try { result = { ok: market.validateCatalogRecipeEntry({ ...good, ...extra }) }; } catch (error) { result = { err: String(error?.message) }; }
    out.push({ extra: JSON.parse(JSON.stringify(extra)), ...result });
  }
  out.push({ extra: "notobject", ...(() => { try { return { ok: market.validateCatalogRecipeEntry(5) }; } catch (e) { return { err: e.message }; } })() });
  out.push({ kind: "descriptor", cases: [[good.asset, "parcel"], [good.asset, "other"], [null, "x"], [{ ...good.asset, bytes: "5" }, "parcel"]].map(([d, slug]) => { try { return [d, slug, { ok: market.validateRecipeAssetDescriptor(d, slug) }]; } catch (e) { return [d, slug, { err: e.message }]; } }) });
  out.push({ kind: "payload", cases: [{ b: 1, a: [{ z: 1, y: 2 }], signature: "s" }, { signature: "s" }].map((c) => [c, market.canonicalCatalogPayload(c)]), notObject: (() => { try { market.canonicalCatalogPayload(5); } catch (e) { return e.message; } })() });
  // The review bundle.
  const bundles = [];
  for (const [b, o, opts] of [["draft", [], {}], ["draft", [], { license: "Apache-2.0", destination: "elsewhere" }], ["draft", [], { license: "bad license" }], ["draft", [["del", "/title"]], {}], ["contact-card", [], {}], ["daily-brief", [], { currentCatalogVersion: 1 }]]) {
    let result;
    try { const bundle = await market.buildRecipePublishReviewBundle(apply(base(b), o), { sha256: async (bytes) => sha256Hex(bytes), ...opts });
    result = { ok: { ...bundle, publicJson: hash(bundle.publicJson), componentText: hash(bundle.componentText), sampleData: hash(bundle.sampleData) } }; } catch (error) { result = { err: String(error?.message) }; }
    bundles.push({ b, o, opts, ...result });
  }
  out.push({ kind: "bundles", cases: bundles });
  write("market-entries", out);
});
