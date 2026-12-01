// Settings › Computers, the fleet (src/features/settings/fleet.ts): which computers it lists, their
// role and badges, the summary, which ones "Update all" installs on, and an install's result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fleetHosts, type FleetHost, fleetSummary, hostLine, resultLine, roleOf, settleResult, startedResult, updateAllTargets, updateBadge } from "../src/features/settings/fleet";
import { RESTART_MS } from "../src/features/settings/updates";
import type { AppUpdate } from "../src/link/types";

const available: AppUpdate = { status: "available", current: "1.0.0", latest: "1.1.0", canInstall: true };
const current: AppUpdate = { status: "current", current: "1.1.0", canInstall: true };
const host = (id: string, extra: Partial<FleetHost> = {}): FleetHost => ({ id, name: id, state: "online", bots: 2, ...extra });

test("Update all installs only on computers that are online, the owner's, installable and not current", () => {
  const hosts = [host("a", { primary: true }), host("b"), host("off", { state: "offline" }), host("team", { member: true }), host("manual"), host("done"), host("busy")];
  const updates = { a: available, b: available, off: available, team: available, manual: { ...available, canInstall: false }, done: current, busy: available };
  assert.deepEqual(updateAllTargets(hosts, updates, { busy: { kind: "installing" } }), ["a", "b"]);
  assert.deepEqual(updateAllTargets(hosts, {}), [], "nothing read yet, nothing to install");
});

test("the summary counts who is online and the updates that are ready", () => {
  const hosts = [host("a"), host("b"), host("c", { state: "offline" }), host("d", { member: true })];
  const updates = { a: available, b: current, c: available, d: available };
  assert.deepEqual(fleetSummary(hosts, updates), { online: 3, total: 4, ready: 1, line: "3 of 4 online · 1 update ready" });
  assert.equal(fleetSummary(hosts, { a: available, b: available }).line, "3 of 4 online · 2 updates ready");
  assert.equal(fleetSummary([host("a")], {}).line, "1 of 1 online");
});

test("a badge shows only for a computer that is reached and the owner's", () => {
  assert.deepEqual(updateBadge(host("a"), available), { label: "Update", tone: "warning" });
  assert.deepEqual(updateBadge(host("a"), current), { label: "Current", tone: "success" });
  assert.equal(updateBadge(host("a", { state: "offline" }), available), null);
  assert.equal(updateBadge(host("a", { member: true }), available), null);
  assert.equal(updateBadge(host("a"), { ...available, status: "checking" }), null);
});

test("roles and the row's line", () => {
  assert.equal(roleOf(host("a", { primary: true })), "Main");
  assert.equal(roleOf(host("a")), "Host");
  assert.equal(roleOf(host("a", { node: true })), "Node host");
  assert.equal(roleOf(host("a", { member: true, primary: true })), "Team");
  assert.equal(hostLine(host("a", { primary: true, bots: 1, version: "0.9" }), available), "Main · 1 bot · Botkins 1.0.0");
  assert.equal(hostLine(host("a", { state: "away", bots: 0 }), undefined), "Host");
});

test("unified view lists the included computers with each one's own version", () => {
  const hosts = fleetHosts({
    unified: true,
    unifiedHosts: [
      { id: "a", name: "Studio", state: "online", primary: true, included: true, bots: 3 },
      { id: "b", name: "Server", state: "offline", primary: false, included: true, bots: 0 },
      { id: "c", name: "Old", state: "online", primary: false, included: false, bots: 1 },
      { id: "t", name: "Team", state: "online", primary: false, included: true, member: true, bots: 2 },
    ],
    pairings: [],
    link: "online",
    meta: { serverId: "a", version: "1.0.0" },
    metas: { b: { version: "0.9.0" } },
    bots: 0,
  });
  assert.deepEqual(hosts.map((h) => [h.id, h.state, h.version, roleOf(h)]), [["a", "online", "1.0.0", "Main"], ["b", "offline", "0.9.0", "Host"], ["t", "online", undefined, "Team"]]);
});

test("without unified view, every paired computer is listed in order and only the one in use is reached", () => {
  const hosts = fleetHosts({
    unified: false,
    unifiedHosts: [],
    pairings: [{ serverId: "a", name: "Studio" }, { serverId: "b", name: "" }, { serverId: "t", name: "Acme", member: true }],
    current: "b",
    link: "online",
    meta: { serverId: "b", version: "1.0.0" },
    bots: 4,
    order: ["t", "b"],
  });
  assert.deepEqual(hosts.map((h) => [h.id, h.name, h.state, h.bots, roleOf(h)]), [["t", "Acme", "away", 0, "Team"], ["b", "Computer", "online", 4, "Main"], ["a", "Studio", "away", 0, "Host"]]);
  assert.equal(hosts[1]!.version, "1.0.0");
});

test("an install's result: restarting, failed with the computer's sentence, then how it ended", () => {
  const before = { ...available, last: { at: "t0", from: "0.9.0", to: "1.0.0", ok: true } };
  const started = startedResult("a", before, { ...available, status: "restarting" }, 1000);
  assert.equal(started.kind, "restarting");
  assert.equal(resultLine(started), "Restarting to install 1.1.0…");
  assert.deepEqual(startedResult("a", before, { ...available, message: "Pull a new image." }, 1000, "refused"), { kind: "failed", message: "Pull a new image." });
  assert.deepEqual(startedResult("a", before, undefined, 1000, "refused"), { kind: "failed", message: "refused" });

  assert.equal(settleResult(started, { ...available, status: "restarting" }, 2000), started, "still restarting");
  assert.equal(settleResult(started, undefined, 2000), started, "not answering yet");
  const ok = settleResult(started, { ...current, last: { at: "t1", from: "1.0.0", to: "1.1.0", ok: true } }, 3000);
  assert.deepEqual(ok, { kind: "done", message: "Updated from 1.0.0 to 1.1.0." });
  const back = settleResult(started, { ...available, last: { at: "t1", from: "1.0.0", to: "1.1.0", ok: false } }, 3000);
  assert.equal(back?.kind, "failed");
  assert.equal(settleResult(started, undefined, 1000 + RESTART_MS)?.kind, "failed", "gives up as the page does");
  assert.equal(resultLine(undefined), undefined);
});
