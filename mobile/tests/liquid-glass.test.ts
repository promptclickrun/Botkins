// Mobile tests for the cross-platform Liquid Glass UI kit:
// 1. LiquidOrbLoader respects the 120ms flicker-prevention delay and cleans up Reanimated loops.
// 2. LiquidButton morphs into LiquidPulseDots when loading and suppresses presses while busy.
// 3. LiquidField floats its label, renders error text, and clears via its clear button.
// 4. LiquidToggle triggers haptic feedback and emits toggled boolean values.
// 5. LiquidSegmented exposes tablist/tab roles and switches values.
// 6. LiquidSlider handles accessibility increment/decrement and step clamping.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useRef } from "react";
import { mount, phoneModule } from "./render-phone";

const mockTheme = {
  colors: {
    canvas: "#FFFFFF",
    surface: "#F5F5F3",
    sunken: "#EDEDEA",
    raised: "#FFFFFF",
    ink: "#111111",
    ink2: "#222222",
    muted: "#666666",
    faint: "#999999",
    line: "#E0E0DC",
    lineStrong: "#C8C8C4",
    primary: "#111111",
    onPrimary: "#FFFFFF",
    accent: "#923F26",
    onAccent: "#FFFFFF",
    accentText: "#923F26",
    success: "#225C36",
    warning: "#7A5200",
    danger: "#9B231C",
  },
  dark: false,
  type: { callout: { fontSize: 16, lineHeight: 22 } },
  control: { button: { sm: 36, md: 46, lg: 54 }, field: 50, chip: 36, segmented: 40, icon: 40 },
};

function makeReanimatedMock() {
  let started = 0;
  let cancelled = 0;
  const mock = {
    __esModule: true,
    default: { View: "AnimatedView" },
    Easing: { linear: "linear", ease: "ease", sin: "sin", inOut: () => "inOut" },
    cancelAnimation: () => { cancelled++; },
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useSharedValue: (v: unknown) => {
      const ref = useRef<{ value: unknown } | null>(null);
      if (!ref.current) ref.current = { value: v };
      return ref.current;
    },
    withRepeat: (v: unknown) => { started++; return v; },
    withTiming: (v: unknown) => v,
    withSpring: (v: unknown) => v,
    withSequence: (...vals: unknown[]) => vals[vals.length - 1],
  };
  return { mock, stats: () => ({ started, cancelled }) };
}

test("LiquidOrbLoader hides before 120ms, reveals after delay, and cancels animations on unmount", async (t) => {
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    scheduled.delete(id as unknown as number);
  }) as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const reanim = makeReanimatedMock();
  const { LiquidOrbLoader } = phoneModule("../src/ui/liquid-glass/LiquidLoaders", {
    "expo-linear-gradient": { LinearGradient: "LinearGradient" },
    "react-native": {
      StyleSheet: { hairlineWidth: 0.5, absoluteFill: {}, absoluteFillObject: {} },
      View: "View",
    },
    "react-native-reanimated": reanim.mock,
    "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
    "../theme": { tint: (c: string) => c, useTheme: () => mockTheme },
    "../useMotion": { useMotion: (enabled = true) => enabled, useLoopLedger: () => {} },
  });

  const screen = await mount(el(LiquidOrbLoader, { caption: "Thinking" }));
  t.after(screen.unmount);

  assert.equal(screen.root.toJSON(), null, "LiquidOrbLoader must not render synchronously before 120ms");
  assert.equal(scheduled.size, 1);
  const [[id, entry]] = [...scheduled.entries()];
  assert.equal(entry.ms, 120);

  await act(async () => {
    scheduled.delete(id);
    entry.fn();
  });

  const bar = screen.root.root.findAll(
    (node) => node.type === ("View" as never) && node.props.accessibilityRole === "progressbar",
  );
  assert.equal(bar.length, 1);
  assert.equal(bar[0]!.props.accessibilityLabel, "Loading");
  assert.ok(reanim.stats().started >= 2, "spin and pulse animations start");

  await screen.unmount();
  assert.ok(reanim.stats().cancelled >= 2, "animations cancel cleanly on unmount");
});

test("LiquidButton renders inline LiquidPulseDots while loading and blocks presses", async (t) => {
  const reanim = makeReanimatedMock();
  const loadersMod = phoneModule("../src/ui/liquid-glass/LiquidLoaders", {
    "expo-linear-gradient": { LinearGradient: "LinearGradient" },
    "react-native": {
      StyleSheet: { hairlineWidth: 0.5, absoluteFill: {}, absoluteFillObject: {} },
      View: "View",
    },
    "react-native-reanimated": reanim.mock,
    "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
    "../theme": { tint: (c: string) => c, useTheme: () => mockTheme },
    "../useMotion": { useMotion: (enabled = true) => enabled, useLoopLedger: () => {} },
  });

  let taps = 0;
  const { LiquidButton, LiquidChip } = phoneModule("../src/ui/liquid-glass/LiquidButtons", {
    "expo-linear-gradient": { LinearGradient: "LinearGradient" },
    "react-native": { StyleSheet: { hairlineWidth: 0.5, absoluteFill: {} }, View: "View" },
    "../Glass": { Glass: (p: { children?: unknown }) => el("Glass", p, p.children as never) },
    "../Tap": {
      Tap: (p: { onPress?: () => void; disabled?: boolean; children?: unknown }) =>
        el("Tap", p, p.children as never),
    },
    "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
    "../theme": { radius: { pill: 999 }, slopFor: () => 6, tint: (c: string) => c, useTheme: () => mockTheme },
    "./LiquidLoaders": loadersMod,
  });

  const screen = await mount(
    el(
      "View",
      null,
      el(LiquidButton, { title: "Deploy", variant: "accent", loading: true, onPress: () => { taps++; } }),
      el(LiquidChip, { label: "Drafts", selected: true, count: 3, onPress: () => { taps++; } }),
    ),
  );
  t.after(screen.unmount);

  const tapNodes = screen.root.root.findAllByType("Tap" as never);
  assert.equal(tapNodes[0]!.props.disabled, true);
  assert.deepEqual(tapNodes[0]!.props.accessibilityState, { disabled: false, busy: true });
  const dots = screen.root.root.findAll(
    (n) => n.type === ("View" as never) && n.props.accessibilityRole === "progressbar",
  );
  assert.equal(dots.length, 1, "loading button shows inline LiquidPulseDots");
  assert.equal(taps, 0);

  await act(async () => {
    tapNodes[1]!.props.onPress();
  });
  assert.equal(taps, 1, "LiquidChip fires onPress");
});

test("LiquidField clears text via clear pill and surfaces validation errors", async (t) => {
  const reanim = makeReanimatedMock();
  const iconProxy = new Proxy({}, { get: (_, k) => String(k) });
  const { LiquidField } = phoneModule("../src/ui/liquid-glass/LiquidFields", {
    "lucide-react-native": iconProxy,
    "react-native": { StyleSheet: { hairlineWidth: 0.5 }, TextInput: "TextInput", View: "View" },
    "react-native-reanimated": reanim.mock,
    "../Glass": { Glass: (p: { children?: unknown }) => el("Glass", p, p.children as never) },
    "../Tap": { Tap: (p: { children?: unknown }) => el("Tap", p, p.children as never) },
    "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
    "../theme": {
      radius: { md: 14, pill: 999 },
      space: { xs: 4, sm: 8, md: 12 },
      tint: (c: string) => c,
      useTheme: () => mockTheme,
    },
    "./LiquidLoaders": { LiquidOrbLoader: "LiquidOrbLoader" },
    "./useReducedMotion": { useReducedMotion: () => false },
  });

  let latest = "secret";
  const screen = await mount(
    el(LiquidField, {
      label: "Token",
      value: latest,
      onChangeText: (next: string) => { latest = next; },
      clearable: true,
      error: "Required",
    }),
  );
  t.after(screen.unmount);

  const clearBtn = screen.root.root.findAll(
    (n) => n.type === ("Tap" as never) && n.props.accessibilityLabel === "Clear text",
  );
  assert.equal(clearBtn.length, 1);

  await act(async () => {
    clearBtn[0]!.props.onPress();
  });
  assert.equal(latest, "");

  const texts = screen.root.root.findAllByType("T" as never).map((n) => n.props.children);
  assert.ok(texts.includes("Token"));
  assert.ok(texts.includes("Required"));
});

test("LiquidToggle, LiquidSegmented, and LiquidSlider emit expected values and haptics", async (t) => {
  const reanim = makeReanimatedMock();
  let hapticSelects = 0;
  const { LiquidToggle, LiquidSegmented, LiquidSlider } = phoneModule(
    "../src/ui/liquid-glass/LiquidControls",
    {
      "react-native": {
        StyleSheet: { hairlineWidth: 0.5 },
        useWindowDimensions: () => ({ width: 390, height: 844 }),
        View: "View",
      },
      "react-native-gesture-handler": {
        GestureDetector: (p: { children?: unknown }) => el("GestureDetector", null, p.children as never),
        GestureStateManager: { fail() {}, activate() {} },
        useCompetingGestures: () => ({}),
        usePanGesture: () => ({}),
        useTapGesture: () => ({}),
      },
      "react-native-worklets": {
        scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
      },
      "react-native-reanimated": reanim.mock,
      "../Glass": {
        Glass: (p: { children?: unknown }) => el("Glass", p, p.children as never),
        hasGlass: () => false,
      },
      "../haptics": { haptic: { select: () => { hapticSelects++; } } },
      "../Tap": { Tap: (p: { children?: unknown }) => el("Tap", p, p.children as never) },
      "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
      "../theme": { radius: { pill: 999 }, slopFor: () => 6, useTheme: () => mockTheme },
      "./useReducedMotion": { useReducedMotion: () => false },
    },
  );

  let toggled: boolean | null = null;
  let picked = "one";
  let sliderVal = 50;
  let sliderEnd: number | null = null;

  const screen = await mount(
    el(
      "View",
      null,
      el(LiquidToggle, { checked: false, onChange: (v: boolean) => { toggled = v; }, label: "Glass" }),
      el(LiquidSegmented, {
        options: [
          { value: "one", label: "One" },
          { value: "two", label: "Two", badge: 2 },
        ],
        value: picked,
        onChange: (v: string) => { picked = v; },
      }),
      el(LiquidSlider, {
        value: sliderVal,
        min: 0,
        max: 100,
        step: 10,
        onChange: (v: number) => { sliderVal = v; },
        onChangeEnd: (v: number) => { sliderEnd = v; },
        label: "Blur",
      }),
    ),
  );
  t.after(screen.unmount);

  const sw = screen.root.root.findAll((n) => n.type === ("Tap" as never) && n.props.accessibilityRole === "switch")[0]!;
  await act(async () => {
    sw.props.onPress();
  });
  assert.equal(toggled, true);
  assert.equal(hapticSelects, 1);

  const tabs = screen.root.root.findAll((n) => n.type === ("Tap" as never) && n.props.accessibilityRole === "tab");
  assert.equal(tabs.length, 2);
  await act(async () => {
    tabs[1]!.props.onPress();
  });
  assert.equal(picked, "two");

  const slider = screen.root.root.findAll(
    (n) => n.type === ("View" as never) && n.props.accessibilityRole === "adjustable",
  )[0]!;
  await act(async () => {
    slider.props.onAccessibilityAction({ nativeEvent: { actionName: "increment" } });
  });
  assert.equal(sliderVal, 60);
  assert.equal(sliderEnd, 60);
});

test("LiquidSegmented supports lg header size, accessibilityHint, and measured uneven segment widths", async (t) => {
  const reanim = makeReanimatedMock();
  const { LiquidSegmented } = phoneModule(
    "../src/ui/liquid-glass/LiquidControls",
    {
      "react-native": {
        StyleSheet: { hairlineWidth: 0.5 },
        useWindowDimensions: () => ({ width: 390, height: 844 }),
        View: "View",
      },
      "react-native-gesture-handler": {
        GestureDetector: (p: { children?: unknown }) => el("GestureDetector", null, p.children as never),
        GestureStateManager: { fail() {}, activate() {} },
        useCompetingGestures: () => ({}),
        usePanGesture: () => ({}),
        useTapGesture: () => ({}),
      },
      "react-native-worklets": {
        scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
      },
      "react-native-reanimated": reanim.mock,
      "../Glass": {
        Glass: (p: { children?: unknown }) => el("Glass", p, p.children as never),
        hasGlass: () => false,
      },
      "../haptics": { haptic: { select: () => {} } },
      "../Tap": { Tap: (p: { children?: unknown }) => el("Tap", p, p.children as never) },
      "../Text": { T: (p: { children?: unknown }) => el("T", p, p.children as never) },
      "../theme": { radius: { pill: 999 }, slopFor: () => 6, useTheme: () => mockTheme },
      "./useReducedMotion": { useReducedMotion: () => false },
    },
  );

  const options = [
    { value: "routines", label: "Routines" },
    { value: "workflows", label: "Workflows" },
  ];
  const screen = await mount(
    el(LiquidSegmented, {
      options,
      value: "routines",
      onChange: () => {},
      size: "lg",
      accessibilityLabel: "Automations",
      accessibilityHint: "Hold to choose default",
    }),
  );
  t.after(screen.unmount);

  const tablist = screen.root.root.find((n) => n.type === ("View" as never) && n.props.accessibilityRole === "tablist");
  assert.equal(tablist.props.style.minHeight, 44);
  assert.equal(tablist.props.accessibilityHint, "Hold to choose default");

  const tabs = screen.root.root.findAll((n) => n.type === ("Tap" as never) && n.props.accessibilityRole === "tab");
  await act(async () => {
    tabs[0]!.props.onLayout({ nativeEvent: { layout: { x: 0, width: 100 } } });
    tabs[1]!.props.onLayout({ nativeEvent: { layout: { x: 100, width: 120 } } });
  });

  const renderWorkflows = () =>
    el(LiquidSegmented, {
      options,
      value: "workflows",
      onChange: () => {},
      size: "lg",
      accessibilityLabel: "Automations",
      accessibilityHint: "Hold to choose default",
    });
  await act(async () => {
    screen.root.update(renderWorkflows());
  });
  await act(async () => {
    screen.root.update(renderWorkflows());
  });

  const lens = screen.root.root.findByType("AnimatedView" as never);
  const animatedPart = lens.props.style[1];
  assert.equal(animatedPart.width, 112);
  assert.equal(animatedPart.transform[0].translateX, 104);
});
