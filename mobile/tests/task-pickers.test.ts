// The Tasks pickers ("task-factory-v1"): Project, Filter and Group by as glass pills with menus, not chip rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as el } from "react";
import { BUILTIN_TASK_FILTERS, SWIMLANE_MODES, type SavedTaskFilter } from "../src/features/work/factory";
import { mount, phoneModule } from "./render-phone";
import * as sections from "../src/features/chat/sections";

test("Threads uses one glass menu for long section lists and preserves saved order", async () => {
  const writes: unknown[] = [], picks: string[] = [];
  const { ChatChips } = phoneModule("../src/features/chat/ChatChips", {
    "react-native": { View: stub("View") }, "@/features/work/TaskPickers": load(),
    "@/state/prefs": { setPrefs: (p: unknown) => writes.push(p) }, "./sections": sections,
  }) as typeof import("../src/features/chat/ChatChips");
  const chips: sections.ChatChip[] = [{ value: "all", label: "All" }, { value: "running", label: "Running", count: 4 }];
  for (let i = 0; i < 80; i++) chips.push({ value: `section:${i}`, label: `Long section name ${i}` });
  const view = await mount(el(ChatChips, { chips, picked: "running", onPick: (v) => picks.push(v) }));
  const tree = view.root.root;
  assert.equal(tree.findAllByType("Glass" as never).length, 1);
  assert.equal(tree.findAll(n => n.props.horizontal).length, 0);
  assert.equal(tree.findByType("T" as never).props.children, "Running · 4");
  const menu = tree.findByType("MenuView" as never);
  assert.deepEqual(on(menu.props.actions), ["running"]);
  assert.equal(menu.props.actions[81].title, "Long section name 79");
  for (const event of ["section:79", "section:missing", "default"]) menu.props.onPressAction({ nativeEvent: { event } });
  assert.deepEqual(picks, ["section:79"]);
  assert.deepEqual(writes, [{ chatChipOrder: sections.withChipAt(chips, "running", 0) }]);
  await view.unmount();
});

const stub = (name: string) => ({ children, ...props }: Record<string, unknown>) => el(name, props, children as never);

function load(width = 375) {
  return phoneModule("../src/features/work/TaskPickers.tsx", {
    "@react-native-menu/menu": { MenuView: stub("MenuView") },
    "lucide-react-native": { ChevronDown: stub("ChevronDown") },
    "react-native": { View: stub("View"), useWindowDimensions: () => ({ width, height: 800 }) },
    "@/ui": {
      Glass: stub("Glass"),
      T: stub("T"),
      radius: { pill: 999 },
      space: { sm: 8 },
      useTheme: () => ({ colors: { muted: "#666" }, control: { chip: 32 } }),
    },
  }) as typeof import("../src/features/work/TaskPickers");
}

const on = (actions: { id: string; state?: string; subactions?: unknown }[]) => actions.filter((a) => a.state === "on").map((a) => a.id);
const own: SavedTaskFilter = { id: "f1", name: "My very long saved filter name", filter: { assignee: "me", stuck: true } };

test("Project picker lists All projects, each project and No project, with a check on the current one", () => {
  const { projectPicker } = load();
  const projects = [{ id: "p1", name: "Bighelp" }, { id: "p2", name: "Botkins" }];
  const all = projectPicker(projects, "", true);
  assert.equal(all.label, "All projects");
  assert.deepEqual(all.actions.map((a) => a.title), ["All projects", "Bighelp", "Botkins", "No project"]);
  assert.deepEqual(on(all.actions), ["project:"]);
  const one = projectPicker(projects, "p2", false);
  assert.equal(one.label, "Botkins");
  assert.deepEqual(on(one.actions), ["project:p2"]);
  assert.ok(!one.actions.some((a) => a.title === "No project"), "No project shows only when a task has none");
  assert.equal(projectPicker(projects, "__none", false).label, "No project");
});

test("Filter picker lists All, the built-in presets and saved filters, and the edits for the one in force", () => {
  const { filterPicker } = load();
  const presets = [...BUILTIN_TASK_FILTERS, own];
  const none = filterPicker({ presets, active: undefined, empty: true, canSave: true });
  assert.equal(none.label, "All");
  assert.deepEqual(none.actions.map((a) => a.title), ["All", ...BUILTIN_TASK_FILTERS.map((f) => f.name), own.name]);
  assert.deepEqual(on(none.actions), ["filter:all"]);
  assert.equal(none.actions.find((a) => a.id === "filter:f1")?.image, "bookmark", "a saved filter is marked as the person's own");

  const saved = filterPicker({ presets, active: own, empty: false, canSave: true });
  assert.equal(saved.label, own.name);
  assert.deepEqual(on(saved.actions), ["filter:f1"]);
  assert.deepEqual(saved.actions.slice(-2).map((a) => a.id), ["filter-rename", "filter-delete"]);

  const builtin = filterPicker({ presets, active: BUILTIN_TASK_FILTERS[0], empty: false, canSave: true });
  assert.ok(!builtin.actions.some((a) => a.id.startsWith("filter-")), "built-in presets can't be renamed or deleted");

  const custom = filterPicker({ presets, active: undefined, empty: false, canSave: true });
  assert.equal(custom.label, "Custom");
  assert.equal(custom.actions.at(-1)?.id, "filter-save");
  assert.ok(!filterPicker({ presets, active: undefined, empty: false, canSave: false }).actions.some((a) => a.id === "filter-save"));
});

test("Group by picker says how the cards are grouped, with a check on the current one", () => {
  const { swimlanePicker } = load();
  const lanes = swimlanePicker(SWIMLANE_MODES, "assignee");
  assert.equal(lanes.label, "By assignee");
  assert.equal(lanes.value, "Assignee");
  assert.equal(swimlanePicker(SWIMLANE_MODES, "none").label, "Group by");
  assert.deepEqual(lanes.actions.map((a) => a.title), ["None", "Epic", "Assignee", "Priority"]);
  assert.deepEqual(on(lanes.actions), ["lanes:assignee"]);
});

test("GlassPicker reads as '<name>, <value>, button', truncates its label and hands the chosen option back", async () => {
  const { GlassPicker } = load();
  const picked: string[] = [];
  const actions = [{ id: "project:", title: "All projects", state: "on" as const }];
  const { root, unmount } = await mount(el(GlassPicker, { name: "Project", value: "All projects", actions, onPick: (id: string) => picked.push(id) }));
  const button = root.root.find((n) => n.props.accessibilityRole === "button");
  assert.equal(button.props.accessibilityLabel, "Project, All projects");
  assert.ok(button.props.style.minHeight >= 44, "hit target is at least 44pt");
  const label = root.root.findByType("T" as never);
  assert.equal(label.props.numberOfLines, 1);
  assert.equal(label.props.children, "All projects");
  const menu = root.root.findByType("MenuView" as never);
  assert.equal(menu.props.title, "Project");
  assert.equal(menu.props.shouldOpenOnLongPress, false, "opens on a tap");
  assert.equal(menu.props.actions, actions);
  menu.props.onPressAction({ nativeEvent: { event: "project:p1" } });
  assert.deepEqual(picked, ["project:p1"]);
  await unmount();
});

test("TaskPickerRows puts Project on its own row on a phone and keeps one row when wide; nothing scrolls", async () => {
  const pills = (mod: ReturnType<typeof load>) => el(mod.TaskPickerRows, { project: el("P"), rest: [el("F", { key: "f" }), el("L", { key: "l" }), false] });
  const phone = load(375);
  const narrow = await mount(pills(phone));
  const rows = narrow.root.root.findAll((n) => (n.type as unknown) === "View" && n.props.style?.flexDirection === "row");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].findAllByType("P" as never).length, 1);
  assert.equal(rows[1].findAllByType("F" as never).length + rows[1].findAllByType("L" as never).length, 2);
  assert.equal(narrow.root.root.findAllByType("ScrollView" as never).length, 0);
  await narrow.unmount();

  const wide = await mount(pills(load(820)));
  assert.equal(wide.root.root.findAll((n) => (n.type as unknown) === "View" && n.props.style?.flexDirection === "row").length, 1);
  await wide.unmount();
});
