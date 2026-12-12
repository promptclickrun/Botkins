import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { once } from "node:events";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";
import { defaultTeam, memberTree } from "../desktop/link/team.mjs";
import { HeldCut, teamCut } from "../desktop/headless/team-cut.mjs";
import { reconcileTeamWork } from "../desktop/team-revocation.mjs";
import { appendEvent, EVENT_LIMIT } from "../desktop/link/team-events.mjs";

const author = { memberId: "m_ana", name: "Ana" };
function fixture() {
  const team = defaultTeam();
  team.members.push({ id: author.memberId, name: author.name, groupId: "g_everyone" });
  const role = team.roles[0];
  role.bots = "all";
  role.pages = ["shared/plan.md"];
  role.workflows = ["w"];
  role.perms.wiki = ["view"];
  role.perms.workflows = ["view", "use"];
  role.perms.routines = ["view", "use", "create"];
  return { team, role };
}

test("the team cut preserves selected resources and runtime, and only shares links to selected pages", () => {
  const { team, role } = fixture();
  role.isolated = true;
  const { cut, rev } = teamCut(team);
  const held = new HeldCut();
  let latest;
  held.onAccessChange = (_, current) => { latest = current; };
  held.take(cut, rev);
  const saved = latest.roles.find(r => r.id === role.id);
  assert.deepEqual(saved.pages, role.pages);
  assert.deepEqual(saved.workflows, ["w"]);
  assert.equal(saved.isolated, true);
  const tree = memberTree(saved, {
    pages: [{ path: "shared/plan.md", links: ["hidden/other.md"], record: { private: true } }, { path: "hidden/other.md" }],
    guide: "hidden/other.md", folders: ["shared", "hidden"],
  });
  assert.equal(tree.pages.length, 1);
  assert.deepEqual(tree.folders, ["shared"]);
  assert.doesNotMatch(JSON.stringify(tree), /hidden|private/);
  for (let i = 0; i <= EVENT_LIMIT; i++) appendEvent(team, author.memberId, "Changed role", String(i));
  assert.equal(team.audit.length, EVENT_LIMIT);
  assert.equal(team.audit[0].target, String(EVENT_LIMIT));
  assert.equal(team.audit.at(-1).target, "1");
  assert.equal(teamCut(team).rev, rev);
});

test("a grant reduction removes queued work before stopping the turn, pauses schedules and cancels only the member's workflow", () => {
  const { team, role } = fixture();
  const before = structuredClone(team);
  const schedule = { id: "s", enabled: true, nextAt: 100, createdBy: author.memberId };
  const mine = { id: "mine", botId: "pip", createdBy: author.memberId, schedules: [schedule] };
  const own = { id: "own", botId: "pip" };
  const ownerMessage = { text: "keep" };
  const stopped = [];
  const cancelled = [];
  const ws = {
    state: { chats: [mine, own] },
    queues: new Map([["mine", [{ author }]], ["own", [ownerMessage]]]),
    active: new Map([["mine", { author, run: { scheduleId: "s" } }], ["own", { run: {} }]]),
    stop: async id => { stopped.push(id); assert.ok(!ws.queues.has(id)); },
    workflows: {
      runs: [{ id: "approval", workflowId: "w", status: "waiting_approval", teamMemberId: author.memberId },
        { id: "owner", workflowId: "w", status: "running" }],
      all: [{ id: "w", nodes: [] }],
      cancelRun: id => cancelled.push(id),
    },
    save() {},
  };
  team.members[0].name = "Ana Ortiz";
  assert.deepEqual(reconcileTeamWork(ws, before, team), { stopped: 0, discarded: 0, paused: 0, cancelled: 0 });
  role.workflows = [];
  role.perms.routines = [];
  assert.deepEqual(reconcileTeamWork(ws, before, team), { stopped: 1, discarded: 1, paused: 1, cancelled: 1 });
  assert.deepEqual(stopped, ["mine"]);
  assert.deepEqual(cancelled, ["approval"]);
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.nextAt, null);
  assert.deepEqual(ws.queues.get("own"), [ownerMessage]);
});

test("unsharing one chat discards the invited writer's queue and keeps the owner's messages", () => {
  const { team } = fixture();
  const before = { ...team, chats: { c: [author.memberId] } };
  const ws = {
    state: { chats: [{ id: "c", botId: "pip" }] },
    queues: new Map([["c", [{ author }, { text: "owner" }]]]),
    active: new Map([["c", { author, run: {} }]]), save() {}, stop: async () => {},
  };
  assert.deepEqual(reconcileTeamWork(ws, before, team), { stopped: 1, discarded: 1, paused: 0, cancelled: 0 });
  assert.deepEqual(ws.queues.get("c"), [{ text: "owner" }]);
});

test("isolated chats reject commands, uploads and unsupported providers without a normal session", async t => {
  const { team, role } = fixture();
  role.isolated = true;
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {}, { team: () => team });
  const id = ws.createChat("pip", undefined, undefined, author.memberId);
  assert.throws(() => ws.submit(id, " /cost", { author }), /text/);
  assert.throws(() => ws.submit(id, "check", { author, attachments: [{}] }), /text/);
  await ws.send(id, "Hello", { author });
  assert.equal(ws.chat(id).isolated, true);
  assert.equal(fake.log.sent.length, 0);
  assert.notEqual(ws.state.runs.find(r => r.chatId === id).status, "Completed");
  role.isolated = false;
  assert.throws(() => ws.submit(id, "/cost"), /text/);
  const fork = await ws.forkChat(id, 0);
  assert.equal(ws.chat(fork).isolated, true);
});

test("an isolated workspace turn uses the host model broker and returns only the text", {
  skip: process.env.BOTKINS_TEST_TEAM_DOCKER !== "1", timeout: 30000,
}, async t => {
  const { team, role } = fixture();
  role.isolated = true;
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {}, { team: () => team });
  const id = ws.createChat("pip", undefined, undefined, author.memberId);
  let body;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    body = JSON.parse(text);
    res.end(JSON.stringify({ choices: [{ message: { content: "A private answer" } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const provider = { connection: () => ({ baseUrl: "http://127.0.0.1:" + server.address().port, headers: {} }) };
  const get = ws.providers.get.bind(ws.providers);
  ws.providers.get = key => key === "openai-api" ? provider : get(key);
  ws.providers.enabled = () => [provider];
  ws.effectiveModel = () => ({ provider: "openai-api", model: "test" });
  await ws.send(id, "Hello", { author });
  assert.equal(ws.chat(id).messages.at(-1).text, "A private answer");
  assert.equal(body.messages.at(-1).content, "Hello");
  assert.equal(body.tools, undefined);
  assert.equal(fake.log.sent.length, 0);
});
