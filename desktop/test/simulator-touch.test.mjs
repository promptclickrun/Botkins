import assert from "node:assert/strict";
import test from "node:test";
import { DeviceSimulators, validateSimulatorInput } from "../desktop/simulators.mjs";

const ios = { deviceId: "28A56F1A-53DB-4918-958C-4F9D9D9E29A7", platform: "ios", hostId: "local" };
const android = { deviceId: "emulator-5554", platform: "android", hostId: "local" };
const touch = (phase, gestureId = "finger_1-A", x = 0.25, y = 0.5) => ({ kind: "touch", gestureId, phase, x, y });
const success = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function host(options) {
  const ws = { dir: ".", state: { settings: { deviceSimulators: true } } };
  const sims = new DeviceSimulators(ws, { platform: "darwin", ...options });
  sims.hubFetch = async () => null;
  return sims;
}

function nativeHost(onTouch) {
  class SimHID {
    async setScreen() {}
    async touch(...args) { return onTouch(...args); }
  }
  return host({ loadSimNative: () => ({ SimHID }) });
}

test("touch validation accepts normalized edges and rejects malformed contacts", () => {
  const valid = touch("begin", "z".repeat(64), 0, 1);
  assert.deepEqual(validateSimulatorInput({ ...valid, extra: true }), { ...valid, type: "touch" });
  for (const invalid of [{ phase: "down" }, { gestureId: "" }, { gestureId: "a/b" }, { gestureId: 1 },
    { gestureId: "z".repeat(65) }, { x: "0" }, { y: null }, { x: Infinity }, { y: -1 }, { x: 1.1 }]) {
    assert.throws(() => validateSimulatorInput({ ...valid, ...invalid }), /touch/i);
  }
});

test("native contacts serialize, coalesce waiting moves and cannot cross a new begin", async () => {
  const events = [];
  const gate = Promise.withResolvers();
  const sims = nativeHost((...args) => {
    events.push(args);
    if (events.length === 1) return gate.promise;
  });
  sims.lastDimensions.set(ios.deviceId, { width: 1170, height: 2532 });
  const send = (...args) => sims.input({ ...ios, action: touch(...args) });
  const waiting = [send("begin", "a"), send("move", "a", 0.3), send("move", "a", 0.4), send("begin", "b")];
  await new Promise(setImmediate);
  assert.deepEqual(events, [["begin", 0.25, 0.5, 1170, 2532, 0]]);
  gate.resolve();
  await Promise.all(waiting);
  await assert.rejects(send("end", "a"), /no longer active/);
  await assert.rejects(send("begin", "b"), /already started/);
  await send("cancel", "b", 0.9);
  assert.deepEqual(events.map(([phase, x]) => [phase, x]), [
    ["begin", 0.25], ["move", 0.4], ["end", 0.4], ["begin", 0.25], ["end", 0.9],
  ]);
});

test("idle release resets on motion, and cleanup releases only active contacts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const sims = nativeHost((phase, x) => events.push([phase, x]));
  const send = (...args) => sims.input({ ...ios, action: touch(...args) });
  await send("begin");
  t.mock.timers.tick(9000);
  await send("move", undefined, 0.6);
  t.mock.timers.tick(2000);
  await new Promise(setImmediate);
  assert.equal(events.length, 2);
  t.mock.timers.tick(8000);
  await new Promise(setImmediate);
  assert.deepEqual(events.at(-1), ["end", 0.6]);
  await assert.rejects(send("move"), /no longer active/);
  await send("begin", "second");
  await sims.releaseTouches();
  await sims.releaseTouches();
  assert.deepEqual(events.map(([phase]) => phase), ["begin", "move", "end", "begin", "end"]);
});

test("a failed HID move releases the last delivered point without replaying on another backend", async () => {
  const events = [];
  const sims = nativeHost((phase, x) => {
    events.push([phase, x]);
    if (phase === "move") throw new Error("HID disconnected");
  });
  await sims.input({ ...ios, action: touch("begin") });
  await assert.rejects(sims.input({ ...ios, action: touch("move", undefined, 0.9) }), /HID disconnected/);
  assert.deepEqual(events.at(-1), ["end", 0.25]);
  await assert.rejects(sims.input({ ...ios, action: touch("end") }), /no longer active/);
});

function png(width, height, bytes) {
  const buf = Buffer.alloc(bytes);
  buf.writeUInt32BE(0x89504e47);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("Android uses raw capture pixels for touch and legacy actions, and cancels before shutdown", async () => {
  const commands = [];
  const sims = host({ platform: "linux", exec: async (_, args) => {
    if (args.includes("screencap")) return success(png(1080, 2400, 80));
    if (args.at(-1) === "input") return success("MotionEvent without the AXIS_ prefix\n      motionevent <DOWN|UP|MOVE|CANCEL> <x> <y>");
    commands.push(args.slice(args.includes("emu") ? 2 : 4));
    return success();
  } });
  sims.compressToJpeg = async () => png(540, 1200, 40);
  const frame = await sims.frame(android);
  assert.equal(frame.inputMode, "touch");
  assert.equal(frame.width, 540);
  assert.equal(frame.height, 1200);
  for (const action of [touch("begin"), touch("move", undefined, 1, 0), touch("end"),
    { kind: "tap", x: 0.5, y: 0.5 }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 }, touch("begin", "b")]) {
    await sims.input({ ...android, action });
  }
  await sims.shutdown(android);
  assert.deepEqual(commands, [
    ["motionevent", "DOWN", "270", "1200"], ["motionevent", "MOVE", "1079", "0"],
    ["motionevent", "UP", "270", "1200"], ["tap", "540", "1200"], ["swipe", "0", "0", "1079", "2399", "300"],
    ["motionevent", "DOWN", "270", "1200"], ["motionevent", "CANCEL", "270", "1200"], ["emu", "kill"],
  ]);
});

test("Android denies unsupported touch and releases older motion implementations with UP", async () => {
  const sims = host({ exec: async () => success("tap <x> <y>") });
  await assert.rejects(sims.input({ ...android, action: touch("begin") }), /does not support/);
  const events = [];
  const older = host({ exec: async (_, args) => {
    if (args.at(-1) === "input") return { code: 1, stderr: "motionevent <DOWN|UP|MOVE> <x> <y>" };
    if (args.at(-1) === "size") return success("Physical size: 1080x2400\nOverride size: 720x1600");
    events.push(args.slice(-3));
    return success();
  } });
  await older.input({ ...android, action: touch("begin") });
  await older.releaseTouches();
  assert.deepEqual(events, [["DOWN", "180", "800"], ["UP", "180", "800"]]);
});

test("agent-device fallback uses simulator screen points in the current orientation", async () => {
  const calls = [];
  const sims = host({ loadSimNative: () => null, exec: async (bin, args) => {
    if (bin === "xcrun") return success({ SIMULATOR_MAINSCREEN_WIDTH: "1170", SIMULATOR_MAINSCREEN_HEIGHT: "2532", SIMULATOR_MAINSCREEN_SCALE: "3.000000" }[args.at(-1)]);
    calls.push(args.slice(2));
    return success();
  } });
  sims.toolchainInfo = () => ({ agentDeviceBin: "agent-device" });
  sims.lastDimensions.set(ios.deviceId, { width: 2532, height: 1170 });
  await sims.input({ ...ios, action: { kind: "tap", x: 0.5, y: 0.5 } });
  assert.deepEqual(calls, [["press", "422", "195"]]);
  await assert.rejects(sims.input({ ...ios, action: touch("begin") }), /native simulator input/);
});
