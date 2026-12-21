import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { gallerySections } from "../src/features/spaces/gallery";
import { STARTS } from "../src/features/spaces/logic";
import type { SpaceSummary } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const spaces: SpaceSummary[] = [
  { id: "today", name: "Today", builtin: "today", can: "own", mine: true, access: "private", apps: [
    { id: "a", key: "metrics", kind: "line", title: "Weekly sales", changed: true },
    { id: "b", key: "old", kind: "bars", title: "Last year", changed: true, hidden: true },
  ] },
  { id: "shared", name: "Planning", can: "view", access: "team", apps: [
    { id: "c", key: "schedule", kind: "html", title: "Weekly schedule", changed: false },
  ] },
  { id: "ideas", name: "Ideas", builtin: "ideas", apps: [], mine: true },
  { id: "legacy", name: "Family" },
] as SpaceSummary[];

test("Spaces keeps hidden updates separate and matches titles without losing the source computer's page", () => {
  const ids = (query: string, type: string) => gallerySections(spaces, query, type).sections.map(s => [s.title, ...s.entries.map(e => e.app.id)]);
  const { types, boards } = gallerySections(spaces, "", "");
  assert.deepEqual(types, ["App", "Chart"]);
  assert.deepEqual(boards.map(b => b.id), ["ideas", "legacy"]);
  assert.deepEqual(ids("", ""), [["Updated", "a"], ["Other spaces", "c"], ["Hidden", "b"]]);
  assert.deepEqual(ids(" WEEKly ", "Chart"), [["Updated", "a"]]);
  assert.deepEqual(ids("metrics", ""), [], "search by title, never by an internal key");
  assert.deepEqual(gallerySections(spaces, "ideas", "").boards.map(b => b.id), ["ideas"]);
  assert.deepEqual(gallerySections(spaces, "", "Chart").boards, []);
  assert.equal(gallerySections(spaces.slice(2), "sales", "Chart").boards.length, 2, "boards stay reachable when the last app disappears");
});

const native = {
  "@react-native-menu/menu": { MenuView: "Menu" },
  "lucide-react-native": { ArrowRight: "Arrow", ChevronDown: "Chevron", ChevronRight: "Chevron", Ellipsis: "More", Pin: "Pin", Users: "Users" },
  "react-native": { View: "View", useWindowDimensions: () => ({ fontScale: 1 }) },
  "@/ui": {
    brand: {}, radius: {}, space: { md: 12 }, tint: () => "", useTheme: () => ({ colors: {}, control: { button: { md: 46 } }, type: { callout: { fontSize: 17 } } }),
    Tap: "Tap", Dot: "Dot", T: "Text", Field: "Field", IconButton: "Button", EmptyState: "Empty", Label: "Label", Sheet: "Sheet", Row: "Row", Group: "Group",
  },
  "./icons": { coverIcon: () => "Cover", spaceIcon: () => "Icon", START_ICONS: Object.fromEntries(STARTS.map(choice => [choice.value, "Icon"])) },
};

test("Spaces can choose a format, switch layout, search and open the correct result without starting an app in the gallery", async t => {
  const opened: string[][] = [];
  const created: string[] = [];
  const { AppGrid } = phoneModule("../src/features/spaces/AppGrid", {
    ...native,
    "./data": { usePanelPinned: () => false, openPanel: (...args: string[]) => opened.push(args) },
  });
  const screen = await mount(el(AppGrid, { spaces, create: (start: string) => created.push(start) }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const menu = (title: string) => tree.findByProps({ title });
  const press = async (label: string) => act(async () => tree.findByProps({ label }).props.onPress());
  await act(async () => tree.findByType("View" as never).props.onLayout({ nativeEvent: { layout: { width: 332 } } }));
  await act(async () => menu("Start from").props.onPressAction({ nativeEvent: { event: "chart" } }));
  tree.findByProps({ accessibilityLabel: "Describe a new space, Chart" }).props.onPress();
  assert.deepEqual(created, ["chart"]);
  assert.deepEqual(menu("Weekly schedule").props.actions.map((item: any) => item.id), ["pin"]);
  assert.deepEqual(menu("Weekly sales").props.actions.map((item: any) => item.id), ["pin", "share"]);
  await press("Show list");
  await press("Search spaces");
  await act(async () => tree.findByType("Field" as never).props.onChangeText("schedule"));
  assert.equal(tree.findAllByProps({ title: "Weekly sales" }).length, 0);
  assert.deepEqual(opened, []);
  tree.findByProps({ accessibilityLabel: "Open Weekly schedule, App, shared" }).props.onPress();
  assert.deepEqual(opened, [["shared", "c"]]);
  await act(async () => menu("Filter spaces").props.onPressAction({ nativeEvent: { event: "Chart" } }));
  await act(async () => tree.findByProps({ action: "Clear filters" }).props.onAction());
  assert.ok(menu("Weekly sales"));
  await act(async () => screen.root.update(el(AppGrid, { spaces })));
  assert.equal(tree.findAllByProps({ title: "Start from" }).length, 0);
});

test("New space drafts wait for a connection, stay under the host limit and only send on Create", async t => {
  let synced = false;
  const sent: unknown[] = [], opened: string[] = [];
  const NewPanel = phoneModule("../src/features/spaces/NewPanel", {
    ...native,
    "expo-router": { useLocalSearchParams: () => ({ spaceId: "today", standalone: "1", start: "checklist" }) },
    "@/features/chat/navigate": { openChat: (id: string) => opened.push(id) },
    "@/features/work/bits": { BotChips: "Bots" },
    "@/state/hooks": { useCan: () => true, useBots: () => [{ id: "bot" }], useMember: () => true, usePart: () => [] },
    "@/state/prefs": { usePrefs: () => null },
    "@/state/link": { api: { "spaces.newPanel": (payload: unknown) => { sent.push(payload); return { chatId: "thread" }; } }, attempt: async (request: unknown) => request },
    "@/state/store": { useApp: (selector: any) => selector({ synced }) },
    "@/state/unified": {},
    "@/ui/useDraftExit": { useDraftExit: () => ({ finish: (after: () => void) => after() }) },
    "./data": { useSpaces: () => spaces },
  }).default;
  const screen = await mount(el(NewPanel));
  t.after(screen.unmount);
  const sheet = () => screen.root.root.findByType("Sheet" as never).props;
  const field = () => screen.root.root.findByType("Field" as never).props;
  assert.match(field().placeholder, /packing list/);
  await act(async () => field().onChangeText("Bring boots"));
  assert.equal(sheet().actionDisabled, true);
  synced = true;
  await act(async () => field().onChangeText("a".repeat(4001)));
  assert.equal(sheet().actionDisabled, true);
  assert.match(field().error, /4,000/);
  await act(async () => field().onChangeText("Bring boots"));
  assert.equal(sheet().actionDisabled, false);
  assert.deepEqual(sent, []);
  await act(async () => sheet().onAction());
  assert.deepEqual(sent, [{ spaceId: "today", standalone: true, botId: "bot", prompt: "Bring boots", start: "checklist" }]);
  assert.deepEqual(opened, ["thread"]);
});
