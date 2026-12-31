// Mount the phone's compiled React components in Node. Native views are supplied by each test.
import { transformFileSync } from "@babel/core";
import Module, { createRequire } from "node:module";
import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { create as store } from "zustand";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const load = createRequire(__filename);

const noPrefs = { usePrefs: store(() => ({})) };
/** What was put aside on the phone: one for each test's own preferences, so a press and every list that reads it agree. */
const dismissals = new WeakMap<object, unknown>();
function dismissalsOf(imports: Record<string, unknown>) {
  const prefs = (imports["@/state/prefs"] ?? noPrefs) as { usePrefs: { setState?: unknown }; setPrefs?: unknown };
  if (!dismissals.has(prefs)) dismissals.set(prefs, phoneModule("../src/state/dismissals", {
    "./prefs": { setPrefs: prefs.usePrefs.setState, ...prefs },
    "./useInboxDay": imports["@/state/useInboxDay"] ?? { useInboxDay: () => new Date().setHours(0, 0, 0, 0) },
  }));
  return dismissals.get(prefs);
}
const dismissed = (imports: Record<string, unknown>) => phoneModule("../src/features/face/Dismissed", {
  "react-native": imports["react-native"], "lucide-react-native": imports["lucide-react-native"], "@/ui": imports["@/ui"],
  "@/state/dismissals": imports["@/state/dismissals"] ?? dismissalsOf(imports),
});
/** faceMotion with no scroller and no modal: a test's own gates say what moves. */
function faceMotion(imports: Record<string, unknown>) {
  type Gate = (on: boolean) => boolean;
  const ui = imports["@/ui"] as { useMotion?: Gate } | undefined;
  const motion = ((imports["./useMotion"] ?? imports["../useMotion"]) as { useMotion?: Gate } | undefined)?.useMotion ?? ui?.useMotion;
  const gate = (_ref: unknown, enabled = true) => {
    if (motion) return motion(enabled);
    const shown = (imports["./useOnShow"] as { useOnShow: Gate } | undefined)?.useOnShow(enabled) ?? enabled;
    return (imports["@/state/useAppActive"] as { useAppActive: Gate } | undefined)?.useAppActive(enabled && shown) ?? (enabled && shown);
  };
  return { useFaceMotion: gate, useSeen: gate, FaceViewport: ({ children }: { children: (handlers: object) => unknown }) => children({}) };
}
const modal = (imports: Record<string, unknown>) => phoneModule("../src/ui/Modal", { "react-native": imports["react-native"] });
/** Small modules many screens use: links go through the test's own router, and nothing is kept on a disk. */
const SHARED: Record<string, (imports: Record<string, unknown>) => unknown> = {
  "@/features/face/layout/beside": (imports) => Object.hasOwn(imports, "expo-router") ? phoneModule("../src/features/face/layout/beside", { "expo-router": imports["expo-router"] })
    : { openActivity() {}, openChatModel() {}, openFaceProfile() {}, openPageBeside: () => false },
  // The main screens' Menu button has its own test (tests/main-screen-menu.test.ts).
  "@/features/face/FaceMenuButton": () => ({ FaceMenuButton: "FaceMenuButton" }), "./FaceMenuButton": () => ({ FaceMenuButton: "FaceMenuButton" }),
  // An HTML file's card and its full-size page draw a web view.
  "./PageCard": () => ({ PageCard: "PageCard" }), "@/features/artifacts/PageView": () => ({ PageView: "PageView" }), "./PageView": () => ({ PageRoute: "PageRoute" }),
  // So does pulling a panel open (tests/pull-panel.test.ts).
  "@/ui/PullPanel": () => ({ Pull: ({ panel, onPress, children }: { panel?: () => unknown; onPress?: () => void; children: (press: () => void) => unknown }) => children(() => (panel ? panel() : onPress?.())), usePullOpen: () => undefined, railButton: () => ({ x: 0, y: 0 }) }),
  // The native fade shows its text as it is.
  "./Reveal": () => ({ Reveal: ({ children }: { children?: unknown }) => children }),
  // A chat's updates in its Activity have their own test (tests/chat-updates.test.ts).
  "./ActivityUpdates": () => ({ ActivityUpdates: () => null }),
  // The way out of a card is the real one. A computer has it when the test's own hooks say so (tests/card-dismiss.test.ts).
  "./CardDismiss": (imports) => phoneModule("../src/features/chat/CardDismiss", {
    "react-native": imports["react-native"], "@/ui": imports["@/ui"],
    "@/state/hooks": { useHostCapability: () => false, useHostMember: () => false, useOnline: () => true, ...imports["@/state/hooks"] as object },
    "@/state/link": { attempt: (call: Promise<unknown>) => call, ...imports["@/state/link"] as object },
    "@/state/unified": { parseScopedId: () => null, ...imports["@/state/unified"] as object },
  }),
  // Text as it comes. tests/reply-reveal.test.ts has the pace.
  "./replyReveal": () => ({ usePacedReply: (_chat: string, text: string) => ({ text }), useLandedReply: () => ({}), partRelease() {} }),
  "@/state/dismissals": dismissalsOf, "@/features/face/Dismissed": dismissed, "./Dismissed": dismissed,
  "./faceMotion": faceMotion, "../faceMotion": faceMotion,
  "./reducedMotion": (imports) => phoneModule("../src/ui/reducedMotion", { "react-native": imports["react-native"] }),
  "./Modal": modal, "@/ui/Modal": modal,
  "@/state/keptChats": () => ({ readKept() {}, saveKept() {}, flushKept() {}, resetKept() {}, whenPersonKnown() {}, forgetKeptChats() {} }),
};

export function phoneModule(path: string, imports: Record<string, unknown>, platform: "ios" | "android" | "web" = "ios") {
  const file = load.resolve(path);
  const { code } = transformFileSync(file, {
    babelrc: false, configFile: false, presets: [load.resolve("babel-preset-expo")],
    caller: { name: "metro", platform, engine: "hermes", supportsReactCompiler: true, isDev: false },
  })!;
  const fromFile = createRequire(file);
  const mod = new Module(file);
  mod.filename = file;
  mod.require = (name) => {
    if (Object.hasOwn(imports, name)) return imports[name];
    if (path.includes("/features/voice/")) {
      if (name === "./prefs") return { usePhoneVoice: Object.assign((read: (state: object) => unknown) => read({}), { getState: () => ({}) }) };
      if (name === "./tinyAsr") return { tinyListen: () => { throw new Error("Unexpected local capture"); } };
      if (name === "@/state/chatPrefs") return { useChatPrefs: { getState: () => ({}) } };
      if (name === "react-native" && path.endsWith("/talk")) return { AppState: { addEventListener: () => ({ remove() {} }) } };
    }
    if (name === "./tabletAtStart") return phoneModule("../src/state/tabletAtStart", { "react-native": imports["react-native"] ?? {} }, platform);
    // The way Home is the real one, on the test's own router.
    if (name === "@/features/face/navigation") return phoneModule("../src/features/face/navigation", { "expo-router": imports["expo-router"] ?? { router: {} }, "./FaceFlight": { flyHome: (go: () => void) => go() } }, platform);
    return SHARED[name]?.(imports) ?? fromFile(name);
  };
  mod._compile(code, file);
  return mod.exports;
}

export async function mount(element: ReactElement, options?: Parameters<typeof create>[1]) {
  let root: ReactTestRenderer;
  await act(async () => { root = create(element, options); });
  return { root: root!, unmount: () => act(async () => root!.unmount()) };
}
