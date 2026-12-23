// A2UI cards must never let text run past their edges. This mounts every Botkins and Basic catalog
// component with long words, long sentences and long numbers, lays the tree out with Yoga (React
// Native's flexbox engine) at small and regular iPhone widths, and fails on any box that crosses its
// parent's left or right edge. It also runs the 10 golden recipes and the built-in recipes' samples.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createElement as el } from "react";
import { applyA2uiMessages } from "../link-host/a2ui.mjs";
import type { A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";
import { findSpills } from "./yoga-layout";
// @ts-expect-error plain .mjs fixture shared with the desktop test
import { WORD, overflowCases } from "../../desktop/test/fixtures/a2ui-overflow-cases.mjs";

const BOTKINS = "https://botkins.app/a2ui/catalog/v1.json";
// iPhone SE / mini width minus the chat's message gutters, and a 390-point phone's.
const WIDTHS = [300, 358];

let currentWindow = 390;

function loadSurface() {
  const icons = new Proxy({}, { get: (_t, prop) => String(prop) });
  return phoneModule("../src/features/chat/A2uiSurface", {
    "./WalletPanel": { WalletPanel: "WalletPanel" },
    "./PlanReview": {},
    "lucide-react-native": icons,
    "expo-blur": { BlurView: "BlurView" },
    "expo-clipboard": { setStringAsync: async () => true },
    "@/state/store": { showToast: () => {} },
    "react-native-svg": { default: "Svg", Svg: "Svg", Circle: "Circle", Line: "Line", Polyline: "Polyline" },
    "react-native-webview": { WebView: "WebView" },
    "@/features/voice/native": { audioModule: () => ({ createAudioPlayer: () => ({ play() {}, pause() {}, remove() {} }) }) },
    "react-native": {
      Image: "Image",
      Modal: "Modal",
      Platform: { OS: "ios", select: (o: any) => o.ios ?? o.default },
      ScrollView: "ScrollView",
      StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 }, flatten: (s: unknown) => s },
      Switch: "Switch",
      TextInput: "TextInput",
      View: "View",
      useWindowDimensions: () => ({ width: currentWindow, height: 844 }),
    },
    "@/state/hooks": {
      useBotActivity: () => "idle",
      useBots: () => [
        { id: "bot-glory", name: "Glory the Extremely Verbose Coding Partner", role: WORD },
        { id: "bot-bob", name: "Big Bob", role: "Review" },
      ],
      usePart: () => [],
    },
    "@/state/link": {
      chatA2uiAction: () => Promise.resolve({ ok: true }),
      chatA2uiFunction: () => Promise.resolve({ ok: true }),
      chatA2uiPatchData: () => Promise.resolve({ ok: true }),
    },
    "@/ui/LinkHold": { openLink: () => {} },
    "@/ui": {
      Badge: "Badge",
      BotAvatar: "BotAvatar",
      Button: "Button",
      haptic: { tap() {}, success() {}, select() {} },
      T: "T",
      Tap: "Tap",
      radius: { sm: 8, md: 12, lg: 14 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme: () => ({
        dark: true,
        colors: { ink: "#fff", surface: "#1a1a1a", sunken: "#111", line: "#333", accent: "#3b82f6", onAccent: "#fff", warning: "#f59e0b", muted: "#888", danger: "#ef4444" },
      }),
    },
    "./navigate": { openChat: () => {}, openSpace: () => {} },
  }) as { A2uiSurface: (props: Record<string, unknown>) => unknown };
}

function makeSurface(name: string, components: any[], dataModel: Record<string, unknown>): A2uiSurfaceData {
  return { surfaceId: name.replace(/\W+/g, "-"), version: "1.0", catalogId: BOTKINS, components, dataModel, sendDataModel: false } as unknown as A2uiSurfaceData;
}

async function spillsFor(A2uiSurface: unknown, surface: A2uiSurfaceData) {
  const problems: string[] = [];
  for (const width of WIDTHS) {
    // The chat bubble leaves about 32 points of gutter beside a card.
    currentWindow = width + 32;
    const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-overflow", rich: true, richCards: true }));
    for (const s of await findSpills(mounted.root.toJSON() as never, width)) problems.push(`@${width}pt ${s.over}pt past ${s.side}: ${s.path}`);
    await mounted.unmount();
  }
  return [...new Set(problems)];
}

function quiet<T>(fn: () => Promise<T>) {
  const warn = console.warn;
  const error = console.error;
  console.warn = () => {};
  console.error = () => {};
  return fn().finally(() => {
    console.warn = warn;
    console.error = error;
  });
}

test("no A2UI component lets long text run past the card edge on a phone", async () => {
  const { A2uiSurface } = loadSurface();
  const failures: string[] = [];
  await quiet(async () => {
    for (const [name, components, data] of overflowCases() as Array<[string, any[], Record<string, unknown>]>) {
      const problems = await spillsFor(A2uiSurface, makeSurface(name, components, data));
      if (problems.length) failures.push(`${name}:\n    ${problems.slice(0, 8).join("\n    ")}${""}`);
    }
  });
  assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
});

test("golden recipes and built-in recipe samples fit a phone", async () => {
  const { A2uiSurface } = loadSurface();
  const failures: string[] = [];
  const fixtures = new URL("../../desktop/test/fixtures/a2ui-recipes/", import.meta.url).pathname;
  await quiet(async () => {
    for (const file of readdirSync(fixtures).filter((f) => f.endsWith(".json")).sort()) {
      const recipe = JSON.parse(readFileSync(join(fixtures, file), "utf8"));
      const created = applyA2uiMessages([], recipe.messages, { now: 1 });
      const surface = [...created.surfaces.values()][0] as A2uiSurfaceData;
      const problems = await spillsFor(A2uiSurface, surface);
      if (problems.length) failures.push(`${file}:\n    ${problems.slice(0, 8).join("\n    ")}`);
    }
  });
  assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
});
