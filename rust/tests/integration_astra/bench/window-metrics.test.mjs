import assert from "node:assert/strict";
import test from "node:test";
import { checkSwitches, desktopSampler, idleMs, processRole, quiet, resourcesBetween, summarizeDesktop } from "./window-metrics.mjs";

const row = (pid, cpuUserNs = 0, birth = "42") => ({
  pid, cpuUserNs, cpuSystemNs: 1, birth, footprintBytes: 100,
  role: pid === 12 ? "Next" : "page", engineExecutable: pid === 12,
});

function result() {
  const point = (atMs, ...processes) => ({ atMs, processes, load: 3 });
  return {
    firstScreenMs: 5, firstTextMs: 0.8, suffixes: 2, requests: 2, loads: [1, 9.99, 8],
    inputs: [{ history: true }, { summary: true, prompt: true }],
    desktop: {
      screen: point(6, row(11, 12)), before: point(7, row(11, 13)),
      stream: point(8, row(11, 15), row(12, 4)), after: point(9, row(11, 16), row(12, 6)),
      idle: point(20, row(11, 20), row(12, 8)), end: point(20 + idleMs, row(11, 28), row(12, 8)),
    },
  };
}

test("desktop workloads count CPU in each phase and the whole lifetime of a new Next child", () => {
  const s = summarizeDesktop(result());
  assert.deepEqual(s.turn.map(p => p.cpuNs), [3, 7]);
  assert.deepEqual(s.idle.map(p => p.cpuNs), [8, 0]);
  assert.equal(s.firstScreenMs, 5);
  assert.equal(s.firstTextMs, 0.8);
  assert.equal(s.footprint[0].footprintBytes, 100);
});

test("chat switching checks intermediate process identities even if the last sample looks right", () => {
  const samples = ["first row", "open 1", "first row 1", "switched 0s", "switched 10s", "switched 30s"]
    .map(phase => ({ phase, page: row(11), workspace: row(15) }));
  checkSwitches(samples, 2);
  assert.throws(() => checkSwitches(samples, 3));
  samples[1].workspace.birth = "43";
  assert.throws(() => checkSwitches(samples, 2));
  samples[1].workspace.birth = "42";
  samples[2].page.pid = 47;
  assert.throws(() => checkSwitches(samples, 2));
});

test("reused PIDs do not reuse counters, and missing final counters remain unknown", () => {
  const { before, after } = result().desktop;
  after.processes = [row(11, 2, "99")];
  assert.deepEqual(resourcesBetween(before, after).map(p => p.cpuNs), [3, null]);
});

test("a comparison requires the full idle interval, low load, pinned engine, one reply and its history", () => {
  for (const change of [
    r => r.desktop.end.atMs--, r => r.loads.push(10), r => r.desktop.before.load = 10,
    r => r.desktop.stream.processes.pop(), r => r.suffixes = 1, r => r.inputs[0].history = false,
    r => r.inputs[0].prompt = true, r => r.inputs[1].summary = false, r => r.requests++,
    r => r.firstTextMs = 0, r => r.firstTextMs = 3, r => r.desktop.stream.processes[0].birth = "43",
  ]) {
    const run = result();
    change(run);
    assert.throws(() => summarizeDesktop(run));
  }
  assert.equal(quiet(9.999), true);
  assert.equal(quiet(10), false);
  assert.equal(quiet(NaN), false);
});

test("only the app's strict host is split into supervisor and roles", () => {
  const ids = { pid: 10, renderer: 11, program: "/test/release/botkins-host", user: "/temp/user" };
  const host = ids.program + " --root /temp/user";
  const role = (id, cmd) => processRole(row(id), ids, cmd);
  assert.equal(role(10), "shell");
  assert.equal(role(11), "page");
  assert.equal(role(12), "Next");
  assert.equal(role(13, host + " run --shell"), "supervisor");
  assert.equal(role(14, host + " role workspace --trial"), "workspace");
  assert.throws(() => role(15, host + " role harness --incomplete"));
  assert.equal(role(16, "/other " + host), "other helper");
  assert.equal(processRole(row(10), { ...ids, program: undefined }), "workspace");
  assert.equal(typeof desktopSampler, "function");
});
