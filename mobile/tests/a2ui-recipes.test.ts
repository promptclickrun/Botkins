// Mobile golden A2UI v1.1 recipe fixture validation & React Compiler mount tests.
// Validates all 10 golden recipes against mobile/link-host/a2ui.mjs and a2ui-botkins-catalog.json,
// mounts every recipe (initial + in-place mutated state) in Mobile A2uiSurface, and verifies zero warnings.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { act, createElement as el } from "react";
import {
  A2UI_BASIC_COMPONENTS,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_COMPONENTS,
  applyA2uiMessages,
  hasUnsupportedA2uiComponent,
  summarizeA2uiSurface,
} from "../link-host/a2ui.mjs";
import type { A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";
import { recipeWorkflowPrompt } from "../../desktop/src/shared/recipeDrafts";

const fixturesDir = new URL("../../desktop/test/fixtures/a2ui-recipes/", import.meta.url).pathname;
const catalogPath = new URL("../link-host/a2ui-botkins-catalog.json", import.meta.url).pathname;
const catalogSchema = JSON.parse(readFileSync(catalogPath, "utf8"));
const COMMON_COMPONENT_KEYS = new Set(["id", "component", "weight", "accessibility", "@catalogId"]);

type RecipeFixture = {
  file: string;
  id: string;
  archetype: string;
  description: string;
  messages: unknown[];
  mutations: unknown[];
};

function loadRecipes(): RecipeFixture[] {
  return readdirSync(fixturesDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({
      file,
      ...JSON.parse(readFileSync(join(fixturesDir, file), "utf8")),
    }));
}

function assertStrictCatalogSchema(components: Array<Record<string, unknown>>, label: string) {
  for (const comp of components) {
    const type = String(comp.component);
    if (A2UI_BOTKINS_COMPONENTS.has(type)) {
      const schema = catalogSchema.components[type];
      assert.ok(schema, `${label}: missing schema for ${type}`);
      for (const req of schema.required || []) {
        assert.ok(comp[req] !== undefined, `${label}: ${comp.id} (${type}) missing required prop "${req}"`);
      }
      const allowed = new Set([...Object.keys(schema.properties || {}), ...COMMON_COMPONENT_KEYS]);
      for (const key of Object.keys(comp)) {
        assert.ok(allowed.has(key), `${label}: ${comp.id} (${type}) has unknown prop "${key}"`);
        const propDef = schema.properties?.[key];
        if (propDef?.enum && typeof comp[key] === "string") {
          assert.ok(propDef.enum.includes(comp[key]), `${label}: ${comp.id} (${type}).${key} invalid enum "${comp[key]}"`);
        }
        if (propDef?.$ref === "#/$defs/Tone" && typeof comp[key] === "string") {
          assert.ok(catalogSchema.$defs.Tone.enum.includes(comp[key]), `${label}: ${comp.id} (${type}).${key} invalid Tone`);
        }
        if (propDef?.$ref === "#/$defs/HeroTone" && typeof comp[key] === "string") {
          assert.ok(catalogSchema.$defs.HeroTone.enum.includes(comp[key]), `${label}: ${comp.id} (${type}).${key} invalid HeroTone`);
        }
      }
    } else {
      assert.ok(A2UI_BASIC_COMPONENTS.has(type), `${label}: unknown component "${type}"`);
    }
  }
}

function loadMobileSurface(workflow?: { alert: Function; action: Function }) {
  const iconStubs = new Proxy(
    {},
    {
      get: (_t, prop) => String(prop),
    },
  );
  return phoneModule("../src/features/chat/A2uiSurface", {
    "./WalletPanel": { WalletPanel: "WalletPanel" },
    "./PlanReview": {},
    "lucide-react-native": iconStubs,
    "expo-blur": { BlurView: "BlurView" },
    "expo-clipboard": { setStringAsync: async () => true },
    "@/state/store": { showToast: () => {} },
    "react-native-svg": {
      default: "Svg",
      Svg: "Svg",
      Circle: "Circle",
      Line: "Line",
      Polyline: "Polyline",
    },
    "react-native-webview": { WebView: "WebView" },
    "@/features/voice/native": {
      audioModule: () => ({
        createAudioPlayer: () => ({ play: () => {}, pause: () => {}, remove: () => {} }),
      }),
    },
    "react-native": {
      Alert: { alert: workflow?.alert },
      Image: "Image",
      Modal: "Modal",
      ScrollView: "ScrollView",
      StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 } },
      Switch: "Switch",
      TextInput: "TextInput",
      View: "View",
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    "@/state/hooks": {
      useBotActivity: () => "idle",
      useBots: () => [
        { id: "bot-glory", name: "Glory", role: "Coding" },
        { id: "bot-bob", name: "Big Bob", role: "Review" },
        { id: "bot-alfie", name: "Alfie", role: "Lead" },
      ],
      usePart: () => [],
    },
    "@/state/link": {
      chatA2uiAction: workflow?.action ?? (() => Promise.resolve({ ok: true, idempotent: false, actionId: "a1", route: "bot", surface: {} })),
      chatA2uiFunction: () => Promise.resolve({ ok: true, idempotent: false, kind: "callAgentFunction", functionCallId: "f1" }),
      chatA2uiPatchData: () => Promise.resolve({ ok: true, surfaceId: "s1", dataModel: {}, updatedAt: Date.now(), surface: {} }),
    },
    "@/ui/LinkHold": { openLink: () => {} },
    "@/ui": {
      Badge: "Badge",
      BotAvatar: "BotAvatar",
      Button: "Button",
      haptic: { tap: () => {}, success: () => {} },
      T: "T",
      Tap: "Tap",
      radius: { sm: 8, md: 12, lg: 14 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme: () => ({
        dark: true,
        colors: {
          ink: "#ffffff",
          surface: "#1a1a1a",
          sunken: "#111111",
          line: "#333333",
          accent: "#3b82f6",
          onAccent: "#ffffff",
          warning: "#f59e0b",
          muted: "#888888",
          danger: "#ef4444",
        },
      }),
    },
    "./navigate": { openChat: () => {}, openSpace: () => {} },
  }) as { A2uiSurface: (props: { surface: A2uiSurfaceData; chatId: string; richCards?: boolean }) => unknown };
}

test("phone uses a native alert for a named workflow and Cancel never approves it", async () => {
  const decisions: boolean[] = [];
  const prompt = recipeWorkflowPrompt({ name: "Check deliveries", id: "wf-local", token: "ticket" });
  const { A2uiSurface } = loadMobileSurface({
    alert: (_title: string, text: string, buttons: { text: string; onPress(): void }[]) => {
      assert.match(text, /Check deliveries[\s\S]*wf-local/);
      assert.deepEqual(buttons.map(b => b.text), ["Cancel", "Run workflow"]);
      buttons[decisions.length].onPress();
    },
    action: async (_chat: string, _payload: unknown, confirm: (text: string) => Promise<boolean>) => {
      const approved = await confirm(prompt);
      decisions.push(approved);
      return approved ? {} : null;
    },
  });
  const surface = { surfaceId: "sample", catalogId: A2UI_BOTKINS_CATALOG_ID, updatedAt: 1, dataModel: {}, components: [
    { id: "root", component: "Button", child: "label", action: { event: { name: "request_flow" } } },
    { id: "label", component: "Text", text: "Preview" },
  ] };
  const view = await mount(el(A2uiSurface as never, { surface, chatId: "chat", rich: true }));
  try {
    for (let i = 0; i < 2; i++) await act(async () => view.root.root.findByProps({ title: "Preview" }).props.onPress());
    assert.deepEqual(decisions, [false, true]);
  } finally { await view.unmount(); }
});

test("mobile link-host strictly validates and mounts all 10 golden A2UI recipes (initial + in-place mutation)", async () => {
  const recipes = loadRecipes();
  assert.equal(recipes.length, 10, "expected 10 golden A2UI recipes covering all 9 archetypes");

  const { A2uiSurface } = loadMobileSurface();
  const warnings: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  const capture = (...args: unknown[]) => {
    const msg = args.map(String).join(" ");
    if (msg.includes("react-test-renderer is deprecated")) return;
    warnings.push(msg);
  };
  console.warn = capture;
  console.error = capture;

  try {
    for (const recipe of recipes) {
      const created = applyA2uiMessages([], recipe.messages, { now: 1_700_000_000_000 });
      assert.equal(created.createdIds.length, 1, `${recipe.id}: expected 1 created surface`);
      const surfaceId = created.createdIds[0];
      const surface = created.surfaces.get(surfaceId) as A2uiSurfaceData;
      assert.ok(surface, `${recipe.id}: created surface missing`);
      assert.equal(surface.catalogId, A2UI_BOTKINS_CATALOG_ID);
      assert.equal(hasUnsupportedA2uiComponent(surface), false, `${recipe.id}: contains unsupported component`);

      assertStrictCatalogSchema(surface.components as Array<Record<string, unknown>>, `${recipe.id} (initial)`);

      const summary = summarizeA2uiSurface(surface);
      assert.ok(summary.text && summary.text.trim().length > 0, `${recipe.id}: empty summary`);

      const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-mobile-recipes", richCards: true }));
      const jsonInitial = JSON.stringify(mounted.root.toJSON());
      assert.ok(jsonInitial.length > 80, `${recipe.id}: initial Mobile A2uiSurface render empty`);
      assert.ok(!jsonInitial.includes("Unknown component"), `${recipe.id}: rendered unknown component`);

      const mutated = applyA2uiMessages([...created.surfaces.values()], recipe.mutations, { now: 1_700_000_005_000 });
      assert.deepEqual(mutated.createdIds, [], `${recipe.id}: mutation must not create duplicate surfaces`);
      assert.deepEqual(mutated.updatedIds, [surfaceId], `${recipe.id}: mutation must update ${surfaceId} in place`);
      assert.equal(mutated.surfaces.size, 1, `${recipe.id}: must remain a single surface`);
      const mutatedSurface = mutated.surfaces.get(surfaceId) as A2uiSurfaceData;
      assert.equal(hasUnsupportedA2uiComponent(mutatedSurface), false, `${recipe.id}: mutated surface has unsupported component`);
      assertStrictCatalogSchema(mutatedSurface.components as Array<Record<string, unknown>>, `${recipe.id} (mutated)`);

      await act(async () => {
        mounted.root.update(el(A2uiSurface as never, { surface: mutatedSurface, chatId: "c-mobile-recipes", richCards: true }));
      });
      const jsonMutated = JSON.stringify(mounted.root.toJSON());
      assert.ok(jsonMutated.length > 80, `${recipe.id}: mutated Mobile A2uiSurface render empty`);
      assert.ok(!jsonMutated.includes("Unknown component"), `${recipe.id}: mutated render had unknown component`);
      await mounted.unmount();
    }
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }

  assert.deepEqual(warnings, [], `unexpected mobile warnings/errors: ${warnings.join("; ")}`);
});
