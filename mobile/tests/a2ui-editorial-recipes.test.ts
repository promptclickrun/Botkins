// Mobile PR 2 tests: catalogVersion 2, editorial Text variants, Collapsible (zero-LLM + openPath),
// Banner (375pt single-line stats + segments), mobile/link-host/a2ui-recipe.mjs, and all 6 built-in recipes.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { act, createElement as el } from "react";
import {
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_VERSION,
  applyA2uiMessages,
  getA2uiRendererCapabilities,
  hasUnsupportedA2uiComponent,
  summarizeA2uiSurface,
} from "../link-host/a2ui.mjs";
import {
  expandRecipeToA2uiMessages,
  parseRecipeJsonStrict,
  validateRecipe,
} from "../link-host/a2ui-recipe.mjs";
import type { A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const builtinRecipesDir = new URL("../../desktop/desktop/a2ui-recipes/", import.meta.url).pathname;

function loadMobileSurface(opts: { width?: number; onPatch?: (...args: unknown[]) => void; onAction?: (...args: unknown[]) => void } = {}) {
  const iconStubs = new Proxy(
    {},
    {
      get: (_t, prop) => String(prop),
    },
  );
  const width = opts.width ?? 375;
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
      Image: "Image",
      Modal: "Modal",
      ScrollView: "ScrollView",
      StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 } },
      Switch: "Switch",
      TextInput: "TextInput",
      View: "View",
      useWindowDimensions: () => ({ width, height: 812 }),
    },
    "@/state/hooks": {
      useBots: () => [
        { id: "bot-glory", name: "Glory", role: "Coding" },
        { id: "bot-gordie", name: "Gordie", role: "Household" },
      ],
      usePart: () => [],
    },
    "@/state/link": {
      chatA2uiAction: (...args: unknown[]) => {
        opts.onAction?.(...args);
        return Promise.resolve({ ok: true, idempotent: false, actionId: "a1", route: "bot", surface: {} });
      },
      chatA2uiFunction: () => Promise.resolve({ ok: true, idempotent: false, kind: "callAgentFunction", functionCallId: "f1" }),
      chatA2uiPatchData: (...args: unknown[]) => {
        opts.onPatch?.(...args);
        return Promise.resolve({ ok: true, surfaceId: "s1", dataModel: {}, updatedAt: Date.now(), surface: {} });
      },
    },
    "@/ui/LinkHold": { openLink: () => {} },
    "@/ui": {
      Badge: "Badge",
      BotAvatar: "BotAvatar",
      Button: "Button",
      haptic: { tap: () => {}, success: () => {}, select: () => {} },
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
  }) as { A2uiSurface: (props: { surface: A2uiSurfaceData; chatId: string; rich?: boolean }) => unknown };
}

test("mobile link-host advertises catalogVersion >= 2 and renders editorial Text variants, Collapsible (zero-LLM + openPath), and Banner on 375pt viewport", async () => {
  assert.ok(A2UI_BOTKINS_CATALOG_VERSION >= 2);
  const caps = getA2uiRendererCapabilities();
  assert.ok(caps["1.0"].catalogVersion >= 2);
  assert.ok(caps["1.0"].supportedCatalogIds.includes(A2UI_BOTKINS_CATALOG_ID));

  const actions: unknown[][] = [];
  const patches: unknown[][] = [];
  const { A2uiSurface } = loadMobileSurface({
    width: 375,
    onAction: (...args) => actions.push(args),
    onPatch: (...args) => patches.push(args),
  });

  const surface: A2uiSurfaceData = {
    surfaceId: "s-mobile-editorial",
    catalogId: A2UI_BOTKINS_CATALOG_ID,
    components: [
      { id: "root", component: "Column", children: ["eyebrow", "meta", "tab", "banner", "col"] },
      { id: "eyebrow", component: "Text", text: "DAILY BRIEF", variant: "eyebrow" },
      { id: "meta", component: "Text", text: "Austin, TX · Clear", variant: "meta" },
      { id: "tab", component: "Text", text: "09:30 AM", variant: "tabular" },
      {
        id: "banner",
        component: "Banner",
        tone: "dawn",
        heroValue: "46°",
        heroSubtitle: "Clear · 84%",
        stats: [
          { value: "4", label: "meetings" },
          { value: "2h 15m", label: "focus" },
          { value: "3", label: "tasks" },
        ],
        segments: [
          { startPct: 5, widthPct: 22, tone: "work", label: "Standup" },
          { startPct: 40, widthPct: 30, tone: "accent", label: "Build" },
        ],
        axisLabels: ["7 AM", "10 AM", "12 PM", "2 PM", "5 PM"],
      },
      {
        id: "col",
        component: "Collapsible",
        label: "+ 6 focus, study & break blocks",
        expandedLabel: "Hide quiet blocks",
        openPath: "/ui/quietOpen",
        variant: "subtle",
        child: "col_body",
      },
      { id: "col_body", component: "Text", text: "Quiet deep work block 2:00 PM" },
    ],
    dataModel: { ui: { quietOpen: false } },
    createdAt: 1,
    updatedAt: 1,
  };

  assert.equal(hasUnsupportedA2uiComponent(surface), false);
  const summary = summarizeA2uiSurface(surface);
  assert.ok(summary.text.includes("DAILY BRIEF"));
  assert.ok(summary.text.includes("46°"));
  assert.ok(summary.text.includes("+ 6 focus, study & break blocks"));

  const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-mobile-ed", rich: true }));
  const initialJson = JSON.stringify(mounted.root.toJSON());
  assert.ok(initialJson.includes("DAILY BRIEF"));
  assert.ok(initialJson.includes("Austin, TX · Clear"));
  assert.ok(initialJson.includes("09:30 AM"));
  assert.ok(initialJson.includes("46°"));
  assert.ok(initialJson.includes("meetings"));
  assert.ok(initialJson.includes("7 AM"));
  assert.ok(!initialJson.includes("Quiet deep work block 2:00 PM"), "collapsed body must not render when closed");

  // Single-line non-wrapping stats check on 375pt viewport: stat text nodes have numberOfLines: 1.
  const textNodes = mounted.root.root.findAllByType("T" as never);
  const statValueNode = textNodes.find((n: any) => n.props.children === "2h 15m");
  assert.ok(statValueNode, "expected stat value text node");
  assert.equal(statValueNode.props.numberOfLines, 1, "Banner stat value must be single-line on 375pt screen");

  // Toggle Collapsible: zero LLM turn, persists openPath via chatA2uiPatchData, reveals child.
  const toggles = mounted.root.root.findAllByType("Tap" as never).filter(
    (n: any) => typeof n.props.onPress === "function" && n.props.accessibilityRole === "button",
  );
  const collapsibleToggle = toggles.find((n: any) => n.props.accessibilityState?.expanded === false);
  assert.ok(collapsibleToggle, "expected Collapsible Tap toggle");
  await act(async () => {
    collapsibleToggle.props.onPress();
  });

  assert.equal(actions.length, 0, "Collapsible toggle must never fire chatA2uiAction (zero-LLM)");
  assert.equal(patches.length, 1, "Collapsible with openPath must persist via chatA2uiPatchData");
  assert.equal(patches[0][0], "c-mobile-ed");
  assert.deepEqual(patches[0][1], {
    surfaceId: "s-mobile-editorial",
    path: "/ui/quietOpen",
    value: true,
  });
  const expandedJson = JSON.stringify(mounted.root.toJSON());
  assert.ok(expandedJson.includes("Quiet deep work block 2:00 PM"), "expanded body should render after tap");
  assert.ok(expandedJson.includes("Hide quiet blocks"), "expandedLabel should display when open");

  await mounted.unmount();
});

test("phone buttons send exact Unicode and restored legacy source IDs with their original surface and event", async () => {
  const actions: unknown[][] = [];
  const { A2uiSurface } = loadMobileSurface({ onAction: (...args) => actions.push(args) });
  for (const id of ["送信_2", "send-now"]) {
    const surfaceId = `test-card:${id}`;
    const surface = { surfaceId, version: "1.0" as const, dataModel: {}, components: [
      { id: "root", component: "Column", children: [id] },
      { id, component: "Button", child: "cafe\u0301", action: { event: { name: "show-note" } } },
      { id: "cafe\u0301", component: "Text", text: "Show note" },
    ] };
    const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-test", rich: true }));
    try {
      const button = mounted.root.root.findByProps({ accessibilityLabel: "Show note" });
      await act(async () => button.props.onPress());
      assert.equal(actions.length, 1);
      assert.partialDeepStrictEqual(actions.pop()?.[1], { surfaceId, sourceComponentId: id, name: "show-note" });
    } finally {
      await mounted.unmount();
    }
  }
});

test("mobile link-host validates, expands, and mounts all 6 built-in curated editorial recipes without warnings", async () => {
  const files = readdirSync(builtinRecipesDir).filter((f) => f.endsWith(".recipe.json")).sort();
  assert.equal(files.length, 6, "expected 6 curated built-in starter recipes");

  const { A2uiSurface } = loadMobileSurface({ width: 390 });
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
    for (const file of files) {
      const raw = readFileSync(join(builtinRecipesDir, file), "utf8");
      const parsed = parseRecipeJsonStrict(raw);
      assert.equal(parsed.ok, true, `${file} failed strict JSON parse: ${JSON.stringify(parsed.errors)}`);
      const validated = validateRecipe(parsed.value, { allowBuiltinPublisher: true });
      assert.equal(validated.valid, true, `${file} failed validation: ${JSON.stringify(validated.errors)}`);

      const expanded = expandRecipeToA2uiMessages(validated.recipe, validated.recipe.sampleData, {
        surfaceId: `m-${validated.recipe.id.replace("/", "-")}`,
        allowBuiltinPublisher: true,
        sendDataModel: true,
      });
      const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
      const surface = applied.surfaces.get(expanded.surfaceId) as A2uiSurfaceData;
      assert.ok(surface, `${file}: surface missing after applyA2uiMessages`);
      assert.equal(hasUnsupportedA2uiComponent(surface), false, `${file}: unsupported component on mobile`);

      const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-mobile-builtins", rich: true }));
      const rendered = JSON.stringify(mounted.root.toJSON());
      assert.ok(rendered.length > 100, `${file}: rendered output too small`);
      assert.ok(!rendered.includes("Unknown component"), `${file}: rendered Unknown component`);
      await mounted.unmount();
    }
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }

  assert.deepEqual(warnings, [], `unexpected mobile warnings/errors: ${warnings.join("; ")}`);
});
