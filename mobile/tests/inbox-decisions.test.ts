import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { inboxCount, inboxRows, inboxAvailability } from "../../desktop/src/inboxQueue";
import { canAnswer, decisionAccess } from "../../desktop/src/shared/inboxDecisions";
import { composeUnifiedDesktopState, routeUnifiedCall } from "../../desktop/desktop/unified-hosts.mjs";
import { withInboxActions } from "../../desktop/desktop/inbox-actions.mjs";
import { applyBotA2uiMessages, attachRunA2uiSurfaces, handleChatA2uiAction } from "../../desktop/desktop/a2ui-host.mjs";
import { commitInterim, finishReply } from "../../desktop/desktop/transcript.mjs";
import { A2UI_BOTKINS_CATALOG_ID, applyA2uiMessages } from "../link-host/a2ui.mjs";
import { baseParts } from "../link-host/parts.mjs";
import { filterParts, ownerParts } from "../link-host/team.mjs";
import { waitingItems, workAccess } from "../src/features/home/briefActivity";
import { needsYou } from "../src/state/sessionActivity";
import { partsForCache } from "../src/state/bootCacheLogic";
import { buildUnifiedHostsStatus, routeMobileCall, scopeId, scopePartsForHost } from "../src/state/unified";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

const owner = { kind: "person", id: "owner" };
const reviewer = { kind: "person", id: "m_1" };
const bot = { kind: "bot", id: "b" };
const today = new Date().setHours(0, 0, 0, 0);
const question = { id: "q", chatId: "c", botId: "b", kind: "question", title: "Choose", time: today + 2 };
const approval = { id: "run", workflowId: "flow", status: "waiting_approval", pendingApproval: { nodeId: "step", label: "Confirm", requestedAt: today + 3 } };
const task = { id: "review", status: "review", reviewers: [owner, bot], updatedAt: today + 1 };
const chat = { id: "c", botId: "b", title: "Thread", messages: [] };
const empty = { chats: [chat], bots: [{ id: "b" }], requests: [], tasks: [], workflowRuns: [], runs: [] };

test("a member can answer the ordinary question but not its owner-only recovery prompt", () => {
  const member = decisionAccess("host", true, { memberId: "m", perms: { agents: ["chat"] } });
  const recovery = { ...question, ownerOnly: true, title: "Recheck requests" };
  assert.ok(canAnswer(question, member));
  assert.equal(canAnswer(recovery, member), false);
  assert.ok(canAnswer(recovery, decisionAccess("host", true)));
});

test("only the target selects a computer; an answer, form value or review note stays verbatim", () => {
  const phone = { primaryId: "one", poolIds: ["one", "two"], settingsHostId: "two" };
  const desktop = { availableHostIds: phone.poolIds, settingsHost: "two" };
  const text = scopeId("two", "word");
  for (const method of ["respond", "chat.a2uiAction", "chat.a2uiPatchData", "chat.cardAction", "composio.cardOpen", "composio.cardCheck", "composio.cardDismiss", "workflowRespondApproval", "taskStageGate", "reviewTask", "moveTask"]) {
    const args = ["item", { value: text }];
    assert.deepEqual(routeUnifiedCall(method, args, desktop), { kind: "local", args });
    assert.deepEqual(routeMobileCall(method, args, phone), { kind: "single", hostId: "one", args });
    const remote = [scopeId("two", "item"), args[1]];
    assert.deepEqual(routeUnifiedCall(method, remote, desktop).args, args);
    assert.deepEqual(routeMobileCall(method, remote, phone).args, args);
    const stale = [scopeId("gone", "item"), args[1]];
    assert.equal(routeUnifiedCall(method, stale, desktop).kind, "unavailable");
    assert.equal(routeMobileCall(method, stale, phone).kind, "unavailable");
  }
});

/** Feed both real selectors from the same host and its Link projection. */
function check(state, expected: number) {
  const data = baseParts(state, {});
  const rows = inboxRows(state).filter(row => row.group === "needs");
  const phone = waitingItems(data);
  assert.deepEqual([rows.length, inboxCount(state), phone.length, needsYou(data)], Array(4).fill(expected));
  assert.deepEqual(rows.map(row => row.key), phone.map(item => item.key));
  return rows;
}

function approvalSurface(surfaceId, root, dataModel = {}) {
  const vote = { id: "vote", component: "ApprovalCard", title: "Review", approveAction: { event: { name: "approve" } } };
  const createSurface = { surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components: [{ id: "root", ...root }, vote], dataModel };
  const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface }]);
  const thread = { ...chat, messages: [{ role: "assistant", time: 1, a2uiSurfaces: [surfaces.get(surfaceId)] }] };
  const ws = { chat: () => thread, state: { runs: [] }, submit() {}, save() {} };
  return {
    verify(expected: number) {
      const state = { ...empty, chats: withInboxActions([thread], []) };
      assert.doesNotMatch(JSON.stringify(baseParts(state, {}).chats), /private value|scopePath|itemIndex|a2uiSurfaces/);
      return check(state, expected).map(row => row.key);
    },
    approve(index: number) {
      handleChatA2uiAction(ws, chat.id, { surfaceId, sourceComponentId: "vote:approve", name: "approve", actionId: `${surfaceId}:vote:approve:approve:${index}` });
    },
  };
}

test("deck step approval clears both lists and badges; completed or skipped steps stay out", () => {
  const step = { id: "review", label: "Review", child: "vote" };
  const deck = { component: "CardDeck", steps: [step], completedPath: "/finished" };
  const live = approvalSurface("deck", deck);
  live.verify(1);
  live.approve(0);
  live.verify(0);
  approvalSurface("done", deck, { finished: { review: "done" } }).verify(0);
  approvalSurface("skip", { ...deck, steps: [{ ...step, status: "skipped" }] }).verify(0);
});

test("list and badge parity survives answering repeated approvals in reverse order", () => {
  const list = { component: "List", children: { componentId: "vote", path: "/items" } };
  const live = approvalSurface("repeat", list, { items: ["private value", "private value"] });
  const before = live.verify(2);
  assert.notEqual(before[0], before[1]);
  live.approve(1);
  assert.deepEqual(live.verify(1), [before[0]]);
  live.approve(0);
  live.verify(0);
  approvalSurface("empty", list, { items: [] }).verify(0);
  approvalSurface("missing", list).verify(0);
});

test("a live approval survives interim attachment and promotion to a different existing message", () => {
  const thread = { ...chat, messages: [], archived: true };
  const run = { id: "one", chatId: chat.id, status: "Working" };
  const task = { speaker: bot.id, stream: "Review this", replyFrom: 0 };
  const runs = [run];
  const ws = { state: { runs }, chat: () => thread, submit() {}, save() {}, notify() {} };
  const verify = (expected: number) => check({ ...empty, chats: withInboxActions([thread], runs), runs }, expected);
  commitInterim(thread, run, task);
  const interim = thread.messages[0];
  verify(0);
  const surfaceId = "confirm";
  const components = [{ id: "root", component: "ApprovalCard", title: "Review", approveAction: { event: { name: "approve" } } }];
  applyBotA2uiMessages(ws, bot, thread, run, [{ version: "1.0", createSurface: { surfaceId, components, catalogId: A2UI_BOTKINS_CATALOG_ID } }]);
  const [live] = verify(1);
  finishReply(thread, run, task, "");
  attachRunA2uiSurfaces(thread, run, bot.id);
  run.status = "Completed";
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0], interim);
  assert.equal(verify(1)[0].key, live.key);

  const next = { id: "two", chatId: chat.id, status: "Working" };
  runs.push(next);
  finishReply(thread, next, { ...task, replyFrom: 1 }, "Updated");
  const target = thread.messages[1];
  thread.messages.push({ role: "user", text: "Follow up", time: 3 });
  assert.equal(verify(1)[0].action.at, 0);
  applyBotA2uiMessages(ws, bot, thread, next, [{ version: "1.0", updateDataModel: { surfaceId, path: "/version", value: 2 } }]);
  attachRunA2uiSurfaces(thread, next, bot.id, 1);
  next.status = "Completed";
  assert.equal(thread.messages.length, 3);
  assert.equal(thread.messages[1], target);
  assert.equal(interim.a2uiSurfaces, undefined);
  const [moved] = verify(1);
  assert.equal(moved.key, live.key);
  assert.equal(moved.action.at, 1);
  handleChatA2uiAction(ws, chat.id, { surfaceId, sourceComponentId: "root:approve", name: "approve", actionId: "confirm:root:approve:approve:0" });
  verify(0);
});

test("Unified availability stays unknown or partial until an online member's viewer resolves", async t => {
  const previous = useApp.getState();
  const member = { pairing: { serverId: "h", member: true }, synced: true, link: "online",
    parts: { meta: { serverId: "h" }, team: { team: { name: "Team" } } } };
  const pool = [member];
  const { useWorkAccess, useWaitingAvailability, useWaitingCount } = phoneModule("../src/features/home/useWorkAccess", {
    "@/state/link": { pooledEntries: () => pool },
  });
  function Probe() {
    const access = useWorkAccess();
    return el("Probe", { viewer: access("q")?.personId, availability: useWaitingAvailability(), count: useWaitingCount() });
  }
  function publish() {
    const hosts = buildUnifiedHostsStatus(pool.map(e => e.pairing), "h", [], new Map(pool.map(e => [e.pairing.serverId, e])));
    useApp.setState({ unified: true, unifiedHosts: hosts, synced: true, link: "online", parts: { live: { requests: [question] } } });
  }
  publish();
  const screen = await mount(el(Probe));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const read = () => screen.root.root.findByType("Probe").props;
  assert.deepEqual(read(), { viewer: undefined, availability: "unknown", count: 0 });
  pool.push({ pairing: { serverId: "other" }, synced: true, link: "online", parts: { meta: { serverId: "other" } } });
  await act(publish);
  assert.deepEqual(read(), { viewer: undefined, availability: "partial", count: 0 });
  member.parts.meta.you = { kind: "member", memberId: reviewer.id };
  member.parts.team.me = { memberId: reviewer.id, role: { perms: { agents: ["chat"], chats: ["view"] } } };
  await act(publish);
  assert.deepEqual(read(), { viewer: reviewer.id, availability: "live", count: 1 });
});

test("Work, Inbox and badges exclude stale, detached and acknowledgment-only items without answering them", () => {
  const old = today - 8 * 86400000;
  const requests = [
    { ...question, id: "old", time: old }, { ...question, id: "last night", time: today - 1 },
    { ...question, id: "detached", detached: true }, { ...question, id: "expired", expiresAt: Date.now() - 1 },
    { ...question, id: "ack", choices: ["OK!"] }, { ...question, id: "info", options: [{ label: "Got it" }] },
    { ...question, id: "form", questions: [{ options: [{ label: "Understood" }] }] },
  ];
  const tasks = [{ ...task, history: [{ to: "review", at: old }] }, { ...task, id: "gate", gate: { waitingOn: [owner], since: old } }];
  const workflowRuns = [{ ...approval, pendingApproval: { ...approval.pendingApproval, requestedAt: old } }];
  const chats = [{ ...chat, time: Date.now(), inboxActions: [{ kind: "approval", key: "old", time: old }, { kind: "action", key: "edited", time: old, revision: Date.now(), optional: true }] }];
  const state = { ...empty, requests, tasks, workflowRuns, chats };
  const original = structuredClone(state);
  check(state, 0);
  assert.deepEqual(state, original);
  check({ ...empty, requests: [{ ...question, freeform: true, choices: ["OK"] }] }, 1);
  check({ ...empty, requests: [{ ...question, questions: [{ options: [{ label: "OK" }], allowCustom: true }] }] }, 1);
  check({ ...empty, requests: [{ ...question, choices: ["OK", "Make changes"] }, { ...question, id: "secure", kind: "permission", choices: ["OK"] }],
    tasks: [{ ...task, history: [{ to: "review", at: old }, { from: "working", to: "review", at: today }] }] }, 3);
});

test("only a new prompt on yesterday's approval brings it back to both Inbox lists and badges", () => {
  const card = { key: "publish", kind: "approval", at: 0, time: today - 500 };
  const state = action => ({ ...empty, chats: [{ ...chat, time: Date.now(), inboxActions: [action] }] });
  check(state(card), 0);
  check(state({ ...card, revision: today - 1 }), 0);
  const [row] = check(state({ ...card, revision: today + 1 }), 1);
  assert.equal(row.time, today + 1);
});

test("one decision per live authority, including protected requests, through resolution", () => {
  const requests = [question, question, ...["permission", "secure", "form"].map(kind => ({ ...question, detached: false, id: kind, kind }))];
  const tasks = [task, task, { id: "assigned", status: "ready", assignee: owner }, { id: "gate", status: "review", gate: { kind: "merged", waitingOn: [owner] } },
    { id: "block", status: "blocked", assignee: owner }, { id: "retry", status: "blocked", orchestrator: bot },
    { id: "other", status: "blocked", assignee: reviewer }, { ...task, id: "bot", status: "blocked" },
    { ...task, id: "old", reviewRule: "any", reviewDecisions: { "bot:b": { decision: "approved" } } },
    { ...task, id: "theirs", gate: { kind: "reviewers_all", waitingOn: [bot] } },
    { ...task, id: "voted", gate: { kind: "reviewers_all", waitingOn: [owner, bot] }, reviewDecisions: { "person:owner": { decision: "approved" } } }];
  const snapshot = { ...empty, requests, tasks, workflowRuns: [approval, approval] };
  const rows = check(snapshot, 9);
  assert.deepEqual(rows.flatMap(r => r.task ? [r.task.id] : []).sort(), ["assigned", "block", "gate", "review"]);
  assert.equal(rows.find(r => r.request?.kind === "secure")?.request, requests[3]);
  check({ ...snapshot, requests: [], tasks: tasks.slice(5), workflowRuns: [{ ...approval, status: "completed" }],
    runs: [{ id: "old", status: "Needs you", chatId: "c", time: 0 }] }, 0);
});

test("unwatched chat references and old waiting workflows reach the phone without copying private content", () => {
  const inboxActions = [{ key: "1", kind: "question", at: 0, time: today + 2, members: "chat" }, { key: "2", kind: "connection", at: 1, time: today + 1 }];
  const chats = [{ ...chat, inboxActions }, { ...chat, id: "private", createdBy: "m_2", inboxActions }];
  const workflowRuns = [...Array.from({ length: 100 }, (_, i) => ({ id: String(i), status: "completed" })), approval];
  const base = baseParts({ ...empty, chats, workflowRuns }, {});
  assert.deepEqual(base.workflowRuns.filter(run => run.pendingApproval), [approval]);
  const perms = { agents: ["view", "chat"] };
  const team = { members: [{ id: reviewer.id, groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", bots: "all", perms }], chats: { c: [reviewer.id] } };
  const mine = ownerParts(base, team);
  assert.equal(needsYou(mine), 3);
  assert.equal(partsForCache(mine).chats?.[0].inboxActions, undefined);
  const theirs = filterParts(base, { kind: "member", memberId: reviewer.id }, team);
  assert.deepEqual(theirs.chats.map(c => c.inboxActions), [[inboxActions[0]]]);
  assert.equal(needsYou({ ...theirs, team: { me: { memberId: reviewer.id, role: { perms } } } }), 1);
  const limited = ownerParts({ ...base, live: { requests: [{ ...question, chatId: "private", kind: "secure" }] } }, team);
  assert.equal(limited.chats.find(c => c.id === "private").inboxActions, undefined);
});

test("Unified uses each computer's grants, keeps duplicate local IDs distinct and drops stale decisions", () => {
  const host = { id: "other", name: "Other", state: "online", member: true };
  const team = { me: { memberId: reviewer.id, role: { perms: { agents: ["chat"], today: ["view"], workflows: ["view"] } } } };
  const local = { ...empty, requests: [question], workflowRuns: [approval], tasks: [task] };
  const snapshot = { ...local, team, tasks: [{ ...task, reviewers: [reviewer] }], requests: [question, { ...question, id: "secret", kind: "secure" }] };
  const state = { ...composeUnifiedDesktopState(local, { remotes: [{ host, snapshot }] }), remote: { unified: true, unifiedHosts: [host] } };
  const remote = scopePartsForHost({ ...baseParts(snapshot, {}), team }, host.id, host.name, "local");
  const viewer = workAccess({ team, meta: { serverId: host.id, you: { kind: "member", memberId: reviewer.id } } }, true);
  const mine = workAccess({ meta: { serverId: "local" } }, true);
  const parts = { live: { requests: [...local.requests, ...remote.live.requests] }, tasks: [...local.tasks, ...remote.tasks], workflowRuns: [...local.workflowRuns, ...remote.workflowRuns] };
  const access = (id: string) => id.startsWith("rh~") ? viewer : mine;
  const rows = inboxRows(state);
  assert.deepEqual(rows.map(r => r.key), waitingItems(parts, access).map(item => item.key));
  assert.equal(inboxCount(state), 5);
  assert.ok(rows.some(r => r.task?.id === scopeId(host.id, "review")));
  assert.equal(inboxAvailability(state), "live");
  host.state = "offline";
  viewer.live = false;
  assert.equal(inboxAvailability(state), "partial");
  assert.equal(inboxCount(state), 3);
  assert.equal(needsYou(parts, access), 3);
  const offline = { ...snapshot, remote: { using: host } };
  assert.equal(inboxCount(offline), 0);
  assert.equal(inboxAvailability(offline), "offline");
  assert.equal(inboxAvailability({ ...offline, remote: { using: { ...host, state: "connecting" } } }), "unknown");
});
