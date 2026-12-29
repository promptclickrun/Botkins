import { test } from "node:test";
import assert from "node:assert/strict";
import { chatIdentity } from "../src/shared/chatIdentity.ts";
import { sidebarGroups } from "../src/shared/botSidebar.ts";
import { rowViewer } from "../src/teamAccess.ts";
import { homeMain, primaryFirst, sidebarCanOpen } from "../src/face/home.ts";
import { sectionFor, parentOf, searchPages, SECTION_TEXT } from "../src/settingsLayout.ts";
import { appConnected } from "../src/marketLogic.ts";

test("chat and sidebar labels omit missing and duplicate roles", () => {
  assert.equal(chatIdentity({ name: "Morty", role: " Chief of Staff " }), "Morty · Chief of Staff");
  assert.equal(chatIdentity({ name: "Writing Partner", role: "writing partner " }), "Writing Partner");
  assert.equal(chatIdentity({ name: "Howard" }), "Howard");
});

const first = { id: "chief" };
const second = { id: "calendar", pinned: true };
const third = { id: "shop" };
const bots = [first, second, third];
const settings = { appearance: {} };
const main = { id: "main", botId: first.id, main: true };
const state = {
  bots, settings,
  chats: [
    { ...main, id: "old", archived: true },
    { ...main, id: "theirs", createdBy: "another" },
    { ...main, id: "thread", main: false },
    main,
    { ...main, id: "calendar-main", botId: second.id },
  ],
};
test("a saved cross-computer order cannot displace the primary from Home", () => {
  assert.deepEqual(primaryFirst(state, [second, third, first]), [first, second, third]);
  assert.deepEqual(primaryFirst(state, [second]), [second]);
  const remote = { ...third, hostId: "team" };
  const pool = { ...state, remote: { unified: true }, bots: [remote, first] };
  assert.deepEqual(primaryFirst(pool, [remote, first]), [first, remote]);
  assert.equal(homeMain(pool, remote, null), undefined);
  assert.deepEqual(primaryFirst({ ...state, bots: [{ ...first, hidden: true }, second, third] }, [third, second]), [second, third]);
});

test("Home opens the current primary's continuing Main rather than a recent, archived or other person's chat", () => {
  assert.deepEqual(homeMain(state, first, null), { botId: "chief", chatId: "main" });
  assert.deepEqual(homeMain(state, second, first), { botId: "calendar", chatId: "calendar-main" });
  assert.deepEqual(homeMain(state, third, null), { botId: "shop", chatId: "" });
  assert.equal(homeMain(state, undefined, null), undefined);
  assert.equal(homeMain(state, { ...first, hidden: true }, null), undefined);
  assert.equal(homeMain(state, first, { id: "missing" }), undefined);
  for (const homeScreen of ["bots", "faces"]) {
    assert.equal(homeMain({ ...state, settings: { appearance: { homeScreen } } }, first, null), undefined);
  }
});
test("Home never creates an ordinary chat on older/offline computers or for a member without access", () => {
  for (const using of [{ state: "online", capabilities: [] }, { state: "offline", capabilities: ["main-chat-v1"] }]) {
    assert.equal(homeMain({ ...state, remote: { using } }, third, null), undefined);
    assert.equal(homeMain({ ...state, remote: { using } }, first, null)?.chatId, "main");
    assert.equal(homeMain({ ...state, remote: { using: { ...using, member: true } } }, first, null), undefined);
  }
  const remote = { unified: true, unifiedHosts: [{ id: "team", state: "offline" }] };
  const them = { ...first, hostId: "team" };
  assert.equal(homeMain({ ...state, remote }, them, null), undefined);
});
test("a unified workspace respects each computer's member identity and permissions", () => {
  const remote = { unified: true, unifiedHosts: [{ id: "team", member: true, state: "online", capabilities: ["main-chat-v1"] }] };
  const bot = { ...first, hostId: "team" };
  const account = { ...state, remote, bots: [bot], chats: [{ ...main, hostId: "team" }] };
  assert.equal(sidebarCanOpen(account, bot), false);
  account.inboxMembers = { team: { memberId: "me", perms: { agents: ["view"], chats: ["view"] } } };
  assert.equal(sidebarCanOpen(account, bot), false);
  account.chats.push({ ...main, hostId: "team", createdBy: "me", id: "mine" });
  assert.equal(sidebarCanOpen(account, bot), true);
  assert.equal(homeMain(account, bot, null), undefined);
  account.inboxMembers.team.perms.chats = [];
  assert.equal(sidebarCanOpen(account, bot), false);
});
test("drawer puts the primary first, keeps selected groups distinct and filters by real requests", () => {
  const waiting = id => Number(id === third.id);
  const pinned = { name: "Pinned", bots: [first, second] };
  assert.deepEqual(sidebarGroups(bots, "All bots", waiting), [pinned, { name: "Bots", bots: [third] }]);
  assert.deepEqual(sidebarGroups(bots, "Pinned", waiting), [pinned]);
  assert.deepEqual(sidebarGroups([third], "All bots", waiting, null), [{ name: "Bots", bots: [third] }]);
  assert.deepEqual(sidebarGroups(bots, "Needs you", waiting), [{ name: "Needs you", bots: [third] }]);
});
test("Connect apps opens directly from Settings and counts only active usable connections", () => {
  assert.equal(sectionFor("Connect apps"), "apps");
  assert.equal(parentOf("apps"), "tools");
  assert.equal(searchPages("Connect apps", Object.keys(SECTION_TEXT))[0], "apps");
  const entry = { auth: "oauth", added: true, keys: [], signedIn: true };
  assert.ok(appConnected(entry));
  assert.ok(!appConnected({ ...entry, signedIn: false }));
  const account = { ...entry, enabled: true };
  assert.ok(!appConnected({ ...entry, accounts: [account] }));
  assert.ok(appConnected({ ...entry, accounts: [account, { ...account, mine: true }] }));
  assert.ok(!appConnected({ ...entry, accounts: [{ ...account, shared: true, enabled: false }] }));
});


test("only personal flags and order are available to view-only members, on their own computer", () => {
  const studio = { id: "studio", member: true, state: "online", capabilities: ["team-people-v1"] };
  const peer = { hostId: "studio" };
  const account = { remote: { unified: true, unifiedHosts: [studio] } };
  assert.equal(rowViewer(account, peer).arrange, false);
  account.inboxMembers = { studio: { memberId: "me", perms: { agents: ["view"], chats: ["view"] } } };
  const viewer = rowViewer(account, peer);
  assert.equal(viewer.arrange, true);
  assert.equal(viewer.can("agents", "manage"), false);
  assert.equal(viewer.can("chats", "delete"), false);
  assert.equal(rowViewer(account, { hostId: "local" }).owner, true);
  studio.state = "offline";
  assert.equal(rowViewer(account, peer).arrange, false);
  studio.state = "online";
  studio.capabilities = [];
  assert.equal(rowViewer(account, peer).arrange, false);
  studio.state = "revoked";
  assert.equal(rowViewer(account, peer).can("chats"), false);
});
