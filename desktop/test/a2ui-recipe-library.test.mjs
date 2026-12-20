// Comprehensive tests for PR 2:
// - Part A: catalogVersion 2, editorial Text variants (eyebrow, meta, tabular), Collapsible, Banner
// - Part B: canonical .recipe.json validator (duplicate keys, unknown keys, size/depth limits,
//           dataSchema validation, post-resolution checks, security rejections, deterministic expansion)
// - Part C: local host Recipe Library (a2ui-recipes.mjs), 6 curated built-in editorial recipes,
//           render_ui({ recipe, dataModel, surfaceId? }) provenance + pinned updateDataModel + PR #514 promotion,
//           recipe_library tool (list/get/save/ifMatch/routine boundaries), Desktop SSR render checks
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { requireRecipeEvent } from "../desktop/recipe-agent.mjs";

import {
  A2UI_BANNER_SEGMENT_TONES,
  A2UI_BANNER_TONES,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_VERSION,
  A2UI_COLLAPSIBLE_VARIANTS,
  A2UI_TEXT_VARIANTS,
  applyA2uiMessages,
  getA2uiRendererCapabilities,
  hasUnsupportedA2uiComponent,
  summarizeA2uiSurface,
} from "../desktop/link/a2ui.mjs";
import {
  canonicalRecipeJson,
  expandRecipeToA2uiMessages,
  isSafePublicHttpsUrl,
  parseRecipeJsonStrict,
  validateRecipe,
  validateRecipeData,
  validateRecipeDataSchema,
  validateRecipeLiveData,
} from "../desktop/link/a2ui-recipe.mjs";
import {
  computeRecipeDigest,
  getRecipe,
  listRecipes,
  loadBuiltinRecipes,
  resolveRecipeId,
  saveLocalRecipe,
} from "../desktop/a2ui-recipes.mjs";
import {
  a2uiTools,
  applyBotA2uiRecipe,
  attachRunA2uiSurfaces,
} from "../desktop/a2ui-host.mjs";

function makeFakeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "botkins-a2ui-recipes-"));
  const state = {
    bots: [
      { id: "bot-glory", name: "Glory", role: "Coder" },
      { id: "bot-gordie", name: "Gordie", role: "Assistant" },
    ],
    chats: [
      { id: "chat-main", botId: "bot-glory", title: "Main", messages: [] },
    ],
    runs: [],
  };
  const ws = {
    dir,
    state,
    closing: false,
    active: new Map(),
    saveCount: 0,
    save() {
      this.saveCount++;
    },
    chat(id) {
      const c = this.state.chats.find((x) => x.id === id);
      if (!c) throw new Error(`Chat ${id} not found`);
      return c;
    },
  };
  return {
    ws,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeMinimalValidRecipe(overrides = {}) {
  return {
    format: "botkins.a2ui-recipe",
    schemaVersion: 1,
    protocolVersion: "1.0",
    id: "local/sample-note",
    version: "1.0.0",
    author: { id: "local", name: "Local Author" },
    title: "Sample Editorial Note",
    description: "Minimal valid recipe used to test validation, expansion, and storage.",
    tags: ["test", "editorial"],
    minCatalogVersion: 2,
    dataSchema: {
      type: "object",
      additionalProperties: false,
      required: ["eyebrow", "title", "detail", "url", "ui"],
      properties: {
        eyebrow: { type: "string", minLength: 1, maxLength: 80 },
        title: { type: "string", minLength: 1, maxLength: 120 },
        detail: { type: "string", minLength: 1, maxLength: 240 },
        url: { type: "string", format: "uri", maxLength: 512 },
        ui: {
          type: "object",
          additionalProperties: false,
          required: ["open"],
          properties: {
            open: { type: "boolean" },
          },
        },
      },
    },
    sampleData: {
      eyebrow: "Daily Note",
      title: "Focus Priorities",
      detail: "Finish PR 2 verification before standup.",
      url: "https://example.org/notes/1",
      ui: { open: false },
    },
    components: [
      { id: "root", component: "Column", children: ["eyebrow", "title", "fold", "open_btn"] },
      { id: "eyebrow", component: "Text", variant: "eyebrow", text: { "@path": "/eyebrow" } },
      { id: "title", component: "Text", variant: "h2", text: { "@path": "/title" } },
      {
        id: "fold",
        component: "Collapsible",
        variant: "subtle",
        label: "Show details",
        expandedLabel: "Hide details",
        openPath: "/ui/open",
        child: "detail",
      },
      { id: "detail", component: "Text", variant: "meta", text: { "@path": "/detail" } },
      {
        id: "open_btn",
        component: "Button",
        child: "open_btn_label",
        action: {
          functionCall: {
            "@call": "openUrl",
            args: { url: { "@path": "/url" } },
          },
        },
      },
      { id: "open_btn_label", component: "Text", variant: "body", text: "Open note" },
    ],
    ...overrides,
  };
}

let cachedSurfaceBundle = null;
async function loadDesktopA2uiSurface() {
  if (cachedSurfaceBundle) return cachedSurfaceBundle;
  globalThis.window ??= { botkins: {} };
  const outfile = join(new URL(".", import.meta.url).pathname, `.a2ui-recipe-lib-bundle-${process.pid}.mjs`);
  const srcDir = new URL("../src/", import.meta.url).pathname;
  await build({
    stdin: {
      contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
      resolveDir: srcDir,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    outfile,
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    plugins: [
      {
        name: "stub-desktop-deps",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "avatar" }));
          b.onLoad({ filter: /.*/, namespace: "avatar" }, () => ({
            contents: `
              import React from "react";
              export function BotAvatar({ bot, state, size, animated }) {
                return React.createElement("span", {
                  className: "bot-avatar-stub",
                  "data-bot-id": bot?.id || "",
                  "data-state": state || "idle",
                  "data-size": String(size || 44),
                  "data-animated": String(!!animated),
                });
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  let mod;
  try {
    mod = await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(outfile, { force: true });
  }
  cachedSurfaceBundle = { A2uiSurface: mod.A2uiSurface, cleanup: () => {} };
  return cachedSurfaceBundle;
}

test.after(() => {
  cachedSurfaceBundle?.cleanup?.();
});

// ── Part A: Generic Editorial Atoms & catalogVersion 2 ──────────────────────

test("Part A: capabilities advertise catalogVersion >= 2 and editorial atoms validate + summarize cleanly", () => {
  const caps = getA2uiRendererCapabilities();
  assert.ok(caps["1.0"].catalogVersion >= 2);
  assert.ok(A2UI_BOTKINS_CATALOG_VERSION >= 2);
  assert.ok(caps["1.0"].supportedCatalogIds.includes(A2UI_BOTKINS_CATALOG_ID));

  for (const v of ["eyebrow", "meta", "tabular"]) {
    assert.ok(A2UI_TEXT_VARIANTS.has(v), `missing Text variant ${v}`);
  }
  for (const tone of ["dawn", "day", "dusk", "night", "clear", "cloudy", "rain", "lavender", "sage", "peach", "slate"]) {
    assert.ok(A2UI_BANNER_TONES.has(tone), `missing Banner tone ${tone}`);
  }
  for (const st of ["work", "accent", "warning", "negative", "muted"]) {
    assert.ok(A2UI_BANNER_SEGMENT_TONES.has(st), `missing Banner segment tone ${st}`);
  }
  for (const cv of ["subtle", "row", "card"]) {
    assert.ok(A2UI_COLLAPSIBLE_VARIANTS.has(cv), `missing Collapsible variant ${cv}`);
  }

  // Validate a surface combining editorial Text variants, Banner (every field), and Collapsible.
  const applied = applyA2uiMessages([], [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "editorial-atoms-test",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        sendDataModel: true,
        components: [
          { id: "root", component: "Column", children: ["ey", "mt", "tb", "bn", "col"] },
          { id: "ey", component: "Text", variant: "eyebrow", text: "MORNING BRIEF" },
          { id: "mt", component: "Text", variant: "meta", text: "Austin · Clear" },
          { id: "tb", component: "Text", variant: "tabular", text: "09:30 AM" },
          {
            id: "bn",
            component: "Banner",
            tone: "dawn",
            heroValue: "46°",
            heroSubtitle: "Clear · 84%",
            stats: [
              { value: "4", label: "Meetings" },
              { value: "3.5h", label: "Focus" },
              { value: "58°", label: "High" },
            ],
            segments: [
              { startPct: 10, widthPct: 25, tone: "work", label: "Standup" },
              { startPct: 50, widthPct: 30, tone: "accent", label: "Deep work" },
            ],
            axisLabels: ["7 AM", "12 PM", "5 PM"],
          },
          {
            id: "col",
            component: "Collapsible",
            variant: "row",
            label: "+ 6 focus, study & break blocks",
            expandedLabel: "Hide quiet blocks",
            defaultOpen: false,
            openPath: "/quietOpen",
            child: "col_body",
          },
          { id: "col_body", component: "Text", variant: "body", text: "Deep work 1:00 PM - 3:00 PM" },
        ],
        dataModel: { quietOpen: false },
      },
    },
  ]);

  const surface = applied.surfaces.get("editorial-atoms-test");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const summary = summarizeA2uiSurface(surface);
  assert.match(summary.text, /MORNING BRIEF/);
  assert.match(summary.text, /46°/);
  assert.match(summary.text, /\+ 6 focus, study & break blocks/);
  assert.match(summary.text, /Deep work 1:00 PM - 3:00 PM/);

  // Reject Banner with > 3 stats, invalid tone, or invalid Collapsible variant.
  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-banner-stats",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [
              { id: "root", component: "Column", children: ["b"] },
              {
                id: "b",
                component: "Banner",
                tone: "day",
                stats: [
                  { value: "1", label: "A" },
                  { value: "2", label: "B" },
                  { value: "3", label: "C" },
                  { value: "4", label: "D" },
                ],
              },
            ],
          },
        },
      ]),
    /at most 3/,
  );

  assert.throws(
    () =>
      applyA2uiMessages([], [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "bad-collapsible-variant",
            catalogId: A2UI_BOTKINS_CATALOG_ID,
            components: [
              { id: "root", component: "Column", children: ["c"] },
              { id: "c", component: "Collapsible", variant: "accordion", label: "Details", child: "t" },
              { id: "t", component: "Text", text: "Body" },
            ],
          },
        },
      ]),
    /invalid variant/,
  );
});

// ── Part B: Canonical .recipe.json Validator & Deterministic Expander ───────

test("Part B: strict duplicate-key parser, envelope validation, dataSchema bounds, and deterministic expansion", () => {
  // Duplicate keys rejected on raw JSON string.
  const dupRaw = '{"title":"First","title":"Second"}';
  const dupParse = parseRecipeJsonStrict(dupRaw);
  assert.equal(dupParse.ok, false);
  assert.match(dupParse.errors[0].message, /Duplicate object key "title"/);

  const dupRecipe = validateRecipe(dupRaw);
  assert.equal(dupRecipe.valid, false);
  assert.match(dupRecipe.errors[0].message, /Duplicate object key/);

  // Valid recipe passes and expands deterministically.
  const recipe = makeMinimalValidRecipe();
  const check = validateRecipe(recipe);
  assert.equal(check.valid, true, JSON.stringify(check.errors));
  assert.equal(canonicalRecipeJson(recipe), canonicalRecipeJson(JSON.parse(JSON.stringify(recipe))));

  const expanded1 = expandRecipeToA2uiMessages(recipe, recipe.sampleData, { surfaceId: "note-1" });
  const expanded2 = expandRecipeToA2uiMessages(recipe, recipe.sampleData, { surfaceId: "note-1" });
  assert.deepEqual(expanded1, expanded2);
  assert.equal(expanded1.messages[0].createSurface.surfaceId, "note-1");
  assert.equal(expanded1.messages[0].createSurface.catalogId, A2UI_BOTKINS_CATALOG_ID);

  // Unknown envelope key rejected.
  const unknownKey = validateRecipe({ ...recipe, extraField: true });
  assert.equal(unknownKey.valid, false);
  assert.ok(unknownKey.errors.some((e) => e.path === "/extraField"));

  // dataSchema rejects $ref and arbitrary regex pattern.
  const refSchema = validateRecipeDataSchema({
    type: "object",
    properties: { x: { $ref: "#/defs/x" } },
  });
  assert.equal(refSchema.valid, false);
  assert.ok(refSchema.errors.some((e) => /\$ref/.test(e.message)));

  const regexSchema = validateRecipeDataSchema({
    type: "object",
    properties: { code: { type: "string", pattern: "^[A-Z]+$" } },
  });
  assert.equal(regexSchema.valid, false);
  assert.ok(regexSchema.errors.some((e) => /pattern|regex/i.test(e.message)));

  // Live data validation returns JSON Pointer errors and never substitutes sampleData.
  const missingLive = validateRecipeLiveData(recipe, { eyebrow: "Note" });
  assert.equal(missingLive.valid, false);
  assert.ok(missingLive.errors.some((e) => e.path === "/title"));
  assert.ok(missingLive.errors.some((e) => e.path === "/url"));

  // Orphan & cycle detection.
  const orphanRecipe = makeMinimalValidRecipe({
    components: [
      ...recipe.components,
      { id: "orphan_text", component: "Text", text: "Unreachable" },
    ],
  });
  const orphanCheck = validateRecipe(orphanRecipe);
  assert.equal(orphanCheck.valid, false);
  assert.ok(orphanCheck.errors.some((e) => /orphan/i.test(e.message)));

  const cyclicRecipe = makeMinimalValidRecipe({
    components: [
      { id: "root", component: "Column", children: ["a"] },
      { id: "a", component: "Column", children: ["b"] },
      { id: "b", component: "Column", children: ["a"] },
    ],
  });
  const cycleCheck = validateRecipe(cyclicRecipe);
  assert.equal(cycleCheck.valid, false);
  assert.ok(cycleCheck.errors.some((e) => /cycle/i.test(e.message)));
});

test("Part B: size/depth limits and security gates reject HTML/JS/CSS, inline catalogs, RPC, workflow/dispatch, permissions, data actions, bad URLs, and auto media fetches", () => {
  const base = makeMinimalValidRecipe();

  // 1) HTML / JS / CSS injection in text or data.
  const xssData = validateRecipeLiveData(base, {
    ...base.sampleData,
    title: "<script>alert(1)</script>",
  });
  assert.equal(xssData.valid, false);

  const cssComp = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "open_btn_label" ? { ...c, text: "<style>body{display:none}</style>" } : c,
    ),
  }));
  assert.equal(cssComp.valid, false);

  // 2) Inline catalogs / third-party @catalogId rejected.
  const customCatalog = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "title" ? { ...c, "@catalogId": "https://evil.example/catalog.json" } : c,
    ),
  }));
  assert.equal(customCatalog.valid, false);

  // 3) RPC function calls rejected.
  const rpcComp = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "open_btn"
        ? { ...c, action: { functionCall: { "@call": "copyToClipboard", args: { text: "hi" } } } }
        : c,
    ),
  }));
  assert.equal(rpcComp.valid, false);

  // 4) Workflow / dispatch action names rejected.
  for (const badEvent of ["dispatch", "workflow_run", "trigger_workflow", "resume_workflow"]) {
    const wfComp = validateRecipe(makeMinimalValidRecipe({
      components: base.components.map((c) =>
        c.id === "open_btn" ? { ...c, action: { event: { name: badEvent } } } : c,
      ),
    }));
    assert.equal(wfComp.valid, false, `Expected event "${badEvent}" to be rejected`);
  }

  // 5) Permission flags rejected.
  const permComp = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "open_btn" ? { ...c, allowMembers: true } : c,
    ),
  }));
  assert.equal(permComp.valid, false);

  // 6) Data-supplied action descriptors rejected (both in component and in action.event.context).
  const dataActionComp = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "open_btn" ? { ...c, action: { "@path": "/dynamicAction" } } : c,
    ),
  }));
  assert.equal(dataActionComp.valid, false);

  const nestedCtxAction = validateRecipe(makeMinimalValidRecipe({
    components: base.components.map((c) =>
      c.id === "open_btn"
        ? { ...c, action: { event: { name: "select", context: { action: { event: { name: "dispatch" } } } } } }
        : c,
    ),
  }));
  assert.equal(nestedCtxAction.valid, false);

  // 7) URL safety: credentials, http, private/local IPs rejected; public HTTPS allowed.
  assert.equal(isSafePublicHttpsUrl("https://example.org/path?q=1"), true);
  for (const badUrl of [
    "http://example.org/insecure",
    "https://user:pass@example.org/secret",
    "https://localhost/admin",
    "https://127.0.0.1/internal",
    "https://10.0.0.1/router",
    "https://192.168.1.5/nas",
    "https://169.254.169.254/latest/meta-data",
    "https://myprinter.local/status",
    "javascript:alert(1)",
    "file:///etc/passwd",
  ]) {
    assert.equal(isSafePublicHttpsUrl(badUrl), false, `Expected URL "${badUrl}" to be rejected`);
  }

  // Post-resolution check catches private URL supplied in live data.
  const badLiveUrl = validateRecipeLiveData(base, {
    ...base.sampleData,
    url: "https://192.168.1.10/private",
  });
  assert.equal(badLiveUrl.valid, false);
  assert.ok(badLiveUrl.errors.some((e) => e.path === "/url"));

  // 8) Automatic third-party media fetch components rejected.
  for (const mediaType of ["Image", "Video", "AudioPlayer"]) {
    const mediaRecipe = makeMinimalValidRecipe({
      components: [
        { id: "root", component: "Column", children: ["m"] },
        { id: "m", component: mediaType, url: "https://example.org/media.png" },
      ],
    });
    const res = validateRecipe(mediaRecipe);
    assert.equal(res.valid, false, `Expected ${mediaType} to be rejected in v1 recipes`);
  }

  // 9) Depth limit (> 12) and model byte limit (> 48 KiB) rejected.
  let deep = { leaf: "ok" };
  for (let i = 0; i < 14; i++) deep = { nested: deep };
  const deepCheck = validateRecipeData({ type: "object" }, deep);
  assert.equal(deepCheck.valid, false);
  assert.ok(deepCheck.errors.some((e) => /depth/i.test(e.message)));

  const hugeModel = { ...base.sampleData, detail: "x".repeat(50 * 1024) };
  const hugeCheck = validateRecipeLiveData(base, hugeModel);
  assert.equal(hugeCheck.valid, false);
  assert.ok(hugeCheck.errors.some((e) => /48 KiB|bytes|maxLength/i.test(e.message)));

  // 10) Component count limit (> 150) rejected.
  const manyComps = [{ id: "root", component: "Column", children: [] }];
  for (let i = 0; i < 151; i++) {
    const cid = `t_${i}`;
    manyComps[0].children.push(cid);
    manyComps.push({ id: cid, component: "Text", text: `Line ${i}` });
  }
  const tooManyCheck = validateRecipe(makeMinimalValidRecipe({ components: manyComps }));
  assert.equal(tooManyCheck.valid, false);
  assert.ok(tooManyCheck.errors.some((e) => /150/.test(e.message)));
});

// ── Part C: All 6 Built-in Curated Editorial Recipes + Desktop SSR ──────────

test("Part C: all 6 built-in curated editorial recipes validate, expand, apply, and render cleanly on Desktop SSR", async () => {
  const builtins = loadBuiltinRecipes();
  const expectedIds = [
    "botkins/contact-card",
    "botkins/daily-brief",
    "botkins/flight-status",
    "botkins/recipe-card",
    "botkins/track-list",
    "botkins/trip-day",
  ];
  assert.deepEqual([...builtins.keys()].sort(), expectedIds);

  const { A2uiSurface } = await loadDesktopA2uiSurface();

  for (const id of expectedIds) {
    const item = builtins.get(id);
    assert.ok(item, `Missing built-in recipe ${id}`);
    assert.equal(item.readOnly, true);
    assert.equal(item.source, "builtin");
    assert.equal(item.sha256.length, 64);

    // Re-validate strictly from raw JSON envelope and sampleData.
    const check = validateRecipe(item.envelope, { allowedPublishers: ["botkins"] });
    assert.equal(check.valid, true, `${id} failed validation: ${JSON.stringify(check.errors)}`);

    // Expand and apply through A2UI protocol.
    const expanded = expandRecipeToA2uiMessages(item.envelope, item.envelope.sampleData, {
      surfaceId: `ssr-${id.replace("/", "-")}`,
    });
    const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
    assert.equal(applied.createdIds.length, 1);
    const surface = applied.surfaces.get(expanded.surfaceId);
    assert.ok(surface);
    assert.equal(hasUnsupportedA2uiComponent(surface), false);

    // Non-empty plain-text fallback summary.
    const summary = summarizeA2uiSurface(surface);
    assert.ok(summary.text.trim().length > 0, `${id} produced empty summary`);

    // Render cleanly on Desktop A2uiSurface with zero warnings/errors.
    const errors = [];
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = (...a) => errors.push(a.join(" "));
    console.warn = (...a) => errors.push(a.join(" "));
    let html = "";
    try {
      html = renderToStaticMarkup(
        React.createElement(A2uiSurface, {
          surface,
          richCards: true,
          onAction: () => {},
          onPatchData: () => {},
        }),
      );
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
    assert.deepEqual(errors, [], `${id} emitted React console warnings/errors: ${errors.join("; ")}`);
    assert.ok(html.includes("a2ui-banner"), `${id} should render editorial Banner`);
    assert.ok(html.includes("a2ui-collapsible"), `${id} should render editorial Collapsible`);
    assert.ok(html.includes("a2ui-text eyebrow"), `${id} should render editorial eyebrow text`);
  }
});

// ── Part C: Local Host Recipe Registry (a2ui-recipes.mjs) ───────────────────

// The twelve ID-only patches had no literal underscores in their old component keys.
// Model the original layout without changing item IDs, action names or data paths.
function beforeIdMigration(envelope) {
  const old = structuredClone(envelope);
  old.version = envelope.version.replace(/\.1$/, ".0");
  const key = id => id.replaceAll("_", "-");
  for (const c of old.components) {
    c.id = key(c.id);
    if (c.child) c.child = key(c.child);
    if (Array.isArray(c.children)) c.children = c.children.map(key);
    else if (c.children) c.children.componentId = key(c.children.componentId);
    for (const tab of c.tabs ?? []) tab.child = key(tab.child);
  }
  return old;
}

for (const [id, version, sourceComponentId, name] of [
  ["botkins/question-card", "1.0.1", "question-card", "question_card.submit"],
  ["botkins/approval-request", "1.0.1", "approval-card:approve", "approve_request"],
  ["botkins/package-tracker", "1.0.1", "save-dropoff-btn", "update_dropoff"],
  ["botkins/morning-brief", "1.0.1", "btn-plan-day", "plan_day"],
  ["botkins/home-scene", "1.0.1", "apply-btn", "apply_home_scene"],
  ["coltcoan/calendar-brief", "1.1.1", "btn-prep", "prep_next_meeting"],
]) {
  test(`Marketplace ID-only upgrade preserves ${id} pins only for the exact two layouts`, t => {
    const { ws, cleanup } = makeFakeWorkspace();
    t.after(cleanup);
    const next = JSON.parse(readFileSync(new URL(`../../recipes/${id}/${version}.recipe.json`, import.meta.url)));
    const old = beforeIdMigration(next);
    const [publisher, slug] = id.split("/");
    const dir = join(ws.dir, "a2ui-recipes", publisher);
    mkdirSync(dir, { recursive: true });
    const install = recipe => writeFileSync(join(dir, `${slug}.recipe.json`), canonicalRecipeJson(recipe));
    const chat = ws.state.chats[0], bot = ws.state.bots[0];
    const run = { chatId: chat.id, id: "r", status: "Working" };
    ws.state.runs.push(run);
    const render = (surfaceId, dataModel = next.sampleData) => applyBotA2uiRecipe(ws, bot, chat, run, { recipe: id, dataModel, surfaceId });
    install(old);
    const { recipe: pin } = render("saved");
    assert.equal(pin.sha256, computeRecipeDigest(old));
    const original = structuredClone(run.a2uiSurfaces[0].components);
    install(next);
    const model = { ...next.sampleData, [next.sampleData.eyebrow ? "eyebrow" : "carrier"]: "Updated" };
    const refreshed = render("saved", model);
    assert.equal(refreshed.mode, "updateDataModel");
    assert.deepEqual(refreshed.recipe, pin);
    assert.deepEqual(run.a2uiSurfaces[0].recipe, pin);
    assert.deepEqual(run.a2uiSurfaces[0].components, original);
    assert.deepEqual(run.a2uiSurfaces[0].dataModel, model);
    assert.equal(requireRecipeEvent(ws, chat, run.a2uiSurfaces[0], { sourceComponentId, name }), sourceComponentId.split(":")[0]);
    assert.throws(() => requireRecipeEvent(ws, chat, run.a2uiSurfaces[0], { sourceComponentId: sourceComponentId.replaceAll("-", "_"), name }), /not available/);
    assert.equal(render("new").recipe.sha256, computeRecipeDigest(next));
    writeFileSync(join(dir, `${slug}.meta.json`), JSON.stringify({ source: "local" }));
    assert.throws(() => render("saved"), /pinned/);
    writeFileSync(join(dir, `${slug}.meta.json`), JSON.stringify({ source: "marketplace" }));
    install({ ...next, title: "Different bytes, same version" });
    assert.throws(() => render("saved"), /pinned/);
    install(next);
    const saved = run.a2uiSurfaces.find(s => s.surfaceId === "saved");
    for (const wrong of [{ version: "0.9.0" }, { recipeId: "other/card" }, { sha256: "0".repeat(64) }]) {
      saved.recipe = { ...pin, ...wrong };
      assert.throws(() => render("saved"), /pinned/);
    }
    assert.deepEqual(saved.dataModel, model);
  });
}

test("old built-in cards keep their exact pins and actions on data refresh, but unrelated digests cannot update", t => {
  const { ws, cleanup } = makeFakeWorkspace();
  t.after(cleanup);
  const chat = ws.state.chats[0], bot = ws.state.bots[0];
  const run = { chatId: chat.id, id: "r", status: "Working" };
  ws.state.runs.push(run);
  for (const { envelope } of loadBuiltinRecipes().values()) {
    const old = beforeIdMigration(envelope);
    const surfaceId = `old:${old.id}`;
    const pin = { recipeId: old.id, version: old.version, sha256: computeRecipeDigest(old) };
    const msg = { role: "assistant", botId: bot.id, text: "Old", a2uiSurfaces: [{ surfaceId, ownerBotId: bot.id,
      catalogId: A2UI_BOTKINS_CATALOG_ID, recipe: pin, components: old.components, dataModel: {} }] };
    chat.messages.push(msg);
    const args = { recipe: old.id, surfaceId, dataModel: old.sampleData };
    const result = applyBotA2uiRecipe(ws, bot, chat, run, args);
    assert.deepEqual(result.recipe, pin);
    assert.deepEqual(msg.a2uiSurfaces[0].components, old.components);
    assert.deepEqual(msg.a2uiSurfaces[0].dataModel, old.sampleData);
    msg.a2uiSurfaces[0].recipe.sha256 = "0".repeat(64);
    assert.throws(() => applyBotA2uiRecipe(ws, bot, chat, run, args), /pinned/);
  }
});

test("immutable pre-migration drafts remain readable and renderable without accepting new invalid drafts", t => {
  const { ws, cleanup } = makeFakeWorkspace();
  t.after(cleanup);
  const old = makeMinimalValidRecipe({ components: [
    { id: "root", component: "Column", children: ["old-text", "old_text"] },
    { id: "old-text", component: "Text", text: "Original" }, { id: "old_text", component: "Text", text: "Distinct" },
  ], studio: { states: [{ id: "state-1", label: "Done", patch: { "old-text": { text: "Done" } } }] } });
  assert.throws(() => saveLocalRecipe(ws, { envelope: old }), /UAX/);
  const digest = computeRecipeDigest(old), dir = join(ws.dir, "a2ui-recipes");
  mkdirSync(join(dir, "blobs"), { recursive: true });
  const blob = join(dir, "blobs", `${digest}.recipe.json`);
  writeFileSync(blob, canonicalRecipeJson(old));
  writeFileSync(join(dir, "index.json"), JSON.stringify({ recipes: { [old.id]: {
    activeVersion: old.version, source: "local", versions: { [old.version]: { digest } },
  } } }));
  const chat = ws.state.chats[0], bot = ws.state.bots[0];
  const run = { chatId: chat.id, id: "r", status: "Working" };
  ws.state.runs.push(run);
  const args = { recipe: old.id, dataModel: old.sampleData, surfaceId: "local-note" };
  const result = applyBotA2uiRecipe(ws, bot, chat, run, args);
  assert.equal(result.recipe.sha256, digest);
  assert.deepEqual(run.a2uiSurfaces[0].components, old.components);
  assert.equal(applyBotA2uiRecipe(ws, bot, chat, run, args).mode, "updateDataModel");
  assert.equal(readFileSync(blob, "utf8"), canonicalRecipeJson(old));
  writeFileSync(blob, canonicalRecipeJson({ ...old, title: "Changed" }));
  assert.throws(() => getRecipe(ws, old.id), /integrity mismatch/);
});

test("Part C: a2ui-recipes.mjs manages content-addressed local drafts, atomic index, ifMatch locking, and routine boundaries", () => {
  const { ws, cleanup } = makeFakeWorkspace();
  try {
    assert.equal(resolveRecipeId("daily-brief"), "botkins/daily-brief");
    assert.equal(resolveRecipeId("botkins/flight-status"), "botkins/flight-status");
    assert.equal(resolveRecipeId("local/my-card"), "local/my-card");

    // List all 6 built-ins + query filter.
    const all = listRecipes(ws);
    assert.equal(all.length, 6);
    const flightMatches = listRecipes(ws, { query: "flight" });
    assert.deepEqual(flightMatches.map((r) => r.id), ["botkins/flight-status"]);

    // Get bare slug resolves to botkins/daily-brief.
    const daily = getRecipe(ws, "daily-brief");
    assert.ok(daily);
    assert.equal(daily.id, "botkins/daily-brief");
    assert.equal(daily.readOnly, true);
    assert.ok(daily.dataSchema && daily.sampleData && daily.envelope);

    // Built-ins are read-only; saving under botkins/ fails.
    assert.throws(
      () => saveLocalRecipe(ws, { envelope: { ...daily.envelope, title: "Modified" } }),
      /read-only/,
    );

    // Save a new local/<slug> draft.
    const draftV1 = makeMinimalValidRecipe({ id: "local/desk-note", version: "1.0.0" });
    const savedV1 = saveLocalRecipe(ws, { envelope: draftV1 });
    assert.equal(savedV1.id, "local/desk-note");
    assert.equal(savedV1.updated, false);
    assert.equal(savedV1.visibility, "private");
    assert.equal(savedV1.sha256, computeRecipeDigest(draftV1));

    const blobV1Path = join(ws.dir, "a2ui-recipes", "blobs", `${savedV1.sha256}.recipe.json`);
    const indexPath = join(ws.dir, "a2ui-recipes", "index.json");
    assert.equal(existsSync(blobV1Path), true);
    assert.equal(existsSync(indexPath), true);

    // Updating existing draft WITHOUT ifMatch fails.
    const draftV2 = makeMinimalValidRecipe({ id: "local/desk-note", version: "1.1.0", title: "Updated Editorial Note" });
    assert.throws(
      () => saveLocalRecipe(ws, { envelope: draftV2 }),
      /requires ifMatch/,
    );

    // Updating with stale/wrong ifMatch fails.
    assert.throws(
      () => saveLocalRecipe(ws, { envelope: draftV2, ifMatch: "0".repeat(64) }),
      /digest conflict/,
    );

    // Updating with exact ifMatch succeeds and preserves immutable v1 blob.
    const savedV2 = saveLocalRecipe(ws, { envelope: draftV2, ifMatch: savedV1.sha256 });
    assert.equal(savedV2.updated, true);
    assert.equal(savedV2.previousSha256, savedV1.sha256);
    assert.notEqual(savedV2.sha256, savedV1.sha256);
    assert.equal(existsSync(blobV1Path), true, "previous immutable blob must remain intact");

    // getRecipe returns updated active version and verifies integrity.
    const loadedV2 = getRecipe(ws, "local/desk-note");
    assert.equal(loadedV2.version, "1.1.0");
    assert.equal(loadedV2.sha256, savedV2.sha256);
    assert.equal(loadedV2.envelope.title, "Updated Editorial Note");

    // Routine trying to write shared library is rejected.
    assert.throws(
      () => saveLocalRecipe(ws, { envelope: makeMinimalValidRecipe({ id: "local/routine-draft" }), visibility: "shared", isRoutine: true }),
      /Routines are not allowed to write to the shared recipe library/,
    );

    // Tampered content-addressed blob fails integrity verification on read.
    const blobV2Path = join(ws.dir, "a2ui-recipes", "blobs", `${savedV2.sha256}.recipe.json`);
    const tampered = readFileSync(blobV2Path, "utf8").replace("Updated Editorial Note", "Tampered Editorial Note");
    writeFileSync(blobV2Path, tampered, "utf8");
    assert.throws(() => getRecipe(ws, "local/desk-note"), /integrity mismatch/);
  } finally {
    cleanup();
  }
});

// ── Part C: render_ui({ recipe, dataModel, surfaceId? }) & recipe_library ───

test("Part C: render_ui recipe mode expands with provenance, enforces pinned updateDataModel + PR #514 promotion, and recipe_library works end-to-end", async () => {
  const { ws, cleanup } = makeFakeWorkspace();
  try {
    const chat = ws.chat("chat-main");
    const glory = ws.state.bots[0];
    const gordie = ws.state.bots[1];

    const run1 = { id: "run-1", chatId: chat.id, status: "Working" };
    const task1 = { stopped: false, run: run1 };
    ws.state.runs.push(run1);
    ws.active.set(chat.id, task1);

    const tools = a2uiTools(ws, glory, chat, run1, task1);
    const renderUi = tools.find((t) => t.name === "render_ui");
    const recipeLib = tools.find((t) => t.name === "recipe_library");
    assert.ok(renderUi && recipeLib);

    // 1) recipe_library list + get.
    const listRes = JSON.parse(await recipeLib.handler({ op: "list" }));
    assert.equal(listRes.recipes.length, 6);

    const getRes = JSON.parse(await recipeLib.handler({ op: "get", id: "daily-brief" }));
    assert.equal(getRes.recipe.id, "botkins/daily-brief");
    assert.ok(getRes.recipe.dataSchema && getRes.recipe.sampleData);

    // 2) render_ui rejects passing both messages and recipe, or missing dataModel (never substitutes sampleData).
    await assert.rejects(
      async () => renderUi.handler({ messages: [], recipe: "daily-brief", dataModel: getRes.recipe.sampleData }),
      /never both/,
    );
    await assert.rejects(
      async () => renderUi.handler({ recipe: "daily-brief" }),
      /sampleData is never substituted/,
    );
    await assert.rejects(
      async () => renderUi.handler({ recipe: "daily-brief", dataModel: { eyebrow: "Only eyebrow" } }),
      /dataModel validation failed/,
    );

    // 3) render_ui with bare slug "daily-brief" + live dataModel creates surface with provenance.
    const liveData1 = structuredClone(getRes.recipe.sampleData);
    liveData1.headline = "Today stays calm until the 2 PM demo";
    const createRes = JSON.parse(await renderUi.handler({
      recipe: "daily-brief",
      dataModel: liveData1,
      surfaceId: "daily-brief-today",
    }));
    assert.equal(createRes.mode, "createSurface");
    assert.equal(createRes.surfaceId, "daily-brief-today");
    assert.equal(createRes.recipe.recipeId, "botkins/daily-brief");
    assert.equal(createRes.recipe.version, "1.0.1");
    assert.equal(createRes.recipe.sha256, getRes.recipe.sha256);

    // Commit turn 1 message & attach surface (PR #514 flow).
    chat.messages.push({ id: "m-1", role: "assistant", botId: glory.id, runId: run1.id, text: "Here is your brief." });
    attachRunA2uiSurfaces(chat, run1, glory.id, 0);
    assert.equal(chat.messages[0].a2uiSurfaces.length, 1);
    assert.deepEqual(chat.messages[0].a2uiSurfaces[0].recipe, createRes.recipe);

    // 4) Turn 2: same bot reuses surfaceId with same pinned recipe -> emits updateDataModel and promotes onto new message!
    const run2 = { id: "run-2", chatId: chat.id, status: "Working" };
    const task2 = { stopped: false, run: run2 };
    ws.state.runs.push(run2);
    ws.active.set(chat.id, task2);

    const liveData2 = structuredClone(liveData1);
    liveData2.headline = "Afternoon update: 2 PM demo moved to 3 PM";
    const updateRes = applyBotA2uiRecipe(ws, glory, chat, run2, {
      recipe: "botkins/daily-brief",
      dataModel: liveData2,
      surfaceId: "daily-brief-today",
    });
    assert.equal(updateRes.mode, "updateDataModel");
    assert.deepEqual(updateRes.updated, ["daily-brief-today"]);
    assert.deepEqual(run2.a2uiUpdatedIds, ["daily-brief-today"]);

    chat.messages.push({ id: "m-2", role: "assistant", botId: glory.id, runId: run2.id, text: "Updated your brief." });
    attachRunA2uiSurfaces(chat, run2, glory.id, 1);

    // PR #514 promotion verified: card moved off m-1 onto m-2 with updated dataModel AND intact recipe provenance!
    assert.equal(chat.messages[0].a2uiSurfaces, undefined);
    assert.equal(chat.messages[1].a2uiSurfaces.length, 1);
    assert.equal(chat.messages[1].a2uiSurfaces[0].dataModel.headline, "Afternoon update: 2 PM demo moved to 3 PM");
    assert.deepEqual(chat.messages[1].a2uiSurfaces[0].recipe, createRes.recipe);

    // 5) Reusing surfaceId with a DIFFERENT recipe fails pinned-recipe verification.
    const flightRec = getRecipe(ws, "flight-status");
    assert.throws(
      () => applyBotA2uiRecipe(ws, glory, chat, run2, {
        recipe: "flight-status",
        dataModel: flightRec.sampleData,
        surfaceId: "daily-brief-today",
      }),
      /is pinned to botkins\/daily-brief/,
    );

    // 6) Another bot cannot update Glory's recipe surface.
    assert.throws(
      () => applyBotA2uiRecipe(ws, gordie, chat, run2, {
        recipe: "daily-brief",
        dataModel: liveData2,
        surfaceId: "daily-brief-today",
      }),
      /belongs to another bot/,
    );

    // 7) Routine turn calling recipe_library save with shared visibility is rejected directly inside handler.
    const routineRun = { id: "run-routine", chatId: chat.id, routineId: "rt-1", status: "Working" };
    const routineTask = { stopped: false, run: routineRun };
    ws.state.runs.push(routineRun);
    ws.active.set(chat.id, routineTask);
    const routineTools = a2uiTools(ws, glory, chat, routineRun, routineTask);
    const routineLib = routineTools.find((t) => t.name === "recipe_library");
    await assert.rejects(
      async () =>
        routineLib.handler({
          op: "save",
          visibility: "shared",
          envelope: makeMinimalValidRecipe({ id: "local/routine-test" }),
        }),
      /Routines are not allowed to write to the shared recipe library/,
    );
  } finally {
    cleanup();
  }
});
