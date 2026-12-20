import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, useEffect } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { scopedFileId } from "../src/features/files/tree";

function fixture(navigation: { canGoBack(): boolean; back(): void; replace(path: string): void } | undefined = undefined) {
  let shape = { duo: true, wide: true, pose: "flat", tabRoom: 0, fold: null as object | null };
  let size = { width: 820, height: 680 };
  const useVisible = create(() => true);
  const useDeviceShape = create(() => shape);
  const rtl = { isRTL: false };
  const reads: string[] = [];
  const imports = {
    "@/state/useAppActive": { useAppActive: () => true },
    "react-native": { View: "View", Platform: { OS: "ios" }, I18nManager: rtl, useWindowDimensions: () => size,
      FlatList: ({ data, renderItem }) => el("List", null, ...data.map(item => renderItem({ item }))), RefreshControl: "Refresh" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 10, bottom: 20, left: 80, right: 8 }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "expo-router": { router: { push: assert.fail, back: assert.fail, ...navigation }, Stack: { Screen: "Screen" }, useLocalSearchParams: () => ({}), useIsFocused: useVisible },
    "@/ui": { useShape: () => ({ ...useDeviceShape(), viewport: { ...size, insets: { top: 10, bottom: 20, left: 80, right: 8 } } }), useTheme: () => ({ colors: {}, control: {}, type: {} }),
      space: { xl: 20, lg: 16, sm: 8 }, radius: {}, Page: "Page", IconButton: "Icon", T: "Text", Row: "Row", LinkBanner: "Banner", EmptyState: "Empty", Group: "Group", Chip: "Chip" },
    "@/state/store": { useApp: read => read({ synced: true, pairing: { serverId: "a" } }) },
    "@/state/prefs": { usePrefs: () => "clean" },
  };
  // Keep the real shared header, including its menu and direct-link Back fallback.
  const menu = phoneModule("../src/ui/PhoneMenu", {
    "expo-router": imports["expo-router"], "lucide-react-native": imports["lucide-react-native"],
    "./EdgeSwipeHost": { useEdgePaneRegistration() {} }, "./Button": { IconButton: "Icon" },
  });
  const { CompactHeader } = phoneModule("../src/ui/Screen", {
    ...imports, "./PhoneMenu": menu, "./pageRoot": { usePageRoot: () => false }, "./useShape": {}, "./List": {},
    "react-native-keyboard-controller": {}, "expo-router/react-navigation": {}, "./Backdrop": {}, "./backHandler": {},
    "./Glass": {}, "./LoadingGrid": {}, "./Tap": {}, "./theme": { space: { xs: 4, sm: 8 } }, "./Text": { T: "Text" },
    "@/state/appUpdate": {}, "@/state/link": {}, "@/state/launch": {}, "@/state/useLaunchTiming": {},
  });
  const panes = phoneModule("../src/features/files/DuoBrowser", { ...imports, "@/ui": { ...imports["@/ui"], CompactHeader } });
  function FileDetail({ id }) {
    useEffect(() => { reads.push(id); }, [id]);
    return el("Preview", { id });
  }
  return { imports: { ...imports, "@/features/files/DuoBrowser": panes, "./DuoBrowser": panes,
    "./ArtifactView": { FileDetail }, "@/features/artifacts/ArtifactView": { FileDetail } }, reads, rtl,
    hide() { useVisible.setState(false); },
    resize() { useDeviceShape.setState(shape); },
    book() { shape = { ...shape, pose: "book", fold: { x: 360, y: 0, width: 24, height: 680 } }; },
    table() { shape = { ...shape, pose: "laptop", fold: { x: 0, y: 300, width: 820, height: 24 } }; },
    compact() { size = { width: 460, height: 680 }; shape = { ...shape, wide: false, pose: "flat", fold: null }; },
  };
}

test("Duo browser Back leaves an initial route via Home and otherwise pops its caller", async t => {
  let history = false;
  const calls: string[] = [];
  const f = fixture({ canGoBack: () => history, back: () => calls.push("back"), replace: path => calls.push(path) });
  const { DuoBrowser } = f.imports["./DuoBrowser"];
  const view = await mount(el(DuoBrowser, { title: "Projects", detail: null, close: assert.fail }));
  t.after(view.unmount);
  assert.deepEqual(view.root.root.findAllByType("Icon").map(n => n.props.label), ["Menu", "Back"]);
  const back = () => view.root.root.findByProps({ label: "Back" }).props.onPress();
  back();
  history = true;
  back();
  assert.deepEqual(calls, ["/", "back"]);
});

test("Files reads only the selected item, keeping one preview through RTL book, tabletop and cover", async t => {
  const f = fixture();
  const { default: Files } = phoneModule("../src/features/artifacts/ArtifactList", {
    ...f.imports, "@/state/hooks": { useBot: () => null, useBots: () => [{ id: "a" }], useOnline: () => true, useCapability: () => true },
    "@/state/homeTarget": { useHomeId: () => "a" }, "./ArtifactBits": { ArtifactRow: "Artifact" },
    "./data": { useArtifactList: () => ({ loaded: true, items: [{ id: "x" }, { id: "y" }] }) },
  });
  const { root, unmount } = await mount(el(Files));
  t.after(unmount);
  const render = () => act(async () => f.resize());
  const style = (testID: string) => root.root.findByProps({ testID }).props.style;
  assert.deepEqual(f.reads, []);
  await act(async () => root.root.findAllByType("Artifact")[1].props.onPress());
  assert.deepEqual(f.reads, ["y"]);
  f.rtl.isRTL = true;
  f.book(); await render();
  assert.equal(style("browser-list").start, 8);
  assert.equal(style("browser-list").width, 428);
  assert.equal(style("browser-detail").start, 460);
  assert.equal(style("browser-detail").width, 280);
  f.table(); await render();
  assert.equal(style("browser-detail").top, 10);
  assert.equal(style("browser-detail").height, 290);
  assert.equal(style("browser-list").top, 324);
  f.compact(); await render();
  assert.equal(root.root.findByType("Preview").props.id, "y");
  assert.deepEqual(f.reads, ["y"]);
  await act(async () => root.root.findByProps({ label: "Back to Files" }).props.onPress());
  assert.equal(root.root.findAllByType("Preview").length, 0);
  assert.equal(root.root.findAllByType("Artifact").length, 2);
  await act(async () => root.root.findAllByType("Artifact")[0].props.onPress());
  await act(async () => f.hide());
  assert.equal(root.root.findAllByType("Preview").length, 0);
});

test("Workspace previews the chat-scoped path and drops access on a member switch", async t => {
  const f = fixture();
  const useIdentity = create(() => ({ you: { kind: "owner" } }));
  const entry = { path: "/repo/file.ts", name: "file.ts", kind: "file" };
  const tree = { top: "/repo", start: "/repo", folders: { "/repo": { status: "ready" } }, places: [],
    rows: [{ key: entry.path, type: "entry", entry, name: entry.name, depth: 0 }] };
  const { default: Files } = phoneModule("../src/features/files/FilesScreen", {
    ...f.imports, "expo-router": { ...f.imports["expo-router"], useLocalSearchParams: () => ({ chatId: "chat" }) },
    "@/state/hooks": { usePart: () => useIdentity(), useOnline: () => true, useCapability: () => true },
    "@/ui": { ...f.imports["@/ui"], HoldMenu: "Menu", Tap: "Tap", Glass: "Glass", tint: () => "" },
    "react-native": { ...f.imports["react-native"], ScrollView: "Scroll", TextInput: "Input" },
    "@legendapp/list/react-native": { LegendList: f.imports["react-native"].FlatList },
    "@react-native-menu/menu": {}, "expo-clipboard": {}, "@/features/pane/inbox": {},
    "./data": { useFileTree: () => tree, useFind: () => undefined },
  });
  const { root, unmount } = await mount(el(Files));
  t.after(unmount);
  assert.deepEqual(f.reads, []);
  await act(async () => root.root.findByProps({ accessibilityLabel: "file.ts" }).props.onPress());
  assert.deepEqual(f.reads, [scopedFileId("chat", entry.path)]);
  await act(async () => useIdentity.setState({ you: { kind: "member" } }));
  assert.equal(root.root.findAllByType("Preview").length, 0);
  assert.equal(root.root.findByType("Empty").props.title, "Only the owner sees the computer's files");
});

test("Studio selects a real project without pushing or nesting TwoUp and keeps its index on the cover", async t => {
  const f = fixture();
  const projects = [{ id: "p", name: "House", todos: [] }];
  const { ProjectsTab } = phoneModule("../src/features/projects/Projects", {
    ...f.imports, "@/features/work/TeamWork": {}, "./ProjectFolders": {}, "./StudioCover": { StudioCover: "Cover" },
    "@/state/store": { useApp: read => read({ synced: true, parts: { projects } }) },
    "./StudioPages": { StudioPages: ({ items, children }) => children(items) }, "./ProjectPage": { ProjectIndex: "Index" },
    "@/state/hooks": { usePart: () => projects, useMember: () => false, useReady: () => true }, "@/state/link": {},
  });
  const { root, unmount } = await mount(el(ProjectsTab));
  t.after(unmount);
  await act(async () => root.root.findByType("Row").props.onPress());
  const index = root.root.findByType("Index");
  assert.equal(index.props.project.id, "p");
  f.compact(); await act(async () => f.resize());
  assert.ok(root.root.findByType("Index") === index);
  await act(async () => root.root.findByProps({ label: "Back to Projects" }).props.onPress());
  assert.equal(root.root.findAllByType("Index").length, 0);
});
