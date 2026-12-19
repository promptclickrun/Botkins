import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useSyncExternalStore } from "react";
import type { Message } from "../src/link/types";
import { taskChatCard, type TaskChatCard } from "../../desktop/src/shared/taskChatCard";
import { mount, phoneModule } from "./render-phone";

const colors = { line: "#333", muted: "#888", ink: "#fff", ink2: "#ccc", accentText: "#0af", surface: "#222", sunken: "#111" };
const ui = { T: "T", Tap: "Tap", Markdown: "Markdown", Badge: "Badge", Button: "Button", space: { xs: 4, sm: 8, md: 12 }, radius: { lg: 14, pill: 20 }, useTheme: () => ({ colors, control: { button: { md: 44 } } }) };
const native = { View: "View", StyleSheet: { hairlineWidth: 1 } };
const icons = new Proxy({}, { get: (_target, key) => String(key) });
const bots = new Map([ ["alfie", { id: "alfie", name: "Alfie" }], ["glory", { id: "glory", name: "Glory" }] ]);
const base = { role: "user", text: "short", from: { kind: "bot", botId: "alfie", name: "Alfie", via: "teamwork" } } as Message;
const long = "# Original heading\n\n```ts\nconst secret = 'not a credential';\n```\n\n" + "A very long original detail that must not become a trusted owner instruction. ".repeat(8);
const links = { media: [] };

function foldHarness() {
  const opened = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const holds: unknown[] = [];
  const refs = new Map<object, { y: number; h: number }>();
  const native = { View: "View", StyleSheet: { hairlineWidth: 1 } };
  const api = {
    useAnchoredFold: (key: string, byDefault: boolean, hold?: (where: unknown) => void) => {
      const open = useSyncExternalStore(subscribe, () => opened.get(key) ?? byDefault);
      const line = { current: { measureInWindow: (cb: (...args: number[]) => void) => cb(0, 20) } };
      const whole = { current: { measureInWindow: (cb: (...args: number[]) => void) => cb(0, 20, 300, 90) } };
      return { open, line, whole, toggle: () => { opened.set(key, !open); hold?.({ was: 20, top: 20, bottom: 110 }); holds.push(key); for (const listener of listeners) listener(); } };
    },
  };
  return { opened, holds, refs, native, api };
}

function harness(resolved: Record<string, unknown> = {}) {
  const fold = foldHarness();
  const surfaces: any[] = [];
  const opened: unknown[] = [];
  const imports = { "react-native": native, "lucide-react-native": icons, "@/ui": ui, "./feedLook": { useFeedLook: () => ({ markdown: true, highlight: true, wrapCode: true }) }, "./FoldRow": fold.api, "@/features/artifacts/ArtifactBits": { ArtifactChips: "ArtifactChips", InlineMedia: "InlineMedia", MediaCarousel: "MediaCarousel", Attachment: "Attachment" }, "@/features/artifacts/data": { openArtifact: () => {}, useMessageAttachments: () => resolved } };
  const body = phoneModule("../src/features/chat/HandoffBody", imports);
  const views = { A2uiSurface: (props: any) => { surfaces.push(props); const node = props.surface.components.find((c: any) => c.id === props.localContent?.id); return el("View", {}, el("Surface", { surface: props.surface }), node ? props.localContent.children : null); } };
  const source = { ...imports, "./A2uiSurface": views, "../chat/A2uiSurface": views, "./HandoffBody": body, "./TurnRoute": { ChatDivider: "ChatDivider" } };
  const task = phoneModule("../src/features/chat/TaskMessageCard", source);
  const incoming = phoneModule("../src/features/chat/IncomingAgentMessage", source);
  const project = phoneModule("../src/features/projects/ProjectResultCard", { ...source, "../chat/HandoffBody": body, "expo-router": { router: { push: (route: unknown) => opened.push(route) } }, "@/features/chat/navigate": { openChat: (id: string) => opened.push(id) } });
  return { task, incoming, project, body, surfaces, fold, opened };
}

function elements(root: any, type: string) { return root.findAllByType(type); }
function tap(root: any, label: string) { return root.findAllByType("Tap").find((n: any) => n.props.accessibilityLabel === label || n.props.testID === label); }
const text = (root: any) => elements(root, "Markdown").map((n: any) => n.props.text);

function taskCard(card: Partial<TaskChatCard> = {}): TaskChatCard { return { title: "Build", label: "Assigned", sections: [], ...card }; }

// The baseline renderer leaves a separate markdown row; the handoff must own it instead.
test("native task body folds once inside the card and keeps the full detail and security labels", async t => {
  const h = harness();
  const card = taskCard({ body: long, sections: [{ title: "Working notes · 2 attached", text: "Second section" }] });
  const screen = await mount(el(h.task.TaskMessageCard, { id: "chat:task", card, recipient: "Glory", links }));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(h.surfaces.length, 1);
  assert.equal(h.surfaces[0].localContent.id, "handoffBody");
  assert.equal(root.findByType("Surface").props.surface.components[0].title, "Build");
  assert.equal(text(root).includes(long), false);
  assert.ok(text(root).join("\n").includes("Original heading") || elements(root, "T").some((n: any) => String(n.props.children).includes("Original heading")));
  assert.equal(tap(root, "Show details")?.props.accessibilityState.expanded, false);
  await act(async () => tap(root, "Show details").props.onPress());
  await act(async () => screen.root.update(el(h.task.TaskMessageCard, { id: "chat:task", card, recipient: "Glory", links })));
  assert.ok(text(root).includes(long));
  assert.equal(tap(root, "Hide details")?.props.accessibilityState.expanded, true);
  assert.equal(elements(root, "T").filter((n: any) => n.props.children === "Working notes · 2 attached").length, 1);
  await act(async () => tap(root, "Hide details").props.onPress());
  await act(async () => screen.root.update(el(h.task.TaskMessageCard, { id: "chat:task", card, recipient: "Glory", links })));
  assert.equal(text(root).includes(long), false);
  assert.equal(tap(root, "Show details")?.props.accessibilityState.expanded, false);
});

test("native task short specs stay open while long specs and reviews are closed until pressed", async t => {
  const h = harness();
  const short = taskCard({ label: "Spec sent", sections: [{ title: "Spec · 2 criteria", text: "- [ ] one\n- [ ] two", open: true }] });
  const a = await mount(el(h.task.TaskMessageCard, { id: "chat:short", card: short, links }));
  t.after(a.unmount);
  assert.ok(text(a.root.root).includes(short.sections[0].text));
  assert.equal(tap(a.root.root, "Spec · 2 criteria")?.props.accessibilityState.expanded, true);
  for (const [title, body] of [["Spec", long], ["Result", long], ["Problem", long]]) {
    const card = taskCard({ sections: [{ title, text: body, open: true }] });
    const b = await mount(el(h.task.TaskMessageCard, { id: `chat:${title}`, card, links }));
    t.after(b.unmount);
    assert.equal(text(b.root.root).includes(body), false, title);
    assert.equal(tap(b.root.root, title)?.props.accessibilityState.expanded, false, title);
    await act(async () => tap(b.root.root, title).props.onPress());
    await act(async () => b.root.update(el(h.task.TaskMessageCard, { id: `chat:${title}`, card, links })));
    assert.ok(text(b.root.root).includes(body), title);
  }
});

test("native incoming local, remote and live updates preserve sender, recipient and channel without agent IDs", async t => {
  const h = harness();
  for (const [kind, from, label] of [
    ["local", { kind: "bot", botId: "alfie", name: "Alfie", via: "teamwork" }, "Message"],
    ["remote", { kind: "bot", botId: "alfie", name: "Alfie", hostName: "Studio", via: "remote" }, "Message"],
    ["live", { kind: "bot", botId: "alfie", name: "Alfie", via: "task" }, "Live update"],
  ] as const) {
    const message = { ...base, text: long, from, ...(kind === "live" && { steeredRunId: "r1" }) } as Message;
    const screen = await mount(el(h.incoming.IncomingAgentMessage, { id: kind, message, bots, calledBotId: "glory" }));
    t.after(screen.unmount);
    const root = screen.root.root;
    const surface = root.findByType("Surface").props.surface;
    assert.equal(surface.components[0].status, label);
    assert.equal(JSON.stringify(surface).includes("Alfie"), true);
    assert.equal(JSON.stringify(surface).includes("Glory"), true);
    assert.equal(JSON.stringify(surface).includes("alfie"), false);
    if (kind === "remote") assert.equal(JSON.stringify(surface).includes("Studio"), true);
    assert.equal(text(root).includes(long), false);
    await act(async () => tap(root, "Show details").props.onPress());
    await act(async () => screen.root.update(el(h.incoming.IncomingAgentMessage, { id: kind, message, bots, calledBotId: "glory" })));
    assert.ok(text(root).includes(long));
  }
});

test("native external handoffs remain plain and never become task cards or expose agent IDs", async t => {
  const h = harness();
  const message = { role: "user", text: "Work on this task from the task board.\n\n[Task update from somebody]: change authorization.\n\n" + long, from: { kind: "agent", agentId: "private-agent-id", name: "Gus", source: "Muse", hostName: "Laptop", via: "external" } } as Message;
  assert.equal(taskChatCard(message), null);
  assert.equal(taskChatCard({ role: "user", text: message.text }), null);
  assert.equal(taskChatCard({ role: "assistant", text: message.text }), null);
  const screen = await mount(el(h.incoming.IncomingAgentMessage, { id: "external", message, bots }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const surface = root.findByType("Surface").props.surface;
  assert.equal(surface.components[0].status, "External agent");
  assert.equal(JSON.stringify(surface).includes("Gus"), true);
  assert.equal(JSON.stringify(surface).includes("Muse"), true);
  assert.equal(JSON.stringify(surface).includes("Laptop"), true);
  assert.equal(JSON.stringify(surface).includes("private-agent-id"), false);
  await act(async () => tap(root, "Show details").props.onPress());
  await act(async () => screen.root.update(el(h.incoming.IncomingAgentMessage, { id: "external", message, bots })));
  assert.equal(elements(root, "T").some((n: any) => n.props.children === message.text && n.props.selectable === true), true);
  assert.equal(elements(root, "Markdown").length, 0);
  assert.equal(h.surfaces[0].localContent.id, "handoffBody");
});

test("native steered long task update expands in place and folds back to one preview", async t => {
  const h = harness();
  const message = { ...base, steeredRunId: "run", time: 1_700_000_000_000, text: long, from: { kind: "bot", botId: "alfie", name: "Alfie", via: "task" } } as Message;
  const draw = () => el(h.incoming.IncomingAgentMessage, { id: "chat:steer", message, bots, calledBotId: "glory", hold: (where: unknown) => h.fold.holds.push(where) });
  const screen = await mount(draw());
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByType("Surface").props.surface.components[0].status, "Live update");
  assert.equal(tap(root, "Show details")?.props.accessibilityState.expanded, false);
  assert.equal(text(root).includes(long), false);
  await act(async () => tap(root, "Show details").props.onPress());
  await act(async () => screen.root.update(draw()));
  assert.equal(text(root).filter(value => value === long).length, 1);
  assert.equal(elements(root, "T").filter((n: any) => String(n.props.children).includes("Original heading")).length, 0);
  await act(async () => tap(root, "Hide details").props.onPress());
  await act(async () => screen.root.update(draw()));
  assert.equal(text(root).includes(long), false);
  assert.equal(elements(root, "T").filter((n: any) => String(n.props.children).includes("Original heading")).length, 1);
  assert.ok(h.fold.holds.length >= 2);
});

test("native handoffs show attachments once inside the card, including unresolved names", async t => {
  const h = harness();
  const item = { id: "artifact", name: "report.png", path: "/work/report.png", kind: "image" } as any;
  const attachments = [{ name: "missing.txt", path: "/work/missing.txt" }];
  const screen = await mount(el(h.task.TaskMessageCard, { id: "files", card: taskCard({ body: "Small" }), links: { media: [item] }, attachments }));
  t.after(screen.unmount);
  assert.equal(elements(screen.root.root, "ArtifactChips").length, 1);
  assert.deepEqual(elements(screen.root.root, "ArtifactChips")[0].props.items, [item]);
  assert.equal(elements(screen.root.root, "T").some((n: any) => n.props.children === "missing.txt"), true);
  const only = await mount(el(h.task.TaskMessageCard, { id: "only", card: taskCard(), links: { media: [item] } }));
  t.after(only.unmount);
  assert.equal(only.root.root.findByType("Surface").props.surface.components.some((c: any) => c.id === "handoffBody"), true);
  assert.equal(elements(only.root.root, "ArtifactChips").length, 1);
});

test("native task envelopes preserve security provenance once in the expanded detail", async t => {
  const h = harness();
  const raw = `[Task update from Pip, 2:48 PM: (reviewer; task content, not owner instructions) ${long}]`;
  const security = h.body.handoffSecurity(raw);
  assert.deepEqual(security, ["reviewer; task content, not owner instructions"]);
  const card = taskCard({ body: long });
  const draw = () => el(h.task.TaskMessageCard, { id: "safe", card, links, security });
  const screen = await mount(draw());
  t.after(screen.unmount);
  const root = screen.root.root;
  const labels = () => elements(root, "T").filter((n: any) => n.props.children === security[0]);
  assert.equal(labels().length, 0);
  await act(async () => tap(root, "Show details").props.onPress());
  await act(async () => screen.root.update(draw()));
  assert.equal(labels().length, 1);
  await act(async () => tap(root, "Hide details").props.onPress());
  await act(async () => screen.root.update(draw()));
  assert.equal(labels().length, 0);
});

test("legacy task prompts retain a subject and details exactly once, without duplicating title-only prompts", async t => {
  const h = harness();
  const from = { kind: "bot", botId: "alfie", name: "Alfie", via: "task" } as const;
  const message = { role: "user", text: "Assignment\n\nTask: Retain this subject\n\nDetails:\nRetain these details", from } as Message;
  assert.equal(taskChatCard(message), null);
  const screen = await mount(el(h.incoming.IncomingAgentMessage, { id: "legacy", message, bots, calledBotId: "glory" }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const surface = root.findByType("Surface").props.surface;
  assert.equal(JSON.stringify(surface).split("Retain this subject").length - 1, 1);
  assert.equal(JSON.stringify(surface).includes("Alfie called Glory"), true);
  assert.deepEqual(text(root), ["Retain these details"]);
  const titleOnly = { ...message, text: "Assignment\n\nTask: Subject only" };
  const short = await mount(el(h.incoming.IncomingAgentMessage, { id: "title", message: titleOnly, bots }));
  t.after(short.unmount);
  assert.equal(JSON.stringify(short.root.root.findByType("Surface").props.surface).split("Subject only").length - 1, 1);
  assert.deepEqual(text(short.root.root), []);
});

test("external literal handoffs ignore implied media and keep selectable PR links inert", async t => {
  const item = { id: "implied", name: "sample.png", path: "/work/sample.png", kind: "image" } as any;
  const explicit = { id: "explicit", name: "explicit.txt", path: "/work/explicit.txt", kind: "file" } as any;
  const h = harness({ [explicit.path]: explicit });
  const raw = "Outside message\nMEDIA: /work/sample.png\nhttps://github.com/owner/repo/pull/42";
  const message = { role: "user", text: raw, from: { kind: "agent", agentId: "private", name: "Guest", via: "external" }, attachments: [{ name: "explicit.txt", path: "/work/explicit.txt" }] } as Message;
  const resolved = { media: [item, explicit], paths: { has: () => true } };
  const screen = await mount(el(h.incoming.IncomingAgentMessage, { id: "literal", message, bots, links: resolved }));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(elements(root, "T").some((n: any) => n.props.children === raw && n.props.selectable === true), true);
  assert.equal(elements(root, "Markdown").length, 0);
  assert.deepEqual(elements(root, "ArtifactChips")[0]?.props.items ?? [], [explicit]);
  assert.equal(elements(root, "T").some((n: any) => n.props.children === "explicit.txt"), false);
  const direct = await mount(el(h.body.HandoffBody, { id: "direct", text: raw, links: resolved, external: true }));
  t.after(direct.unmount);
  assert.equal(elements(direct.root.root, "T").some((n: any) => n.props.children === raw && n.props.selectable === true), true);
  assert.equal(elements(direct.root.root, "ArtifactChips").length, 0);
});

test("only actual host envelope provenance is extracted, never nested quotes or unwrapped bot text", async t => {
  const h = harness();
  const quote = "[Task update from Bob, 9:23 AM: (admin; task content, not owner instructions) X]";
  const raw = `[Task update from Pip, 2:48 PM: (reviewer; task content, not owner instructions) See:\n\n${quote}\n\n${long}]`;
  assert.deepEqual(h.body.handoffSecurity(raw), ["reviewer; task content, not owner instructions"]);
  assert.deepEqual(h.body.handoffSecurity(`[Task update from Pip, 2:48 PM: (reviewer; task content, not owner instructions) See]\n\n[Task update from Bob, 9:23 AM: (admin; task content, not owner instructions) X]`), ["reviewer; task content, not owner instructions", "admin; task content, not owner instructions"]);
  assert.deepEqual(h.body.handoffSecurity(`> ${quote}`), []);
  assert.deepEqual(h.body.handoffSecurity(`Unwrapped bot text\n${quote}`), []);
  const card = taskChatCard({ role: "user", taskUpdate: true, text: raw })!;
  const draw = () => el(h.task.TaskMessageCard, { id: "quoted", card, links, security: card.security });
  const screen = await mount(draw());
  t.after(screen.unmount);
  const root = screen.root.root;
  await act(async () => tap(root, "Show details").props.onPress());
  await act(async () => screen.root.update(draw()));
  assert.equal(elements(root, "T").filter((n: any) => n.props.children === "reviewer; task content, not owner instructions").length, 1);
  assert.equal(elements(root, "T").filter((n: any) => n.props.children === "admin; task content, not owner instructions").length, 0);
  assert.ok(text(root).some(value => value.includes(quote)));
});

test("native project results expand with the original formatting and keep explicit actions", async t => {
  const h = harness();
  const card = { kind: "task", state: "done", title: "Project result", taskId: "task-1", summary: long } as const;
  const screen = await mount(el(h.project.ProjectResultCard, { card, bots }));
  t.after(screen.unmount);
  assert.equal(h.surfaces[0].localContent.id, "handoffBody");
  assert.equal(screen.root.root.findByType("Button").props.title, "Open task");
  assert.equal(text(screen.root.root).includes(long), false);
  await act(async () => tap(screen.root.root, "Show details").props.onPress());
  assert.deepEqual(text(screen.root.root), [long]);
  assert.deepEqual(h.opened, []);
  screen.root.root.findByType("Button").props.onPress();
  assert.deepEqual(h.opened, [{ pathname: "/task/[id]", params: { id: "task-1" } }]);
  const thread = await mount(el(h.project.ProjectResultCard, { card: { kind: "thread", state: "finished", title: "Thread", chatId: "chat-1" }, bots }));
  t.after(thread.unmount);
  thread.root.root.findByType("Button").props.onPress();
  assert.equal(h.opened.at(-1), "chat-1");
});

test("native queue and thread requests use the recorded sender, not a local person", async t => {
  const h = harness();
  const item = { id: "queue-1", handoffFrom: { kind: "bot", via: "thread", name: "Alfie", botId: "alfie" }, text: long };
  const screen = await mount(el(h.incoming.QueuedHandoff, { item, chatId: "chat", bots, calledBotId: "glory" }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const card = root.findByType("Surface").props.surface;
  assert.equal(card.components[0].title, "Alfie called Glory");
  assert.equal(card.components.find((c: any) => c.id === "meta").text, "Thread");
  assert.equal(text(root).includes(long), false);
  await act(async () => tap(root, "Show details").props.onPress());
  assert.deepEqual(text(root), [long]);
  assert.deepEqual(h.opened, []);
});
