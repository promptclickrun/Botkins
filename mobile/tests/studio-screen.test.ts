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

test("Studio tab pages through projects and opens the new-project form without configuring a stack header", async (t) => {
  const projects = Array.from({ length: 23 }, (_, i) => ({ ...project, id: String(i), name: "Project " + i, lastUsed: i }));
  const pushed: unknown[] = [];
  const { ProjectsTab } = phoneModule("../src/features/projects/Projects", {
    "@/features/files/DuoBrowser": {}, "./ProjectPage": {},
    "@/features/work/TeamWork": { __esModule: true, default: "SharedProjects" },
    ...imports, "./ProjectFolders": { CloneForm: "CloneForm" }, "./StudioCover": { StudioCover: "Cover" },
    "./StudioPages": phoneModule("../src/features/projects/StudioPages", imports),
    "expo-router": { router: { push: (to: unknown) => pushed.push(to) }, useLocalSearchParams: () => ({}), Stack: { Screen: "StackScreen" } },
    "@/state/hooks": { usePart: () => projects, useMember: () => false, useCapability: () => true, useReady: () => true },
    "@/state/link": {}, "@/state/store": { useApp: (read) => read({ synced: true }) },
    "@/ui": { ...ui, Page: ({ tab, actions, children }) => el("Page", { tab }, actions, children) },
  });
  const screen = await mount(el(ProjectsTab));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByType("Page").props.tab, true);
  assert.equal(root.findAllByType("StackScreen").length, 0);
  const rows = () => root.findAllByType("Row");
  assert.ok(rows().length < projects.length);
  assert.equal(rows()[0].props.title, "Project 22");
  await act(async () => root.findByProps({ label: "Next page" }).props.onPress());
  assert.notEqual(rows()[0].props.title, "Project 22");
  await act(async () => root.findByProps({ accessibilityLabel: "Search projects" }).props.onChangeText("Project 16"));
  assert.equal(rows().length, 1);
  rows()[0].props.onPress();
  assert.deepEqual(pushed, [{ pathname: "/projects/[id]", params: { id: "16" } }]);
  await act(async () => root.findByProps({ label: "New project" }).props.onPress());
  assert.ok(root.findByProps({ accessibilityLabel: "New project name" }));
});

test("A pending plan row opens its exact review chat without ticking the to-do; the synced plan stays bounded and fits a narrow screen", async (t) => {
  const calls: unknown[] = [];
  const { StudioPlan } = phoneModule("../src/features/projects/StudioPlan", {
    "@/features/home/NeedsYou": phoneModule("../src/features/home/NeedsYou", {
      ...imports, "@/features/chat/A2uiSurface": { A2uiSurface: "A2uiSurface" },
      "expo-router": { router: { push: (route: unknown) => calls.push(route) } },
    }),
    ...imports, "./StudioPages": phoneModule("../src/features/projects/StudioPages", imports),
    "@/features/work/bits": { STATUS_LABEL: { working: "Working" } },
    "expo-router": { router: { push: (route: unknown) => calls.push(route) } },
    "@/state/link": { attempt: (call) => call, api: { updateTodo: (...args: unknown[]) => calls.push(args) } },
  });
  const todos = Array.from({ length: 80 }, (_, i) => ({ id: String(i), text: `Item ${i} ` + "very long label ".repeat(10), done: false, createdAt: 100 }));
  const request = { id: "r", title: "Choose a finish", chatId: "review", botId: "b" };
  const tasks = [{ todoId: "1", botId: "b", status: "working" }];
  const props = { project: { ...project, todos }, tasks, bots: [{ id: "b", name: "B" }], synced: true, onTodos: () => calls.push("todos") };
  const screen = await mount(el(StudioPlan, { ...props, waiting: [{ request, todo: todos[0] }] }));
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
  await act(async () => screen.root.update(el(StudioPlan, { ...props, waiting: [] })));
  assert.equal(root.findAllByProps({ title: "Respond" }).length, 0);
  checks()[0].props.onPress();
  assert.deepEqual(calls[1], ["p", "0", { done: true }]);
});

test("Project detail keeps its chat dock across local views and scopes activity to this project's conversations", async (t) => {
  const opened: string[] = [];
  const routes: unknown[] = [];
  const chats = [{ id: "thread", projectId: "p", title: "Details", botId: "b", time: 12 }];
  const requests = [{ id: "old", chatId: "thread", time: 12 }, { id: "info", chatId: "thread", kind: "question", choices: ["OK"] },
    { id: "live", chatId: "thread", kind: "permission", time: Date.now() }];
  const parts = { live: { requests, streams: {} }, runs: [{ id: "run", chatId: "thread", title: "Inside" }, { id: "other", chatId: "elsewhere", title: "Outside" }] };
  const hooks = {
    useBots: () => [], useChats: () => chats, usePart: (key) => parts[key], useCan: () => true, useOnline: () => true,
    useMember: () => false, useCapability: (key: string) => key === "project-chat-v1",
    useHostCapability: (key: string, host: string) => key === "project-chat-v1" ? host !== "legacy" : notebook && key === "project-notebook-v1",
    useHostMember: (host: string) => host === "shared",
  };
  let notebook = false;
  const modules = {
    ...imports, "@/state/hooks": hooks, "@/state/store": { useApp: (read) => read({ synced: true, parts }) },
    "expo-router": { Stack: { Screen: "Screen" }, useNavigation: () => ({ isFocused: () => true }), useIsFocused: () => true, router: { push: route => routes.push(route) } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 30 }) },
    "@/features/chat/navigate": { openChat: (id: string) => opened.push(id) },
    "@/state/link": { attempt: (call) => call, api: { projectChat: async () => "own-chat" } },
    "@/ui": { ...ui, Glass: "Glass", IconTile: "Tile", Page: ({ children, pinned, footer }) => el("Page", null, el("Pinned", null, pinned), children, footer) },
    "./StudioPages": phoneModule("../src/features/projects/StudioPages", imports), "./StudioCover": { StudioCover: "Cover" },
  };
  const { ProjectIndex } = phoneModule("../src/features/projects/ProjectPage", {
    ...modules, "@react-native-menu/menu": { MenuView: "Menu" }, "./colors": {}, "./ProjectFactory": {}, "./StudioPlan": { StudioPlan: "Plan" },
    "@/state/prefs": { usePrefs: () => false }, "@/features/artifacts/ArtifactBits": {}, "@/features/work/bits": {},
    "@/features/spaces/data": { useSpacesOn: () => false, useSpaces: () => [] },
    "./StudioHeader": phoneModule("../src/features/projects/StudioHeader", modules), "./ProjectNotebook": { ProjectNotebook: "Notebook" },
  });
  const screen = await mount(el(ProjectIndex, { project }));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.deepEqual(root.findByType("Plan").props.waiting.map(item => item.request.id), ["live"]);
  assert.equal(root.findByType("Pinned").findAllByProps({ accessibilityRole: "tab" }).length, 5);
  root.findByProps({ accessibilityLabel: "New thread" }).props.onPress();
  assert.deepEqual(routes, [{ pathname: "/chat/new", params: { project: "p" } }]);
  await act(async () => root.findByProps({ accessibilityLabel: "Activity" }).props.onPress());
  assert.equal(root.findAllByType("Plan").length, 0);
  assert.equal(root.findAllByProps({ title: "Outside" }).length, 0);
  root.findByProps({ title: "Inside" }).props.onPress();
  await act(async () => root.findByProps({ accessibilityLabel: "Project chat" }).props.onPress());
  assert.deepEqual(opened, ["thread", "own-chat"]);
  await act(async () => screen.root.update(el(ProjectIndex, { key: "remote", project: { ...project, id: scopeId("office", "p"), folder: "/work/secret" } })));
  assert.equal(screen.root.root.findAllByProps({ children: "secret" }).length, 0);
  screen.root.root.findByProps({ accessibilityLabel: "New thread" }).props.onPress();
  assert.deepEqual(routes.at(-1), { pathname: "/chat/new", params: { project: scopeId("office", "p") } });
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Project chat" }).props.onPress());
  assert.equal(opened.at(-1), scopeId("office", "own-chat"));
  await act(async () => screen.root.update(el(ProjectIndex, { key: "legacy", project: { ...project, id: scopeId("legacy", "p") } })));
  assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "Project chat" }).length, 0);
  assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "New thread" }).length, 1);
  await act(async () => screen.root.update(el(ProjectIndex, { key: "shared", project: { ...project, id: scopeId("shared", "p") } })));
  assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "Project chat" }).length, 0);
  assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "New thread" }).length, 0);
  await act(async () => screen.root.update(el(ProjectIndex, { project, onClose: assert.fail })));
  assert.equal(screen.root.root.findAllByType("Screen").length, 0);
  assert.equal(screen.root.root.findAllByType("TwoUp").length, 0);
  assert.equal(screen.root.root.findByType("Plan").props.project.id, project.id);
  notebook = true;
  await act(async () => screen.root.update(el(ProjectIndex, { key: "notebook", project })));
  const tabs = () => screen.root.root.findByType("Pinned").findAllByProps({ accessibilityRole: "tab" }).map((tab) => tab.props.accessibilityLabel);
  assert.deepEqual(tabs(), ["Plan", "Threads", "Tasks", "Notebook", "Files", "Activity"]);
  await act(async () => screen.root.root.findByProps({ accessibilityRole: "tab", accessibilityLabel: "Notebook" }).props.onPress());
  assert.equal(screen.root.root.findByType("Notebook").props.active, true);
  notebook = false;
  await act(async () => screen.root.update(el(ProjectIndex, { key: "notebook", project })));
  assert.equal(screen.root.root.findAllByType("Notebook").length, 0);
  assert.ok(!tabs().includes("Notebook"));
});
