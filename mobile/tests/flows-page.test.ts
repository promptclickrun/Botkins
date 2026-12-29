// Flows on the phone: one list with no tabs, a page for each flow under the route it always had, and
// each action on the engine that keeps the flow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { mount, phoneModule } from "./render-phone";

const bot = { id: "a", name: "Juniper" }, other = { id: "b", name: "Orbit" };
const chat = (id: string, entry: object) => ({ id, botId: "a", title: "Routine · " + id, schedules: [{ id: 1, routine: true, name: id, prompt: "Do it", enabled: true, nextAt: 1_900_000_000_000, timezone: "America/Chicago", cadence: { kind: "daily", time: "09:00" }, ...entry }] });
const workflow = { id: "w1", name: "Handoff", enabled: true, nodes: [{ id: "t", kind: "trigger", triggerKind: "task", label: "Task", config: { toStatus: "review" } }, { id: "s", kind: "agent", label: "Read it", config: { botId: "b" } }], edges: [{ from: "t", to: "s" }] };
const chats = [chat("brief", {}), chat("quiet", { enabled: false })];
type Perms = Record<string, string[]>;

function load({ perms, params = {}, member, chats: own = chats }: { perms?: Perms; params?: Record<string, string>; member?: string; chats?: object[] } = {}) {
  const calls: unknown[][] = [], routes: unknown[] = [];
  const api = new Proxy({}, { get: (_t, name) => async (...args: unknown[]) => { calls.push([name, ...args]); return name === "mainChat" ? "main-chat" : { id: "made" }; } });
  const can = (_parts: unknown, scope: string, action: string) => !perms || !!perms[scope]?.includes(action);
  const parts = { meta: { capabilities: ["main-chat-v1", "routine-runs-v1", "routine-owner-v1"], you: member ? { kind: "member", memberId: member } : { kind: "owner" } }, team: undefined };
  const useApp = Object.assign((pick: (s: object) => unknown) => pick({ parts, synced: true, link: "online", pairing: null }), { getState: () => ({ parts }) });
  const ui = new Proxy({ useTheme: () => ({ colors: {}, type: {} }), space: {}, radius: {}, switchColors: () => ({}), haptic: { select() {} } } as Record<string, unknown>,
    { get: (o, k) => (k in o ? o[k as string] : typeof k === "string" ? k : undefined) });
  const router = { push: (r: unknown) => routes.push(r), replace: (r: unknown) => routes.push(["replace", r]) };
  const icons = new Proxy({}, { get: (_t, k) => (typeof k === "string" ? k : undefined) });
  const common: Record<string, unknown> = {
    "expo-router": { router, useLocalSearchParams: () => params }, "lucide-react-native": icons,
    "react-native": { View: "View", Switch: "Switch", TextInput: "TextInput", StyleSheet: { hairlineWidth: 1 }, Alert: { alert: (_t: string, _b: string, buttons: { text: string; onPress?: () => void }[]) => buttons.at(-1)!.onPress!() } },
    "@/state/aiPermit": { requireAI: async () => {} },
    "@/ui": ui, "@/state/link": { api, attempt: (work: Promise<unknown>) => work, startBotThread: async () => "thread" }, "@/state/store": { useApp }, "@/state/team": { can }, "@/state/unified": { hostOfId: () => null },
    "@/state/hooks": { useBots: () => [bot, other], useChats: () => own, usePart: (k: string) => (k === "chats" ? own : k === "panels" || k === "runs" ? [] : undefined), useWorkflows: () => [workflow], useWorkflowRuns: () => [], useCan: (s: string, a: string) => can(null, s, a), useReady: () => true, useSettings: () => ({}) },
    "@/data/botLook": { lookOf: () => ({ head: "mallow", palette: "original" }), colorOf: () => "#ff8800" },
    "@/features/chat/navigate": { openChat: (id: string) => routes.push("chat " + id) },
    "@/features/face/tokens": { FACE_TOUCH: 44, useFaceType: () => ({ title: { at: () => ({}) }, label: {} }) },
    "@/features/face/FacePage": { leaveFacePage: () => routes.push("back"), FacePage: ({ title, actions, children, toolbar }: { title: string; actions?: ReactNode; children: ReactNode; toolbar?: unknown }) => el("Page", { title, toolbar }, actions, children) },
  };
  const flowKit = phoneModule("../src/features/workflows/flowKit", common);
  const AskBot = phoneModule("../src/features/workflows/AskBot", { ...common, "./flowKit": flowKit });
  const more = { ...common, "./flowKit": flowKit, "./AskBot": AskBot };
  return {
    calls, routes,
    FlowsPage: phoneModule("../src/features/workflows/Flows", more).FlowsPage,
    NewFlow: phoneModule("../src/features/workflows/NewFlow", more).NewFlow,
    FlowDetail: phoneModule("../src/features/workflows/FlowDetail", { ...more, "./Runs": { RunsView: "RunsView" }, "@/features/work/RoutineRuns": { RoutineRunsTab: "RoutineRunsTab" }, "@/features/work/runsModel": { ROUTINE_RUNS_CAP: "routine-runs-v1" }, "@/features/work/notifyTargets": { buildNotifyTargetView: () => null, routineNotifyBadge: () => null }, "@/features/models/shared": { describeChoice: () => ({ label: "Auto" }) }, "@/state/models": { routineDefault: () => null } }).FlowDetail,
  };
}
const labels = (root: { findAll: (f: (n: any) => boolean) => any[] }) => root.findAll((n) => typeof n.type === "string" && !!n.props.accessibilityLabel).map((n) => String(n.props.accessibilityLabel).replaceAll("\u202f", " "));

test("one list holds both engines, with no tabs, and a switch pauses the flow's own record", async (t) => {
  const { FlowsPage, calls, routes } = load();
  const screen = await mount(el(FlowsPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  const rows = labels(root).filter((l) => l.includes(". "));
  assert.equal(rows.length, 3);
  assert.match(rows[0]!, /^brief\. Daily at 9:00 AM\. Juniper/);
  assert.match(rows[1]!, /^Handoff\. When a task moves to Review\. Orbit\. Listening\. No runs yet/);
  assert.match(rows[2]!, /^quiet\..*Paused/);
  assert.equal(root.findAllByType("LiquidSegmented" as never).length, 0);
  for (const s of root.findAllByType("Switch" as never)) await act(async () => s.props.onValueChange());
  assert.deepEqual(calls, [["setRoutineEnabled", "brief", false], ["workflowPause", "w1"], ["setRoutineEnabled", "quiet", true]]);
  for (const row of root.findAllByType("Tap" as never).filter((n) => /\. /.test(n.props.accessibilityLabel))) row.props.onPress();
  assert.deepEqual(routes, [{ pathname: "/routine/[id]", params: { id: "brief" } }, { pathname: "/workflow/[id]", params: { id: "w1" } }, { pathname: "/routine/[id]", params: { id: "quiet" } }]);
});

test("a link with a bot opens the list on that bot's flows", async (t) => {
  const { FlowsPage, routes } = load({ params: { bot: "b" } });
  const screen = await mount(el(FlowsPage));
  t.after(screen.unmount);
  const rows = labels(screen.root.root).filter((l) => l.includes(". "));
  assert.equal(rows.length, 1);
  assert.match(rows[0]!, /^Handoff\./);
  const [create] = screen.root.root.findByType("Page" as never).props.toolbar;
  create.run();
  assert.deepEqual(routes, [{ pathname: "/routine/[id]", params: { id: "new", botId: "b" } }]);
});

test("a role with only one of the two sees only those, and can't switch what it can't manage", async (t) => {
  for (const [scope, name] of [["routines", "brief"], ["workflows", "Handoff"]] as const) {
    const { FlowsPage } = load({ perms: { [scope]: ["view"] } });
    const screen = await mount(el(FlowsPage));
    t.after(screen.unmount);
    const rows = labels(screen.root.root).filter((l) => l.includes(". "));
    assert.ok(rows.length && rows.every((l) => scope === "routines" ? !l.startsWith("Handoff") : l.startsWith(name)));
    assert.equal(screen.root.root.findAllByType("Switch" as never).length, 0);
    assert.ok(!labels(screen.root.root).includes("New flow"));
    assert.equal(screen.root.root.findByType("Page" as never).props.toolbar, undefined);
  }
});

test("an old routine link and an old workflow link open that flow, its facts, its run and its own actions", async (t) => {
  const routine = load();
  const one = await mount(el(routine.FlowDetail, { id: "brief" }));
  t.after(one.unmount);
  assert.equal(one.root.root.findByType("Page" as never).props.title, "brief");
  const said = labels(one.root.root);
  for (const fact of ["Time zone: America/Chicago", "Result goes to: Its own chat", "Notifications: Alerts everyone", "Last result: No runs yet"]) assert.ok(said.includes(fact), fact);
  const press = async (root: any, label: string) => act(async () => root.findAll((n: any) => n.type === "Tap" && n.props.accessibilityLabel === label)[0].props.onPress());
  await press(one.root.root, "Run now");
  await press(one.root.root, "Pause");
  await press(one.root.root, "Edit");
  await press(one.root.root, "Delete flow");
  assert.deepEqual(routine.calls, [["runRoutine", "brief"], ["setRoutineEnabled", "brief", false], ["deleteRoutine", "brief"]]);
  assert.deepEqual(routine.routes, [{ pathname: "/routine/edit", params: { id: "brief" } }, "back"]);

  const event = load({ params: { runId: "older" } });
  const two = await mount(el(event.FlowDetail, { id: "w1" }));
  t.after(two.unmount);
  assert.equal(two.root.root.findByType("RunsView" as never).props.runId, "older");
  await press(two.root.root, "Edit steps");
  assert.deepEqual(event.routes, [{ pathname: "/workflow/edit", params: { id: "w1" } }]);
  const gone = await mount(el(event.FlowDetail, { id: "nope" }));
  t.after(gone.unmount);
  assert.equal(gone.root.root.findByType("Page" as never).props.title, "This flow isn’t here");
});

test("New flow asks a bot first; an idea fills the box and only Send sends", async (t) => {
  const { NewFlow, calls, routes } = load();
  const screen = await mount(el(NewFlow, { botId: "b" }));
  t.after(screen.unmount);
  const root = screen.root.root;
  await act(async () => root.findAll((n) => (n.type as unknown) === "Tap" && n.props.accessibilityHint)[0]!.props.onPress());
  assert.match(root.findByType("TextInput" as never).props.value, /Every weekday/);
  assert.deepEqual(calls, []);
  await act(async () => root.findByType("IconButton" as never).props.onPress());
  assert.deepEqual(calls[0], ["mainChat", "b"]);
  assert.equal(calls[1]![0], "send");
  assert.match(String(calls[1]![2]), /Every weekday/);
  assert.deepEqual(routes, ["chat main-chat"]);
  await act(async () => root.findAll((n) => (n.type as unknown) === "Tap" && /^On a schedule/.test(n.props.accessibilityLabel ?? ""))[0]!.props.onPress());
  assert.deepEqual(routes[1], { pathname: "/routine/edit", params: { id: "new", botId: "b" } });
  await act(async () => root.findAll((n) => (n.type as unknown) === "Tap" && /^When something happens/.test(n.props.accessibilityLabel ?? ""))[0]!.props.onPress());
  assert.equal(calls[2]![0], "workflowCreate");
  assert.equal((calls[2]![1] as { enabled: boolean }).enabled, false, "a flow made by hand starts paused");
});

test("a member opens a run link with only their own rights, and can't change another person's schedule", async (t) => {
  const { FlowDetail } = load({ member: "m", params: { runId: "older" }, perms: { workflows: ["view", "use"], routines: ["view", "use", "manage", "delete"] } });
  const event = await mount(el(FlowDetail, { id: "w1" }));
  t.after(event.unmount);
  const run = event.root.root.findByType("RunsView" as never).props;
  assert.deepEqual([run.runId, run.canUse, run.canManage, run.canApprove, run.isOwner], ["older", true, false, false, false]);
  assert.ok(!labels(event.root.root).some((l) => ["Pause", "Edit steps", "Delete flow"].includes(l)));
  const schedule = await mount(el(FlowDetail, { id: "brief" }));
  t.after(schedule.unmount);
  assert.ok(!labels(schedule.root.root).some((l) => ["Run now", "Pause", "Edit", "Delete flow"].includes(l)));
});

test("an example made from a script pins that script, is made once and starts paused", async (t) => {
  const { NewFlow, calls, routes } = load({ chats: ["one", "two"].map((id) => chat(id, { script: "echo changed" })) });
  const screen = await mount(el(NewFlow, {}));
  t.after(screen.unmount);
  const pick = screen.root.root.findAll((n) => (n.type as unknown) === "Tap" && /^After two/.test(n.props.accessibilityLabel ?? ""))[0]!.props.onPress;
  assert.deepEqual(calls, []);
  await act(async () => { pick(); pick(); });
  assert.equal(calls.length, 1);
  const made = calls[0]![1] as { enabled: boolean; nodes: { config: Record<string, unknown> }[] };
  assert.equal(made.enabled, false);
  assert.equal(made.nodes[0]!.config.routineChatId, "two");
  assert.deepEqual(routes, [["replace", { pathname: "/workflow/[id]", params: { id: "made" } }], { pathname: "/workflow/edit", params: { id: "made" } }]);
});
