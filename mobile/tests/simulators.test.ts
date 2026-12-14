import assert from "node:assert/strict";
import { test } from "node:test";
import { remoteArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { simulatorFeedPlan, touchToNormalized } from "../src/features/pane/deviceMath";

test("all 9 simulators.* Link methods are owner-only and validate arguments", () => {
  const methods = [
    "simulators.status",
    "simulators.install",
    "simulators.hosts",
    "simulators.list",
    "simulators.boot",
    "simulators.shutdown",
    "simulators.frame",
    "simulators.input",
    "simulators.open",
  ];
  for (const m of methods) {
    assert.ok(REMOTE_METHODS.has(m), `${m} should be in REMOTE_METHODS`);
    assert.equal(TEAM_METHODS[m], "owner", `${m} should be owner-only`);
  }
  assert.deepEqual(remoteArgs("simulators.open", [{ chatId: "chat-1", hostId: "local", query: "iPhone 16" }]), [
    { chatId: "chat-1", hostId: "local", query: "iPhone 16" },
  ]);
  assert.deepEqual(remoteArgs("simulators.input", [{ deviceId: "UDID", action: { type: "key", key: "lock" } }]), [
    { deviceId: "UDID", action: { kind: "key", key: "lock" } },
  ]);
  assert.deepEqual(remoteArgs("simulators.frame", [{ deviceId: "UDID", maxWidth: 420, quality: 58 }]), [
    { deviceId: "UDID", maxWidth: 420, quality: 58 },
  ]);
  // Oversized frame requests are clamped to 1280px max width to keep relay usage negligible.
  assert.deepEqual(remoteArgs("simulators.frame", [{ deviceId: "UDID", maxWidth: 9999 }]), [{ deviceId: "UDID", maxWidth: 1280 }]);
  assert.throws(() => remoteArgs("simulators.input", [{ deviceId: "UDID", action: { kind: "key", key: "bad" } }]), /Unsupported hardware key/);
});

test("Link carries a bounded simulator contact to the selected node", () => {
  const action = { kind: "touch", phase: "move", gestureId: "g-1", x: 0.2, y: 1 };
  const send = (patch: object) => remoteArgs("simulators.input", [{ hostId: "mac", deviceId: "UDID", action: { ...action, ...patch } }]);
  assert.deepEqual(send({ extra: true }), [{ hostId: "mac", deviceId: "UDID", action }]);
  for (const patch of [{ phase: "press" }, { gestureId: "" }, { x: null }, { y: 1.1 }]) assert.throws(() => send(patch), /touch/i);
});

test("simulatorFeedPlan uses lower resolution and slower pacing over relay than direct LAN", () => {
  const relay = simulatorFeedPlan("relay");
  const direct = simulatorFeedPlan("local");
  assert.ok(relay.maxWidth < direct.maxWidth);
  assert.ok(relay.quality < direct.quality);
  assert.ok(relay.gapMs > direct.gapMs);
});

test("touchToNormalized maps portrait frame letterboxed inside wide stage accurately", () => {
  // Stage is 400x400, phone frame is 200x400 -> fitted image is 200x400 centered at left=100..300
  const center = touchToNormalized(200, 200, { width: 400, height: 400 }, { width: 200, height: 400 });
  assert.deepEqual(center, { x: 0.5, y: 0.5 });
  // Touch in left letterbox margin should be ignored
  assert.equal(touchToNormalized(50, 200, { width: 400, height: 400 }, { width: 200, height: 400 }), null);
});
