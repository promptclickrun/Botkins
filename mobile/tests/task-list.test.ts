import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import type { BotTask } from "../src/link/types";

const task = (id: string, status: BotTask["status"], extra: Partial<BotTask> = {}) =>
  ({ id, title: id, status, priority: "normal", updatedAt: 0, createdBy: "owner", botId: "b", ...extra }) as BotTask;

function list(tasks: BotTask[], clearFilters?: () => void) {
  const { TaskList } = phoneModule("../src/features/work/TaskList", {
    "lucide-react-native": { ChevronDown: "ChevronDown", ChevronRight: "ChevronRight", Search: "Search", X: "X" },
    "react-native": { View: "View" },
    "@/ui": {
      Button: "Button", Field: "Field", Group: "Group", IconButton: "IconButton", T: "T", Tap: "Tap",
      space: { sm: 8, md: 12, lg: 16 }, useTheme: () => ({ colors: { muted: "gray" } }),
    },
    "./bits": { STATUS_LABEL: { ready: "Ready", working: "Working", done: "Done" }, PRIORITY_LABEL: { urgent: "Urgent" } },
    "./Work": { TaskRow: "TaskRow" },
  });
  return mount(el(TaskList, {
    tasks, bots: new Map([["b", { id: "b", name: "Alfie" }]]), people: [{ id: "owner", name: "You" }],
    projects: new Map([["p", { name: "Bike shop" }]]), epics: new Map(), clearFilters,
  }));
}

test("Tasks groups by status, keeps urgent tasks first and finds matches inside folded groups", async (t) => {
  const screen = await list([
    task("FAQ", "ready"), task("Demos", "working"), task("Repairs", "done", { projectId: "p" }),
    task("Launch", "ready", { priority: "urgent" }),
  ]);
  t.after(screen.unmount);
  const root = screen.root.root;
  const shown = () => root.findAllByType("TaskRow" as never).map(row => row.props.task.id);
  assert.deepEqual(shown(), ["Demos", "Launch", "FAQ"]);
  await act(async () => root.findByProps({ accessibilityLabel: "Ready, 2" }).props.onPress());
  assert.deepEqual(shown(), ["Demos"]);
  await act(async () => root.findByProps({ label: "Search tasks" }).props.onPress());
  const search = (text: string) => act(async () => root.findByType("Field" as never).props.onChangeText(text));
  await search("  BIKE  ");
  assert.deepEqual(shown(), ["Repairs"]);
  await search("alfie");
  assert.deepEqual(shown(), ["Demos", "Launch", "FAQ", "Repairs"]);
  await search("missing");
  assert.deepEqual(shown(), []);
  await act(async () => root.findByProps({ label: "Close search" }).props.onPress());
  assert.deepEqual(shown(), ["Demos"], "closing search restores the previous folds");
});

test("Tasks offers a way to clear filters when no work matches", async (t) => {
  let cleared = false;
  const screen = await list([], () => { cleared = true; });
  t.after(screen.unmount);
  await act(async () => screen.root.root.findByProps({ title: "Clear filters" }).props.onPress());
  assert.equal(cleared, true);
});
