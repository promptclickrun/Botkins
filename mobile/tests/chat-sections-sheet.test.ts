// Threads › More › Sections (src/features/chat/ChatSectionsSheet.tsx): every section in one list,
// edited in the section form, reordered by drag or VoiceOver on its own computer, and deleted only
// after a confirmation that names it. Native views are names; the drag is its `onDrop`.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act, createElement as el } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import * as sections from "../src/features/chat/sections";
import { applyParts, useApp } from "../src/state/store";
import * as team from "../src/state/team";
import * as unified from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const stub = (name: string) => ({ children, ...props }: Record<string, unknown>) => el(name, props, children as never);
const FILING = { capabilities: ["chat-sections-v1"], you: { kind: "owner" } };
const far = (id: string) => unified.scopeId("mac-b", id);

type Alert = { title: string; message: string; buttons: { text: string; onPress?: () => void }[] };

function sheet({ prefs = { chatChipOrder: [] as string[], settingsHost: null as string | null }, entries = [] as unknown[], fail = false } = {}) {
  const calls: unknown[][] = [];
  const routes: unknown[] = [];
  const alerts: Alert[] = [];
  const writes: unknown[] = [];
  const drops: ((key: string, zone: string, index: number) => void)[] = [];
  const link = {
    attempt: async (work: Promise<unknown>) => work.catch(() => undefined),
    callHost: async (...args: unknown[]) => {
      calls.push(args);
      if (fail) throw new Error("no");
    },
    pooledEntries: () => entries,
  };
  const menus = phoneModule("../src/features/chat/sectionMenus", {
    "expo-router": { router: { push: (route: unknown) => routes.push(route) } },
    "react-native": { Alert: { alert: (title: string, message: string, buttons: Alert["buttons"]) => alerts.push({ title, message, buttons }) } },
    "@/state/link": link,
    "@/state/unified": unified,
    "./sections": sections,
  });
  const { default: Sheet } = phoneModule("../src/features/chat/ChatSectionsSheet", {
    "lucide-react-native": new Proxy({}, { get: (_, name) => String(name) }),
    "react-native": { View: stub("View"), StyleSheet: { hairlineWidth: 1 } },
    "react-native-reanimated": { __esModule: true, default: { ScrollView: stub("ScrollView") } },
    "@/features/spaces/sortable": {
      SortArea: stub("SortArea"),
      SortCell: stub("SortCell"),
      SortHandle: stub("SortHandle"),
      useSorter: ({ build, onDrop }: { build: (dragging: boolean) => unknown[]; onDrop: (key: string, zone: string, index: number) => void }) => {
        drops.push(onDrop);
        return { sorter: {}, items: build(false), dragging: false };
      },
    },
    "@/features/spaces/useSortScroll": { useSortScroll: () => ({ scroll: {}, scrollProps: {}, onDragging: () => {} }) },
    "@/state/hooks": { useCan: () => true, usePart: (name: "chatSections") => useApp((state) => state.parts[name]) },
    "@/state/link": link,
    "@/state/prefs": { usePrefs: Object.assign((select: (value: typeof prefs) => unknown) => select(prefs), { getState: () => prefs }), setPrefs: async (patch: unknown) => void writes.push(patch) },
    "@/state/store": { useApp },
    "@/state/team": team,
    "@/state/unified": unified,
    "@/ui": {
      IconButton: stub("IconButton"),
      Label: stub("Label"),
      Loading: stub("Loading"),
      Sheet: stub("Sheet"),
      T: stub("T"),
      Tap: stub("Tap"),
      radius: { md: 14 },
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
      useTheme: () => ({ colors: { ink: "#000", muted: "#666", line: "#ccc", danger: "#f00" }, control: { row: 44 } }),
    },
    "./sectionMenus": menus,
    "./sections": sections,
  }) as { default: () => ReturnType<typeof el> };
  return { Sheet, calls, routes, alerts, writes, drop: (key: string, zone: string, index: number) => act(async () => drops.at(-1)!(key, zone, index)) };
}

function one(state: { link?: "online" | "offline"; parts?: Record<string, unknown> } = {}) {
  useApp.setState({ pairing: { serverId: "mac-a" } as never, unified: false, unifiedHosts: [], link: state.link ?? "online", synced: true });
  applyParts({ meta: FILING, chatSections: [{ id: "s1", name: "Design" }, { id: "s2", name: "Releases" }, { id: "s3", name: "Ideas" }], ...state.parts } as never);
}

const press = (node: ReactTestInstance) => act(async () => void node.props.onPress());
const byLabel = (root: ReactTestInstance, label: string) => root.find((node) => node.props.accessibilityLabel === label || node.props.label === label);

afterEach(() => useApp.setState({ unified: false, unifiedHosts: [], pairing: null, parts: {} as never }));

test("every section shows, empty ones too, and the name, the pencil and New section… open the section form", async () => {
  one();
  const ctx = sheet();
  const view = await mount(el(ctx.Sheet));
  const root = view.root.root;
  assert.deepEqual(root.findAll((node) => node.type === ("SortCell" as never)).map((cell) => cell.props.item.key), ["head:mac-a", "s1", "s2", "s3"]);
  assert.equal(root.findAllByType("Label" as never).length, 0, "one computer needs no heading");
  await press(byLabel(root, "New section"));
  await press(byLabel(root, "Releases, 2 of 3"));
  await press(byLabel(root, "Edit Ideas"));
  assert.deepEqual(ctx.routes, [{ pathname: "/chat/section", params: {} }, { pathname: "/chat/section", params: { id: "s2" } }, { pathname: "/chat/section", params: { id: "s3" } }]);
  await view.unmount();
});

test("delete asks first, naming the section; Cancel and a section already gone delete nothing", async () => {
  one();
  const ctx = sheet();
  const view = await mount(el(ctx.Sheet));
  await press(byLabel(view.root.root, "Delete Design"));
  assert.deepEqual(ctx.alerts.map((alert) => [alert.title, alert.message, alert.buttons.map((button) => button.text)]), [["Delete “Design”?", "Only the section will be deleted. Your threads will stay.", ["Cancel", "Delete section"]]]);
  ctx.alerts[0]!.buttons[0]!.onPress?.();
  assert.deepEqual(ctx.calls, [], "Cancel keeps the section");

  // Deleted elsewhere while the question was open: nothing is sent.
  await press(byLabel(view.root.root, "Delete Releases"));
  await act(async () => void applyParts({ chatSections: [{ id: "s1", name: "Design" }, { id: "s3", name: "Ideas" }] } as never));
  ctx.alerts[1]!.buttons[1]!.onPress?.();
  assert.deepEqual(ctx.calls, []);

  await press(byLabel(view.root.root, "Delete Ideas"));
  await act(async () => void applyParts({ chatSections: [{ id: "s1", name: "Design" }, { id: "s3", name: "Research" }] } as never));
  ctx.alerts[2]!.buttons[1]!.onPress?.();
  assert.deepEqual(ctx.calls, [], "a confirmation for the old name cannot delete the renamed section");

  await press(byLabel(view.root.root, "Delete Design"));
  await act(async () => ctx.alerts.at(-1)!.buttons[1]!.onPress?.());
  assert.deepEqual(ctx.calls, [["mac-a", "link.chats.deleteSection", "s1"]]);
  await view.unmount();
});

test("offline, nothing moves or is deleted, and the sheet says why", async () => {
  one({ link: "offline" });
  const ctx = sheet();
  const view = await mount(el(ctx.Sheet));
  const root = view.root.root;
  assert.equal(byLabel(root, "Delete Design").props.disabled, true);
  assert.equal(byLabel(root, "Edit Design").props.disabled, true);
  assert.equal(byLabel(root, "Design, 1 of 3").props.disabled, true);
  assert.equal(byLabel(root, "New section").props.disabled, true);
  assert.ok(root.findAllByType("SortHandle" as never).every((handle) => handle.props.disabled));
  await ctx.drop("s3", "mac-a", 0);
  assert.deepEqual(ctx.calls, []);
  assert.ok(root.findAll((node) => node.type === ("T" as never) && String(node.props.children).startsWith("Reconnect to your computer")).length);
  await view.unmount();
});

test("a drag or VoiceOver reorders one computer's sections there, and the picker follows a saved order", async () => {
  useApp.setState({ pairing: { serverId: "mac-a" } as never, link: "online", synced: true, unified: true, unifiedHosts: [
    { id: "mac-a", name: "Studio", state: "online", primary: true, included: true, bots: 0 },
    { id: "mac-b", name: "Laptop", state: "online", primary: false, included: true, bots: 0 },
  ] });
  applyParts({ meta: FILING, chatSections: [{ id: "s1", name: "Design" }, { id: "s2", name: "Releases" }, { id: far("t1"), name: "Lab" }, { id: far("t2"), name: "Notes" }] } as never);
  const entries = ["mac-a", "mac-b"].map((serverId) => ({ pairing: { serverId }, link: "online", synced: true, parts: { meta: FILING } }));
  const saved = ["all", "section:" + far("t1"), "running", "section:" + far("t2")];
  const ctx = sheet({ entries, prefs: { chatChipOrder: saved, settingsHost: "mac-b" } });
  const view = await mount(el(ctx.Sheet));
  const root = view.root.root;
  assert.deepEqual(root.findAllByType("Label" as never).map((label) => label.props.children), ["Studio", "Laptop"]);

  // Across computers a drop puts the section back; within one, only that computer hears of it.
  await ctx.drop("s1", "mac-b", 1);
  assert.deepEqual(ctx.calls, []);
  await ctx.drop(far("t2"), "mac-b", 0);
  assert.deepEqual(ctx.calls, [["mac-b", "link.chats.orderSections", ["t2", "t1"]]]);
  // Until the computer sends the new order, the rows stay where they were dropped.
  assert.deepEqual(root.findAll((node) => node.type === ("SortCell" as never)).map((cell) => cell.props.item.key), ["head:mac-a", "s1", "s2", "head:mac-b", far("t2"), far("t1")]);
  // The saved order named those chips: All stays the default view and the two trade places.
  assert.deepEqual(ctx.writes, [{ chatChipOrder: ["all", "section:" + far("t2"), "running", "section:" + far("t1"), "unread", "section:s1", "section:s2"] }]);

  // VoiceOver's Move down on the first section of the other computer.
  const design = byLabel(root, "Design, 1 of 2");
  assert.deepEqual(design.props.accessibilityActions, [{ name: "down", label: "Move down" }]);
  await act(async () => design.props.onAccessibilityAction({ nativeEvent: { actionName: "down" } }));
  assert.deepEqual(ctx.calls.at(-1), ["mac-a", "link.chats.orderSections", ["s2", "s1"]]);
  await view.unmount();
});

test("a refused move puts the rows back and leaves the picker alone", async () => {
  one();
  const ctx = sheet({ fail: true, prefs: { chatChipOrder: ["section:s1", "all"], settingsHost: null } });
  const view = await mount(el(ctx.Sheet));
  await ctx.drop("s3", "mac-a", 0);
  assert.deepEqual(ctx.calls, [["mac-a", "link.chats.orderSections", ["s3", "s1", "s2"]]]);
  assert.deepEqual(view.root.root.findAll((node) => node.type === ("SortCell" as never)).map((cell) => cell.props.item.key), ["head:mac-a", "s1", "s2", "s3"]);
  assert.deepEqual(ctx.writes, []);
  await view.unmount();
});
