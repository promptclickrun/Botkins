// Settings › About › Energy readout: the ledger's gating by the person's switch (as in a release
// build, where __DEV__ is false), the new counters, and the exported JSON's shape and redaction.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { energyReport, readMetricKit, scrubLabel } from "../src/state/energyReport";
import { count, isLedgerEnabled, LEDGER_METRICS, ledgerSnapshot, measure, resetLedger, setLedgerEnabled, setLedgerSwitch, trackResource } from "../src/state/ledger";
import { phoneModule } from "./render-phone";

afterEach(() => {
  setLedgerSwitch(false);
  setLedgerEnabled(undefined);
  resetLedger();
});

test("a release build (no __DEV__) with the switch off keeps the shared no-op and counts nothing", () => {
  assert.equal(typeof (globalThis as { __DEV__?: unknown }).__DEV__, "undefined");
  assert.equal(isLedgerEnabled(), false);
  const a = trackResource("timer", "x", "y");
  const b = trackResource("poll", "z", "w");
  assert.equal(a, b);
  assert.ok(Object.isFrozen(a));
  count("linkMessages");
  count("linkBytes", 4096);
  let ran = 0;
  assert.equal(measure("decryptMs", () => ++ran), 1);
  const snap = ledgerSnapshot();
  assert.equal(snap.enabled, false);
  assert.ok(LEDGER_METRICS.every((metric) => snap.metrics[metric] === 0));
  assert.equal(snap.counters.timer, 0);
});

test("the switch turns the ledger on in a release build, and off again drops what it counted", () => {
  setLedgerSwitch(true);
  assert.equal(isLedgerEnabled(), true);
  const handle = trackResource("socket", "relay", "room-socket", "host-1");
  assert.notEqual(handle, trackResource("timer", "a", "b"));
  count("linkMessages");
  count("linkBytes", 610);
  count("storeCommits", 3);
  count("liveActivityUpdates");
  count("watchSnapshots");
  count("widgetReloads");
  const parsed = measure("parseMs", () => JSON.parse('{"a":1}') as { a: number });
  assert.equal(parsed.a, 1);
  assert.throws(() => measure("decryptMs", () => { throw new Error("bad tag"); }));
  const on = ledgerSnapshot();
  assert.equal(on.totalActive, 2);
  assert.equal(on.metrics.linkMessages, 1);
  assert.equal(on.metrics.linkBytes, 610);
  assert.equal(on.metrics.storeCommits, 3);
  assert.equal(on.metrics.liveActivityUpdates, 1);
  assert.equal(on.metrics.watchSnapshots, 1);
  assert.equal(on.metrics.widgetReloads, 1);
  assert.ok(on.metrics.parseMs >= 0 && on.metrics.decryptMs >= 0);

  setLedgerSwitch(false);
  const off = ledgerSnapshot();
  assert.equal(off.enabled, false);
  assert.equal(off.totalActive, 0);
  assert.equal(off.metrics.linkMessages, 0);
  assert.equal(trackResource("timer", "a", "b"), trackResource("mic", "c", "d"));
});

test("the export is valid JSON with every field, and carries no host ids, secrets, addresses or text", () => {
  setLedgerSwitch(true);
  const host = "7f3c9a2b1e4d4c5f8a9b0c1d2e3f4a5b";
  const token = "sk-live-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const loop = trackResource("animation", "BotAvatar:rest", "working", host);
  trackResource("poll", "LinkClient:sync", "link.follow " + token, host);
  trackResource("socket", "relay", "room https://relay.botkins.app/r/" + host + " colt@example.com\nsecret line", "other-host");
  loop.bump(4);
  loop.fail("timeout " + token);
  loop.release();
  count("linkMessages", 2);
  count("linkBytes", 1234);
  measure("decryptMs", () => 0);

  const metricKit = {
    begin: 1_764_892_800_000,
    end: 1_764_979_200_000,
    appVersion: "0.17.47",
    cpuSeconds: 412.5,
    cpuInstructions: 9.1e11,
    gpuSeconds: 33.2,
    displayLuminance: 41,
    foregroundSeconds: 3600,
    backgroundSeconds: 900,
    wifiUpBytes: 1e6,
    wifiDownBytes: 4e7,
    cellUpBytes: 2e5,
    cellDownBytes: 3e6,
    cellBars: [{ bars: 2, count: 5 }, { bars: 4, count: 20 }, { bars: "x", count: 1 }],
    extra: "dropped",
    title: "My secret chat",
  };
  const report = energyReport(ledgerSnapshot(), metricKit, { version: "0.17.47", build: "312", platform: "ios", os: "18.2" }, 1_765_000_000_000);
  const json = JSON.stringify(report);
  const back = JSON.parse(json) as typeof report;

  assert.equal(back.format, "botkins-energy-v1");
  assert.equal(back.at, new Date(1_765_000_000_000).toISOString());
  assert.deepEqual(Object.keys(back.ledger).sort(), ["activeByKind", "enabled", "entries", "metrics", "since", "started", "totalActive"]);
  assert.deepEqual(Object.keys(back.ledger.metrics).sort(), [...LEDGER_METRICS].sort());
  assert.equal(back.ledger.metrics.linkMessages, 2);
  assert.equal(back.ledger.metrics.linkBytes, 1234);
  assert.equal(back.ledger.totalActive, 2);
  assert.equal(back.ledger.entries.length, 3);
  const stopped = back.ledger.entries.find((entry) => entry.stopped);
  assert.equal(stopped?.ticks, 4);
  assert.equal(stopped?.failure, "timeout …");
  assert.deepEqual([...new Set(back.ledger.entries.map((entry) => entry.computer))].sort(), ["computer-1", "computer-2"]);

  assert.ok(back.metricKit);
  assert.equal(back.metricKit.cpuSeconds, 412.5);
  assert.equal(back.metricKit.gpuSeconds, 33.2);
  assert.equal(back.metricKit.displayLuminance, 41);
  assert.equal(back.metricKit.cellDownBytes, 3e6);
  assert.deepEqual(back.metricKit.cellBars, [{ bars: 2, count: 5 }, { bars: 4, count: 20 }]);

  for (const leaked of [host, "other-host", token, "AbCdEfGhIjKlMnOp", "relay.botkins.app", "colt@example.com", "secret line", "My secret chat", "dropped", "\\n"]) {
    assert.ok(!json.includes(leaked), "the export must not carry " + JSON.stringify(leaked));
  }
});

test("labels are scrubbed and MetricKit input is read from an allow-list", () => {
  assert.equal(scrubLabel("ok short"), "ok short");
  assert.equal(scrubLabel("Bearer eyJhbGciOiJIUzI1NiJ9abcdefghijkl"), "Bearer …");
  assert.ok(scrubLabel("x".repeat(200)).length <= 60);
  assert.equal(readMetricKit(null), null);
  assert.equal(readMetricKit({ cpuSeconds: 1 }), null);
  assert.deepEqual(readMetricKit({ begin: 1, end: 2, cpuSeconds: -5, gpuSeconds: Number.NaN, appVersion: "<script>" }), { begin: 1, end: 2 });
});

test("the energy switch persists, counts store commits only while on, and tells MetricKit", async () => {
  const saved = new Map<string, string>();
  const native: boolean[] = [];
  const listeners = new Set<() => void>();
  const useApp = { subscribe: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)) };
  const commit = () => { for (const listener of listeners) listener(); };
  const ledger = await import("../src/state/ledger");
  const energyReportModule = await import("../src/state/energyReport");
  const zustand = await import("zustand");
  const energy = phoneModule("../src/state/energy", {
    "expo-application": { nativeApplicationVersion: "1.0", nativeBuildVersion: "1" },
    "react-native": { Platform: { OS: "ios", Version: "18.2" } },
    zustand,
    "../../modules/botkins-activity/energy": { Energy: { available: () => true, setEnabled: (on: boolean) => native.push(on), latest: () => JSON.stringify({ begin: 1, end: 2, cpuSeconds: 7 }) } },
    "./keep": { readKept: async (key: string) => saved.get(key) ?? null, keep: async (key: string, value: string) => void saved.set(key, value) },
    "./energyReport": energyReportModule,
    "./ledger": ledger,
    "./store": { useApp },
  }) as typeof import("../src/state/energy");

  await energy.loadEnergySwitch();
  assert.equal(energy.useEnergySwitch.getState().on, false);
  assert.equal(listeners.size, 0, "off subscribes to nothing");
  assert.deepEqual(native, []);

  energy.setEnergySwitch(true);
  await Promise.resolve();
  assert.equal(saved.get("botkins.energy.v1"), "on");
  assert.deepEqual(native, [true]);
  commit();
  commit();
  assert.equal(ledger.ledgerSnapshot().metrics.storeCommits, 2);
  const report = energy.currentEnergyReport();
  assert.equal(report.metricKit?.cpuSeconds, 7);
  assert.equal(report.app.platform, "ios");

  energy.setEnergySwitch(false);
  await Promise.resolve();
  assert.equal(saved.get("botkins.energy.v1"), "off");
  assert.deepEqual(native, [true, false]);
  assert.equal(listeners.size, 0);
  commit();
  assert.equal(ledger.ledgerSnapshot().metrics.storeCommits, 0);

  saved.set("botkins.energy.v1", "on");
  await energy.loadEnergySwitch();
  assert.equal(energy.useEnergySwitch.getState().on, true);
  assert.equal(ledger.isLedgerEnabled(), true);
  energy.setEnergySwitch(false);
});

test("a release from a previous collection cannot erase a live record or restore old data", () => {
  setLedgerSwitch(true);
  const old = trackResource("timer", "previous", "old");
  setLedgerSwitch(false);
  setLedgerSwitch(true);
  const current = trackResource("poll", "current", "new");
  old.release();
  const snapshot = ledgerSnapshot();
  assert.deepEqual(snapshot.active.map(entry => entry.owner), ["current"]);
  assert.deepEqual(snapshot.recentStopped, []);
  current.release();
});
