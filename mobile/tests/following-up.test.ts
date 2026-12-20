// Goals > Following up on the phone: the computer's shared rows and its owner-only part. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { applyParts, useApp, type PhoneParts } from "../src/state/store";
import { followingView, trackCommand } from "../../desktop/src/shared/following";
import type { FollowingPart } from "../../desktop/src/shared/improvement";
import { filterParts, defaultTeam, TEAM_METHODS } from "../link-host/team.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";

const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const part: FollowingPart = {
  version: 1, hostId: "h-1",
  following: [{ matterId: "m1", revision: 2, botId: "b1", title: "Refund A", next: "Check the statement", nextCheckAt: NOW + 3_600_000, state: "waiting", checkPending: false, projectionId: "p1", goalId: "g1" }],
};

test("the phone draws the same row the computer does", () => {
  const [row] = followingView(part, { bots: [{ id: "b1", name: "Nova" }], goals: [{ id: "g1", title: "Refunds" }], now: NOW });
  assert.deepEqual([row.what, row.who, row.next, row.state, row.goalTitle], ["Refund A", "Nova", "Check the statement", "Waiting", "Refunds"]);
  assert.deepEqual(followingView(part, { bots: [], now: NOW, hidden: new Set(["m1"]) }), []);
  const cmd = trackCommand(part, { botId: "b1", chatId: "c1", messageTime: 5, text: "x".repeat(200), now: NOW }, "k1");
  assert.equal(cmd.type, "track");
  assert.ok(cmd.type === "track" && cmd.title.length <= 60 && cmd.title.endsWith("…"));
  assert.equal(cmd.type === "track" && cmd.sourceId, "chat:c1:5");
});

test("a live rollback drops private rows, including late parts, until the owner resyncs", () => {
  const meta = { you: { kind: "owner" }, capabilities: ["continuous-improvement-v1"] };
  applyParts({ meta, improvement: part });
  const before = useApp.getState().parts;
  applyParts({ board: [] });
  assert.equal(useApp.getState().parts.improvement, part);
  applyParts({ meta: { ...meta, capabilities: [] } });
  assert.equal("improvement" in useApp.getState().parts, false);
  assert.equal(before.improvement, part, "no old snapshot mutation");
  applyParts({ improvement: part });
  applyParts({ meta });
  assert.equal(useApp.getState().parts.improvement, undefined, "a late part cannot revive the row");
  applyParts({ improvement: part });
  assert.deepEqual(useApp.getState().parts.improvement, part);
  applyParts({ meta: { ...meta, you: { kind: "member" } }, improvement: part });
  assert.equal(useApp.getState().parts.improvement, undefined);
});

test("the owner's open Goals space shows Following up, opens the linked goal and drops the row on rollback", async (t) => {
  const meta = { you: { kind: "owner" }, capabilities: ["goal-workspaces-v1", "continuous-improvement-v1"] };
  applyParts({ meta, improvement: part });
  const goal = { kind: "goal", id: "g1", status: "open", title: "Refunds" };
  const opened: string[] = [];
  const bots = [{ id: "b1", name: "Nova" }];
  const mocks = {
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 } },
    "@react-native-menu/menu": { MenuView: "MenuView" }, "lucide-react-native": {},
    "@/state/hooks": { useBots: () => bots, useCan: () => true, useReady: () => true, useCapability: (cap: string) => useApp(s => s.parts.meta?.capabilities.includes(cap)), usePart: (key: keyof PhoneParts) => useApp(s => s.parts[key]) },
    "@/state/store": { useApp }, "@/state/time": {}, "@/features/chat/people": { myself: () => "owner" },
    "@/state/link": { api: { improvementRead: async () => ({ type: "matter", matterId: "m1", history: [], sourceId: "chat:c1:5" }) } },
    "@/features/chat/navigate": {}, "@/features/today/Today": {}, "./PanelTile": {},
    "@/features/today/GoalWorkspace": { GoalsList: "GoalsList", openGoal: (id: string) => opened.push(id) },
    "./followingOutbox": { outbox: { subscribe: () => () => {}, pending: () => [], hidden: () => new Set(), storage: "ready" } },
    "./data": { useSpaceContent: () => ({ content: { cards: [goal] } }), useSpaceOpen: () => false, useSeenMarks: () => ({}) },
    "@/ui": new Proxy({ space: {}, radius: {}, TwoUp: () => null, useTheme: () => ({ colors: {} }), useShape: () => ({ wide: false }) }, { get: (o, k) => Reflect.get(o, k) ?? String(k) }),
  };
  const following = phoneModule("../src/features/today/FollowingUp", mocks);
  const { SpaceView } = phoneModule("../src/features/spaces/SpaceView", { ...mocks, "@/features/today/FollowingUp": following });
  const space = { id: "goals", builtin: "goals", mine: true };
  const page = await mount(el(SpaceView, { space }));
  t.after(page.unmount);
  const rows = () => page.root.root.findAllByProps({ title: "Refund A" });
  const press = (title: string) => act(async () => page.root.root.findByProps({ title }).props.onPress());
  assert.equal(rows().length, 1);
  await press("Refund A");
  await press("Refunds");
  assert.deepEqual(opened, ["g1"]);
  await press("Show finished");
  assert.equal(rows().length, 0);
  await press("Show open");
  assert.equal(rows().length, 1);
  await act(async () => applyParts({ meta: { ...meta, capabilities: ["goal-workspaces-v1"] } }));
  assert.equal(rows().length, 0);
  await act(async () => applyParts({ meta, improvement: part }));
  assert.equal(rows().length, 1);
  await act(async () => page.root.update(el(SpaceView, { space: { ...space, mine: false } })));
  assert.equal(rows().length, 0, "a shared Goals space never gets the owner's private list");

  // On an older Today layout a full Ideas segment and panels must not hide Goals when the only row is a follow-up.
  const { TodayContent } = phoneModule("../src/features/today/Today", {
    ...mocks, "./FollowingUp": following, "./GoalWorkspace": mocks["@/features/today/GoalWorkspace"],
    "@/features/bots/AlertActions": {}, "@/features/chat/open": {}, "@/features/work/cron": {}, "../chat/A2uiSurface": {},
    "@/state/sessionActivity": {}, "@/state/prefs": {}, "expo-router": {}, "expo-web-browser": {},
    "react-native-reanimated": { View: "AnimatedView", FadeIn: { duration: () => null } },
  });
  applyParts({ board: [{ kind: "idea", status: "open", id: "i1" }], panels: [{ id: "p1" }] });
  await act(async () => page.root.update(el(TodayContent)));
  const segments = page.root.root.findByType("Segmented" as never);
  assert.ok(segments.props.options.some((o: { value: string }) => o.value === "goal"));
  await act(async () => segments.props.onChange("goal"));
  assert.equal(rows().length, 1);
  await press("Show finished");
  assert.equal(rows().length, 0);
});

test("a member's parts never carry Following up, even beside a shared goal", () => {
  const parts = { board: [{ id: "g1", kind: "goal", title: "Refunds" }], improvement: part };
  assert.equal("improvement" in filterParts(parts, { kind: "member", memberId: "member-alice", name: "Alice" }, defaultTeam()), false);
  assert.deepEqual(filterParts(parts, { kind: "owner" }).improvement, part);
  assert.equal(REMOTE_METHODS.has("improvementMutate"), true);
  assert.equal(TEAM_METHODS.improvementMutate, "owner");
});
