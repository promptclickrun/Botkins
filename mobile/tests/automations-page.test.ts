import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import type { AutomationsView } from "../src/state/prefs";
import { mount, phoneModule } from "./render-phone";

function loadAutomationsPage(initialDefault: AutomationsView = "routines") {
  const routes: unknown[] = [];
  const toasts: string[] = [];
  const saved: Partial<{ automationsDefault: AutomationsView }>[] = [];
  let currentDefault: AutomationsView = initialDefault;
  let hapticSelects = 0;

  const kit = new Proxy(
    {
      useTheme: () => ({ colors: {} }),
      space: {},
      haptic: { select: () => { hapticSelects++; } },
      HoldMenu: (props: { children?: ReactNode }) => el("HoldMenu", props, props.children),
      LiquidSegmented: (props: Record<string, unknown>) => el("LiquidSegmented", props),
      Page: ({ pinned, children, actions }: { pinned: ReactNode; children: ReactNode; actions: ReactNode }) =>
        el("Page", {}, actions, pinned, children),
    },
    { get: (o, k) => (k in o ? o[k as keyof typeof o] : typeof k === "string" ? k : undefined) },
  );
  const { RoutinesPage } = phoneModule("../src/features/work/Work", {
    "@/features/home/InboxUpdates": {},
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": {} }),
    "expo-router": { Stack: { Screen: ({ options }) => options.headerRight() }, useLocalSearchParams: () => ({}), router: { push: (route: unknown) => routes.push(route) } },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": { Plus: "Plus" },
    "react-native": { View: "View" },
    "@/ui": kit,
    "@/state/link": {},
    "@/state/prefs": {
      usePrefs: (pick: (prefs: { automationsDefault: AutomationsView }) => unknown) =>
        pick({ automationsDefault: currentDefault }),
      setPrefs: (patch: Partial<{ automationsDefault: AutomationsView }>) => {
        saved.push(patch);
        if (patch.automationsDefault) currentDefault = patch.automationsDefault;
      },
    },
    "@/state/store": {
      useApp: () => true,
      showToast: (text: string) => toasts.push(text),
    },
    "@/state/hooks": {
      useBots: () => [],
      useChats: () => [],
      useRoutines: () => [],
      usePart: () => [],
      useWorkflowRuns: () => [],
      useWorkflows: () => [],
      useCan: () => true,
      useReady: () => true,
    },
    "@/features/chat/navigate": {},
    "@/features/projects/colors": {},
    "./bits": {},
    "./notifyTargets": {},
    "./cron": {},
    "./overview": {},
  });
  return { RoutinesPage, routes, toasts, saved, haptics: () => hapticSelects };
}

test("the Automations pill switches views in place and the plus opens both creation routes in either view", async (t) => {
  const { RoutinesPage, routes, saved } = loadAutomationsPage("routines");
  const screen = await mount(el(RoutinesPage));
  t.after(screen.unmount);

  const pill = () => screen.root.root.findByType("LiquidSegmented" as never);
  const menu = (title: string) => screen.root.root.findAllByType("Menu" as never).find((m) => m.props.title === title)!;

  assert.equal(pill().props.value, "routines");
  assert.deepEqual(
    pill().props.options.map((option: { value: string; label: string }) => option.value),
    ["routines", "workflows"],
  );

  for (const view of ["routines", "workflows", "routines"] as const) {
    await act(async () => pill().props.onChange(view));
    assert.equal(pill().props.value, view);
    assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, view === "routines" ? "No routines yet" : "No workflows yet");
    assert.deepEqual(
      menu("New automation").props.actions.map((x: { title: string }) => x.title),
      ["New routine", "New workflow"],
    );
    for (const id of ["routine", "workflow"]) {
      await act(async () => menu("New automation").props.onPressAction({ nativeEvent: { event: id } }));
      assert.deepEqual(routes.pop(), { pathname: "/" + id + "/[id]", params: { id: "new" } });
    }
  }
  assert.equal(saved.length, 0, "tapping the pill does not overwrite the saved default");
});

test("holding the Automations pill sets the default view and reopening respects it", async (t) => {
  const first = loadAutomationsPage("routines");
  const screen1 = await mount(el(first.RoutinesPage));
  t.after(screen1.unmount);

  const holdMenu = () => screen1.root.root.findByType("HoldMenu" as never);
  assert.equal(holdMenu().props.title, "Open by default");
  assert.deepEqual(
    holdMenu().props.actions.map((a: { id: string; state: string }) => ({ id: a.id, state: a.state })),
    [
      { id: "routines", state: "on" },
      { id: "workflows", state: "off" },
    ],
  );

  await act(async () => holdMenu().props.onPressAction({ nativeEvent: { event: "workflows" } }));
  assert.deepEqual(first.saved, [{ automationsDefault: "workflows" }]);
  assert.equal(first.haptics(), 1);
  assert.deepEqual(first.toasts, ["Opens on Workflows by default"]);
  assert.equal(screen1.root.root.findByType("LiquidSegmented" as never).props.value, "workflows");
  assert.equal(screen1.root.root.findByType("EmptyState" as never).props.title, "No workflows yet");

  const reopened = loadAutomationsPage("workflows");
  const screen2 = await mount(el(reopened.RoutinesPage));
  t.after(screen2.unmount);

  assert.equal(screen2.root.root.findByType("LiquidSegmented" as never).props.value, "workflows");
  assert.equal(screen2.root.root.findByType("EmptyState" as never).props.title, "No workflows yet");
  assert.deepEqual(
    screen2.root.root.findByType("HoldMenu" as never).props.actions.map((a: { id: string; state: string }) => ({ id: a.id, state: a.state })),
    [
      { id: "routines", state: "off" },
      { id: "workflows", state: "on" },
    ],
  );
});

test("readPrefs persists automationsDefault and falls back to routines", () => {
  const { readPrefs } = phoneModule("../src/state/prefs", {
    "@/state/keep": { keep: async () => {}, readKept: async () => null },
  });
  assert.equal(readPrefs({}).automationsDefault, "routines");
  assert.equal(readPrefs({ automationsDefault: "workflows" }).automationsDefault, "workflows");
  assert.equal(readPrefs({ automationsDefault: "other" }).automationsDefault, "routines");
});
