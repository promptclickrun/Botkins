// Channels on the phone: one list of projects and topic channels, old project links, goals two people edit at once,
// a repository's pauses, and the ids of a second computer (src/features/channels, src/state/unified.ts).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { channelWork } from "../src/features/channels/work";
import type { AgentRequest, BotTask, ChatSummary, Project } from "../src/link/types";
import { useApp } from "../src/state/store";
import { rescopeMobileResult, routeMobileCall, scopeId } from "../src/state/unified";
import type { ChannelGoal, ChannelRepo as Repo } from "../../desktop/src/shared/channel";
import { mount, phoneModule } from "./render-phone";

after(() => useApp.setState({ parts: {} as never }));

const bots = [{ id: "nova", name: "Nova" }, { id: "orbit", name: "Orbit" }];
const site = { id: "p1", name: "Website", description: "The new site", createdAt: 1, lastUsed: 5, todos: [], coordinator: { botId: "orbit" } } as unknown as Project;
const grown = { id: "p2", name: "Launch", createdAt: 1, lastUsed: 2, todos: [], channel: { chatId: "topic" } } as unknown as Project;
const chat = (id: string, extra: Partial<ChatSummary> = {}): ChatSummary => ({ id, title: id, time: 5, count: 2, botId: "nova", ...extra });
const chats = [
  chat("site-chat", { projectId: "p1", projectChat: true, botIds: ["nova"] }), chat("thread", { projectId: "p1" }),
  chat("topic", { projectId: "p2", botIds: ["nova", "orbit"], title: "Launch", topicChannel: { purpose: "Opening day" } }),
  chat("alone", { botIds: ["orbit"], title: "Letters", time: 9, topicChannel: { purpose: "Reader mail" } }), chat("private"),
];

function dataModule() {
  const part = (key: string) => useApp((state) => (state.parts as Record<string, unknown>)[key]);
  return phoneModule("../src/features/channels/data", {
    "@/data/botLook": { colorOf: () => "#336699", lookOf: () => ({ head: "orbit", palette: "original" }) },
    "@/state/hooks": { useBots: () => part("bots"), useChats: () => part("chats"), usePart: part, useHostCapability: () => true, useHostMember: () => false, useMember: () => false },
  }) as { useChannels: () => { id: string; title: string; leadId?: string }[]; useChannel: (ref?: string) => { id: string } | undefined };
}

test("each project and each topic channel is in the list once, and an old project link opens the same channel", async (t) => {
  useApp.setState({ parts: { projects: [site, grown], chats, bots } as never });
  const { useChannels, useChannel } = dataModule();
  const refs = ["p1", "site-chat", "p2", "topic", "alone", "thread", "private", "gone"];
  const Probe = () => el("Probe", { list: useChannels(), found: refs.map((ref) => useChannel(ref)?.id) } as never);
  const view = await mount(el(Probe));
  t.after(view.unmount);
  const { list, found } = view.root.root.findByType("Probe" as never).props;
  assert.deepEqual(list.map((c: { id: string }) => c.id), ["alone", "p1", "p2"], "latest first, the grown one by its project");
  assert.deepEqual(list.map((c: { leadId?: string }) => c.leadId), ["orbit", "orbit", "nova"]);
  assert.deepEqual(found, ["p1", "p1", "p2", "p2", "alone", undefined, undefined, undefined], "a thread or a private chat is no channel");
});

// ── The parts of the page, with their logic real and their looks named ───────────────────────

const icons = new Proxy({}, { get: (_, key) => String(key) });
type AlertButton = { text: string; onPress?: () => void };
function parts(answers: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const alerts: AlertButton[][] = [];
  const opened: string[] = [];
  const api = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => {
    calls.push([method.replace("channelWork.", ""), ...args]);
    const answer = answers[method.replace("channelWork.", "")];
    return typeof answer === "function" ? answer(...args) : answer;
  } });
  const wrap = (name: string) => ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
    el(name, props as never, children, props.trailing as ReactNode, props.action as ReactNode);
  const ui = { Badge: "Badge", Button: "Button", Field: "Field", Group: wrap("Group"), IconButton: "IconButton", Markdown: "Markdown", Row: "Row", Skeleton: "Skeleton", T: "T", Tap: "Tap",
    radius: {}, space: {}, useTheme: () => ({ colors: {} }) };
  const native = { View: "View", Alert: { alert: (_title: string, _text: string, buttons: AlertButton[]) => alerts.push(buttons) } };
  const bits = phoneModule("../src/features/channels/bits", { "react-native": native, "@/ui": ui, "@/features/face/FaceMenu": { useFaceFont: () => undefined } });
  const shared = { "react-native": native, "lucide-react-native": icons, "@/ui": ui, "@/ui/useDraftExit": { useDraftExit() {} }, "@/state/link": { api }, "@/state/time": { ago: () => "2m", past: () => "earlier" },
    "@/features/chat/navigate": { openChat: (id: string) => opened.push(id) }, "./bits": bits };
  return {
    calls, alerts, opened,
    ...phoneModule("../src/features/channels/ChannelGoals", shared), ...phoneModule("../src/features/channels/ChannelRepo", shared),
  } as { calls: unknown[][]; alerts: AlertButton[][]; opened: string[] } & Record<"ChannelGoals" | "ChannelBrief" | "ChannelRepo", (props: never) => ReactNode>;
}
const press = (node: ReactTestInstance) => act(async () => { await node.props.onPress(); });
const type = (node: ReactTestInstance, text: string) => act(async () => node.props.onChangeText(text));
const words = (root: ReactTestInstance) => root.findAllByType("T" as never).map((node) => [node.props.children].flat().join("")).join("\n");
const button = (root: ReactTestInstance, title: string) => root.findAllByType("Button" as never).find((node) => node.props.title === title);

const goal: ChannelGoal = { id: "g", text: "Ship", done: false, author: { kind: "bot", id: "nova", name: "Nova" }, createdAt: 1, updatedAt: 10 };

test("a goal someone else changed keeps both texts, and Use mine saves over what is there now", async (t) => {
  let first = true;
  const screen = parts({ saveGoal: () => {
    if (!first) return goal;
    first = false;
    return { conflict: { current: { ...goal, text: "Ship on Monday", updatedAt: 20 } } };
  } });
  const view = await mount(el(screen.ChannelGoals, { channelId: "p1", goals: [goal], edit: true } as never));
  t.after(view.unmount);
  const root = view.root.root;
  assert.match(words(root), /Nova · 2m/, "each goal says who wrote it");
  await press(root.findByProps({ label: "Edit Ship" }));
  await type(root.findByProps({ accessibilityLabel: "Goal" }), "Ship on Friday");
  await press(root.findByProps({ label: "Save goal" }));
  assert.match(words(root), /Ship on Monday/);
  assert.match(words(root), /Ship on Friday/);
  await press(button(root, "Use mine")!);
  assert.deepEqual(screen.calls, [["saveGoal", "p1", { id: "g", text: "Ship on Friday", base: 10 }], ["saveGoal", "p1", { id: "g", text: "Ship on Friday", base: 20 }]]);
  assert.equal(button(root, "Use mine"), undefined);
});

test("someone who may only read a channel gets no goal controls", async (t) => {
  const screen = parts();
  const view = await mount(el(screen.ChannelGoals, { channelId: "p1", goals: [goal], edit: false } as never));
  t.after(view.unmount);
  assert.equal(view.root.root.findAllByType("IconButton" as never).length, 0);
  assert.equal(view.root.root.findByProps({ accessibilityRole: "checkbox" }).props.disabled, true);
});

test("a Brief that failed to save stays in the editor", async (t) => {
  const screen = parts({ saveBrief: () => { throw new Error("The connection was lost."); } });
  const view = await mount(el(screen.ChannelBrief, { project: { ...site, brief: { text: "Old", updatedAt: 3, updatedBy: "person" } }, shared: true } as never));
  t.after(view.unmount);
  const root = view.root.root;
  await press(root.findByProps({ label: "Edit the brief" }));
  await type(root.findByType("Field" as never), "New words");
  await press(button(root, "Save")!);
  assert.deepEqual(screen.calls, [["saveBrief", "p1", "New words", 3]]);
  assert.equal(root.findByType("Field" as never).props.value, "New words");
  assert.match(words(root), /connection was lost/);
});

const repo: Repo = { repository: "acme/site", base: "main", state: "synced", syncedAt: 5, branches: [] };
const showRepo = async (value: Repo | undefined, answers?: Record<string, unknown>) => {
  const screen = parts(answers);
  const view = await mount(el(screen.ChannelRepo, { channelId: "p1", repo: value, lead: "Orbit" } as never));
  return { ...screen, ...view, root: view.root.root, badge: () => view.root.root.findByType("Badge" as never).props.label };
};

test("a repository without main attaches only to the branch the person chooses", async (t) => {
  const screen = await showRepo(undefined, { repositories: ["acme/site"], attachRepo: (_ref: string, input: { base?: string }) => input.base ? repo : { needsBase: true, branches: ["trunk", "next"] } });
  t.after(screen.unmount);
  await press(screen.root.findByProps({ title: "acme/site" }));
  await press(button(screen.root, "Connect")!);
  assert.match(words(screen.root), /no main branch/);
  assert.equal(button(screen.root, "Follow branch")!.props.disabled, true, "none is chosen for them");
  await press(screen.root.findByProps({ title: "trunk" }));
  await press(button(screen.root, "Follow trunk")!);
  assert.deepEqual(screen.calls.slice(1), [["attachRepo", "p1", { repository: "acme/site" }], ["attachRepo", "p1", { repository: "acme/site", base: "trunk" }]]);
});

test("Synced is said only when the computer says it, and each pause shows its fix and the right action", async (t) => {
  const synced = await showRepo(repo);
  t.after(synced.unmount);
  assert.equal(synced.badge(), "Synced");
  const waiting = await showRepo({ ...repo, state: "waiting" });
  t.after(waiting.unmount);
  assert.equal(waiting.badge(), "Waiting", "an earlier sync is not a sync now");

  const pause = (reason: string, extra = {}) => ({ reason, message: "Why " + reason, fix: "Fix " + reason, at: 1, ...extra }) as never;
  const clash = await showRepo({ ...repo, state: "paused", branches: [{ chatId: "c1", branch: "header", state: "paused", pause: pause("conflict", { files: ["a.css"] }) }] }, { resolveConflict: "helper" });
  t.after(clash.unmount);
  assert.equal(clash.badge(), "Paused");
  assert.match(words(clash.root), /Why conflict\nFix conflict\na\.css/);
  await press(button(clash.root, "Ask Orbit to resolve it")!);
  assert.deepEqual([clash.calls, clash.opened], [[["resolveConflict", "p1", "c1"]], ["helper"]]);

  const rewritten = await showRepo({ ...repo, state: "paused", pause: pause("rewritten") });
  t.after(rewritten.unmount);
  await press(button(rewritten.root, "Accept new history")!);
  assert.deepEqual(rewritten.calls, [], "it asks first");
  await act(async () => rewritten.alerts[0][1].onPress!());
  assert.deepEqual(rewritten.calls, [["syncRepo", "p1", true]]);

  for (const reason of ["offline", "access", "dirty"]) {
    const screen = await showRepo({ ...repo, state: "paused", pause: pause(reason) });
    t.after(screen.unmount);
    assert.match(words(screen.root), new RegExp("Fix " + reason));
    await press(button(screen.root, "Sync now")!);
    assert.deepEqual(screen.calls, [["syncRepo", "p1"]]);
  }
});

// ── What is waiting, and a second computer ───────────────────────────────────────────────────

const project = { ...site, id: "p", todos: [{ id: "paint", text: "Paint the door", done: false, createdAt: 2 }] } as Project;
const own = (id: string, extra: Partial<ChatSummary> = {}) => chat(id, { projectId: "p", ...extra });
const request = (chatId: string, id = chatId): AgentRequest => ({ id, chatId, botId: "bot", title: "Choose a color", kind: "question" });

test("a channel keeps distinct decisions in one chat and leaves out unrelated or archived threads", () => {
  const list = [own("own", { projectChat: true }), own("a"), own("b", { time: 6 }), own("old", { archived: true }), own("other", { projectId: "q" })];
  const requests = [request("a", "first"), request("own"), request("a", "next"), request("old"), request("other"), request("missing"), { ...request("b"), nodeJob: true as const }];
  const model = channelWork(project, list, [], requests, true);
  assert.deepEqual(model.waiting.map(({ request }) => request.id), ["first", "own", "next"]);
  assert.deepEqual(model.threads.map((c) => c.id), ["b", "a"]);
  assert.deepEqual(channelWork(project, list, [], requests.slice(1), false).waiting.map(({ request }) => request.id), ["next"]);
});

test("a decision names a to-do only through its task", () => {
  const task = { id: "task", title: "Pick paint", body: "", botId: "bot", projectId: "p", todoId: "paint", status: "working", priority: "normal", createdAt: 1, updatedAt: 4,
    createdBy: "person", chatId: "run", orchestrationChatId: "plan", reviewChatId: "review" } as BotTask;
  const list = ["run", "plan", "review", "loose"].map((id) => own(id, id === "loose" ? {} : { projectId: undefined }));
  const { waiting } = channelWork(project, list, [task], ["run", "plan", "review", "loose"].map((id) => request(id)), true);
  assert.deepEqual(waiting.map(({ request, todo }) => [request.id, todo?.id]), [["run", "paint"], ["plan", "paint"], ["review", "paint"], ["loose", undefined]]);
});

test("a channel on a second computer is called there, with its own ids, and answers with this phone's", () => {
  const far = (id: string) => scopeId("office", id);
  const ctx = { primaryId: "mac", settingsHostId: null, poolIds: ["mac", "office"] };
  assert.deepEqual(routeMobileCall("channelWork.update", [far("p1"), { botIds: [far("b1")], leadId: far("b1") }, { botIds: [far("b2")] }], ctx),
    { kind: "single", hostId: "office", args: ["p1", { botIds: ["b1"], leadId: "b1" }, { botIds: ["b2"] }] });
  const text = "see " + scopeId("other", "x");
  assert.deepEqual(routeMobileCall("channelWork.saveGoal", [far("p1"), { text }], ctx), { kind: "single", hostId: "office", args: ["p1", { text }] }, "a goal's words choose no computer");
  const answer = rescopeMobileResult("channelWork.resolveConflict", "c1", "office", "mac");
  assert.equal(answer, far("c1"));
  const details = rescopeMobileResult("channelWork.update", { title: "Site", purpose: "", botIds: ["b1"], leadId: "b1" }, "office", "mac");
  assert.deepEqual([details.botIds, details.title], [[far("b1")], "Site"]);
  assert.deepEqual(rescopeMobileResult("channelWork.repositories", ["acme/site"], "office", "mac"), ["acme/site"], "repository names stay names");
  const [entry] = rescopeMobileResult("channelWork.history", [{ id: "h", what: "details", author: { kind: "bot", id: "b1", name: "Nova" }, before: { leadId: "b2" }, after: { leadId: "b1" } }], "office", "mac");
  assert.deepEqual([entry.author.id, entry.after.leadId, entry.id], [far("b1"), far("b1"), "h"]);
});
