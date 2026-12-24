import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import type { NotebookNote } from "../src/link/types";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";
import { findSpills } from "./yoga-layout";

const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
const note = (id: string, extra: Partial<NotebookNote> = {}): NotebookNote =>
  ({ id, kind: "finding", text: "Note " + id, by: "Mira", author: "bot", botId: "mira", at: at(19, 13), ...extra });

const native = { View: "View", TextInput: "TextInput", Alert: { alert: () => {} }, Linking: { openURL: () => {} } };
const icons = new Proxy({}, { get: (_, key) => String(key) });
const ui = {
  useTheme: () => ({ colors: {}, type: {}, control: { field: 44 } }), space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 }, radius: { md: 14, lg: 20, pill: 99 },
  T: "T", Tap: "Tap", Row: "Row", Group: "Group", Field: "Field", Button: "Button", IconButton: "IconButton", BotAvatar: "Avatar", Badge: "Badge",
  Label: "Label", More: "More", EmptyState: "EmptyState", Segmented: "Segmented", Skeleton: "Skeleton", HoldMenu: "HoldMenu", useTextPrompt: () => ({ node: null, ask: () => {} }),
};

function notebookScreen(pages: Record<string, { notes: NotebookNote[]; next?: string; pages?: { path: string; title: string; summary: string; updatedAt: number }[] }>) {
  const calls: unknown[][] = [];
  const opened: unknown[] = [];
  let alert: { title: string; buttons: { text: string; onPress?: () => void }[] } | undefined;
  const api = {
    projectNotebook: async (id: string, query: Record<string, unknown>) => {
      calls.push(["read", id, query]);
      return pages[(query.history ? "history" : query.view as string) + (query.cursor ? ":" + query.cursor : "")] ?? { notes: [] };
    },
    saveProjectNote: async (id: string, input: Record<string, unknown>) => (calls.push(["save", id, input]), note("new", { ...input, by: "You", author: "person" } as Partial<NotebookNote>)),
    resolveProjectNote: async (id: string, noteId: string, reason?: string) => (calls.push(["resolve", id, noteId, reason]), note(noteId, { resolved: { at: at(19, 16), by: "You" } })),
    createWikiPageFor: async (record: unknown) => (calls.push(["wiki", record]), "projects/fieldnotes.md"),
  };
  const { ProjectNotebook } = phoneModule("../src/features/projects/ProjectNotebook", {
    "react-native": { ...native, Alert: { alert: (title: string, _: string, buttons: typeof alert extends undefined ? never : NonNullable<typeof alert>["buttons"]) => (alert = { title, buttons }) } },
    "lucide-react-native": icons, "@/ui": ui, "@react-native-menu/menu": { MenuView: "Menu" },
    "expo-router": { router: { push: (to: unknown) => opened.push(to) } },
    "@/features/wiki/nav": { openPage: (path: string) => opened.push(["page", path]), editPage: (path: string) => opened.push(["edit", path]) },
    "@/state/link": { api, attempt: (call: Promise<unknown>) => call.catch(() => undefined) },
    "@/state/store": { useApp: (read: (state: unknown) => unknown) => read({ pairing: { serverId: "home" } }) },
    "@/state/time": { clockTime: (time: number) => new Date(time).getHours() + ":00" },
  });
  return { ProjectNotebook, calls, opened, alert: () => alert };
}

test("Notebook reads only while shown, opens on Overview, loads more by cursor, and its writes reload without polling", async (t) => {
  const blocker = note("b", { kind: "blocker", by: "Scout", text: "The footbridge is closed.", pr: "https://github.com/o/r/pull/42", branch: "map/east-start", task: { id: "t1", title: "Verify trail" } });
  const screen = notebookScreen({
    overview: { notes: [blocker, note("d", { kind: "decision", by: "You", author: "person", text: "Use the east trailhead." })], next: "c2" },
    "overview:c2": { notes: [note("f2", { text: "Older finding" })] },
    journal: { notes: [blocker] },
  });
  const { ProjectNotebook, calls, opened } = screen;
  const project = { id: "p", name: "Fieldnotes" };
  const view = await mount(el(ProjectNotebook, { project, bots: [{ id: "mira", name: "Mira" }], active: false }));
  t.after(view.unmount);
  const root = view.root.root;
  assert.equal(calls.length, 0);
  assert.equal(root.findAllByType("Skeleton").length, 1);

  await act(async () => view.root.update(el(ProjectNotebook, { project, bots: [], active: true })));
  assert.deepEqual(calls, [["read", "p", { view: "overview" }]]);
  assert.equal(root.findByType("Segmented").props.value, "overview");
  assert.deepEqual(root.findAllByType("Label").map((label) => label.props.children), ["Needs attention", "Decisions"]);
  assert.ok(root.findByProps({ children: "The footbridge is closed." }));
  for (const width of [240, 390, 700]) assert.deepEqual(await findSpills(view.root.toJSON(), width), []);

  await act(async () => root.findByProps({ title: "Load more" }).props.onPress());
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "overview", cursor: "c2" }]);
  assert.ok(root.findByProps({ children: "Older finding" }));
  assert.equal(root.findAllByProps({ title: "Load more" }).length, 0);

  // A task link filters, and Clear drops it.
  await act(async () => root.findByProps({ accessibilityLabel: "Task Verify trail" }).props.onPress());
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "overview", task: "t1" }]);
  await act(async () => root.findByProps({ title: "Clear" }).props.onPress());
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "overview" }]);

  // Search covers metadata: the query goes to the computer as typed, on submit.
  await act(async () => root.findByProps({ accessibilityLabel: "Search notes" }).props.onChangeText("map/east-start"));
  await act(async () => root.findByProps({ accessibilityLabel: "Search notes" }).props.onSubmitEditing());
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "overview", query: "map/east-start" }]);
  const reads = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(calls.length, reads, "nothing reads again on its own");

  // Add, then edit (replaces), then resolve with a confirmation.
  await act(async () => root.findByProps({ label: "Add note" }).props.onPress());
  await act(async () => root.findByProps({ label: "Note" }).props.onChangeText(" Bridge reopens Monday "));
  await act(async () => root.findByProps({ label: "Topic" }).props.onChangeText("Route map"));
  await act(async () => root.findByProps({ title: "Add note" }).props.onPress());
  assert.deepEqual(calls.at(-2), ["save", "p", { kind: "finding", text: "Bridge reopens Monday", topic: "Route map" }]);
  assert.equal(calls.at(-1)![0], "read");
  assert.equal(root.findAllByProps({ label: "Note" }).length, 0);

  const menu = root.findAllByType("Menu").find((item) => item.props.title === "Blocked")!;
  await act(async () => menu.props.onPressAction({ nativeEvent: { event: "edit" } }));
  assert.equal(root.findByProps({ label: "Note" }).props.value, "The footbridge is closed.");
  await act(async () => root.findByProps({ title: "Save edit" }).props.onPress());
  assert.equal((calls.at(-2)![2] as { replaces: string }).replaces, "b");

  await act(async () => root.findAllByType("Menu").find((item) => item.props.title === "Blocked")!.props.onPressAction({ nativeEvent: { event: "resolve" } }));
  const alert = screen.alert()!;
  assert.equal(alert.title, "Resolve this note?");
  assert.ok(!calls.some(([method]) => method === "resolve"));
  await act(async () => alert.buttons.find((button) => button.text === "Resolve")!.onPress!());
  assert.deepEqual(calls.at(-2), ["resolve", "p", "b", undefined]);
  assert.equal(calls.at(-1)![0], "read");
  assert.deepEqual(calls.map(([method]) => method).filter(method => method !== "read"), ["save", "save", "resolve"]);
  assert.deepEqual(opened, []);
});

test("History fetches older edits without paging through unrelated journal entries", async (t) => {
  const newest = note("new", { replaces: "older" });
  const screen = notebookScreen({ overview: { notes: [newest] }, history: { notes: [newest, note("older")], next: "v0" }, "history:v0": { notes: [note("oldest")] } });
  const view = await mount(el(screen.ProjectNotebook, { project: { id: "p" }, bots: [], active: true }));
  t.after(view.unmount);
  const root = view.root.root;
  await act(async () => root.findByProps({ accessibilityLabel: "Show history" }).props.onPress());
  assert.ok(root.findByProps({ children: "Note older" }));
  await act(async () => root.findByProps({ title: "Older versions" }).props.onPress());
  assert.deepEqual(screen.calls.at(-1), ["read", "p", { history: "new", cursor: "v0" }]);
  assert.ok(root.findByProps({ children: "Note oldest" }));
});

test("Journal groups by day and topic; Wiki offers to create a missing project page and keeps a remote project's wiki on its computer", async (t) => {
  const screen = notebookScreen({
    journal: { notes: [note("f", { topic: "Route map", pr: "42", historical: true })] },
    wiki: { notes: [note("s", { suggestWiki: true, text: "Offline copy" })], pages: [] },
  });
  const { ProjectNotebook, calls, opened } = screen;
  const view = await mount(el(ProjectNotebook, { project: { id: "p", name: "Fieldnotes" }, bots: [], active: true }));
  t.after(view.unmount);
  const root = view.root.root;
  await act(async () => root.findByType("Segmented").props.onChange("journal"));
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "journal" }]);
  assert.ok(root.findByProps({ children: "Route map" }));
  assert.ok(root.findByProps({ accessibilityLabel: "PR 42" }));
  assert.ok(root.findByProps({ children: "In history" }));
  assert.equal(root.findAllByProps({ accessibilityLabel: "Note actions, Mira" }).length, 0);
  await act(async () => root.findByProps({ accessibilityLabel: "PR 42" }).props.onPress());
  assert.deepEqual(calls.at(-1), ["read", "p", { view: "journal", query: "42" }]);
  await act(async () => root.findByProps({ title: "Clear" }).props.onPress());

  await act(async () => root.findByType("Segmented").props.onChange("wiki"));
  assert.ok(root.findByProps({ label: "Suggested for the wiki" }));
  assert.ok(!calls.some(([method]) => method !== "read"));
  await act(async () => root.findByProps({ title: "No wiki page for this channel yet" }).props.trailing.props.onPress());
  assert.deepEqual(calls.filter(([method]) => method !== "read"), [["wiki", { kind: "project", id: "p" }]]);
  assert.deepEqual(opened, [["page", "projects/fieldnotes.md"]]);

  const remote = await mount(el(ProjectNotebook, { project: { id: scopeId("office", "p"), name: "Fieldnotes" }, bots: [], active: true }));
  t.after(remote.unmount);
  await act(async () => remote.root.root.findByType("Segmented").props.onChange("wiki"));
  assert.ok(remote.root.root.findByProps({ title: "This channel’s wiki is on another computer" }));
  assert.equal(remote.root.root.findAllByProps({ title: "No wiki page for this channel yet" }).length, 0);
});
