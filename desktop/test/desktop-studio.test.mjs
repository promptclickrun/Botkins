import { test } from "node:test";
import assert from "node:assert/strict";
import { frontItem, studioThreads, workspaceModel } from "../src/desk/workspaceModel.ts";
import { studioSize } from "../src/desk/studioSize.ts";
import { DraftStore } from "../src/draftStore.ts";

const time = Date.now();
const bot = { id: "b", name: "Scout" };
const chat = { id: "c", title: "Walk", time, botId: bot.id, messages: [], projectId: "coast" };
const run = { id: "s", status: "Working", time, chatId: chat.id, title: "Checking paths" };
const task = { id: "t", status: "working", title: "Plot the route", botId: bot.id, projectId: "coast", chatId: chat.id, updatedAt: time, runId: run.id };
const state = { bots: [bot], requests: [], tasks: [task], runs: [run], chats: [chat], settings: {}, projects: [{ id: "coast", name: "Coast" }] };
const table = { id: "table", title: "Islands", kind: "table", updatedAt: time };
const pane = { panels: [table, { id: "screen", kind: "screen" }, { id: "device", kind: "device" }], active: "screen" };

test("the Studio launcher prefers a real output without opening Screen or a device", () => {
  const output = { ...chat, pane };
  const second = { ...chat, id: "d", time: time + 10, projectId: "mountains" };
  assert.equal(frontItem(output), table);
  assert.equal(frontItem({ pane: { panels: pane.panels.slice(1) } }), undefined);
  const workspace = { ...state, chats: [second, output] };
  assert.deepEqual(studioThreads(workspace), [output, second]);
  assert.deepEqual(studioThreads(workspace, "mountains"), [second]);
  assert.equal(workspaceModel(workspace, time, "mountains").panel, undefined);
  assert.equal(workspaceModel(workspace, time, "coast").panel, table);
});
test("a decision replaces the live step for its task, which replaces thread history", () => {
  const { rows } = workspaceModel(state, time);
  assert.deepEqual(rows.map(r => r.status), ["Working"]);
  assert.equal(rows[0].task.id, task.id);
  const question = { id: "q", botId: bot.id, chatId: chat.id, time, kind: "question", title: "Which trail?" };
  const pending = workspaceModel({ ...state, requests: [question] }, time);
  assert.deepEqual(pending.rows.map(r => [r.title, r.status]), [["Which trail?", "Needs you"]]);
  assert.deepEqual(workspaceModel(state, time, "unrelated").rows, []);
  assert.deepEqual(workspaceModel({ ...state, runs: [], tasks: [] }, time).rows, []);
});
test("Studio respects the current viewer, bot visibility, host scope and disconnection", () => {
  for (const patch of [{ archived: true }, { hostDispatch: true }, { panelId: "space" }, { main: true, createdBy: "other" }]) {
    assert.deepEqual(studioThreads({ ...state, chats: [{ ...chat, ...patch }] }), []);
  }
  assert.deepEqual(studioThreads({ ...state, bots: [{ ...bot, hidden: true }] }), []);
  assert.deepEqual(studioThreads({ ...state, team: { me: { memberId: "new", role: { perms: {} } } } }), []);
  const remote = { unified: true, unifiedHosts: [{ id: "far", state: "online" }] };
  const foreign = { ...chat, hostId: "far", pane };
  const bad = { ...state, remote, chats: [foreign] };
  assert.deepEqual(studioThreads(bad), []);
  const valid = { ...bad, bots: [{ ...bot, hostId: "far" }] };
  assert.deepEqual(studioThreads(valid), [foreign]);
  assert.deepEqual(studioThreads({ ...valid, remote: { unified: true, unifiedHosts: [{ id: "far", state: "offline" }] } }), []);
  assert.deepEqual(studioThreads({ ...valid, remote: { unified: true, unifiedHosts: [{ id: "far", state: "online", member: true }] } }), []);
});
test("the divider preserves chat space, remembered proportions and reactive defaults", () => {
  assert.equal(studioSize(1440, "studio", false).width, 936);
  assert.equal(studioSize(1440, "studio", false, .5).width, 720);
  assert.equal(studioSize(1440, "studio", false, NaN).width, 936);
  assert.equal(studioSize(1440, "studio", true).width, 690);
  assert.equal(studioSize(1440, "project", false).width, 456);
  for (const kind of ["studio", "project"]) for (const drawer of [true, false]) {
    for (const w of [0, 220, 320, 600, 760, 1050, 1800]) {
      const size = studioSize(w, kind, drawer, .94);
      assert.ok(size.min >= 0 && size.min <= size.width && size.width <= size.max && size.max <= w);
      assert.equal(size.clamp(-2000), size.min);
      assert.equal(size.clamp(2000), size.max);
      if (!drawer && w >= 760) assert.ok(size.available - size.max >= 360);
    }
  }
});
test("a workspace draft keeps attachments across unmounts without exposing them in another session", () => {
  const drafts = new DraftStore();
  const files = [{ name: "brief.md", path: "/tmp/brief.md" }];
  let updates = 0;
  const off = drafts.subscribe("local", () => updates++);
  drafts.setAttachments("local", files);
  assert.deepEqual(drafts.attachments("remote"), []);
  off();
  assert.equal(drafts.attachments("local"), files);
  drafts.setAttachments("local", prev => prev.slice(1));
  assert.deepEqual(drafts.attachments("local"), []);
  assert.equal(updates, 1);
});
