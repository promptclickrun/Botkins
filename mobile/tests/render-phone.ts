// Mount the phone's compiled React components in Node. Native views are supplied by each test.
import { transformFileSync } from "@babel/core";
import Module, { createRequire } from "node:module";
import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const load = createRequire(__filename);

/** Small modules many screens use: links go through the test's own router, and nothing is kept on a disk. */
const SHARED: Record<string, (imports: Record<string, unknown>) => unknown> = {
  "@/features/face/layout/beside": (imports) => Object.hasOwn(imports, "expo-router") ? phoneModule("../src/features/face/layout/beside", { "expo-router": imports["expo-router"] })
    : { openActivity() {}, openChatModel() {}, openFaceProfile() {} },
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
