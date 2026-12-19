// The first tab's drawer (src/features/home/drawerModel.ts) and "Needs you" (shared needsYou.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computerLine, DRAWER_RECENT, drawerThreads } from "../src/features/home/drawerModel";
import { needsYouList } from "../src/features/home/needsYouList";
import { phoneModule } from "./render-phone";

test("a Duo drawer selection primes and selects inside Threads even before the tab mounts", () => {
  for (const duo of [true, false]) {
    let split = { active: false, id: "old", pin: "old-pin", listShown: true, taps: 2 };
    const actions: string[] = [];
    const { pickThread } = phoneModule("../src/features/home/pickThread", {
      "@/features/all/open": { openPlace: (place: string) => actions.push(place) },
      "@/features/chat/navigate": { openChat: (id: string) => actions.push("push:" + id) },
      "@/features/chat/split": { useChatSplit: { setState: (fn: Function) => { split = { ...split, ...fn(split) }; } } },
      "@/state/link": { primeChat: (id: string) => actions.push("prime:" + id) },
    });
    pickThread("new", duo);
    assert.deepEqual(actions, duo ? ["prime:new", "chats"] : ["push:new"]);
    assert.equal(split.id, duo ? "new" : "old");
    assert.equal(split.listShown, !duo);
    assert.equal(split.pin, duo ? undefined : "old-pin");
    assert.equal(split.taps, duo ? 3 : 2);
  }
});

test("the drawer lists pinned threads, then the latest, without archived or routine chats", () => {
  const chats = [
    { id: "a", title: "A", botId: "b", time: 1 },
    { id: "p1", title: "Pinned old", botId: "b", time: 2, pinned: true },
    { id: "c", title: "C", botId: "b", time: 9 },
    { id: "x", title: "Archived", botId: "b", time: 10, archived: true },
    { id: "r", title: "Morning brief", botId: "b", time: 11, routine: true },
    { id: "p2", title: "Pinned new", botId: "b", time: 8, pinned: true },
  ];
  const { pinned, recent } = drawerThreads(chats);
  assert.deepEqual(pinned.map((c) => c.id), ["p2", "p1"]);
  assert.deepEqual(recent.map((c) => c.id), ["c", "a"]);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: String(i), title: "", botId: "b", time: i }));
  assert.equal(drawerThreads(many).recent.length, DRAWER_RECENT);
  assert.equal(drawerThreads(many).recent[0].id, "29");
});

test("the computer line names the computer, or how many of the joined ones answer", () => {
  assert.deepEqual(computerLine({ unified: false, name: "Mac Studio", hosts: [] }), { label: "Mac Studio", online: true });
  assert.deepEqual(computerLine({ unified: false, hosts: [] }).label, "Computer");
  assert.deepEqual(computerLine({ unified: true, hosts: [{ online: true }, { online: true }] }), { label: "All computers", online: true });
  assert.deepEqual(computerLine({ unified: true, hosts: [{ online: true }, { online: false }] }), { label: "1/2 computers", online: false });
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
