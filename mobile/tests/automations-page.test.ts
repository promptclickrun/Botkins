import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { mount, phoneModule } from "./render-phone";

test("the Automations header changes focus in place and the plus opens both creation routes in either view", async (t) => {
  const routes: unknown[] = [];
  const kit = new Proxy(
    {
      useTheme: () => ({ colors: {} }),
      space: {},
      Page: ({ title, actions, children }: { title: ReactNode; actions: ReactNode; children: ReactNode }) =>
        el("Page", {}, title, actions, children),
    },
    { get: (o, k) => (k in o ? o[k as keyof typeof o] : typeof k === "string" ? k : undefined) },
  );
  const { RoutinesPage } = phoneModule("../src/features/work/Work", {
    "expo-router": { router: { push: (route: unknown) => routes.push(route) } },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": { ChevronDown: "Down", Plus: "Plus" },
    "react-native": { View: "View" },
    "@/ui": kit,
    "@/state/link": {},
    "@/state/prefs": {},
    "@/state/store": { useApp: () => true },
    "@/state/hooks": {
      useBots: () => [],
      useChats: () => [],
      useRoutines: () => [],
      usePart: () => [],
      useWorkflowRuns: () => [],
      useWorkflows: () => [],
      useCan: () => true,
    },
    "@/features/chat/navigate": {},
    "@/features/projects/colors": {},
    "./bits": {},
    "./notifyTargets": {},
    "./cron": {},
    "./overview": {},
  });
  const screen = await mount(el(RoutinesPage));
  t.after(screen.unmount);
  const menu = (title: string) => screen.root.root.findAllByType("Menu").find((m) => m.props.title === title)!;
  for (const name of ["Routines", "Workflows", "Routines"]) {
    await act(async () => menu("Automations").props.onPressAction({ nativeEvent: { event: name } }));
    assert.equal(screen.root.root.findByType("EmptyState").props.title, name === "Routines" ? "No routines yet" : "No workflows yet");
    assert.deepEqual(
      menu("New automation").props.actions.map((x: { title: string }) => x.title),
      ["New routine", "New workflow"],
    );
    for (const id of ["routine", "workflow"]) {
      await act(async () => menu("New automation").props.onPressAction({ nativeEvent: { event: id } }));
      assert.deepEqual(routes.pop(), { pathname: "/" + id + "/[id]", params: { id: "new" } });
    }
  }
});
