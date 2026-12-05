// Mobile TodoList and summarizeTodos tests:
// - pure summary helper covering every status branch (single running, parallel running,
//   single/multiple blocked or failed, mixed blocked+failed, all done, pending-only, empty)
// - rendered TodoList rows: tint, bold text, NOW/BLOCKED/FAILED pills, a still CircleDot for
//   in_progress (hidden from a11y, no animation), glass-backdrop tinting, and accessibility state/labels
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as el } from "react";
import { summarizeTodos } from "../src/features/chat/activityModel";
import type { Todo } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const todo = (id: string, title: string, status: Todo["status"]): Todo => ({ id, title, status });

test("summarizeTodos handles single in_progress with 1-based position", () => {
  const list: Todo[] = [
    todo("1", "Read A2UI table renderer", "done"),
    todo("2", "Stack rows under 430 pt", "in_progress"),
    todo("3", "Match the desktop table", "pending"),
    todo("4", "Run A2UI tests", "pending"),
    todo("5", "Open the PR", "pending"),
  ];
  assert.deepEqual(summarizeTodos(list), {
    lead: "Step 2 of 5",
    detail: "Stack rows under 430 pt",
    text: "Step 2 of 5 · Stack rows under 430 pt",
  });
});

test("summarizeTodos handles multiple parallel in_progress tasks", () => {
  const list: Todo[] = [
    todo("1", "Read renderer", "done"),
    todo("2", "Update mobile TodoList", "in_progress"),
    todo("3", "Update desktop ChatActivity", "in_progress"),
    todo("4", "Run tests", "pending"),
  ];
  assert.deepEqual(summarizeTodos(list), {
    lead: "2 running",
    detail: "1 of 4 done",
    text: "2 running · 1 of 4 done",
  });
});

test("summarizeTodos handles blocked and failed steps when none are in_progress", () => {
  assert.deepEqual(
    summarizeTodos([
      todo("1", "Read files", "done"),
      todo("2", "Wait for API key", "blocked"),
      todo("3", "Deploy", "pending"),
    ]),
    {
      lead: "Blocked:",
      detail: "Wait for API key",
      text: "Blocked: Wait for API key",
    },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Build", "done"),
      todo("2", "Run lint", "failed"),
      todo("3", "Publish", "pending"),
    ]),
    {
      lead: "Failed:",
      detail: "Run lint",
      text: "Failed: Run lint",
    },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Build", "done"),
      todo("2", "Need approval A", "blocked"),
      todo("3", "Need approval B", "blocked"),
      todo("4", "Ship", "pending"),
    ]),
    {
      lead: "2 blocked",
      detail: "1 of 4 done",
      text: "2 blocked · 1 of 4 done",
    },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Lint", "failed"),
      todo("2", "Typecheck", "failed"),
      todo("3", "Build", "done"),
    ]),
    {
      lead: "2 failed",
      detail: "1 of 3 done",
      text: "2 failed · 1 of 3 done",
    },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Done step", "done"),
      todo("2", "Blocked step", "blocked"),
      todo("3", "Failed step", "failed"),
    ]),
    {
      lead: "1 blocked, 1 failed",
      detail: "1 of 3 done",
      text: "1 blocked, 1 failed · 1 of 3 done",
    },
  );
});

test("summarizeTodos handles all done, pending-only, and empty lists", () => {
  assert.deepEqual(
    summarizeTodos([todo("1", "Step 1", "done"), todo("2", "Step 2", "done")]),
    { lead: "All 2 done", text: "All 2 done" },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "Step 1", "done"), todo("2", "Step 2", "pending"), todo("3", "Step 3", "cancelled")]),
    { lead: "1 of 3 done", text: "1 of 3 done" },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "Step 1", "pending"), todo("2", "Step 2", "pending")]),
    { lead: "0 of 2 done", text: "0 of 2 done" },
  );

  assert.deepEqual(summarizeTodos([]), { lead: "", text: "" });
});

const TEST_COLORS = {
  ink: "#42291F",
  muted: "#705746",
  faint: "#A8917B",
  surface: "#FFF8EA",
  accent: "#923F26",
  onAccent: "#FFF7E8",
  accentSoft: "#F3D8C3",
  success: "#41633D",
  warning: "#865514",
  warningSoft: "#F7E3B9",
  danger: "#9F3935",
  dangerSoft: "#F5D8D0",
};

function loadTodoList(opts: { backdrop?: () => string } = {}) {
  const mod = phoneModule("../src/features/chat/TodoList", {
    "react-native": { View: "View" },
    "lucide-react-native": {
      Ban: "Ban",
      Circle: "Circle",
      CircleCheck: "CircleCheck",
      CircleDot: "CircleDot",
      CircleX: "CircleX",
    },
    "@/state/prefs": {
      usePrefs: (sel: (s: { backdrop: string }) => unknown) => sel({ backdrop: opts.backdrop ? opts.backdrop() : "clean" }),
    },
    "@/ui": {
      Group: "Group",
      radius: { pill: 999 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      T: "T",
      tint: (hex: string, alpha: number) => `${hex}@${alpha}`,
      useTheme: () => ({ colors: TEST_COLORS, dark: false }),
    },
    "./activityModel": { summarizeTodos },
  });

  return { TodoList: mod.TodoList };
}

test("mobile TodoList renders highlight tint, bold text, status pills, and accessibility states for single and multi-running tasks", async (t) => {
  let backdrop = "clean";
  const colors = TEST_COLORS;
  const { TodoList } = loadTodoList({ backdrop: () => backdrop });

  const multi: Todo[] = [
    todo("1", "Done step", "done"),
    todo("2", "Parallel A", "in_progress"),
    todo("3", "Parallel B", "in_progress"),
    todo("4", "Waiting", "blocked"),
    todo("5", "Broke", "failed"),
    todo("6", "Later", "pending"),
    todo("7", "Skipped", "cancelled"),
  ];

  const tree = await mount(el(TodoList, { todos: multi, showSummary: true }));
  t.after(tree.unmount);

  const views = tree.root.root.findAllByType("View" as never);
  const rows = views.filter((v) => typeof v.props.accessibilityLabel === "string");
  assert.equal(rows.length, 7);

  // Both parallel in_progress rows receive accentSoft background and selected a11y state,
  // and plain "in progress" label (not singular "current step").
  assert.equal(rows[1].props.style.backgroundColor, colors.accentSoft);
  assert.deepEqual(rows[1].props.accessibilityState, { selected: true });
  assert.equal(rows[1].props.accessibilityLabel, "Parallel A, in progress");

  assert.equal(rows[2].props.style.backgroundColor, colors.accentSoft);
  assert.deepEqual(rows[2].props.accessibilityState, { selected: true });
  assert.equal(rows[2].props.accessibilityLabel, "Parallel B, in progress");

  // Blocked and failed get warningSoft / dangerSoft tints, done/pending/cancelled stay untinted.
  assert.equal(rows[3].props.style.backgroundColor, colors.warningSoft);
  assert.equal(rows[4].props.style.backgroundColor, colors.dangerSoft);
  assert.equal(rows[0].props.style.backgroundColor, undefined);
  assert.equal(rows[5].props.style.backgroundColor, undefined);
  assert.equal(rows[6].props.style.backgroundColor, undefined);

  // Pills present for both NOW rows, BLOCKED, and FAILED.
  const texts = tree.root.root
    .findAllByType("T" as never)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")));
  assert.equal(texts.filter((s) => s === "NOW").length, 2);
  assert.equal(texts.filter((s) => s === "BLOCKED").length, 1);
  assert.equal(texts.filter((s) => s === "FAILED").length, 1);
  assert.ok(texts.includes("2 running"));

  // Single in_progress row gets "current step" label, and glass backdrop uses tinted soft bg.
  backdrop = "mesh";
  const singleTree = await mount(
    el(TodoList, {
      todos: [todo("1", "Only running", "in_progress"), todo("2", "Next", "pending")],
    }),
  );
  t.after(singleTree.unmount);
  const singleRows = singleTree.root.root
    .findAllByType("View" as never)
    .filter((v) => typeof v.props.accessibilityLabel === "string");
  assert.equal(singleRows[0].props.accessibilityLabel, "Only running, in progress, current step");
  assert.deepEqual(singleRows[0].props.accessibilityState, { selected: true });
  assert.equal(singleRows[0].props.style.backgroundColor, `${colors.accentSoft}@0.9`);
});

test("mobile TodoList marks each in_progress row with a still accent ring, with no animation at all", async () => {
  const { TodoList } = loadTodoList();

  const tree = await mount(
    el(TodoList, {
      todos: [
        todo("1", "Done step", "done"),
        todo("2", "Running A", "in_progress"),
        todo("3", "Running B", "in_progress"),
        todo("4", "Pending step", "pending"),
      ],
    }),
  );

  // Two still CircleDot icons (size 20, accent), each in an a11y-hidden View: no spinner, no frame loop
  // (battery review, 2026-12-05; the NOW pill already says which one is under way).
  const icons = tree.root.root.findAllByType("CircleDot" as never);
  assert.equal(icons.length, 2);
  for (const icon of icons) {
    assert.equal(icon.props.size, 20);
    assert.equal(icon.props.color, TEST_COLORS.accent);
    const wrapper = icon.parent!;
    assert.equal(wrapper.type, "View");
    assert.equal(wrapper.props.accessible, false);
    assert.equal(wrapper.props.accessibilityElementsHidden, true);
    assert.equal(wrapper.props.importantForAccessibility, "no-hide-descendants");
  }
  await tree.unmount();
});
