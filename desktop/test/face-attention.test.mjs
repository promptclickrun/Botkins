// What waits on the person, bot by bot (src/shared/faceAttention.ts, src/face/attention.ts): every kind of
// request, several at once, a computer that is away, a team member's rights, and nothing left without a home.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionOf, mainOf } from "../src/face/attention.ts";
import { attentionStatus, countAttention, elsewhere, uncarried, waitingBots } from "../src/shared/faceAttention.ts";

const now = new Date().setHours(12, 0, 0, 0);
const hour = 3_600_000;
const bots = [{ id: "gordie", name: "Gordie" }, { id: "alfie", name: "Alfie" }, { id: "warren", name: "Warren" }];
const main = (botId) => ({ id: "main-" + botId, botId, main: true, title: "Main", time: now - hour, messages: [] });
const thread = (id, botId, extra) => ({ id, botId, title: "Thread " + id, time: now - 60_000, messages: [], ...extra });
const ask = (id, kind, extra) => ({ id, kind, botId: "alfie", chatId: "t1", title: "Ask " + id, time: now - 1000, ...extra });
const base = { bots, chats: [main("gordie"), main("alfie"), thread("t1", "alfie")], requests: [], tasks: [], workflowRuns: [], runs: [], board: [], settings: {} };
const of = (state, list = bots) => attentionOf({ ...base, ...state }, list, now);
const label = (items, activity = "idle") => attentionStatus(activity, countAttention(items), now, now).status.label;
const owner = { kind: "person", id: "owner" };
const flowRun = { id: "run", workflowId: "flow", workflowName: "Invoices", status: "waiting_approval", startedAt: now, pendingApproval: { nodeId: "n", label: "Pay it?", requestedAt: now } };

test("every kind has its bot, its original id and its place", () => {
  const { all, attentionFor } = of({
    requests: [...["permission", "question", "form", "secure"].map((kind) => ask(kind, kind)), ask("node", "permission", { nodeJob: true, botId: "warren", chatId: "node-job-1" })],
    chats: [...base.chats,
      thread("cards", "warren", { inboxActions: [{ key: "vote", kind: "approval", time: now, at: 4 }, { key: "gmail", kind: "connection", time: now }, { key: "idea", kind: "question", time: now, optional: true }] }),
      thread("new", "warren", { unread: true })],
    tasks: [{ id: "rev", title: "Review me", status: "review", botId: "warren", reviewers: [owner], updatedAt: now },
      { id: "stuck", title: "Stuck", status: "blocked", problem: "No key", botId: "warren", updatedAt: now }],
    workflowRuns: [flowRun],
    board: [{ id: "feed", kind: "feed", status: "open", read: false, botId: "warren", title: "News", createdAt: now },
      { id: "goal", kind: "goal", status: "open", read: false, botId: "warren", title: "Goal", createdAt: now }],
  });
  const seen = Object.fromEntries(all.map((item) => [item.requestId ?? item.itemId ?? item.chatId, [item.kind, item.group, item.botId]]));
  assert.deepEqual(seen, {
    permission: ["approval", "decision", "alfie"], question: ["question", "decision", "alfie"], form: ["form", "decision", "alfie"], secure: ["secure", "decision", "alfie"],
    node: ["approval", "decision", "warren"], vote: ["approval", "decision", "warren"], gmail: ["connection", "decision", "warren"], idea: ["card", "update", "warren"],
    rev: ["review", "decision", "warren"], stuck: ["failure", "failure", "warren"], run: ["workflow", "decision", "gordie"], new: ["answer", "answer", "warren"], feed: ["update", "update", "warren"],
  });
  assert.equal(new Set(all.map((item) => item.key)).size, all.length, "one key for each decision");
  assert.equal(all.find((item) => item.itemId === "vote").at, 4, "a card names its message");
  const order = ["decision", "failure", "answer", "update"];
  const groups = attentionFor("warren").map((item) => order.indexOf(item.group));
  assert.deepEqual(groups, groups.toSorted());
});

test("a computer that shows no bots still asks for its own requests in the window", () => {
  const requests = [ask("node", "permission", { nodeJob: true, botId: undefined, chatId: "node-job-1" })];
  const known = () => false;
  assert.deepEqual(uncarried(requests, of({ requests }, []).all, known), requests, "no bot carries it");
  assert.deepEqual(uncarried(requests, of({ requests }).all, known), [], "with a bot, it is in that bot's Main");
});

test("with every bot hidden, a chat's request is asked in the window, unless its chat is open", () => {
  const requests = [ask("hidden", "question"), ask("gone", "question", { chatId: "deleted", botId: "deleted" })];
  const known = (id) => base.chats.some((chat) => chat.id === id);
  const ids = (list, open) => uncarried(requests, of({ requests }, list).all, known, open).map((request) => request.id);
  assert.deepEqual(ids([]), ["hidden", "gone"]);
  assert.deepEqual(ids([], "t1"), ["gone"], "the open chat shows its own");
  assert.deepEqual(ids(bots), [], "a bot on Home carries both");
  const team = { me: { memberId: "m", role: { perms: { agents: ["view"], chats: ["view"] } } } };
  assert.deepEqual(uncarried(requests.slice(0, 1), of({ requests, team }, []).all, known), [], "one this person can't answer stays in its chat");
});

test("several at once: what expires first, then what waited longest; one answered goes and the rest stay", () => {
  const requests = [ask("late", "question", { time: now - 10 }), ask("old", "question", { time: now - 9000 }), ask("due", "permission", { time: now, expiresAt: Date.now() + 48 * hour })];
  const items = (list) => of({ requests: list }).attentionFor("alfie");
  assert.deepEqual(items(requests).map((item) => item.requestId), ["due", "old", "late"]);
  assert.deepEqual(items(requests.slice(0, 2)).map((item) => item.requestId), ["old", "late"]);
  assert.equal(items(requests)[1].key, items(requests.slice(0, 2))[0].key, "the key doesn't move with its neighbours");
});

test("a request in a thread keeps the band and Main's list in step, and Main doesn't repeat its own", () => {
  const items = of({ requests: [ask("here", "question", { chatId: "main-alfie" }), ask("there", "question")] }).attentionFor("alfie");
  assert.equal(label(items), "Needs you");
  assert.deepEqual(elsewhere(items, "main-alfie").map((item) => item.requestId), ["there"]);
  assert.equal(label([]), "Free");
});

test("the band says no more than the person can act on", () => {
  assert.equal(label([], "waiting"), "Waiting on something", "a request that isn't theirs");
  assert.equal(label([{ group: "failure" }], "coding"), "Coding");
  assert.equal(label([{ group: "failure" }]), "Something went wrong");
  assert.equal(label([{ group: "answer" }, { group: "update" }]), "Has an answer");
  assert.equal(label([{ group: "update" }]), "Has an update");
  assert.equal(countAttention([{ group: "answer" }]), countAttention([{ group: "answer" }]), "equal counts are one object");
});

test("yesterday's open request stays in reach, after today's; a settled or expired one doesn't", () => {
  const time = now - 24 * hour;
  const items = of({ requests: [ask("old", "question", { time }), ask("today", "question"), ask("gone", "question", { time, expiresAt: 1 }), ask("detached", "question", { detached: true })] }).attentionFor("alfie");
  assert.deepEqual(items.map((item) => [item.requestId, item.earlier]), [["today", undefined], ["old", true]]);
  assert.equal(label(items.slice(1)), "Needs you", "its turn is still held up");
});

test("an unread thread is one item: its decision, else what went wrong, else the answer", () => {
  const unread = thread("t1", "alfie", { unread: true });
  const kinds = (state) => of({ chats: [unread], ...state }).attentionFor("alfie").map((item) => item.kind);
  assert.deepEqual(kinds({}), ["answer"]);
  assert.deepEqual(kinds({ requests: [ask("q", "question")] }), ["question"]);
  assert.deepEqual(kinds({ runs: [{ id: "r", chatId: "t1", time: now, status: "Needs you", detail: "Out of credit" }] }), ["failure"]);
  assert.deepEqual(kinds({ runs: [{ id: "r", chatId: "t1", time: now - 5, status: "Needs you" }, { id: "s", chatId: "t1", time: now, status: "Completed" }] }), ["answer"]);
  const flow = (notify) => ({ chats: [{ ...unread, schedules: [{ routine: true, notify }] }], runs: [{ id: "r", chatId: "t1", time: now, status: "Failed" }] });
  assert.deepEqual(kinds(flow()), ["failure"]);
  assert.deepEqual(kinds(flow(false)), [], "a flow made quiet stays quiet");
  const cut = (notify) => { const state = flow(notify); state.runs[0].status = "Interrupted"; return state; };
  assert.deepEqual([kinds(cut()), kinds(cut(false))], [["failure"], []], "nor does one that was cut off");
});

test("work with no bot, or with a hidden or deleted one, goes to its computer's first bot, else the primary", () => {
  const { all } = of({ requests: [ask("deleted", "question", { botId: "gone", chatId: "nowhere" }), ask("moved", "question", { botId: "gone" })] });
  assert.deepEqual(Object.fromEntries(all.map((item) => [item.requestId, item.botId])), { deleted: "gordie", moved: "alfie" });
  const mixed = [...bots, { id: "rh~away~pip", name: "Pip", hostId: "away" }];
  const far = of({ remote: { unified: true, unifiedHosts: [{ id: "away", state: "online" }] }, bots: mixed, requests: [ask("rh~away~q", "question", { hostId: "away", botId: "rh~away~hidden", chatId: "rh~away~x" })] }, mixed);
  assert.equal(far.all[0].botId, "rh~away~pip");
});

test("a computer that is away: its request is still listed, and marked", () => {
  const requests = [ask("q", "question")];
  const using = (state) => of({ remote: { using: { id: "away", state, member: false } }, requests }).attentionFor("alfie");
  assert.equal(using("offline")[0].offline, true);
  assert.equal(using("online")[0].offline, undefined);
  assert.equal(using("online")[0].key, using("offline")[0].key, "the same decision before and after");
  assert.deepEqual(using("revoked"), []);
  const rows = of({ remote: { unified: true, unifiedHosts: [{ id: "away", state: "offline" }] }, requests: [ask("near", "question"), ask("rh~away~far", "question", { hostId: "away" })] }).all;
  assert.deepEqual(rows.map((row) => [row.requestId, !!row.offline]).sort(), [["near", false], ["rh~away~far", true]]);
});

test("a shared team member sees only what their role may answer", () => {
  const memberId = "mem_b";
  const requests = [ask("q", "question"), ask("p", "permission"), ask("s", "secure"), ask("mine", "question", { ownerOnly: true })];
  const state = { requests, workflowRuns: [flowRun], chats: [thread("t2", "alfie", { unread: true })],
    tasks: [{ id: "shared", title: "Shared", status: "review", botId: "alfie", sharedReview: true, updatedAt: now }],
    board: [{ id: "feed", kind: "feed", status: "open", read: false, botId: "alfie", title: "News", createdAt: now }] };
  const team = (perms) => ({ me: { memberId, role: { perms } } });
  const seen = (perms) => of({ ...state, team: team(perms) }).all.map((item) => item.requestId ?? item.itemId ?? item.chatId).sort();
  assert.deepEqual(seen({ agents: ["view", "chat"], chats: [] }), []);
  assert.deepEqual(seen({ agents: ["view", "chat"], chats: ["view"] }), ["q", "t2"]);
  assert.deepEqual(seen({ projects: ["view"], tasks: ["review"] }), ["shared"]);
  assert.deepEqual(seen({ workflows: ["approve"] }), ["run"]);
  assert.deepEqual(seen({ today: ["view"] }), ["feed"]);
  assert.deepEqual(seen({}), []);
  assert.deepEqual(of({ requests, remote: { using: { id: "h", state: "online", member: true } } }).all, [], "a role that hasn't arrived is offered nothing");
  // Another member's Main is never this person's.
  const chats = [main("alfie"), { ...main("alfie"), id: "theirs", createdBy: memberId }];
  assert.equal(mainOf({ ...base, chats, team: team({ agents: ["view", "chat"] }) }, bots[1]).id, "theirs");
  assert.equal(mainOf({ ...base, chats }, bots[1]).id, "main-alfie");
});

test("the primary points at the bots that need the person and copies nothing", () => {
  const { attentionFor } = of({ requests: [ask("a", "question"), ask("b", "question")], chats: [thread("w", "warren", { unread: true })] });
  assert.deepEqual(waitingBots(attentionFor, bots, "gordie"), [{ botId: "alfie", count: 2 }]);
  assert.deepEqual(waitingBots(attentionFor, bots, "alfie"), []);
  assert.deepEqual(attentionFor("gordie"), []);
});
