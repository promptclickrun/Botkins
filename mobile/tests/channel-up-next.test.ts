import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";
import { findSpills } from "./yoga-layout";

const project = { id: "p", name: "House", todos: [], createdAt: 1, lastUsed: 2 };
const native = { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 } };
const icons = new Proxy({}, { get: (_, key) => String(key) });
const ui = {
  useTheme: () => ({ colors: {}, control: { row: 48 } }), space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 }, radius: { md: 14 },
  T: "T", Tap: "Tap", Row: "Row", Group: "Group", Field: "Field", Button: "Button", IconButton: "IconButton", BotAvatar: "Avatar",
  Label: "Label", TwoUp: "TwoUp", EmptyState: "EmptyState", useTextPrompt: () => ({ node: null }), useShape: () => ({ pose: "flat" }),
};
const imports = { "react-native": native, "lucide-react-native": icons, "@/ui": ui };

test("a folder override uses the project's computer and hides the list until opened", async t => {
  const first = "/home/alex/projects/april";
  const second = "/home/alex/archive/april";
  const options = { id: scopeId("office", "p"), folder: first, folders: [first, second] };
  const changed: string[] = [];
  const { FolderChoice } = phoneModule("../src/features/projects/ProjectFolders", {
    ...imports, "@react-native-menu/menu": { MenuView: "Menu" },
    "@/state/hooks": { useHostCapability: (key, host) => host === "office" && key === "project-folders-v1" },
    "@/state/store": { useApp: read => read({ pairing: { serverId: "home" } }) },
    "@/state/link": {},
  });
  const screen = await mount(el(FolderChoice, { project: options, value: "/gone", change: path => changed.push(path) }));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByType("Row").props.value, "projects/april");
  const { actions, onPressAction } = root.findByType("Menu").props;
  assert.equal(actions.find(action => action.state === "on").title, first);
  onPressAction({ nativeEvent: { event: "folder:/gone" } });
  onPressAction({ nativeEvent: { event: actions[1].id } });
  assert.deepEqual(changed, [second]);
});

test("A pending plan row opens its exact review chat without ticking the to-do; the synced plan stays bounded and fits a narrow screen", async (t) => {
  const calls: unknown[] = [];
  const { UpNext } = phoneModule("../src/features/channels/UpNext", {
    "@/features/home/NeedsYou": phoneModule("../src/features/home/NeedsYou", {
      ...imports, "@/features/chat/A2uiSurface": { A2uiSurface: "A2uiSurface" },
      "expo-router": { router: { push: (route: unknown) => calls.push(route) } },
    }),
    ...imports, "./Pages": phoneModule("../src/features/channels/Pages", imports), "./bits": { Section: ({ action, children }) => el("Section", null, action, children) },
    "@/features/work/bits": { STATUS_LABEL: { working: "Working" } },
    "expo-router": { router: { push: (route: unknown) => calls.push(route) } },
    "@/state/link": { attempt: (call) => call, api: { updateTodo: (...args: unknown[]) => calls.push(args) } },
  });
  const todos = Array.from({ length: 80 }, (_, i) => ({ id: String(i), text: `Item ${i} ` + "very long label ".repeat(10), done: false, createdAt: 100 }));
  const request = { id: "r", title: "Choose a finish", chatId: "review", botId: "b" };
  const tasks = [{ todoId: "1", botId: "b", status: "working" }];
  const props = { dismissed: [], project: { ...project, todos }, tasks, bots: [{ id: "b", name: "B" }], synced: true, onTodos: () => calls.push("todos") };
  const screen = await mount(el(UpNext, { ...props, waiting: [{ request, todo: todos[0] }] }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const checks = () => root.findAllByProps({ accessibilityRole: "checkbox" });
  assert.ok(checks().length > 0 && checks().length < todos.length);
  assert.match(checks()[0].props.accessibilityLabel, /B · Working/);
  const decision = root.findByProps({ title: "Respond" });
  assert.match(decision.props.accessibilityLabel, /Choose a finish/);
  decision.props.onPress();
  assert.deepEqual(calls, [{ pathname: "/chat/request", params: { id: "r", chatId: "review" } }]);
  for (const width of [240, 360, 600]) assert.deepEqual(await findSpills(screen.root.toJSON(), width), []);
  await act(async () => screen.root.update(el(UpNext, { ...props, waiting: [] })));
  assert.equal(root.findAllByProps({ title: "Respond" }).length, 0);
  checks()[0].props.onPress();
  assert.deepEqual(calls[1], ["p", "0", { done: true }]);
});
