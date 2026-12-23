// Hiding routine-owned chats by default and keeping them out of unread counts across
// desktop, link-host, and team member views.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import { LinkHost, MEMBER_PREFERENCE_FIELDS, authorize, filterParts } from "../desktop/link/index.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { botUnreadChats, isUnreadChat, unreadBotIds } from "../src/unread.ts";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-hide-routines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Set();
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit: (event) => handlers.forEach((handler) => handler(event)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      const messageId = "m_" + Math.random().toString(36).slice(2);
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "Done: " + prompt } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const client = async () => ({
    createSession: async () => session,
    resumeSession: async () => session,
    deleteSession: async () => {},
  });
  const open = () => new Workspace(dir, client, () => {}, () => ({ kind: "reject" }));
  return { dir, open, ws: open() };
}

test("isRoutineChat matches routine-owned, proactive, and script routine chats only (never by title or delivery)", () => {
  assert.equal(isRoutineChat(undefined), false);
  assert.equal(isRoutineChat(null), false);
  assert.equal(isRoutineChat({ id: "c1", title: "Routine · Daily check" }), false, "never infer from title");
  assert.equal(isRoutineChat({ id: "c2", title: "Routine · Fake", schedules: [{ id: 1, prompt: "ping" }] }), false, "non-routine schedule is not hidden");
  assert.equal(isRoutineChat({ id: "c3", title: "Main chat", main: true }), false);
  assert.equal(isRoutineChat({ id: "c4", title: "Group", botIds: ["pip", "milo"] }), false);
  assert.equal(isRoutineChat({ id: "c5", title: "Deliver target", posted: [{ from: "Daily", text: "hi" }] }), false);
  assert.equal(isRoutineChat({ id: "r1", schedules: [{ id: 1, routine: true }] }), true);
  assert.equal(isRoutineChat({ id: "r2", schedules: [{ id: 1, routine: true, proactive: true }] }), true);
  assert.equal(isRoutineChat({ id: "r3", schedules: [{ id: 1, routine: true, script: "echo ok" }] }), true);
  assert.equal(isRoutineChat({ id: "r4", title: "Renamed", schedules: [{ id: 1, routine: true }] }), true, "renamed routine chat still matches");
});

test("showRoutineChats preference defaults to false, round-trips for owner, and stays per-member in link team views", async (t) => {
  assert.equal(defaultSettings.showRoutineChats, false);
  assert.equal(MEMBER_PREFERENCE_FIELDS.includes("showRoutineChats"), true);
  assert.equal(changeSettings(defaultSettings, { showRoutineChats: true }).showRoutineChats, true);
  assert.throws(() => changeSettings(defaultSettings, { showRoutineChats: "yes" }), /on or off/i);

  const dir = mkdtempSync(join(tmpdir(), "botkins-pref-member-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = {
    bots: [{ id: "pip", name: "Pip" }],
    chats: [
      { id: "c_owner", botId: "pip", title: "Owner", time: 2000, messages: [] },
      { id: "c_member_routine", botId: "pip", createdBy: "m_sam", title: "Routine · Sam", time: 3000, unread: true, schedules: [{ id: 1, routine: true }], messages: [{ role: "assistant", text: "ok" }] },
    ],
    runs: [],
    panels: [],
    board: [],
    requests: [],
    settings: { ...defaultSettings, showRoutineChats: false },
    skills: { skills: [], folders: [], plugins: [], disabled: [] },
    mcp: [],
    plugins: [],
    meta: { name: "Host" },
  };
  const team = {
    name: "Studio",
    roles: [
      { id: "r_view", name: "Viewer", perms: { agents: ["view"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: ["pip"] },
    ],
    groups: [{ id: "g_view", name: "Viewers", roleId: "r_view" }],
    members: [
      { id: "m_sam", name: "Sam", groupId: "g_view", joinedAt: 1 },
      { id: "m_lee", name: "Lee", groupId: "g_view", joinedAt: 2 },
    ],
    invites: [],
    requests: [],
    chats: {},
    views: {},
  };
  const sam = { kind: "member", memberId: "m_sam", name: "Sam", groupId: "g_view" };
  const lee = { kind: "member", memberId: "m_lee", name: "Lee", groupId: "g_view" };

  // View-only member can toggle their own showRoutineChats without settings.manage, but cannot set other settings.
  assert.equal(authorize(sam, team, "setPreferences", [{ showRoutineChats: true }], {}), "");
  assert.notEqual(authorize(sam, team, "setPreferences", [{ readAloud: true }], {}), "");

  const host = new LinkHost({
    dir,
    port: 0,
    backend: {
      info: () => ({ app: "Botkins", version: "1.0.0", platform: "darwin" }),
      snapshot: () => state,
      call: (method, args) => {
        if (method === "setPreferences") state.settings = changeSettings(state.settings, args[0]);
        return null;
      },
      subscribe: () => () => {},
    },
  });
  host.store.set({ team });

  // Sam toggles showRoutineChats via memberView; owner & Lee remain false.
  host.memberView(sam, "setPreferences", [{ showRoutineChats: true }], state);
  const parts = baseParts(state, { name: "Host", version: "1.0.0", platform: "darwin", capabilities: [] }, {});
  // Routine chat never carries unread in baseParts either.
  assert.equal(parts.chats.find((c) => c.id === "c_member_routine")?.unread, undefined);

  const samParts = filterParts(parts, sam, host.store.data.team);
  const leeParts = filterParts(parts, lee, host.store.data.team);
  assert.equal(state.settings.showRoutineChats, false, "owner workspace setting unchanged");
  assert.equal(samParts.settings.showRoutineChats, true, "Sam sees their own preference");
  assert.equal(leeParts.settings.showRoutineChats, false, "Lee's preference stays off");
  // Even for a member who hasn't opened their routine chat, fresh must be false (never unread).
  assert.equal(samParts.chats.find((c) => c.id === "c_member_routine")?.unread, undefined);

  // One whose run was cut off says so, to its own person too, until they have seen it. (A role that sees routines.)
  host.store.set({ team: { ...host.store.data.team, roles: team.roles.map((role) => ({ ...role, perms: { ...role.perms, routines: ["view"], chats: ["view"] } })) } });
  assert.deepEqual(filterParts(parts, sam, host.store.data.team).chats.find((c) => c.id === "c_member_routine")?.unread, undefined);
  state.chats[1].unreadFor = "interrupted";
  const shown = (principal) => {
    const all = baseParts(state, { name: "Host", version: "1.0.0", platform: "darwin", capabilities: [] }, {});
    const chat = (principal ? filterParts(all, principal, host.store.data.team) : all).chats.find((c) => c.id === "c_member_routine");
    return [chat?.unread, chat?.unreadFor];
  };
  assert.deepEqual([shown(), shown(sam)], [[true, "interrupted"], [true, "interrupted"]]);
  host.memberView(sam, "markChatsRead", [["c_member_routine"]], state);
  assert.deepEqual([shown(), shown(sam)], [[true, "interrupted"], [undefined, undefined]], "what Sam has seen is Sam's alone");
  state.chats[1].unread = false;
  assert.deepEqual(shown(), [undefined, undefined]);
});

test("routine run leaves own chat unread false; delivering to ordinary chat marks target unread; legacy unread routine chat cleared on load", async (t) => {
  const { open, ws } = setup(t);
  const T0 = Date.UTC(2026, 10, 17, 12);
  const targetId = ws.createChat("pip", "Morning inbox");

  // 1. Routine running in its own chat leaves unread false and badges unchanged.
  const ownId = ws.panels.routines.create({
    botId: "pip",
    name: "Self check",
    prompt: "Check status",
    cadence: { kind: "daily", time: "09:00" },
    timezone: "UTC",
  }, T0);
  await ws.panels.routines.run(ownId);
  assert.equal(ws.chat(ownId).unread, undefined);

  // 2. Routine delivering to an ordinary chat marks that delivery target unread, not the routine chat.
  const deliverRoutineId = ws.panels.routines.create({
    botId: "pip",
    name: "Deliver check",
    prompt: "Send digest",
    cadence: { kind: "daily", time: "09:00" },
    timezone: "UTC",
    deliver: { to: "chat", chatId: targetId },
  }, T0);
  await ws.panels.routines.run(deliverRoutineId);
  assert.equal(ws.chat(deliverRoutineId).unread, undefined, "routine's own chat stays read");
  assert.equal(ws.chat(targetId).unread, true, "ordinary delivery target chat goes unread");

  // 3. Attempting to mark a routine chat unread via setChatFlags never makes it unread.
  ws.agents.setChatFlags(ownId, { unread: true });
  assert.equal(ws.chat(ownId).unread, false);

  // 4. Legacy routine chat with stale unread: true is excluded from all counts and cleared on reload.
  ws.chat(ownId).unread = true;
  assert.equal(isUnreadChat(ws.chat(ownId)), false);
  assert.deepEqual(botUnreadChats(ws.state.chats, "pip").map((c) => c.id), [targetId]);
  assert.deepEqual([...unreadBotIds(ws.state.chats)], ["pip"]);
  ws.save();

  const reloaded = open();
  assert.equal(reloaded.chat(ownId).unread, false, "migration cleared stale unread flag on routine chat");
  assert.equal(reloaded.chat(targetId).unread, true, "ordinary chat unread preserved across reload");
});

test("routine-chat helper stays byte-identical between desktop/desktop/link and mobile/link-host", () => {
  for (const file of ["routine-chat.mjs", "routine-chat.d.mts", "team.mjs", "server.mjs", "parts.mjs", "index.mjs"]) {
    assert.equal(
      readFileSync(new URL("../desktop/link/" + file, import.meta.url), "utf8"),
      readFileSync(new URL("../../mobile/link-host/" + file, import.meta.url), "utf8"),
      file + " matches mobile/link-host",
    );
  }
});
