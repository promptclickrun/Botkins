// Mobile tests for A2UI Catalog v3 QuestionCard primitive & botkins/question-card Marketplace recipe:
// - interactive step navigation (Q1 -> Q2 -> Back preserving Q1 answer -> Skip -> 1 skipped -> Send)
// - zero-LLM chatA2uiPatchData persistence for stepIndex & answersPath in live mode
// - strict preview mode isolation (zero host actions or patches, local submitted summary, Start over reset)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el } from "react";
import {
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_VERSION,
  applyA2uiMessages,
  hasUnsupportedA2uiComponent,
  setDataAtPointer,
  summarizeA2uiSurface,
  validateA2uiPatchDataPayload,
} from "../link-host/a2ui.mjs";
import {
  expandRecipeToA2uiMessages,
  parseRecipeJsonStrict,
  validateRecipe,
} from "../link-host/a2ui-recipe.mjs";
import { mix } from "../src/data/marketColors";
import type { A2uiActionPayload, A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { contrast, themeById, type ThemeDef } from "../src/ui/themes";
import { mount, phoneModule } from "./render-phone";

const recipePath = new URL("../../recipes/botkins/question-card/1.0.0.recipe.json", import.meta.url).pathname;

function loadMobileSurface(opts: {
  width?: number;
  appearance?: { theme: ThemeDef; mode: "light" | "dark" };
  onAction?: (chatId: string, payload: A2uiActionPayload) => void;
  onPatch?: (...args: unknown[]) => void;
} = {}) {
  const iconStubs = new Proxy({}, { get: (_t, prop) => String(prop) });
  const width = opts.width ?? 375;
  const useTheme = () => {
    const { theme, mode } = opts.appearance ?? { theme: themeById("ink"), mode: "light" };
    return { dark: mode === "dark", mono: theme.mono, colors: theme[mode], type: { footnote: {}, caption: {}, subhead: {}, title2: {}, callout: {} } };
  };
  const haptic = { tap() {}, select() {}, success() {}, warn() {} };
  const { T } = phoneModule("../src/ui/Text", { "react-native": { Text: "Text" }, "./theme": { useTheme } });
  const { Tap } = phoneModule("../src/ui/Tap", {
    "react-native": { Pressable: "Tap" },
    "./haptics": { haptic },
    "react-native-reanimated": {
      __esModule: true,
      default: { createAnimatedComponent: (component: string) => component },
      useSharedValue: (value: number) => ({ value }),
      useAnimatedStyle: (style: () => unknown) => style,
      withTiming: (value: number) => value,
      withSpring: (value: number) => value,
    },
  });
  return phoneModule("../src/features/chat/A2uiSurface", {
    "./WalletPanel": { WalletPanel: "WalletPanel" },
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
      chatA2uiAction: (chatId: string, payload: A2uiActionPayload) => {
        opts.onAction?.(chatId, payload);
        return Promise.resolve({ ok: true, idempotent: false, actionId: "a1", route: "bot", surface: {} });
      },
      chatA2uiFunction: () => Promise.resolve({ ok: true, idempotent: false, kind: "callAgentFunction", functionCallId: "f1" }),
      chatA2uiPatchData: (...args: unknown[]) => {
        opts.onPatch?.(...args);
        return Promise.resolve({ ok: true, surface: {} });
      },
    },
    "@/ui/LinkHold": { openLink: () => {} },
    "@/ui": {
      Badge: "Badge",
      BotAvatar: "BotAvatar",
      Button: "Button",
      T,
      Tap,
      haptic,
      radius: { xs: 6, sm: 10, md: 14, lg: 18, pill: 999 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme,
    },
    "./navigate": { openChat: () => {}, openSpace: () => {} },
  }) as {
    A2uiSurface: (props: {
      surface: A2uiSurfaceData;
      chatId: string;
      rich?: boolean;
      preview?: boolean;
      previewResetKey?: number;
    }) => unknown;
  };
}

function buildQuestionCardSurface(): A2uiSurfaceData {
  const raw = readFileSync(recipePath, "utf8");
  const parsed = parseRecipeJsonStrict(raw);
  assert.equal(parsed.ok, true);
  const validated = validateRecipe(parsed.value, { allowBuiltinPublisher: true });
  assert.equal(validated.valid, true);
  const expanded = expandRecipeToA2uiMessages(validated.recipe, validated.recipe.sampleData, {
    surfaceId: "m-question-card",
    allowBuiltinPublisher: true,
    sendDataModel: true,
  });
  const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
  const surface = applied.surfaces.get("m-question-card") as A2uiSurfaceData;
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);
  return surface;
}

function collectText(node: any): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (typeof node === "object") {
    if (Array.isArray(node.children)) return node.children.map(collectText).join("");
    if (node.props && "children" in node.props) return collectText(node.props.children);
  }
  return "";
}

function findTapByText(root: any, label: string) {
  return root.root.findAllByType("Tap" as never).find((node: any) => {
    return collectText(node).includes(label);
  });
}

test("long choices page without sending and preserve the selection when returning", async () => {
  const surfaceId = "long-list";
  const options = Array.from({ length: 9 }, (_, i) => ({ id: `album${i}`, label: `Album ${i}` }));
  const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface: {
    surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components: [{
      id: "root", component: "QuestionCard", questions: [{ id: "album", prompt: "Which album?", options }],
    }],
  } }]);
  const actions: A2uiActionPayload[] = [];
  const { A2uiSurface } = loadMobileSurface({ onAction: (_, payload) => actions.push(payload) });
  const { root, unmount } = await mount(el(A2uiSurface as never, { surface: surfaces.get(surfaceId), chatId: "album", rich: true }));
  const page = (label: string) => act(async () => root.root.findByProps({ accessibilityLabel: label }).props.onPress());
  assert.equal(findTapByText(root, "Album 8"), undefined);
  await page("Next choices");
  await page("Next choices");
  await act(async () => findTapByText(root, "Album 8").props.onPress());
  await page("Previous choices");
  await page("Next choices");
  assert.equal(findTapByText(root, "Album 8").props.accessibilityState.checked, true);
  assert.equal(actions.length, 0);
  await act(async () => findTapByText(root, "Send").props.onPress());
  assert.deepEqual(actions[0].context?.answers, { album: { optionId: "album8" } });
  await unmount();
});

test("unbound answers survive remounts, and only a successful Send closes the question", async () => {
  const surfaceId = "review";
  const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface: {
    surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components: [{
      id: "root", component: "QuestionCard", status: "pending", questions: [
        { id: "day", prompt: "When?", options: [{ id: "sat", label: "Saturday" }] },
        { id: "place", prompt: "Where?", options: [{ id: "park", label: "Park" }], allowCustom: true },
      ],
    }],
  } }]);
  const saved = surfaces.get(surfaceId)!;
  let attempts = 0;
  const { A2uiSurface } = loadMobileSurface({
    onPatch: (_, payload) => {
      for (const { path, value } of validateA2uiPatchDataPayload(payload).patches) {
        saved.dataModel = setDataAtPointer(saved.dataModel, path, value);
      }
    },
    onAction: (_, payload) => {
      if (++attempts === 1) throw new Error("Queue full");
      assert.equal(payload.dataModel, undefined);
      assert.deepEqual(payload.context?.answers, { day: { optionId: "sat" }, place: { customText: "Library" } });
    },
  });
  const open = () => mount(el(A2uiSurface as never, { surface: structuredClone(saved), chatId: "chat", rich: true }));
  let screen = await open();
  const press = (label: string) => act(async () => findTapByText(screen.root, label).props.onPress());
  await press("Saturday");
  await press("Continue");
  await screen.unmount();
  screen = await open();
  assert.match(collectText(screen.root.toJSON()), /Where\?/);
  await act(async () => screen.root.root.findByType("TextInput" as never).props.onChangeText("Library"));
  await press("Send");
  assert.match(collectText(screen.root.toJSON()), /Queue full/);
  await screen.unmount();
  screen = await open();
  assert.equal(screen.root.root.findByType("TextInput" as never).props.value, "Library");
  await press("Send");
  await screen.unmount();
  screen = await open();
  assert.match(collectText(screen.root.toJSON()), /Answers sent.*Saturday.*Library/);
  assert.equal(findTapByText(screen.root, "Send"), undefined);
  assert.equal(attempts, 2);
  assert.match(summarizeA2uiSurface(saved).text, /Answers sent/);
  await screen.unmount();
});

test("QuestionCard keeps the selected check and submit label visible and sends the chosen design once", async () => {
  const surfaceId = "review-demo-choice";
  const appearance = { theme: themeById("ink"), mode: "dark" as "dark" | "light" };
  const actions: A2uiActionPayload[] = [];
  const { A2uiSurface } = loadMobileSurface({ appearance, onAction: (_, payload) => actions.push(payload) });
  for (const [themeId, mode] of [["ink", "dark"], ["ink", "light"], ["honey", "light"]] as const) {
    appearance.theme = themeById(themeId);
    appearance.mode = mode;
    const { surface } = appearance.theme[mode];
    for (const submitLabel of ["Use this design", undefined]) {
      const components = [
        { id: "root", component: "Card", child: "choice" },
        {
          id: "choice", component: "QuestionCard", ...(submitLabel && { submitLabel }),
          questions: [{ id: "design", prompt: "Which design should we use?", options: [
            { id: "a", label: "A", badge: "Recommended" }, { id: "b", label: "B" }, { id: "c", label: "C" },
          ] }],
          submitAction: { event: { name: "choose_review_entry" } },
        },
      ];
      const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface: { surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components } }]);
      const screen = await mount(el(A2uiSurface as never, { surface: surfaces.get(surfaceId), chatId: "review", rich: true }));
      const submit = () => findTapByText(screen.root, submitLabel ?? "Send");
      const checkLabel = () => {
        const button = submit();
        const [base, animated] = button.props.style;
        const { backgroundColor, opacity = 1 } = { ...base, ...animated() };
        const { color } = Object.assign({}, ...button.findByType("Text").props.style);
        const fill = mix(surface, backgroundColor, opacity);
        const ratio = contrast(mix(surface, color, opacity), fill);
        assert.ok(ratio >= 4.5, `${themeId} ${mode}: ${ratio.toFixed(2)}:1 for ${submitLabel ?? "Send"}`);
        return fill;
      };
      assert.equal(submit().props.disabled, true);
      const disabledFill = checkLabel();
      await act(async () => findTapByText(screen.root, "Recommended").props.onPress());
      assert.equal(actions.length, 0);
      assert.equal(submit().props.disabled, false);
      assert.notEqual(checkLabel(), disabledFill);
      const check = screen.root.root.findByType("Check" as never);
      assert.ok(contrast(check.props.color, check.parent!.props.style.backgroundColor) >= 3);
      submit().props.onPressIn();
      checkLabel();
      submit().props.onPressOut();
      await act(async () => submit().props.onPress());
      assert.equal(actions.length, 1);
      const payload = actions.pop()!;
      assert.equal(payload.name, "choose_review_entry");
      assert.deepEqual(payload.context?.answers, { design: { optionId: "a" } });
      await screen.unmount();
    }
  }
});

test("mobile QuestionCard navigates steps, preserves Q1 answer on Back, tracks skipped, and submits live action", async () => {
  assert.equal(A2UI_BOTKINS_CATALOG_VERSION, 3);
  const actions: unknown[][] = [];
  const patches: unknown[][] = [];
  const { A2uiSurface } = loadMobileSurface({
    width: 375,
    onAction: (...args) => actions.push(args),
    onPatch: (...args) => patches.push(args),
  });

  const surface = buildQuestionCardSurface();
  const mounted = await mount(el(A2uiSurface as never, { surface, chatId: "c-qc-live", rich: true }));

  // Step 1 renders Q1 and 1/2 count, no Back button yet.
  let text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("Which channel should receive this update first?"));
  assert.ok(text.includes("1/2"), `expected 1/2 in: ${text}`);
  assert.ok(!findTapByText(mounted.root, "Back"), "Back should be hidden on step 1");

  // Select "Canary testers" on Q1 -> patches /answers, zero LLM action.
  const canaryOpt = findTapByText(mounted.root, "Canary testers");
  assert.ok(canaryOpt, "expected Canary testers option");
  await act(async () => {
    canaryOpt.props.onPress();
  });
  assert.equal(actions.length, 0);
  assert.ok(patches.some((p) => (p[1] as { path?: string })?.path === "/answers"));

  // Tap Continue -> advances to Q2 (2/2).
  const continueBtn = findTapByText(mounted.root, "Continue");
  assert.ok(continueBtn, "expected Continue button");
  await act(async () => {
    continueBtn.props.onPress();
  });
  text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("How should I report back once the run finishes?"));
  assert.ok(text.includes("2/2"), `expected 2/2 in: ${text}`);
  assert.ok(findTapByText(mounted.root, "Send"), "last step should show Send");

  // Tap Back -> returns to Q1 with Canary testers still selected.
  const backBtn = findTapByText(mounted.root, "Back");
  assert.ok(backBtn, "expected Back button on Q2");
  await act(async () => {
    backBtn.props.onPress();
  });
  const canaryAfterBack = findTapByText(mounted.root, "Canary testers");
  assert.ok(canaryAfterBack);
  assert.equal(canaryAfterBack.props.accessibilityState?.selected, true, "Back must preserve Q1 answer");

  // Skip Q1 -> advances to Q2 and shows "1 skipped" badge on last step.
  const skipBtn = findTapByText(mounted.root, "Skip");
  assert.ok(skipBtn);
  await act(async () => {
    skipBtn.props.onPress();
  });
  text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("1 skipped"), `last step should show skipped count badge in: ${text}`);

  // Select an option on Q2 and tap Send -> triggers submitAction once.
  const summaryOpt = findTapByText(mounted.root, "Short summary card");
  assert.ok(summaryOpt);
  await act(async () => {
    summaryOpt.props.onPress();
  });
  const sendBtn = findTapByText(mounted.root, "Send");
  assert.ok(sendBtn);
  await act(async () => {
    sendBtn.props.onPress();
  });

  assert.equal(actions.length, 1, "Send should emit one chatA2uiAction");
  text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("Answers recorded"));
  assert.ok(text.includes("Short summary card"));

  await mounted.unmount();
});

test("mobile QuestionCard preview mode stays completely local with zero host RPCs and resets cleanly", async () => {
  const actions: unknown[][] = [];
  const patches: unknown[][] = [];
  const { A2uiSurface } = loadMobileSurface({
    width: 375,
    onAction: (...args) => actions.push(args),
    onPatch: (...args) => patches.push(args),
  });

  const surface = buildQuestionCardSurface();
  const mounted = await mount(
    el(A2uiSurface as never, { surface, chatId: "preview", rich: true, preview: true, previewResetKey: 1 }),
  );

  // Answer Q1 -> Continue -> Answer Q2 -> Send in preview mode.
  await act(async () => {
    findTapByText(mounted.root, "Beta track")!.props.onPress();
  });
  await act(async () => {
    findTapByText(mounted.root, "Continue")!.props.onPress();
  });
  await act(async () => {
    findTapByText(mounted.root, "Only if something fails")!.props.onPress();
  });
  await act(async () => {
    findTapByText(mounted.root, "Send")!.props.onPress();
  });

  assert.equal(actions.length, 0, "preview mode must never call chatA2uiAction");
  assert.equal(patches.length, 0, "preview mode must never call chatA2uiPatchData");

  let text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("Answers recorded"));
  assert.ok(text.includes("Beta track"));
  assert.ok(text.includes("Only if something fails"));

  // Start over resets back to step 1 locally.
  const resetBtn = findTapByText(mounted.root, "Start over");
  assert.ok(resetBtn, "preview submitted summary should offer Start over");
  await act(async () => {
    resetBtn.props.onPress();
  });
  text = collectText(mounted.root.toJSON());
  assert.ok(text.includes("1/2"), `expected 1/2 after Start over in: ${text}`);
  assert.ok(text.includes("Which channel should receive this update first?"));

  await mounted.unmount();
});
