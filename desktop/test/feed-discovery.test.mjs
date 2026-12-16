import test from "node:test";
import assert from "node:assert/strict";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { defaultTeam } from "../desktop/link/team.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { writeFeedTaste } from "../desktop/feed-upkeep.mjs";

const hour = 3600_000;
const stories = ["Lunar mission launches", "New cycling route opens", "Old news", "Future news"].map((title, id) => ({
  title, publisher: "Example", url: `https://example.org/story/${id}`, feedUrl: "https://example.org/rss",
  publishedAt: Date.now() - [1, 2, 80, -3][id] * hour,
}));

function setup(t, person = "owner") {
  const requests = [], packets = [];
  const team = defaultTeam();
  team.roles.push({ id: "test", name: "Member", perms: { agents: ["view", "chat"], today: ["view", "use"] }, bots: ["pip"] });
  team.groups.push({ id: "group", name: "Members", roleId: "test" });
  team.members.push({ id: "alice", name: "Alice", groupId: "group", joinedAt: 1, deviceIds: [] });
  const ws = new Workspace(tempDir(t), fakeClient(async () => ({ data: { content: "[SILENT]" } })).client, () => {}, {
    team: () => team, onBattery: () => false, fetchHeadlines: async args => { requests.push(args); return stories; },
  });
  t.after(() => ws.close());
  ws.spaceCanOf = (space, id) => (space.createdBy ?? "owner") === id ? "own" : null;
  ws.state.settings.notifications = {};
  ws.state.feedBriefs[person] = { text: "Follow lunar missions, less gossip" };
  ws.memory.entries = () => ["I enjoy cycling"];
  ws.upkeep.resolveModel = async () => ({ provider: "test", model: "small" });
  ws.upkeep.runPassModel = async ({ pass }, { prompt }) => {
    assert.equal(pass.tools, "none");
    packets.push(JSON.parse(prompt));
    const input = packets.at(-1);
    const ids = input.stories.filter(s => (input.topics && /lunar/i.test(s.title)) || (input.interests.evidence.length && /cycling/.test(s.title))).map(s => s.id);
    return { text: JSON.stringify({ stories: ids.map(id => ({ id, why: "A useful guide for this weekend." })), title: "Invented", url: "https://wrong.invalid" }) };
  };
  ws.proactive.setBot("pip", { enabled: true, setUp: true, sweepHours: 3, deliver: "chat", people: { [person]: { on: true } } });
  const { chat, entry } = ws.proactive.routine("pip", person);
  const feed = ws.proactive.feed;
  return { ws, team, chat, entry, feed, requests, packets, refresh: (why = "sweep") => feed.refresh(chat, why) };
}

test("an ordinary silent sweep can add two private reading suggestions without pinging chat or changing alert history", async t => {
  const { ws, chat, entry, feed, requests, packets, refresh } = setup(t);
  await dispatch(ws, chat, entry, "scheduled");
  await feed.pending.get("owner")?.promise;
  assert.deepEqual(requests.map(Object.keys), [["signal"]]);
  assert.equal(packets[0].topics, "Follow lunar missions, less gossip");
  assert.deepEqual(packets[0].interests.evidence, ["I enjoy cycling"]);
  assert.equal(packets[0].stories.length, 3);
  assert.deepEqual(ws.state.board.map(i => i.title), stories.slice(0, 2).map(s => s.title));
  const item = ws.state.board[0];
  assert.equal(item.links[0].url, stories[0].url);
  assert.equal(item.provenance.evidence[0].url, stories[0].feedUrl);
  assert.equal(item.alert, undefined);
  assert.equal(ws.proactive.gate("pip").pings, 0);
  assert.doesNotMatch(JSON.stringify(ws.state.board), /I enjoy|gossip|wrong.invalid/);
  await refresh("brief");
  assert.equal(requests.length, 1);
  assert.equal(packets.length, 2);
  assert.equal(ws.state.board.length, 2);
});

test("an older discovery can be timely now and its explanation goes through the silence check", async t => {
  const { ws, refresh, feed, chat } = setup(t);
  const why = "This backgrounder explains the route opening this weekend.";
  assert.equal((await feed.searchTool(chat).handler({ query: "old" }))[0].title, "Old news");
  ws.upkeep.runPassModel = async (_, { prompt }) => {
    const old = JSON.parse(prompt).stories.find(s => s.hoursAgo >= 80);
    return { text: JSON.stringify({ stories: [{ id: old.id, why }] }) };
  };
  await refresh();
  assert.equal(ws.state.board[0].provenance.rationale, why);
  assert.equal(ws.state.board[0].title, "Old news");
  assert.equal(ws.state.board[0].provenance.evidence[0].at, stories[2].publishedAt);
});

test("a quiet choice does not start another selection model for unchanged headlines and context", async t => {
  const { ws, refresh } = setup(t);
  let decisions = 0;
  ws.upkeep.runPassModel = async () => { decisions++; return { text: '{"stories":[]}' }; };
  await refresh();
  ws.proactive.gate("pip").lastFeedAt = 0;
  await refresh();
  assert.equal(decisions, 1);
  ws.memory.entries = () => ["I follow new missions now"];
  await refresh();
  assert.equal(decisions, 2);
});

test("learned interests work without a brief and explicit topics work on a fresh profile", async t => {
  const { ws, refresh, packets } = setup(t);
  ws.state.feedBriefs.owner.text = "";
  await refresh();
  assert.deepEqual(ws.state.board.map(i => i.title), [stories[1].title]);
  ws.memory.entries = () => [];
  ws.state.feedBriefs.owner.text = "Moon";
  await refresh("brief");
  assert.equal(packets[1].stories.length, 2);
  assert.equal(ws.state.board[0].title, stories[0].title);
});

test("a member's idle tick has no owner profile, taste or brief, and never falls back to chat", async t => {
  const { ws, chat, entry, feed, packets } = setup(t, "alice");
  ws.proactive.config("pip").sweepHours = 0;
  ws.state.board.push({ botId: "other", spaceId: ws.spaces.forCards("alice", "feed").id, kind: "feed", title: "Private topic from other bot" });
  ws.state.feedBriefs.owner = { text: "Private topic" };
  writeFeedTaste(ws, "pip", "Private feedback");
  await dispatch(ws, chat, entry, "scheduled");
  await feed.pending.get("alice")?.promise;
  assert.equal(packets.length, 1);
  assert.doesNotMatch(JSON.stringify(packets[0].interests), /Private|cycling/);
  assert.deepEqual(packets[0].interests.evidence, []);
  assert.deepEqual(packets[0].recent, []);
  assert.deepEqual(ws.state.board.filter(i => i.botId === "pip").map(i => i.spaceId), [ws.spaces.forCards("alice", "feed").id]);
});

test("paused, disabled, budget-limited and empty checks do not fetch or infer", async t => {
  const { ws, requests, refresh } = setup(t);
  const config = ws.proactive.config("pip");
  const original = ws.spaceCanOf;
  ws.spaceCanOf = () => "view";
  await refresh("brief");
  ws.spaceCanOf = original;
  for (const patch of [{ enabled: false }, { watch: [] }, { sweepHours: 0 }]) {
    const before = { ...config };
    Object.assign(config, patch);
    await refresh("brief");
    Object.assign(config, before);
  }
  ws.state.settings.upkeepLimit = 0;
  await refresh("brief");
  delete ws.state.settings.upkeepLimit;
  ws.state.feedBriefs.owner.text = "";
  ws.memory.entries = () => [];
  await refresh("brief");
  assert.equal(requests.length, 0);
});

test("a closed proactive window also blocks the independent Feed refresh and headline tool", async t => {
  const { ws, chat, entry, feed, requests, packets } = setup(t);
  const today = new Date().getUTCDay();
  Object.defineProperty(ws.proactive, "zone", { value: "UTC" });
  ws.proactive.setBot("pip", { activeHours: { enabled: true, from: "01:00", to: "23:00", days: [(today + 2) % 7] } });
  for (const trigger of ["manual", "scheduled", "brief"]) {
    await dispatch(ws, chat, entry, trigger);
    await feed.pending.get("owner")?.promise;
  }
  assert.equal(requests.length, 0);
  assert.equal(packets.length, 0);
  assert.equal(ws.state.runs.some(r => r.proactive), false);
  assert.equal(feed.searchTool(chat), undefined);
});

test("stale decisions, never rules, failures and fabricated story IDs cannot create cards", async t => {
  const { ws, refresh } = setup(t);
  for (const change of [() => { ws.state.feedBriefs.owner.text = "New topics"; }, () => { ws.memory.entries = () => []; }]) {
    ws.upkeep.runPassModel = async () => { change(); return { text: '{"stories":[0]}' }; };
    await refresh("brief");
  }
  ws.proactive.learn("pip", "never", "lunar mission");
  ws.upkeep.runPassModel = async () => ({ text: '{"stories":[0]}' });
  await refresh("brief");
  ws.state.feedBriefs.owner.text = "Something different";
  ws.upkeep.runPassModel = async () => ({ text: '{"stories":[42]}' });
  await refresh("brief");
  ws.state.feedBriefs.owner.text = "A different topic";
  ws.upkeep.runPassModel = async () => { throw Error("unavailable"); };
  await refresh("brief");
  assert.equal(ws.state.board.length, 0);
});

test("outages do not spend the delivery window; an explicit request stays quiet even at the alert limit", async t => {
  const { ws, feed, refresh, packets } = setup(t);
  const get = feed.fetchHeadlines;
  feed.fetchHeadlines = async () => [];
  await refresh();
  assert.equal(ws.proactive.gate("pip").lastFeedAt, undefined);
  feed.cache = null;
  feed.fetchHeadlines = get;
  ws.proactive.gate("pip").pings = 6;
  await Promise.all([refresh("brief"), refresh()]);
  assert.equal(packets.length, 1);
  assert.equal(ws.state.board.length, 2);
  assert.equal(ws.proactive.gate("pip").pings, 6);
  assert.ok(ws.proactive.gate("pip").lastFeedAt);
});
