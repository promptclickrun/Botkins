// Vectors for link/recipe-drafts.mjs, recipe-link.mjs, recipe-agent.mjs (its pure parts) and recipe-market-host.mjs:
// the draft checks, a run of reviews, and a run of market calls against a fake market, each answer written down.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RecipeMarketHost, signRecipeCatalog } from "../../../../desktop/desktop/recipe-market-host.mjs";
import { checkedRecipe, manualRecipeWorkflow, recipeButtons, recipeDraftArgs, RecipeDraftReviews, recipePreferences } from "../../../../desktop/desktop/link/recipe-drafts.mjs";
import { recipeLinkFrom, studioLink, studioPreview } from "../../../../desktop/desktop/recipe-link.mjs";
import { checkRecipeEvents } from "../../../../desktop/desktop/recipe-agent.mjs";
import { computeRecipeDigest } from "../../../../desktop/desktop/a2ui-recipes.mjs";
import { canonicalRecipeJson } from "../../../../desktop/desktop/link/a2ui-recipe.mjs";
import { SEED, testKey, testPublicKey } from "./generate-market.mjs";
import { BASES, apply, base, draft, hash, section, write } from "./lib.mjs";

const NOW = 1_700_000_000_000;
const untimed = ({ createdAt, updatedAt, ...rest }) => rest;
const attempt = (fn) => { try { return { ok: fn() }; } catch (error) { return { err: String(error?.message) }; } };
const attemptAsync = async (fn) => { try { return { ok: await fn() }; } catch (error) { return { err: String(error?.message) }; } };
const recipeOf = (spec) => spec === undefined ? undefined : (typeof spec === "object" && spec !== null && spec.b ? apply(base(spec.b), spec.o) : spec);

const WORKFLOWS = [
  { id: "w1", name: "Notify", enabled: true, updatedAt: 5, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: { inputs: [] } }] },
  { id: "w2", name: "Paused", enabled: false, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual" }] },
  { id: "w3", name: "Asks", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "x", required: true }] } }] },
  { id: "w4", name: "Optional", enabled: true, updatedAt: "x", nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: { inputs: [{ name: "x" }] } }] },
  { id: "w5", name: "Timer", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "schedule" }] },
  { id: "bad id", name: "Bad", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual" }] },
  { id: "w7", name: "  ", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual" }] },
  { id: "w8", name: "Hid\u200bden", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual" }] },
  { id: "w9", name: "No id", enabled: true, nodes: [{ kind: "trigger", triggerKind: "manual" }] },
  { id: "w10", name: "Inputs object", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: { inputs: {} } }] },
  { id: "w11", name: "Null inputs", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: { inputs: null } }] },
  { id: "w12", name: "No nodes", enabled: true }, { id: 5, name: "n", enabled: true, nodes: [] }, { id: "w13", name: 5, enabled: true, nodes: [] }, null, 5, "x", { id: "w14", name: "Truthy", enabled: "true", nodes: [] },
  { id: "w15", name: "Numeric trigger id", enabled: true, updatedAt: 9, nodes: [null, { id: "t2", kind: "trigger", triggerKind: "manual" }] },
];

/** A long text (or list) the golden file only describes: the same words are made again by whoever reads it. */
const R = (ch, count, list) => ({ __rep: [ch, count, list === true] });
const expand = (value) => {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if (value.__rep) { const [ch, count, list] = value.__rep; return list ? new Array(count).fill(ch) : ch.repeat(count); }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  }
  return value;
};

const DRAFT_ARGS = [
  ["market.recipeDraftPreview", ["{}"]], ["market.recipeDraftPreview", ["  "]], ["market.recipeDraftPreview", [5]], ["market.recipeDraftPreview", ["{}", "x"]], ["market.recipeDraftPreview", [R("x", 98305)]],
  ["market.recipeDraftPreview", [R("é", 49153)]], ["market.recipeDraftPreview", []],
  ["market.recipeDraftExport", ["local/parcel"]], ["market.recipeDraftExport", ["daily-brief"]], ["market.recipeDraftExport", ["Bad Id"]], ["market.recipeDraftExport", [5]], ["market.recipeDraftExport", ["a", "b"]],
  ["market.recipeDraftExport", ["x/y/z"]], ["market.recipeDraftExport", ["UPPER"]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32)]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(31)]], ["market.recipeDraftInstall", [5]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), {}, 1]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), null]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), []]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { x: 1 }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { usage: " hi ", botIds: ["b", "b", "c"] }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { usage: 5 }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { usage: R("x", 2001) }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { usage: "a\u0000b" }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { botIds: "b" }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { botIds: ["bad id"] }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { botIds: null }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { botIds: R("b", 257, true) }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { ifMatch: "a".repeat(64) }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { ifMatch: "A".repeat(64) }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { ifMatch: null }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { ifMatch: "" }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: { source: "s", event: "e", workflowId: "w" } }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: { source: "s", event: "e" } }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: { source: "s", event: "e", workflowId: "w", more: 1 } }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: { source: "s", event: "", workflowId: "w" } }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: { source: "s", event: "e".repeat(129), workflowId: "w" } }]], ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: null }]],
  ["market.recipeDraftInstall", ["draft_" + "a".repeat(32), { workflow: [1, 2, 3] }]], ["market.nope", []],
];

const CHECKED = [
  { b: "draft", o: [] }, { b: "draft", o: [["set", "/minCatalogVersion", 9]] }, { b: "draft", o: [["set", "/sampleData/event", { name: "x" }]] }, { b: "draft", o: [["set", "/sampleData/onAction", { a: 1 }]] },
  { b: "draft", o: [["set", "/sampleData/show", false], ["set", "/dataSchema/properties/o", { type: "object" }], ["set", "/sampleData/o", { "@call": 1 }]] },
  { b: "draft", o: [["set", "/dataSchema/properties/o", { type: "object" }], ["set", "/sampleData/o", { "$credential": "k" }]] },
  { b: "draft", o: [["set", "/components/2/action/event/name", "exec_it"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "Shell"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "system.x"]] },
  { b: "draft", o: [["set", "/components/2/action/event/name", "eval"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "evaluate"]] },
  { b: "draft", o: [["set", "/components/2/action/event/context/x", { "$credential": "k" }]] }, { b: "draft", o: [["del", "/title"]] }, { b: "draft", o: [["set", "/id", "acme/x"]] },
  { b: "contact-card", o: [] }, { b: "daily-brief", o: [] }, { raw: "not json" }, { raw: "{}" },
];
const CATALOG_VERSIONS = [1, 3, 4];

const BUTTON_CASES = [
  { b: "draft", o: [] }, { b: "draft", o: [], state: "done" }, { b: "draft", o: [], state: "ghost" }, { b: "draft", o: [["del", "/studio"]] }, { b: "draft", o: [["set", "/components/2/disabled", true]] },
  { b: "draft", o: [["set", "/components/2/action/event/name", "payment_go"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "goal_letter_mark_read"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "paymentx"]] },
  { b: "draft", o: [["set", "/components/2/action/event/name", "Upper"]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "a".repeat(128)]] }, { b: "draft", o: [["set", "/components/2/action/event/name", "a".repeat(129)]] },
  { b: "draft", o: [["set", "/studio/transitions", []]] }, { b: "draft", o: [["set", "/components/0/children", ["status", "info"]]] }, { b: "draft", o: [["set", "/components/3/child", "submit"], ["set", "/components/0/children", ["details"]]] },
  { b: "draft", o: [["push", "/components", { id: "modal", component: "Modal", trigger: "submit", content: "info" }]] },
  { b: "contact-card", o: [] }, { b: "daily-brief", o: [] }, { b: "flight-status", o: [] }, { b: "trip-day", o: [] }, { b: "track-list", o: [] }, { b: "recipe-card", o: [] },
];

section("drafts", async () => {
  const out = [];
  out.push({ kind: "buttons", cases: BUTTON_CASES.map((spec) => { const recipe = apply(base(spec.b), spec.o); return [spec, attempt(() => recipeButtons(recipe, recipe.sampleData, spec.state))]; }) });
  out.push({ kind: "workflows", cases: WORKFLOWS.map((wf) => [wf, attempt(() => manualRecipeWorkflow(wf) ?? null)]) });
  out.push({ kind: "args", cases: DRAFT_ARGS.map(([method, args]) => [method, args, attempt(() => recipeDraftArgs(method, expand(args)))]) });
  out.push({ kind: "prefs", cases: [{}, { usage: " a " }, { usage: "" }, { usage: null }, { usage: 5 }, { usage: "a\0" }, { botIds: [] }, { botIds: ["a", "a"] }, { botIds: [5] }, { botIds: "a" }, { botIds: null }, { usage: "  \t ", botIds: ["x.y-z_1"] }, { botIds: ["é"] }].map((o) => [o, attempt(() => recipePreferences(o))]) });
  out.push({ kind: "checked", cases: CHECKED.flatMap((spec) => CATALOG_VERSIONS.filter((v) => v === 4 || spec.b === "draft" && spec.o?.length === 0 || v === 3).map((v) => {
    const input = spec.raw ?? apply(base(spec.b), spec.o);
    return [spec, v, attempt(() => hash(checkedRecipe(input, v)))];
  })) });
  out.push({ kind: "events", cases: [
    [{ x: { event: { name: "ok" } } }], [{ x: { event: { name: "workflow_x" } } }], [{ x: { event: { name: "Mixed" } } }], [{ x: { event: {} } }], [{ x: { event: { name: 5 } } }], [{ x: { event: "str" } }],
    [[{ event: { name: "dispatch_it" } }]], [[{ event: { name: "dispatch" } }]], [[{ event: { name: "dispatcher" } }]], [{ x: { context: { event: { name: "BAD" } } } }], [{ x: { event: { name: "a", context: { event: { name: "BAD" } } } } }],
    [{ x: { y: [{ event: { name: "resume.now" } }] } }], [{ x: { y: [{ event: { name: "trigger_x" } }] } }], [{ x: { y: [{ event: { name: "payment" } }] } }], [{ x: { y: [{ event: { name: "goal_letter_mark_read" } }] } }],
    [null], [5], ["x"], [[]], [{ event: { name: "a".repeat(128) } }], [{ event: { name: "a".repeat(129) } }], [{ event: { name: "1a" } }], [{ event: { name: "a b" } }],
  ].map(([components]) => [components, attempt(() => { checkRecipeEvents(components); return true; })]) });

  // A run of reviews.
  const scenarios = [];
  const run = (steps) => {
    const clock = { now: NOW };
    const store = { current: new Map(), workflows: WORKFLOWS.slice(0, 5), bots: ["b1", "b2"], host: "h1" };
    const reviews = new RecipeDraftReviews({
      hostId: () => store.host, now: () => clock.now, catalogVersion: 3,
      bots: () => store.bots.map((id) => ({ id })),
      workflows: store.noWorkflows ? undefined : () => store.workflows,
      current: (id) => store.current.get(id) ?? null,
    });
    const tokens = [];
    const clean = (value) => JSON.parse(JSON.stringify(value ?? null, (key, v) => (key === "reviewToken" || key === "grant") && typeof v === "string" ? `<${key}>` : v));
    const results = [];
    for (const spec of steps) {
      let result;
      if (spec.op === "preview") {
        const input = typeof spec.recipe === "string" ? spec.recipe : JSON.stringify(recipeOf(spec.recipe));
        result = attempt(() => { const r = reviews.preview(input, { agent: spec.agent }); tokens.push(r.reviewToken); return { ...r, envelope: hash(r.envelope), reviewToken: r.reviewToken }; });
      } else if (spec.op === "take") {
        const token = spec.token === undefined ? tokens[tokens.length - 1] : spec.token === "@first" ? tokens[0] : spec.token;
        result = attempt(() => { const r = reviews.take(token, spec.options); return { ...r, envelope: hash(r.envelope) }; });
      } else if (spec.op === "current") { store.current.set(spec.id, spec.value); result = { ok: null }; }
      else if (spec.op === "advance") { clock.now += spec.ms; result = { ok: null }; }
      else if (spec.op === "host") { store.host = spec.id; result = { ok: null }; }
      else if (spec.op === "workflows") { store.workflows = spec.list; result = { ok: null }; }
      else throw new Error(spec.op);
      results.push([spec, clean(result)]);
    }
    scenarios.push(results);
  };
  const parcel = { b: "draft", o: [] };
    run([
    { op: "preview", recipe: parcel }, { op: "take", options: {} }, { op: "take", options: {} },
    { op: "preview", recipe: { b: "draft", o: [["set", "/id", "acme/other"], ["set", "/author", { id: "acme", name: "Acme" }]] } }, { op: "take", options: { usage: " use it ", botIds: ["b1", "b1"] } },
    { op: "preview", recipe: parcel, agent: true },
    { op: "preview", recipe: parcel }, { op: "take", options: { botIds: ["nope"] } },
    { op: "preview", recipe: parcel }, { op: "take", options: { workflow: { source: "submit", event: "receive", workflowId: "w1" } } },
    { op: "preview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "take", options: { workflow: { source: "submit", event: "receive", workflowId: "w1" } } },
    { op: "preview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "take", options: { workflow: { source: "submit", event: "receive", workflowId: "w2" } } },
    { op: "preview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "workflows", list: WORKFLOWS.slice(0, 1).map((w) => ({ ...w, updatedAt: 6 })) }, { op: "take", options: { workflow: { source: "submit", event: "receive", workflowId: "w1" } } },
    { op: "workflows", list: WORKFLOWS.slice(0, 5) },
    { op: "preview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "take", options: { usage: "x", botIds: ["b2"], workflow: { source: "submit", event: "receive", workflowId: "w1" } } },
    { op: "preview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "take", options: { workflow: { source: "nope", event: "receive", workflowId: "w1" } } },
    { op: "preview", recipe: parcel }, { op: "advance", ms: 600000 }, { op: "take", options: {} },
    { op: "preview", recipe: parcel }, { op: "host", id: "h2" }, { op: "take", options: {} }, { op: "host", id: "h1" },
    { op: "preview", recipe: parcel }, { op: "take", token: "draft_" + "z".repeat(32), options: {} }, { op: "take", token: "nonsense", options: {} },
    { op: "preview", recipe: "{}" }, { op: "preview", recipe: "   " }, { op: "preview", recipe: { b: "draft", o: [["set", "/minCatalogVersion", 9]] } },
    { op: "preview", recipe: { b: "draft", o: [["set", "/id", "acme/zzz"], ["set", "/author", { id: "acme", name: "Acme" }], ["set", "/components/1/text", "x"]] } },
  ]);
  const current = { sha256: "a".repeat(64), preferences: { usage: "old", botIds: ["b2"] } };
  const withBinding = { sha256: "a".repeat(64), preferences: { usage: "old", botIds: ["b2"], binding: { source: "submit", event: "receive", workflowId: "w1", revision: "r", sha256: "s", grant: "g" } } };
  run([
    { op: "current", id: "local/parcel", value: current }, { op: "preview", recipe: parcel }, { op: "take", options: {} }, { op: "take", options: { ifMatch: "a".repeat(64) } },
    { op: "preview", recipe: parcel }, { op: "take", options: { ifMatch: "b".repeat(64) } },
    { op: "preview", recipe: parcel }, { op: "current", id: "local/parcel", value: { ...current, sha256: "c".repeat(64) } }, { op: "take", options: { ifMatch: "a".repeat(64) } },
    { op: "preview", recipe: parcel, agent: true }, { op: "preview", recipe: parcel }, { op: "take", options: { ifMatch: "c".repeat(64), usage: "u" } },
    { op: "current", id: "local/parcel", value: withBinding }, { op: "preview", recipe: parcel, agent: true }, { op: "preview", recipe: parcel },
    { op: "current", id: "local/parcel", value: null }, { op: "preview", recipe: parcel }, { op: "take", options: {} },
  ]);
  out.push({ kind: "reviews", scenarios });

  // Studio links.
  const b64 = (text) => Buffer.from(text).toString("base64url");
  const recipe = JSON.stringify(draft());
  const links = [
    `botkins://recipe/import#${b64(recipe)}`, `botkins://recipe/design#${b64(JSON.stringify({ prompt: "make it", recipe: draft() }))}`, `botkins://recipe/design#${b64(JSON.stringify({ prompt: " ", recipe: draft() }))}`,
    `botkins://recipe/design#${b64(JSON.stringify({ prompt: "x", recipe: draft(), more: 1 }))}`, `botkins://recipe/design#${b64(JSON.stringify({ prompt: "x", recipe: [] }))}`, `botkins://recipe/design#${b64("{")}`,
    `botkins://recipe/import#${b64("{}")}`, `botkins://recipe/import#${b64("[]")}`, `botkins://recipe/import#${b64("null")}`, `botkins://recipe/import#${b64("0")}`, `botkins://recipe/import#${b64(JSON.stringify({ ...draft(), id: "bad" }))}`,
    "botkins://recipe/import#", "botkins://recipe/import", "botkins://recipe/other#abc", "https://x", `botkins://recipe/import#${b64(recipe)}=`, `botkins://recipe/import#${b64(recipe)}+`, "botkins://recipe/import#a", "botkins://recipe/import#ab",
    `botkins://recipe/import#${"A".repeat(200000)}`, `botkins://recipe/import#${Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url")}`, `botkins://recipe/import#${Buffer.from("\ufeff" + recipe).toString("base64url")}`,
  ];
  out.push({ kind: "links", cases: links.map((url) => [url.length > 400 ? { len: url.length, head: url.slice(0, 40) } : url, attempt(() => { const r = studioLink(url); return { ...r, surface: hash(untimed(r.surface)), raw: hash(r.raw) }; })]) });
  out.push({ kind: "linkFrom", cases: [[["a", "botkins://recipe/import#x", "botkins://recipe/design"]], [["botkins://recipe/design"]], [["botkins://recipe/designer"]], [[5, null, "botkins://recipe/import"]], [[]], [["x botkins://recipe/import"]]].map(([argv]) => [argv, recipeLinkFrom(argv) ?? null]) });
  const previews = { "@draft": recipe, "@bare": JSON.stringify({ ...draft(), sampleData: undefined }), "@bad-id": JSON.stringify({ ...draft(), id: "bad" }), "{}": "{}", x: "x" };
  out.push({ kind: "preview", cases: Object.entries(previews).map(([name, raw]) => [name, attempt(() => { const r = studioPreview(raw); return { ...r, surface: hash(untimed(r.surface)), raw: hash(r.raw) }; })]) });
  write("drafts", out);
});

// ── The market host against a fake market ───────────────────────────────────────────────────────────

const ORIGIN = "https://recipes.botkins.app";
import { createHash } from "node:crypto";
const hash0 = (bytes) => createHash("sha256").update(Buffer.from(bytes)).digest("hex");

const asset = (recipe) => { const text = JSON.stringify(recipe); const bytes = Buffer.from(text); return { text, sha: hash0(bytes), bytes: bytes.length }; };
const entryOf = (recipe, a, extra = {}) => ({
  id: recipe.id, version: recipe.version, title: recipe.title, description: recipe.description, author: recipe.author, tags: recipe.tags, minCatalogVersion: recipe.minCatalogVersion,
  license: "MIT", publishedAt: "2025-01-01T00:00:00Z", asset: { url: `/assets/${a.sha}/${recipe.id.split("/")[1]}.recipe.json`, sha256: a.sha, bytes: a.bytes, contentType: "application/json" }, ...extra,
});
const market = (b, o) => { const r = apply(base(b), o ?? []); return r; };
const acme = (slug, extra = []) => ({ b: "draft", o: [["set", "/id", `acme/${slug}`], ["set", "/author", { id: "acme", name: "Acme" }], ...extra] });

function serverFor(specs) {
  const files = new Map();
  const recipes = specs.map((spec) => {
    const recipe = recipeOf(spec.recipe);
    const a = asset(recipe);
    files.set(ORIGIN + `/assets/${a.sha}/${recipe.id.split("/")[1]}.recipe.json`, a.text);
    return entryOf(recipe, a, spec.entry);
  });
  const catalog = signRecipeCatalog({ schemaVersion: 1, keyId: "botkins-recipes-ed25519-v1", revision: "r1", publishedAt: "2025-01-02T00:00:00Z", recipes }, testKey());
  files.set(ORIGIN + "/v1/recipes/catalog.json", JSON.stringify(catalog));
  return files;
}

function listing(dir) {
  const out = {};
  const walk = (at, rel) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, name);
      else out[name.replace(/sub_[0-9a-f]{16}/, "sub_X")] = name.startsWith("a2ui-recipes/.submissions/") ? "staged" : hash(fs.readFileSync(full, "utf8"));
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return out;
}

const SPECS = {
  parcel: { recipe: acme("parcel") },
  parcel2: { recipe: acme("parcel", [["set", "/version", "1.1.0"], ["set", "/title", "Parcel two"]]) },
  old: { recipe: acme("old"), entry: { revoked: true } },
  future: { recipe: acme("future", [["set", "/minCatalogVersion", 9]]) },
  brief: { recipe: { b: "daily-brief", o: [["set", "/id", "acme/brief"], ["set", "/author", { id: "acme", name: "Acme" }]] } },
};

const HOST_SCENARIO = [
  { op: "catalog", specs: ["parcel", "old", "future", "brief"] },
  { op: "list" }, { op: "list", opts: { clientCatalogVersion: 2 } }, { op: "list", opts: { clientCatalogVersion: 0 } }, { op: "list", opts: { clientCatalogVersion: 1.5 } },
  { op: "preview", id: "acme/parcel" }, { op: "preview", id: "acme/parcel", v: "1.0.0" }, { op: "preview", id: "acme/parcel", v: "9.0.0" }, { op: "preview", id: "acme/old" }, { op: "preview", id: "acme/future" },
  { op: "preview", id: "acme/nope" }, { op: "preview", id: "bad id" }, { op: "preview", id: 5 }, { op: "preview", id: "local/x" }, { op: "preview", id: "local/x", actor: "member1" },
  { op: "preview", id: "acme/brief", v: { clientCatalogVersion: 1 } }, { op: "preview", id: "acme/parcel", v: { version: "1.0.0", clientCatalogVersion: 3 } }, { op: "preview", id: "acme/parcel", v: 5 },
  { op: "install", token: "@last-preview", actor: "member1" }, { op: "install", token: "nope" }, { op: "install", token: 5 }, { op: "install", token: "rvw_zzz" },
  { op: "preview", id: "acme/parcel" }, { op: "install", token: "@last-token", opts: { expectedHostId: "elsewhere" } }, { op: "install", token: "@last-token", opts: { expectedHostId: "h1" } },
  { op: "install", token: "@last-token" },
  { op: "list" }, { op: "installed" },
  { op: "preview", id: "acme/parcel" }, { op: "install", token: "@last-token" },
  { op: "catalog", specs: ["parcel2", "old", "brief"] }, { op: "list" }, { op: "advance", ms: 61000 }, { op: "list" },
  { op: "preview", id: "acme/parcel" }, { op: "install", token: "@last-token" }, { op: "installed" },
  { op: "preview", id: "acme/parcel", v: "1.0.0" }, { op: "catalog", specs: ["parcel2"] }, { op: "install", token: "@last-token" },
  { op: "catalog", specs: ["parcel"] }, { op: "install", token: "@last-token" },
  { op: "catalog", specs: ["parcel", "brief"] }, { op: "preview", id: "acme/brief" }, { op: "advance", ms: 601000 }, { op: "install", token: "@last-token" },
  { op: "preview", id: "acme/brief" }, { op: "host", id: "h2" }, { op: "install", token: "@last-token" }, { op: "host", id: "h1" },
  { op: "catalog", specs: [] }, { op: "list", opts: { refresh: true } }, { op: "preview", id: "acme/parcel" }, { op: "preview", id: "acme/parcel", v: "1.0.0" }, { op: "preview", id: "acme/gone" },
  { op: "draftExport", id: "acme/parcel" }, { op: "draftExport", id: "daily-brief" }, { op: "draftExport", id: "local/missing" }, { op: "draftExport", id: "Bad Id" }, { op: "draftExport", id: "daily-brief", actor: "member1" },
  { op: "catalog", specs: ["parcel", "parcel2"] }, { op: "draftExport", id: "acme/parcel" }, { op: "draftExport", id: "acme/old" },
  { op: "draftPreview", recipe: { b: "draft", o: [] } }, { op: "draftPreview", recipe: { b: "draft", o: [] }, actor: "member1" }, { op: "draftInstall", options: { usage: "parcel stuff", botIds: ["b1"] } },
  { op: "draftPreview", recipe: { b: "draft", o: [["set", "/title", "Parcel again"]] } }, { op: "draftInstall", options: {} }, { op: "draftInstall", options: { ifMatch: "@last-sha" } },
  { op: "draftExport", id: "local/parcel" }, { op: "installed" }, { op: "list" },
  { op: "draftPreview", recipe: { b: "draft", o: [["set", "/studio/transitions", []]] } }, { op: "workflows", list: "some" },
  { op: "draftPreview", recipe: { b: "draft", o: [["set", "/studio/transitions", []], ["set", "/title", "Linked"]] } },
  { op: "draftInstall", options: { ifMatch: "@current", workflow: { source: "submit", event: "receive", workflowId: "w1" } } },
  { op: "uninstall", id: "local/parcel", actor: "member1" }, { op: "uninstall", id: "local/parcel" }, { op: "uninstall", id: "local/parcel" }, { op: "uninstall", id: "bad" }, { op: "uninstall", id: "acme/parcel" }, { op: "uninstall", id: "acme/parcel" }, { op: "uninstall", id: "acme/loose" },
  { op: "raw", file: "a2ui-recipes/loose.recipe.json", recipe: acme("loose") }, { op: "installed" }, { op: "uninstall", id: "acme/loose" }, { op: "installed" },
  { op: "raw", file: "a2ui-recipes/acme/zzz.recipe.json", recipe: acme("zzz") }, { op: "raw", file: "a2ui-recipes/acme/bad.recipe.json", text: "{" }, { op: "installed" },
  { op: "prepare", id: "acme/zzz" }, { op: "prepare", id: "acme/zzz", opts: { license: "Apache-2.0", destination: "elsewhere" } }, { op: "prepare", id: "acme/nope" }, { op: "prepare", id: "acme/zzz", opts: { license: "no no" } },
  { op: "submit", bundle: "@prepared", confirmed: false }, { op: "submit", bundle: "@prepared", confirmed: true }, { op: "submit", bundle: "@prepared", confirmed: true, sha: "x" }, { op: "submit", bundle: "@prepared", confirmed: true, sha: "@bundle-sha" },
  { op: "submit", bundle: { publicJson: "x", sha256: "y" }, confirmed: true }, { op: "submit", bundle: null, confirmed: true }, { op: "submit", bundle: { publicJson: 5, sha256: "y" }, confirmed: true },
  { op: "submit", bundle: "@prepared", confirmed: true, remote: { submissionId: "sub_remote", prUrl: "https://example.org/pr/1" } }, { op: "submit", bundle: "@prepared", confirmed: true, remote: {} },
  { op: "installed" },
];

section("host", async () => {
  const out = [];
  const realNow = Date.now;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-recipes-host-"));
  const clock = { now: NOW };
  Date.now = () => clock.now;
  try {
    const store = { files: new Map(), host: "h1", workflows: [], down: false };
    const fetchImpl = async (url) => {
      if (store.down) throw new Error("down");
      const text = store.files.get(url);
      if (text === undefined) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      const bytes = Buffer.from(text);
      return { ok: true, status: 200, url, headers: { get: () => null }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    };
    const workspace = { dir, state: { bots: [{ id: "b1" }, { id: "b2" }] }, workflows: { list: () => store.workflows }, save() {} };
    const host = new RecipeMarketHost({ dir, workspace, hostId: () => store.host, publicKey: testPublicKey(), fetchImpl, now: () => clock.now,
      submitPublish: null });
    const memo = {};
    const clean = (value) => JSON.parse(JSON.stringify(value ?? null, (key, v) => typeof v === "string" ? v.replaceAll(dir, "<dir>").replace(/sub_[0-9a-f]{16}/, "sub_X").replace(/(rvw_|draft_)[A-Za-z0-9_-]{32}/, "$1<token>") : v));
    const results = [];
    let scenario = HOST_SCENARIO;
    const allAssets = {};
    const keyRecord = { kind: "key", publicKey: testPublicKey(), assets: allAssets };
    out.push(keyRecord);
    for (let spec of scenario) {
      let result;
      switch (spec.op) {
        case "catalog": {
          const files = serverFor(spec.specs.map((name) => SPECS[name]));
          store.files = files;
          const catalogText = files.get(ORIGIN + "/v1/recipes/catalog.json");
          for (const [url, text] of files) if (url !== ORIGIN + "/v1/recipes/catalog.json") allAssets[url] = text;
          result = { ok: null };
          spec = { ...spec, catalog: catalogText };
          break;
        }
        case "advance": clock.now += spec.ms; result = { ok: null }; break;
        case "host": store.host = spec.id; result = { ok: null }; break;
        case "workflows": store.workflows = WORKFLOWS.slice(0, 1); result = { ok: null }; break;
        case "list": result = await attemptAsync(() => host.list(spec.opts)); break;
        case "preview": result = await attemptAsync(async () => { const r = await host.preview(spec.id, spec.v, spec.actor); if (r.reviewToken) memo.token = r.reviewToken; memo.previewToken = r.reviewToken; return { ...r, recipe: hash(r.recipe), surface: r.surface ? hash(untimed(r.surface)) : null, sampleData: hash(r.sampleData) }; }); break;
        case "install": {
          const token = spec.token === "@last-token" ? memo.token : spec.token === "@last-preview" ? memo.previewToken : spec.token;
          result = await attemptAsync(() => host.install(token, spec.opts, spec.actor));
          break;
        }
        case "installed": result = attempt(() => [...host.listInstalled().values()].map((r) => ({ ...r, recipe: hash(r.recipe) }))); break;
        case "uninstall": result = attempt(() => host.uninstall(spec.id, spec.actor)); break;
        case "draftPreview": result = attempt(() => { const r = host.draftPreview(JSON.stringify(recipeOf(spec.recipe)), spec.actor); memo.draft = r.reviewToken; memo.sha = r.sha256; memo.current = r.existingSha256; return { ...r, envelope: hash(r.envelope) }; }); break;
        case "draftInstall": result = attempt(() => { const options = JSON.parse(JSON.stringify(spec.options ?? {}).replace('"@last-sha"', JSON.stringify(memo.sha)).replace('"@current"', JSON.stringify(memo.current ?? "0".repeat(64)))); if (options.ifMatch === "0".repeat(64) && !memo.current) delete options.ifMatch; return host.draftInstall(memo.draft, options, spec.actor); }); break;
        case "draftExport": result = await attemptAsync(async () => { const r = await host.draftExport(spec.id, spec.actor); return hash(r); }); break;
        case "raw": { const file = path.join(dir, spec.file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, spec.text ?? JSON.stringify(recipeOf(spec.recipe))); result = { ok: null }; break; }
        case "prepare": result = await attemptAsync(async () => { const r = await host.preparePublish(spec.id, spec.opts); memo.bundle = r.reviewBundle; return { ...r, reviewBundle: { ...r.reviewBundle, publicJson: hash(r.reviewBundle.publicJson), componentText: hash(r.reviewBundle.componentText), sampleData: hash(r.reviewBundle.sampleData) } }; }); break;
        case "submit": {
          const bundle = spec.bundle === "@prepared" ? memo.bundle : spec.bundle;
          const sha = spec.sha === "@bundle-sha" ? memo.bundle?.sha256 : spec.sha;
          host.submitPublish = spec.remote ? async () => spec.remote : null;
          result = await attemptAsync(() => host.submitConfirmedPublish(bundle, { ownerConfirmed: spec.confirmed, confirmedSha256: sha }));
          host.submitPublish = null;
          break;
        }
        default: throw new Error(spec.op);
      }
      results.push([spec.op === "submit" ? { ...spec, bundle: typeof spec.bundle === "string" ? spec.bundle : spec.bundle } : spec, clean(result)]);
    }
    out.push({ kind: "steps", steps: results, files: listing(dir) });
  } finally { Date.now = realNow; fs.rmSync(dir, { recursive: true, force: true }); }
  write("host", out);
});
