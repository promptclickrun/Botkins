import { test } from "node:test";
import assert from "node:assert/strict";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { visibleWork, workActions } from "../src/features/chat/duoActions";

test("Duo actions are contextual, ordered, and never hide a pending decision in overflow", () => {
  const idle = { panes: 0, pulls: 0, queued: 0 };
  assert.deepEqual(workActions(idle), []);
  const all = workActions({ todos: "3/7", agents: "2", activity: "2:02", panes: 2, pulls: 1, queued: 3 });
  assert.deepEqual(all.map(item => item.key), ["todos", "panes", "agents", "activity", "pr", "queue"]);
  assert.deepEqual(visibleWork(all, 466).map(item => item.key), ["todos", "panes", "more"]);
  assert.equal(visibleWork(all, 678).at(-1)?.value, "2");
  assert.equal(visibleWork(all, 951).length, 6);
  assert.deepEqual(workActions({ ...idle, activity: "" }).map(item => item.label), ["Activity"]);
});

test("the native bar replaces its fallback only after attachment and relinquishes it on rotation", async t => {
  const { DuoBar } = phoneModule("../src/features/chat/DuoWork", {
    expo: { requireNativeView: () => "Anchor" },
    "../../../modules/botkins-fold": { Fold: { hasWorkBar: () => true } },
    "react-native": { ScrollView: "ScrollView", View: "View", Modal: "Modal" },
    "lucide-react-native": { ListChecks: "Check", PanelRight: "Panes", Layers: "Layers", Activity: "Activity" },
    "@/ui": { Glass: "Glass", T: "Text", Tap: "Tap", space: {}, useTheme: () => ({ colors: {} }) },
    "@/ui/Screen": {},
  });
  const picks: string[] = [];
  const actions = workActions({ todos: "3/7", panes: 2, pulls: 0, queued: 0, activity: "2:02" });
  const build = (vertical: boolean, idle = false) => el(DuoBar, { actions: idle ? [] : actions, pick: (key: string) => picks.push(key), vertical, height: 678 });
  const { root, unmount } = await mount(build(true));
  t.after(unmount);
  const taps = () => root.root.findAllByType("Tap" as never);
  const anchor = () => root.root.findByType("Anchor" as never);
  assert.equal(taps().length, 3);
  await act(async () => anchor().props.onWorkReady({ nativeEvent: { ready: true } }));
  assert.equal(taps().length, 0, "no duplicate chat pills while attached");
  assert.equal(anchor().props.items[0].value, "3/7");
  await act(async () => anchor().props.onWorkPress({ nativeEvent: { key: "todos" } }));
  await act(async () => root.update(build(false)));
  assert.equal(root.root.findAllByType("Anchor" as never).length, 0);
  assert.equal(taps().length, 3);
  const capsule = () => root.root.findByType("Glass" as never).props.style;
  assert.equal(capsule().height, 44, "the scroll view cannot stretch into a vertical glass column");
  assert.equal(root.root.findByType("ScrollView" as never).props.style.flexGrow, 0);
  await act(async () => taps()[1].props.onPress());
  assert.deepEqual(picks, ["todos", "panes"]);
  await act(async () => root.update(el(DuoBar, { actions: actions.slice(0, 1), selected: "todos", pick: () => {}, vertical: false, height: 1000 })));
  assert.equal(capsule().height, 44);
  assert.equal(taps()[0].props.accessibilityState.selected, true);
  assert.equal(taps()[0].props.style.height, 44);
  assert.equal(taps()[0].props.style.minWidth, 44);
  await act(async () => root.update(build(true, true)));
  assert.equal(root.toJSON(), null, "no space for an empty toolbar");
});
