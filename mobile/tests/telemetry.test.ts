// The phone's usage and diagnostics (src/state/telemetryLogic.ts) against the edge Worker's own validator, and the
// feedback screen's diagnostics checkbox, the About screen's ids, and the link's owner-only calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { batchOf, clampMs, Sender, contextFor, errorCode, keptFrom, MAX_QUEUE, metricKitEvents, nextBackoff, pushed, type TelemetryEvent, uuidFrom, versionOf } from "../src/state/telemetryLogic";
import { validateBatch } from "../../telemetry/src/validate.ts";
import { REMOTE_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { authorize } from "../link-host/team.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const random = () => uuidFrom(crypto.getRandomValues(new Uint8Array(16)));

test("ids are random v4 UUIDs, kept, and fresh when the keychain held nothing good", () => {
  assert.match(random(), UUID);
  assert.match(uuidFrom(new Uint8Array(16).fill(255)), UUID);
  const first = keptFrom(null, random);
  assert.equal(first.enabled, true);
  assert.notEqual(first.objectId, first.deviceId);
  assert.deepEqual(keptFrom(JSON.stringify(first), random), first);
  assert.equal(keptFrom(JSON.stringify({ ...first, enabled: false }), random).enabled, false);
  const odd = keptFrom(JSON.stringify({ objectId: "alice@example.com", deviceId: 5 }), random);
  assert.match(odd.objectId, UUID);
  assert.match(odd.deviceId, UUID);
  assert.equal(keptFrom("{ broken", random).enabled, true);
});

test("everything the phone builds passes the Worker's contract", () => {
  const now = Date.now();
  const kept = keptFrom(null, random);
  const context = contextFor({ os: "ios", osVersion: "26.1", version: "0.17.50", build: "412", tablet: false, dev: false });
  const events: TelemetryEvent[] = [
    { name: "app.opened", t: now, p: { coldStart: true } },
    { name: "app.backgrounded", t: now, p: { foregroundMs: 12_000 } },
    { name: "session.ended", t: now, p: { durationMs: 40_000, foregroundMs: 12_000 } },
    { name: "feature.used", t: now, p: { feature: "feedback_sent" } },
    { name: "crash", t: now, p: { kind: "js", reason: errorCode(new TypeError("at /var/mobile/secret")) } },
    { name: "telemetry.toggled", t: now, p: { enabled: true } },
    ...metricKitEvents(JSON.stringify([{ name: "crash", t: now - 1000, kind: "native", signal: 11, exceptionType: 1, frames: [{ b: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", o: 4096 }] }, { name: "hang", t: now - 1000, durationMs: 3100, frames: [] }]), now),
  ];
  const checked = validateBatch(batchOf(kept, random(), context, events), now);
  assert.ok(checked.ok);
  assert.equal(checked.batch.dropped, 0);
  assert.equal(checked.batch.events.length, events.length);
  assert.deepEqual(checked.batch.context, { appVersion: "0.17.50", build: "412", os: "ios", osVersion: "26.1", deviceClass: "phone", channel: "testflight" });
  assert.equal(contextFor({ os: "ios", tablet: true, dev: true }).os, "ipados");
  assert.equal(contextFor({ os: "android", osVersion: 35, tablet: false, dev: false, store: true }).channel, "store");
});

test("MetricKit reports keep numbers and frames only", () => {
  const now = Date.now();
  const [crash] = metricKitEvents(JSON.stringify([{ name: "crash", t: now, signal: 6, terminationReason: "Namespace SPRINGBOARD, Code 0x8badf00d /Users/alice", frames: [{ b: "x", o: "1", n: "y" }] }]), now);
  assert.deepEqual(crash!.p, { kind: "native", signal: 6 });
  assert.deepEqual(metricKitEvents("nope", now), []);
  assert.deepEqual(metricKitEvents(JSON.stringify([{ name: "other" }]), now), []);
  assert.equal(metricKitEvents(JSON.stringify([{ name: "hang", t: 5, durationMs: 1 }]), now)[0]!.t, now);
});

test("the queue is bounded and failures back off", () => {
  let queue: TelemetryEvent[] = [];
  for (let i = 0; i < MAX_QUEUE + 10; i++) queue = pushed(queue, { name: "app.opened", t: i, p: {} });
  assert.equal(queue.length, MAX_QUEUE);
  assert.equal(queue[0]!.t, 10);
  assert.equal(nextBackoff(0), 60_000);
  assert.equal(nextBackoff(60_000), 120_000);
  assert.equal(nextBackoff(10 ** 9), 30 * 60_000);
  assert.equal(versionOf("0.17.50 (12)"), "0.17.50");
  assert.equal(versionOf("beta"), undefined);
});

test("Feedback has the diagnostics checkbox, checked by default, and sends nothing of it when unchecked", () => {
  const source = readFileSync(new URL("../src/features/settings/Feedback.tsx", import.meta.url), "utf8");
  assert.match(source, /useState\(true\)/);
  assert.match(source, /accessibilityLabel="You agree to include app analytics for diagnostics"/);
  assert.match(source, />You agree to include app analytics for diagnostics<\/T>/);
  assert.match(source, /accessibilityRole="checkbox"/);
  assert.match(source, /\.\.\.\(diagnostics && \{[\s\S]*objectId[\s\S]*deviceId/);
});

test("About shows the ids with copy, and the switch", () => {
  const source = readFileSync(new URL("../src/features/settings/About.tsx", import.meta.url), "utf8");
  for (const words of ["Share usage and diagnostics", "Object ID", "Device ID", "Clipboard.setStringAsync", "copied"]) assert.ok(source.includes(words), words);
});

test("the computer's telemetry calls are the owner's only", () => {
  for (const name of ["telemetryStatus", "setTelemetry"]) {
    assert.ok(REMOTE_METHODS.has(name), name);
    const team = { roles: [{ id: "r", perms: { settings: ["view", "manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
    assert.equal(authorize({ kind: "owner" }, team, name, []), "");
    assert.equal(authorize({ kind: "member", memberId: "m" }, team, name, []), "Only the owner can do that.");
  }
});

test("a paired device's setTelemetry is always the phone's choice, whatever it sends", () => {
  assert.deepEqual(remoteArgs("setTelemetry", [true]), [true, { by: "phone" }]);
  assert.deepEqual(remoteArgs("setTelemetry", [true, { by: "here" }]), [true, { by: "phone" }]);
  assert.deepEqual(remoteArgs("setTelemetry", ["yes", { by: "here" }]), [false, { by: "phone" }]);
  assert.deepEqual(remoteArgs("telemetryStatus", ["anything"]), []);
});

test("durations are clamped to the contract's range", () => {
  assert.equal(clampMs(-5000), 0);
  assert.equal(clampMs(1234.6), 1235);
  assert.equal(clampMs(10 ** 12), 86_400_000);
  assert.equal(clampMs(Number.NaN), 0);
});

test("About awaits each owned computer's answer and skips member pairings", () => {
  const source = readFileSync(new URL("../src/features/settings/About.tsx", import.meta.url), "utf8");
  assert.match(source, /Promise\.allSettled/);
  assert.match(source, /!pairing\.member/);
  assert.doesNotMatch(source, /"setTelemetry", on, \{ by/);
});

test("a gadget can't read the computer's ids or flip its switch; an owner phone or computer can", () => {
  const team = { roles: [], groups: [], members: [] };
  for (const name of ["telemetryStatus", "setTelemetry"]) {
    assert.match(authorize({ kind: "owner" }, team, name, [], { gadget: true }), /phone or computer/, name);
    assert.equal(authorize({ kind: "owner" }, team, name, []), "", name);
  }
});

/** A Sender whose requests the test answers by hand, one at a time. */
function heldSender() {
  let on = true;
  const requests: { events: TelemetryEvent[]; answer: (status: number) => void; fail: () => void }[] = [];
  const sender = new Sender({
    enabled: () => on,
    body: (events) => JSON.stringify(events),
    fetch: (_url, init) =>
      new Promise((resolve, reject) => {
        requests.push({ events: JSON.parse(init.body), answer: (status) => resolve({ status, ok: status < 300 }), fail: () => reject(new Error("offline")) });
      }),
    setTimeout: () => ({}),
    clearTimeout: () => {},
  });
  return { sender, requests, set: (value: boolean) => (on = value) };
}
const event = (name: string): TelemetryEvent => ({ name, t: 1, p: {} });

test("phone: a batch that fails after off-then-on never comes back, and new events still send", async () => {
  for (const failure of ["status", "throw"] as const) {
    const { sender, requests, set } = heldSender();
    sender.push(event("old"));
    const inFlight = sender.flush();
    assert.equal(requests.length, 1);
    set(false);
    sender.discard();
    set(true);
    sender.push(event("new"));
    failure === "status" ? requests[0]!.answer(503) : requests[0]!.fail();
    await inFlight;
    assert.deepEqual(sender.queue.map((e) => e.name), ["new"]);
    const next = sender.flush();
    requests[1]!.answer(202);
    await next;
    assert.deepEqual(requests[1]!.events.map((e) => e.name), ["new"]);
    assert.equal(sender.queue.length, 0);
  }
});

test("phone: a failure with sharing on the whole time is still retried", async () => {
  const { sender, requests } = heldSender();
  sender.push(event("kept"));
  const inFlight = sender.flush();
  requests[0]!.answer(503);
  await inFlight;
  assert.deepEqual(sender.queue.map((e) => e.name), ["kept"]);
  assert.ok(sender.backoff > 0);
});
