import test from "node:test";
import assert from "node:assert/strict";
import { eachHost, fleetHosts, fleetSummary, updateTargets } from "../desktop/fleet.mjs";

const update = (status, canInstall = true) => ({ status, current: "0.17.31", latest: "0.17.32", canInstall });

test("the fleet lists this computer first, then each paired host as the pool knows it", () => {
  const hosts = fleetHosts({
    localName: "Mac Studio",
    localVersion: "0.17.32",
    localBots: 6,
    hosts: [
      { id: "vps", name: "VPS", state: "online", route: "relay", version: "0.17.31", included: true },
      { id: "air", name: "Air" },
      { id: "team", name: "Team box", member: true, team: "Coan", state: "online" },
    ],
    bots: { vps: 5 },
  });
  assert.deepEqual(hosts.map((h) => [h.id, h.state, h.version]), [
    ["local", "online", "0.17.32"],
    ["vps", "online", "0.17.31"],
    ["air", "idle", null],
    ["team", "online", null],
  ]);
  assert.equal(hosts[0].bots, 6);
  assert.equal(hosts[1].bots, 5);
  assert.equal(hosts[3].member, true);
});

test("Update all skips offline hosts, team hosts, hosts that can't install and current ones, and installs here last", () => {
  const hosts = fleetHosts({
    hosts: [
      { id: "vps", name: "VPS", state: "online" },
      { id: "air", name: "Air", state: "offline" },
      { id: "team", name: "Team", member: true, state: "online" },
      { id: "mini", name: "Mini", state: "online" },
      { id: "brew", name: "Brew", state: "online" },
    ],
  });
  const updates = {
    local: update("available"),
    vps: update("available"),
    air: update("available"),
    team: update("available"),
    mini: update("current"),
    brew: update("available", false),
  };
  assert.deepEqual(updateTargets(hosts, updates).map((h) => h.id), ["vps", "local"]);
  assert.deepEqual(fleetSummary(hosts, updates), { total: 6, online: 5, ready: 5, installable: 2 });
});

test("one computer failing to answer doesn't stop the others", async () => {
  const out = await eachHost([{ id: "a" }, { id: "b" }], async (h) => {
    if (h.id === "b") throw new Error("b is not connected right now.");
    return update("current");
  });
  assert.equal(out.a.update.status, "current");
  assert.equal(out.b.error, "b is not connected right now.");
});

test("canPair marks local when unlocked and remote hosts only when owned, online and capable", () => {
  const hosts = fleetHosts({
    localName: "Studio",
    localCanPair: true,
    hosts: [
      { id: "vps", name: "VPS", state: "online", capabilities: ["device-pairing-v1"] },
      { id: "old", name: "Old Mac", state: "online", capabilities: ["devices-v1"] },
      { id: "off", name: "Asleep", state: "offline", capabilities: ["device-pairing-v1"] },
      { id: "team", name: "Team", member: true, state: "online", capabilities: ["device-pairing-v1"] },
    ],
  });
  assert.deepEqual(
    hosts.map((h) => [h.id, h.canPair]),
    [
      ["local", true],
      ["vps", true],
      ["old", false],
      ["off", false],
      ["team", false],
    ],
  );
  const locked = fleetHosts({ localName: "Studio", localCanPair: false, hosts: [] });
  assert.equal(locked[0].canPair, false);
});

