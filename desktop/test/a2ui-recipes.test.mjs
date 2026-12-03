// Golden A2UI v1.1 recipe fixture validation, in-place mutation loop, Desktop SSR render,
// and bot prompt / render_ui tool description verification tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_BASIC_COMPONENTS,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_COMPONENTS,
  applyA2uiMessages,
  hasUnsupportedA2uiComponent,
  summarizeA2uiSurface,
} from "../desktop/link/a2ui.mjs";
import {
  a2uiTools,
  applyBotA2uiMessages,
  formatA2uiActionTurnPrompt,
} from "../desktop/a2ui-host.mjs";

globalThis.window ??= { botkins: {} };

const fixturesDir = new URL("./fixtures/a2ui-recipes/", import.meta.url).pathname;
const catalogPath = new URL("../desktop/link/a2ui-botkins-catalog.json", import.meta.url).pathname;
const catalogSchema = JSON.parse(readFileSync(catalogPath, "utf8"));
const workspaceSrc = readFileSync(new URL("../desktop/workspace.mjs", import.meta.url), "utf8");

function loadRecipes() {
  const files = readdirSync(fixturesDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((file) => ({
    file,
    ...JSON.parse(readFileSync(join(fixturesDir, file), "utf8")),
  }));
}

const COMMON_COMPONENT_KEYS = new Set(["id", "component", "weight", "accessibility", "@catalogId"]);

function assertStrictCatalogSchema(components, contextLabel) {
  for (const comp of components) {
    const type = comp.component;
    if (A2UI_BOTKINS_COMPONENTS.has(type)) {
      const schema = catalogSchema.components[type];
      assert.ok(schema, `${contextLabel}: missing catalog schema for ${type}`);
      for (const req of schema.required || []) {
        assert.ok(
          comp[req] !== undefined,
          `${contextLabel}: component "${comp.id}" (${type}) missing required property "${req}"`,
        );
      }
      const allowedProps = new Set([...Object.keys(schema.properties || {}), ...COMMON_COMPONENT_KEYS]);
      for (const key of Object.keys(comp)) {
        assert.ok(
          allowedProps.has(key),
          `${contextLabel}: component "${comp.id}" (${type}) has unknown property "${key}"`,
        );
        const propDef = schema.properties?.[key];
        if (propDef?.enum && typeof comp[key] === "string") {
          assert.ok(
            propDef.enum.includes(comp[key]),
            `${contextLabel}: component "${comp.id}" (${type}).${key}="${comp[key]}" not in [${propDef.enum.join(", ")}]`,
          );
        }
        if (propDef?.$ref === "#/$defs/Tone" && typeof comp[key] === "string") {
          assert.ok(
            catalogSchema.$defs.Tone.enum.includes(comp[key]),
            `${contextLabel}: component "${comp.id}" (${type}).${key}="${comp[key]}" invalid Tone`,
          );
        }
        if (propDef?.$ref === "#/$defs/HeroTone" && typeof comp[key] === "string") {
          assert.ok(
            catalogSchema.$defs.HeroTone.enum.includes(comp[key]),
            `${contextLabel}: component "${comp.id}" (${type}).${key}="${comp[key]}" invalid HeroTone`,
          );
        }
      }
    } else {
      assert.ok(
        A2UI_BASIC_COMPONENTS.has(type),
        `${contextLabel}: component "${comp.id}" uses unknown component "${type}"`,
      );
    }
  }
}

// Bundle Desktop A2uiSurface once for SSR rendering verification.
const outFile = join(new URL(".", import.meta.url).pathname, `.a2ui-recipes-bundle-${process.pid}.mjs`);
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
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `import React from "react";
export function BotAvatar({ bot, state, size, animated }) {
  return React.createElement("span", {
    className: "bot-avatar-stub",
    "data-bot-id": bot?.id || "",
    "data-state": state || "idle",
    "data-size": String(size || 44),
    "data-animated": String(!!animated),
  });
}`,
          loader: "js",
        }));
      },
    },
  ],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try {
    unlinkSync(outFile);
  } catch {}
}

const { A2uiSurface } = mod;

test("golden A2UI recipes cover all 9 living archetypes and every v1.1 primitive strictly", () => {
  const recipes = loadRecipes();
  assert.equal(recipes.length, 10, "expected 10 golden recipes covering all 9 archetypes (2 Daily Brief variants + 8 archetypes)");

  const expectedIds = [
    "daily-brief-desktop",
    "daily-brief-mobile-deck",
    "pr-release-control",
    "inbox-triage",
    "smart-home-control",
    "option-purchase-picker",
    "meeting-slot-picker",
    "budget-subscriptions",
    "bot-team-orchestrator",
    "daily-habit-care-log",
  ];
  assert.deepEqual(
    recipes.map((r) => r.id),
    expectedIds,
  );

  const seenComponents = new Set();
  const seenHeroVariants = new Set();
  const seenControlKinds = new Set();
  const seenOptionPresentations = new Set();
  const seenProgressTones = new Set();
  let hasProgressValueLabel = false;
  let hasButtonLabelTemplate = false;
  let hasActionConfirm = false;
  let hasUpdateDataModelMutation = false;
  let hasUpdateComponentsMutation = false;

  for (const recipe of recipes) {
    assert.ok(Array.isArray(recipe.messages) && recipe.messages.length > 0, `${recipe.file}: missing messages`);
    assert.ok(Array.isArray(recipe.mutations) && recipe.mutations.length > 0, `${recipe.file}: missing in-place mutations`);

    // Strict validator check on initial messages.
    const initial = applyA2uiMessages([], recipe.messages, { now: 1_700_000_000_000 });
    assert.equal(initial.createdIds.length, 1, `${recipe.file}: expected 1 created surface`);
    const surfaceId = initial.createdIds[0];
    const surface = initial.surfaces.get(surfaceId);
    assert.ok(surface, `${recipe.file}: created surface missing`);
    assert.equal(surface.catalogId, A2UI_BOTKINS_CATALOG_ID);
    assert.equal(hasUnsupportedA2uiComponent(surface), false, `${recipe.file}: contains unsupported component`);

    // Strict catalog schema conformance check (zero unknown props / zero schema warnings).
    assertStrictCatalogSchema(surface.components, `${recipe.file} (initial)`);

    // Text fallback summary must be non-empty.
    const summary = summarizeA2uiSurface(surface);
    assert.ok(summary.text && summary.text.trim().length > 0, `${recipe.file}: empty summarizeA2uiSurface text`);

    for (const c of surface.components) {
      seenComponents.add(c.component);
      if (c.component === "HeroArtifact") seenHeroVariants.add(c.variant);
      if (c.component === "OptionList") seenOptionPresentations.add(c.presentation || "inline");
      if (c.component === "Progress") {
        if (c.tone) seenProgressTones.add(c.tone);
        if (c.valueLabel) hasProgressValueLabel = true;
      }
      if (c.component === "Button") {
        if (c.labelTemplate) hasButtonLabelTemplate = true;
        if (c.confirm) hasActionConfirm = true;
      }
      if (c.component === "ActionRow" && Array.isArray(c.actions)) {
        if (c.actions.some((a) => a.confirm)) hasActionConfirm = true;
      }
    }
    const tiles = Array.isArray(surface.dataModel?.tiles)
      ? surface.dataModel.tiles
      : Array.isArray(surface.dataModel?.habitCounters)
        ? surface.dataModel.habitCounters
        : [];
    for (const t of tiles) {
      if (t?.kind) seenControlKinds.add(t.kind);
    }

    // Strict validator check on in-place mutations reusing the exact same surfaceId.
    for (const mut of recipe.mutations) {
      if (mut.updateDataModel) {
        hasUpdateDataModelMutation = true;
        assert.equal(mut.updateDataModel.surfaceId, surfaceId, `${recipe.file}: mutation must reuse surfaceId`);
      }
      if (mut.updateComponents) {
        hasUpdateComponentsMutation = true;
        assert.equal(mut.updateComponents.surfaceId, surfaceId, `${recipe.file}: mutation must reuse surfaceId`);
      }
    }
    const mutated = applyA2uiMessages([...initial.surfaces.values()], recipe.mutations, { now: 1_700_000_005_000 });
    assert.deepEqual(mutated.createdIds, [], `${recipe.file}: in-place mutation must not create duplicate surfaces`);
    assert.deepEqual(mutated.updatedIds, [surfaceId], `${recipe.file}: in-place mutation must update existing surfaceId`);
    assert.equal(mutated.surfaces.size, 1, `${recipe.file}: must remain a single surface`);
    const mutatedSurface = mutated.surfaces.get(surfaceId);
    assert.equal(hasUnsupportedA2uiComponent(mutatedSurface), false, `${recipe.file}: mutated surface has unsupported component`);
    assertStrictCatalogSchema(mutatedSurface.components, `${recipe.file} (mutated)`);
  }

  for (const requiredPrimitive of [
    "ScheduleStrip",
    "Checklist",
    "ActionRow",
    "PipelineStepper",
    "TriageList",
    "ControlGrid",
    "CompareCards",
    "SlotGrid",
    "CardDeck",
    "HeroArtifact",
    "OptionList",
    "Progress",
    "Button",
    "BotAvatar",
    "Badge",
    "StatusBadge",
    "Metric",
    "Table",
    "TaskCard",
    "ApprovalCard",
  ]) {
    assert.ok(seenComponents.has(requiredPrimitive), `golden recipes missing required primitive: ${requiredPrimitive}`);
  }

  for (const kind of ["toggle", "confirmToggle", "slider", "stepper", "counter"]) {
    assert.ok(seenControlKinds.has(kind), `golden recipes missing ControlGrid tile kind: ${kind}`);
  }
  assert.ok(seenOptionPresentations.has("inline"), "golden recipes missing inline OptionList");
  assert.ok(seenOptionPresentations.has("sheet"), "golden recipes missing sheet OptionList");
  assert.ok(seenProgressTones.has("positive") && seenProgressTones.has("warning") && seenProgressTones.has("negative"));
  assert.ok(hasProgressValueLabel, "golden recipes missing Progress.valueLabel");
  assert.ok(hasButtonLabelTemplate, "golden recipes missing Button.labelTemplate");
  assert.ok(hasActionConfirm, "golden recipes missing two-step confirm");
  assert.ok(hasUpdateDataModelMutation, "golden recipes missing updateDataModel mutation");
  assert.ok(hasUpdateComponentsMutation, "golden recipes missing updateComponents mutation");
});

test("golden A2UI recipes mutate in place through applyBotA2uiMessages without duplicate surfaces", () => {
  const bot = { id: "bot-glory", name: "Glory" };
  const chat = { id: "chat-recipes", botId: bot.id, title: "Recipes", messages: [], time: Date.now() };
  const ws = {
    state: { bots: [bot], chats: [chat], runs: [] },
    events: { emit() {} },
    save() {},
  };
  const recipes = loadRecipes();

  for (const recipe of recipes) {
    const run1 = { a2uiSurfaces: [] };
    const turn1 = applyBotA2uiMessages(ws, bot, chat, run1, recipe.messages);
    assert.equal(turn1.created.length, 1, `${recipe.id}: expected 1 created surface`);
    const surfaceId = turn1.created[0];
    const msg = { id: `m-${recipe.id}`, role: "assistant", botId: bot.id, text: "", time: Date.now(), a2uiSurfaces: run1.a2uiSurfaces };
    chat.messages.push(msg);
    const totalAfterCreate = chat.messages.reduce((n, m) => n + (m.a2uiSurfaces?.length || 0), 0);

    const run2 = { a2uiSurfaces: [] };
    const turn2 = applyBotA2uiMessages(ws, bot, chat, run2, recipe.mutations);
    assert.deepEqual(turn2.created, [], `${recipe.id}: follow-up mutation must not create a second surface`);
    assert.deepEqual(turn2.updated, [surfaceId], `${recipe.id}: follow-up mutation must update ${surfaceId} in place`);
    assert.equal(run2.a2uiSurfaces.length, 0, `${recipe.id}: in-place update must not attach a duplicate surface to the new message`);
    const totalAfterMutate = chat.messages.reduce((n, m) => n + (m.a2uiSurfaces?.length || 0), 0);
    assert.equal(totalAfterMutate, totalAfterCreate, `${recipe.id}: total surfaces in chat must not grow on mutation`);
  }
});

test("Desktop A2uiSurface renders all 10 golden recipes (initial and mutated) with zero warnings or errors", () => {
  const recipes = loadRecipes();
  const warnings = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args) => warnings.push(args.join(" "));
  console.error = (...args) => warnings.push(args.join(" "));

  try {
    for (const recipe of recipes) {
      const initial = applyA2uiMessages([], recipe.messages, { now: 1_700_000_000_000 });
      const surfaceId = initial.createdIds[0];
      const surfaceInitial = initial.surfaces.get(surfaceId);

      const htmlInitial = renderToStaticMarkup(
        React.createElement(A2uiSurface, {
          surface: surfaceInitial,
          chatId: "c-recipes",
          bots: [
            { id: "bot-glory", name: "Glory", role: "Coding" },
            { id: "bot-bob", name: "Big Bob", role: "Review" },
            { id: "bot-alfie", name: "Alfie", role: "Lead" },
          ],
          richCards: true,
        }),
      );
      assert.ok(htmlInitial.length > 80, `${recipe.id}: initial Desktop SSR render unexpectedly empty`);
      assert.ok(!htmlInitial.includes("Unknown component"), `${recipe.id}: rendered unknown component warning`);

      const mutated = applyA2uiMessages([...initial.surfaces.values()], recipe.mutations, { now: 1_700_000_005_000 });
      const htmlMutated = renderToStaticMarkup(
        React.createElement(A2uiSurface, {
          surface: mutated.surfaces.get(surfaceId),
          chatId: "c-recipes",
          bots: [
            { id: "bot-glory", name: "Glory", role: "Coding" },
            { id: "bot-bob", name: "Big Bob", role: "Review" },
            { id: "bot-alfie", name: "Alfie", role: "Lead" },
          ],
          richCards: true,
        }),
      );
      assert.ok(htmlMutated.length > 80, `${recipe.id}: mutated Desktop SSR render unexpectedly empty`);
      assert.ok(!htmlMutated.includes("Unknown component"), `${recipe.id}: mutated render had unknown component`);
    }
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }

  assert.deepEqual(warnings, [], `unexpected console warnings/errors while rendering recipes: ${warnings.join("; ")}`);
});

test("built-in render_ui tool description, action turn prompt, and delivery guidance document v1.1 catalog and in-place mutation", () => {
  const bot = { id: "bot-glory", name: "Glory" };
  const chat = { id: "chat-desc", botId: bot.id, messages: [] };
  const ws = { state: { bots: [bot], chats: [chat], runs: [] }, events: { emit() {} }, save() {} };
  const defs = a2uiTools(ws, bot, chat, { a2uiSurfaces: [] }, null);
  const renderUi = defs.find((d) => d.name === "render_ui");
  assert.ok(renderUi, "render_ui tool definition missing");
  // render_ui is always loaded, so its description is paid on every turn (cached, as it never
  // changes). It carries the exact field list of every component, because a model that guesses
  // fields fails and retries; keep it near this budget when adding components.
  assert.ok(
    renderUi.description.length <= 8000,
    `render_ui description (${renderUi.description.length} chars) must stay <= 8000 chars`,
  );
  assert.match(renderUi.description, /surfaceId/i);
  assert.match(renderUi.description, /updateDataModel/);
  assert.match(renderUi.description, /CardDeck/);

  const full = renderUi.fullDescription;
  for (const token of [
    A2UI_BASIC_CATALOG_ID,
    A2UI_BOTKINS_CATALOG_ID,
    "ScheduleStrip",
    "Checklist",
    "ActionRow",
    "PipelineStepper",
    "TriageList",
    "ControlGrid",
    "CompareCards",
    "SlotGrid",
    "CardDeck",
    "HeroArtifact",
    "OptionList",
    "labelTemplate",
    "valueLabel",
    "updateDataModel",
    "updateComponents",
    "surfaceId",
  ]) {
    assert.ok(full.includes(token), `render_ui fullDescription missing "${token}"`);
  }

  assert.ok(Array.isArray(renderUi.inputExamples) && renderUi.inputExamples.length >= 2);
  assert.ok(
    renderUi.inputExamples.some((ex) => ex.messages.some((m) => m.updateDataModel)),
    "render_ui inputExamples should demonstrate in-place updateDataModel mutation",
  );

  const actionPrompt = formatA2uiActionTurnPrompt(
    { sendDataModel: true },
    {
      name: "merge_pr",
      surfaceId: "pr-498",
      sourceComponentId: "merge_row",
      timestamp: "2026-04-16T12:00:00Z",
      context: { pr: 498 },
      dataModel: { mergeStatus: "pending" },
    },
  );
  assert.match(actionPrompt, /reuse surfaceId "pr-498"/);
  assert.match(actionPrompt, /updateDataModel or updateComponents/);

  for (const token of [
    "ScheduleStrip",
    "Checklist",
    "ActionRow",
    "PipelineStepper",
    "TriageList",
    "ControlGrid",
    "CompareCards",
    "SlotGrid",
    "CardDeck",
    "HeroArtifact",
    "OptionList",
    "updateDataModel",
    "updateComponents",
    "surfaceId",
  ]) {
    assert.ok(workspaceSrc.includes(token), `workspace.mjs deliveryGuidance missing "${token}"`);
  }
});
