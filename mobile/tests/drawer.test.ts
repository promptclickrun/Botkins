// The first tab's drawer (src/features/home/drawerModel.ts) and "Needs you" (shared needsYou.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computerLine, DRAWER_RECENT, drawerSelection, drawerThreads } from "../src/features/home/drawerModel";
import { snapshotFromRootState } from "../src/state/forwardHistoryLogic";
import { needsYouList } from "../src/features/home/needsYouList";
import { threadsScreen } from "./threads-screen";

test("a drawer selection before the phone tab mounts puts the chat over Threads, not the drawer", async t => {
  const ctx = threadsScreen({ chats: [], duo: false });
  ctx.navigate.openChat("new");
  const view = await ctx.show();
  t.after(view.unmount);
  assert.deepEqual(ctx.opened, ["new"]);
  assert.deepEqual(ctx.routes, ["/chats", { pathname: "/chat/[id]", params: { id: "new" } }]);
  ctx.router.back();
  assert.deepEqual(ctx.routes, ["/chats"]);
});

test("the drawer lists pinned threads, then the latest, without archived or routine chats", () => {
  const chats = [
    { id: "a", title: "A", botId: "b", time: 1 },
    { id: "p1", title: "Pinned old", botId: "b", time: 2, pinned: true },
    { id: "c", title: "C", botId: "b", time: 9 },
    { id: "x", title: "Archived", botId: "b", time: 10, archived: true },
    { id: "r", title: "Morning brief", botId: "b", time: 11, schedules: [{ routine: true }] as never },
    { id: "p2", title: "Pinned new", botId: "b", time: 8, pinned: true },
  ];
  const { pinned, recent } = drawerThreads(chats);
  assert.deepEqual(pinned.map((c) => c.id), ["p2", "p1"]);
  assert.deepEqual(recent.map((c) => c.id), ["c", "a"]);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: String(i), title: "", botId: "b", time: i }));
  assert.equal(drawerThreads(many).recent.length, DRAWER_RECENT);
  assert.equal(drawerThreads(many).recent[0].id, "29");
});

test("channels appear once, pinned first, and a one-off project thread stays separate", () => {
  const row = { title: "Bike shop", botId: "b", time: 1 };
  const { channels, pinned, recent } = drawerThreads([
    { ...row, id: "main", main: true },
    { ...row, id: "topic", topicChannel: { purpose: "Launch day" }, pinned: true },
    { ...row, id: "project", projectChat: true, projectId: "p", time: 8 },
    { ...row, id: "new", projectId: "p" },
    { ...row, id: "old", archived: true, topicChannel: { purpose: "Past trips" } },
  ]);
  assert.deepEqual(channels.map(chat => chat.id), ["topic", "project"]);
  assert.deepEqual(recent.map(chat => chat.id), ["new"]);
  assert.deepEqual(pinned, []);
  const mains = [{ ...row, id: "primary", main: true, count: 2 }, { ...row, id: "other", botId: "c", main: true, count: 2 }];
  assert.deepEqual(drawerThreads(mains, "primary").recent.map(chat => chat.id), ["other"]);
});

test("the drawer names the connection and counts only computers included in a merged view", () => {
  const single = { unified: false, name: "Mac Studio", hosts: [] };
  assert.deepEqual(computerLine({ ...single, link: "online" }), { label: "Mac Studio", status: "Connected", online: true });
  assert.deepEqual(computerLine({ ...single, link: "offline", name: "" }), { label: "Computer", status: "Offline", online: false });
  assert.equal(computerLine({ ...single, link: "connecting" }).status, "Connecting…");
  assert.equal(computerLine({ ...single, link: "revoked" }).status, "Access revoked");
  const joined = { unified: true, link: "online" } as const;
  const connected = { included: true, state: "online" };
  assert.deepEqual(computerLine({ ...joined, hosts: [connected, connected] }), { label: "All computers", status: "2 of 2 online", online: true });
  assert.deepEqual(computerLine({ ...joined, hosts: [connected, { included: true, state: "offline" }, { ...connected, included: false }] }),
    { label: "All computers", status: "1 of 2 online", online: false });
  assert.equal(computerLine({ ...joined, hosts: [] }).online, false);
});

test("the selected row follows the actual screen behind the menu across tab layouts and pushed pages", () => {
  const selection = (tab: string, list = false, ...pages: { name: string; params?: { id: string } }[]) => {
    const tabs = { name: "(tabs)", state: { index: 0, routes: [{ name: tab }] } };
    const stack = snapshotFromRootState({ index: pages.length + 1, routes: [tabs, ...pages, { name: "drawer" }, { name: "work/routines" }] });
    return drawerSelection(stack, list);
  };
  assert.equal(selection("conversation"), "index");
  assert.equal(selection("conversation", true), "bots");
  assert.equal(selection("brief"), "inbox");
  assert.equal(selection("studio"), "projects");
  assert.equal(selection("chats"), "chats");
  assert.equal(selection("brief", false, { name: "place/[id]", params: { id: "work" } }), "work");
  assert.equal(selection("brief", false, { name: "place/[id]", params: { id: "home" } }), "bots");
  assert.equal(selection("brief", false, { name: "work/tasks" }), "tasks");
  assert.equal(selection("chats", false, { name: "chat/[id]", params: { id: "work" } }), "thread:work");
  assert.equal(selection("chats", false, { name: "artifacts/index" }), "files");
  assert.equal(selection("chats", false, { name: "unrelated" }), undefined);
  assert.equal(drawerSelection(null, false), undefined);
});

test("Needs you is the same list on the phone as on the computer: inline approvals first", () => {
  const list = needsYouList([{ id: "q", kind: "question", title: "Which?", botId: "b" }, { id: "p", kind: "permission", title: "Run tests", botId: "b" }]);
  assert.deepEqual(list.rows.map((r) => [r.request.id, r.inline]), [["p", true], ["q", false]]);
});

test("the drawer holds Settings, the computer switcher and search", () => {
  const drawer = readFileSync(new URL("../src/features/home/Drawer.tsx", import.meta.url), "utf8");
  assert.match(drawer, /label="Settings"/);
  assert.match(drawer, /title="Computers"/);
  assert.match(drawer, /label="Search"/);
  const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /name="drawer"/);
  assert.match(layout, /name="search"/);
});
