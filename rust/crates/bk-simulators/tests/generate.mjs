// Runs the real JavaScript (simulators.mjs) on many inputs and writes what it answered to
// tests/golden/simulators.json. Run from rust/crates/bk-simulators with: node tests/generate.mjs
//
// Two parts: the pure functions on many inputs, and scenarios: a list of calls on a real
// `DeviceSimulators` whose outside programs, native helper and paired computers are stand-ins. The
// scenario's rules are part of the golden file, so the Rust test builds the same stand-ins.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 30, 45, 123);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED_NOW);
    else super(...args);
  }
  static now() {
    return FIXED_NOW;
  }
};
console.warn = () => {};
// The golden must not depend on the Android tools of the machine it is made on.
process.env.ANDROID_HOME = "/bk-no-sdk";
delete process.env.ANDROID_SDK_ROOT;

const { DeviceSimulators, validateSimulatorInput, parseSimctlDevices, parseAdbDevices, parseEmulatorAvds, imageDimensions } = await import(pathToFileURL(join(desktop, "simulators.mjs")).href);
const { SidePane } = await import(pathToFileURL(join(desktop, "sidepane.mjs")).href);
const { defaultSettings } = await import(pathToFileURL(join(desktop, "preferences.mjs")).href);

const record = (fn) => {
  try {
    const out = fn();
    return out === undefined ? {} : { o: out };
  } catch (error) {
    return { e: String(error?.message ?? error) };
  }
};
const recordAsync = async (fn) => {
  try {
    const out = await fn();
    // A copy, because a later call may change an object the host still holds.
    return out === undefined ? {} : { o: JSON.parse(JSON.stringify(out)) };
  } catch (error) {
    return { e: String(error?.message ?? error) };
  }
};

// ---- pure functions --------------------------------------------------------------------------------
const long = (n, c = "a") => c.repeat(n);
const validate = [
  null, undefined, 5, "tap", [], [1], {}, { kind: "" }, { kind: "shell" }, { type: "tap", x: 0.5, y: 0.5 }, { kind: " TAP ", x: "0.5", y: " 1 " },
  { kind: "tap", x: 0, y: 0 }, { kind: "tap", x: 1, y: 1 }, { kind: "tap", x: 1.0000001, y: 0 }, { kind: "tap", x: -0.0001, y: 0 }, { kind: "tap", x: null, y: null },
  { kind: "tap", x: true, y: false }, { kind: "tap" }, { kind: "tap", x: "abc", y: 0 }, { kind: "tap", x: [0.5], y: [] }, { kind: "tap", x: "Infinity", y: 0 },
  { kind: "tap", x: 0.1 + 0.2, y: 1e-7 }, { kind: "tap", x: "0x1", y: 0 }, { kind: "tap", x: "", y: "" }, { kind: "tap", x: {}, y: 0 },
  { kind: "swipe", x1: 0.1, y1: 0.8, x2: 0.1, y2: 0.2, durationMs: 300 }, { kind: "swipe", x1: 0.1, y1: 0.8, x2: 0.1, y2: 0.2 },
  { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 49 }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 50 },
  { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 3001 }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 3000.4 },
  { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 150.5 }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: "900" },
  { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: null }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, durationMs: -5 },
  { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 2, durationMs: 100 }, { kind: "swipe", x1: 0, y1: 0, x2: 1 }, { kind: "swipe", x1: "0.2", y1: "0.3", x2: "0.4", y2: "0.5" },
  { kind: "text", text: "hello" }, { kind: "text", text: "" }, { kind: "text", text: 5 }, { kind: "text" }, { kind: "text", text: long(500) }, { kind: "text", text: long(501) },
  { kind: "text", text: long(499) + "😀" }, { kind: "text", text: long(250, "😀") }, { kind: "text", text: long(251, "😀") }, { kind: "text", text: "a\u0000b" },
  { kind: "text", text: "tab\tok" }, { kind: "text", text: "line\nok" }, { kind: "text", text: "cr\rok" }, { kind: "text", text: "a\u0008b" }, { kind: "text", text: "a\u000bb" },
  { kind: "text", text: "a\u000cb" }, { kind: "text", text: "a\u000eb" }, { kind: "text", text: "a\u001fb" }, { kind: "text", text: "a\u007fb" }, { kind: "text", text: "a\u0080b é ✓" },
  { kind: "key", key: "HOME" }, { kind: "key", key: " Back " }, { kind: "key", key: "power_destroy" }, { kind: "key" }, { kind: "key", key: 5 }, { kind: "key", key: "volume_up" },
  { kind: "key", key: "rotate" }, { kind: "key", key: "" }, { kind: "key", key: null }, { kind: "key", key: "enter" }, { kind: "key", key: "backspace" }, { kind: "key", key: "lock" },
  { kind: "key", key: "recents" }, { kind: "key", key: "power" }, { kind: "key", key: "volume_down" },
  { kind: "touch", phase: "begin", gestureId: "a", x: 0.25, y: 0.5 }, { type: "touch", phase: "move", gestureId: "A_b-1", x: 0, y: 1 },
  { kind: "touch", phase: "end", gestureId: long(64, "z"), x: 0, y: 1, extra: true }, { kind: "touch", phase: "cancel", gestureId: "g", x: 1, y: 0 },
  { kind: "touch", phase: "down", gestureId: "g", x: 1, y: 0 }, { kind: "touch", gestureId: "g", x: 1, y: 0 }, { kind: "touch", phase: "begin", gestureId: "", x: 1, y: 0 },
  { kind: "touch", phase: "begin", gestureId: "a/b", x: 1, y: 0 }, { kind: "touch", phase: "begin", gestureId: 1, x: 1, y: 0 }, { kind: "touch", phase: "begin", gestureId: long(65, "z"), x: 1, y: 0 },
  { kind: "touch", phase: "begin", gestureId: "g", x: "0", y: 0 }, { kind: "touch", phase: "begin", gestureId: "g", x: null, y: 0 }, { kind: "touch", phase: "begin", gestureId: "g", x: "Infinity", y: 0 },
  { kind: "touch", phase: "begin", gestureId: "g", x: 0, y: -1 }, { kind: "touch", phase: "begin", gestureId: "g", x: 1.1, y: 0 }, { kind: "touch", phase: "begin", gestureId: "g\n", x: 0, y: 0 },
  { kind: "touch", phase: "begin", gestureId: "gé", x: 0, y: 0 }, { kind: "touch", phase: "begin", gestureId: "g", x: 0 }, { kind: null, type: "tap", x: 0, y: 0 }, { kind: 5, x: 0, y: 0 },
  { kind: ["tap"], x: 0.5, y: 0.5 }, { type: "TOUCH", phase: "begin", gestureId: "g", x: 0, y: 0 },
];
const simctl = [
  "not json", "", "null", "5", "[]", "{}", '{"devices":null}', '{"devices":5}', '{"devices":[]}', '{"devices":{"x":5}}',
  { devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [{ udid: "A1", name: "iPhone 16", state: "Booted", isAvailable: true }, { udid: "A2", name: "Old", state: "Shutdown", isAvailable: false }] } },
  { devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [{ udid: "A1", name: "iPhone 16", state: "Booted" }, { udid: "A3", name: "", state: "booted", deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro" }, { udid: "A4", name: "x", deviceTypeIdentifier: "" }, { udid: 7, name: "n" }, null, 5, "s", { udid: "A5", state: "Shutting Down", name: 0 }, { udid: "A6", isAvailable: null, name: "Nul", deviceTypeIdentifier: "a.b.c." }] } },
  { devices: { "com.apple.CoreSimulator.SimRuntime.tvOS-18-0": [{ udid: "T1", name: "TV" }], "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [{ udid: "W1", name: "Watch" }], "com.apple.CoreSimulator.SimRuntime.xrOS-2-0": [{ udid: "X1", name: "Vision" }], "com.apple.CoreSimulator.SimRuntime.visionOS-2-1": [{ udid: "X2", name: "Vision 2" }] } },
  { devices: { "com.apple.CoreSimulator.SimRuntime.iPadOS-18-0": [{ udid: "P1", name: "iPad" }], "com.apple.CoreSimulator.SimRuntime.iOS-17-5": [{ udid: "I17", name: "iPhone 15" }], "com.apple.CoreSimulator.SimRuntime.iOS": [{ udid: "I0", name: "NoVersion" }], weird: [{ udid: "W", name: "Weird" }], "com.apple.CoreSimulator.SimRuntime.IOS-18-0": [{ udid: "U", name: "Upper" }] } },
  { devices: [[{ udid: "ARR", name: "In array" }]] }, { devices: { "x": "notalist", "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [] } },
  JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-4": [{ udid: "S1", name: "Str", state: "Booted" }] } }),
];
const adb = [
  "", "   ", 5, null, "List of devices attached\n", "List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_9 device:emu64a transport_id:1\n\n",
  "* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\nR58M123ABC          device usb:1-1 product:x model:SM_G991B device:o1s transport_id:2\n0123456789ABCDEF    offline\nXYZ unauthorized usb:1\nZZZ recovery\n",
  "List of devices attached\r\nemulator-5556\tdevice\r\nserial-only\tdevice device:flame\r\n", "a b\nc\n\n  d   device   model:\n e device model:   x\n f device model::x_y\n g device :nokey a:b:c model:Mod_1 model:Mod_2",
  "emulator-1\tbooting\nemulator-2\tsideload\n",
];
const avds = [
  "", 5, "Pixel_9\nPixel_8_Pro\n", "INFO    | Storing crashdata in: /tmp/x\nPixel_9\nWARNING: x\nERROR: y\n", "Pixel 9\nbad name\nname/with/slash\n  spaced_ok  \n" + "a".repeat(128) + "\n" + "a".repeat(129) + "\nname@x:y.z-1\n", "\r\nA\r\nB\r\n", "INFOA\nWARNINGB\nERRORC\ninfo\n",
];
const png = (w, h, len = 40) => {
  const b = Buffer.alloc(len);
  b.writeUInt32BE(0x89504e47);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};
const jpeg = (w, h, pad = 0) => {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff; app0[1] = 0xe0; app0.writeUInt16BE(16, 2);
  const sof = Buffer.alloc(11);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(9, 2); sof[4] = 8; sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7); sof[9] = 3; sof[10] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9]), Buffer.alloc(pad)]);
};
const images = [
  Buffer.alloc(0), Buffer.alloc(23), Buffer.alloc(24), png(390, 844), png(1170, 2532, 24), png(65535, 70000), jpeg(390, 844), jpeg(1, 2, 100),
  Buffer.concat([Buffer.from([0xff, 0xd8, 0x00, 0x00]), Buffer.alloc(30)]), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]), Buffer.alloc(30)]),
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc2, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x01, 0xe0, 0x03, 0x01, 0x22, 0x00]), Buffer.alloc(30)]),
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc4, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc1, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20]), Buffer.alloc(20)]),
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0]), Buffer.alloc(5), Buffer.from([0x00, 0x09]), Buffer.alloc(15)]), Buffer.from("GIF89a" + "x".repeat(40)),
];

const golden = {
  validate: validate.map((input) => ({ i: input === undefined ? { $undefined: true } : input, ...record(() => validateSimulatorInput(input)) })),
  simctl: simctl.map((input) => ({ i: input, ...record(() => parseSimctlDevices(input)) })),
  adb: adb.map((input) => ({ i: input, ...record(() => parseAdbDevices(input)) })),
  avds: avds.map((input) => ({ i: input, ...record(() => parseEmulatorAvds(input)) })),
  images: images.map((input) => ({ i: input.toString("base64"), ...record(() => imageDimensions(input)) })),
  scenarios: [],
};

// ---- scenarios -------------------------------------------------------------------------------------
const UDID = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";
const UDID2 = "11111111-2222-3333-4444-555555555555";
const b64 = (buffer) => buffer.toString("base64");
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = "", code = 1) => ({ code, stdout: "", stderr });
const SIMCTL = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
      { udid: UDID, name: "iPhone 16 Pro", state: "Shutdown", isAvailable: true },
      { udid: UDID2, name: "iPad Pro", state: "Booted", isAvailable: true },
    ],
  },
});
const ADB = "List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_9\n";
const AVDS = "Pixel_9\nPixel_8_Pro\n";
const NOSTUFF = [{ cmd: "ffmpeg", args: ["-version"], reply: { code: 1, stdout: "", stderr: "", missing: true } }];
const ADBINPUT = "MotionEvent without the AXIS_ prefix\n      motionevent <DOWN|UP|MOVE|CANCEL> <x> <y>";
const peers = (extra = {}) => ({
  available: true,
  hosts: [{ serverId: "mac-studio", name: "Mac Studio" }],
  replies: [
    { host: "mac-studio", operation: "capabilities", reply: { simulators: { enabled: true, platform: "darwin", ios: true, android: false }, operations: ["simulator.list"] } },
    { host: "mac-studio", operation: "simulator.rpc", action: "list", reply: { hostName: "Mac Studio", devices: [{ id: UDID, name: "iPhone 16 Pro", platform: "ios", state: "shutdown", osVersion: "iOS 18.2" }] } },
    { host: "mac-studio", operation: "simulator.rpc", action: "boot", reply: { ok: true, hostId: "local", deviceId: UDID, platform: "ios", state: "booted" } },
    { host: "mac-studio", operation: "simulator.rpc", action: "shutdown", reply: { ok: true, hostId: "local", deviceId: UDID, platform: "ios", state: "shutdown" } },
    { host: "mac-studio", operation: "simulator.rpc", action: "frame", reply: { hostId: "local", deviceId: UDID, platform: "ios", mime: "image/jpeg", width: 390, height: 844, bytes: 3, dataBase64: "AAEC" } },
    { host: "mac-studio", operation: "simulator.rpc", action: "input", reply: { ok: true, hostId: "local", deviceId: UDID, action: { kind: "tap" } } },
    ...(extra.replies ?? []),
  ],
  ...extra.top,
});
const scenarios = [
  { name: "off by default", platform: "darwin", settings: {}, exec: [], steps: [
    { op: "enabled" }, { op: "list", args: { hostId: "local" } }, { op: "boot", args: { deviceId: UDID } }, { op: "shutdown", args: { deviceId: UDID } }, { op: "frame", args: { deviceId: UDID } }, { op: "input", args: { deviceId: UDID, action: { kind: "tap", x: 0.5, y: 0.5 } } },
    { op: "open", args: { chatId: "chat-1" } }, { op: "nodeRpc", args: { action: "list" } }, { op: "tools" }, { op: "toolchain" } ] },
  { name: "tools gates", platform: "darwin", settings: { deviceSimulators: true, deviceSimulatorAgentControl: true }, exec: [], steps: [
    { op: "tools" }, { op: "tools", run: { scheduleId: "s" } }, { op: "tools", run: { taskId: "t" } }, { op: "tools", run: { panelId: "p" } }, { op: "tools", chat: { helper: true } }, { op: "catalog" },
    { op: "setting", key: "deviceSimulatorAgentControl", value: false }, { op: "tools" }, { op: "tool", name: "simulator_list", args: {}, tools: false } ] },
  { name: "environment and toolchain", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", args: ["simctl", "help"], reply: ok() }, { cmd: "adb", args: ["version"], reply: bad("no adb") }, { cmd: "emulator", args: ["-version"], reply: ok("x") }, ...NOSTUFF ], steps: [
    { op: "probe" }, { op: "probe" }, { op: "status" }, { op: "hosts" }, { op: "toolchain" } ] },
  { name: "environment on linux", platform: "linux", settings: { deviceSimulators: true }, exec: [{ cmd: "adb", args: ["version"], reply: ok() }, { cmd: "emulator", args: ["-version"], reply: bad() }], steps: [{ op: "probe", force: true }, { op: "hosts" }, { op: "status", force: true }] },
  { name: "local list on a mac", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "list"], reply: ok(SIMCTL) }, { cmd: "adb", args: ["devices", "-l"], reply: ok(ADB + "emulator-5556\toffline\n") },
    { cmd: "emulator", args: ["-list-avds"], reply: ok(AVDS) }, ...NOSTUFF ], steps: [
    { op: "list", args: {} }, { op: "list", args: { hostId: "local" } }, { op: "list", args: { hostId: "all" } }, { op: "list", args: { hostId: "  " } }, { op: "list", args: { hostId: "bad host!" } },
    { op: "list", args: { hostId: null } },
    { op: "resolveDevice", args: { platform: "android", allowAutoPick: true } }, { op: "resolveDevice", args: { query: "pro" } }, { op: "resolveDevice", args: {} }, { op: "resolveDevice", args: { allowAutoPick: true } },
    { op: "resolveDevice", args: { deviceId: "emulator-5554" } }, { op: "resolveDevice", args: { device: "PIXEL 9", platform: "ios" } }, { op: "resolveDevice", args: { platform: "windows" } }, { op: "resolveDevice", args: { query: "zzz" } },
    { op: "resolveDevice", args: { deviceName: "iPad Pro" } }, { op: "resolveDevice", args: { hostId: "mac-x", allowAutoPick: true } }, { op: "resolveDevice", args: { hostId: "local", allowAutoPick: true } } ] },
  { name: "local list on linux without tools", platform: "linux", settings: { deviceSimulators: true }, exec: [{ cmd: "adb", args: ["devices", "-l"], reply: { code: 1, stdout: "", stderr: "", missing: true } }], steps: [{ op: "list", args: { hostId: "local" } }, { op: "list", args: {} }, { op: "resolveDevice", args: { allowAutoPick: true } }] },
  { name: "boot and shutdown ios", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", args: ["simctl", "boot", UDID], reply: ok() }, { cmd: "xcrun", args: ["simctl", "boot", UDID2], reply: bad("An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to boot device in current state: Booted", 149) },
    { cmd: "xcrun", args: ["simctl", "boot", "AAAAAAAA-2222-3333-4444-555555555555"], reply: bad("  boom  ") }, { cmd: "xcrun", args: ["simctl", "boot", "BBBBBBBB-2222-3333-4444-555555555555"], reply: bad("") },
    { cmd: "xcrun", args: ["simctl", "shutdown", UDID], reply: ok() }, { cmd: "xcrun", args: ["simctl", "shutdown", UDID2], reply: bad("Unable to shutdown device in current state: Shutdown", 164) },
    { cmd: "xcrun", args: ["simctl", "shutdown", "AAAAAAAA-2222-3333-4444-555555555555"], reply: bad("no way") }, { cmd: "xcrun", args: ["simctl", "shutdown", "BBBBBBBB-2222-3333-4444-555555555555"], reply: bad("") } ], steps: [
    { op: "boot", args: { deviceId: UDID } }, { op: "boot", args: { deviceId: UDID2, platform: "ios" } }, { op: "boot", args: { deviceId: "AAAAAAAA-2222-3333-4444-555555555555" } }, { op: "boot", args: { deviceId: "BBBBBBBB-2222-3333-4444-555555555555" } },
    { op: "boot", args: {} }, { op: "boot", args: { deviceId: "bad id" } }, { op: "boot", args: { deviceId: UDID, platform: "windows" } }, { op: "boot", args: { deviceId: UDID, platform: "IOS " } }, { op: "boot", args: { deviceId: 5 } },
    { op: "shutdown", args: { deviceId: UDID } }, { op: "shutdown", args: { deviceId: UDID2 } }, { op: "shutdown", args: { deviceId: "AAAAAAAA-2222-3333-4444-555555555555" } }, { op: "shutdown", args: { deviceId: "BBBBBBBB-2222-3333-4444-555555555555" } },
    { op: "boot", args: { deviceId: UDID, hostId: "bad host!" } } ] },
  { name: "boot and shutdown android", platform: "linux", settings: { deviceSimulators: true }, exec: [
    { cmd: "adb", args: ["devices", "-l"], reply: ok(ADB) }, { cmd: "adb", args: ["-s", "emulator-5554", "emu", "kill"], reply: ok() }, { cmd: "adb", args: ["-s", "emulator-5560", "emu", "kill"], reply: bad("device offline") },
    { cmd: "adb", args: ["-s", "emulator-5562", "emu", "kill"], reply: bad("") } ], steps: [
    { op: "boot", args: { deviceId: "emulator-5554" } }, { op: "boot", args: { deviceId: "Pixel_9" } }, { op: "boot", args: { deviceId: "Pixel_9", platform: "android" } }, { op: "boot", args: { deviceId: UDID, platform: "ios" } }, { op: "boot", args: { deviceId: UDID } },
    { op: "shutdown", args: { deviceId: "emulator-5554" } }, { op: "shutdown", args: { deviceId: "emulator-5560" } }, { op: "shutdown", args: { deviceId: "emulator-5562" } }, { op: "shutdown", args: { deviceId: "Pixel_9", platform: "android" } }, { op: "shutdown", args: { deviceId: UDID } } ] },
  { name: "ios frames", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "io", UDID], reply: ok(), writesLast: b64(jpeg(390, 844)) }, { cmd: "xcrun", startsWith: ["simctl", "io", UDID2], reply: bad("simctl capture failed") },
    { cmd: "xcrun", startsWith: ["simctl", "io", "AAAAAAAA-2222-3333-4444-555555555555"], reply: ok() }, { cmd: "xcrun", startsWith: ["simctl", "io", "BBBBBBBB-2222-3333-4444-555555555555"], reply: ok(), writesLast: "" },
    { cmd: "xcrun", startsWith: ["simctl", "io", "CCCCCCCC-2222-3333-4444-555555555555"], reply: ok(), writesLast: b64(png(1170, 2532, 24)), pad: 600 * 1024 },
    { cmd: "/usr/bin/sips", startsWith: [], reply: ok(), writesAfter: "--out", writesBase64: b64(jpeg(540, 1170, 100)) }, ...NOSTUFF ], steps: [
    { op: "frame", args: { deviceId: UDID } }, { op: "frame", args: { deviceId: UDID, maxWidth: 2000, quality: 5 } }, { op: "frame", args: { deviceId: UDID, maxWidth: null } }, { op: "frame", args: { deviceId: UDID, maxWidth: "500", quality: "x" } },
    { op: "frame", args: { deviceId: UDID2 } }, { op: "frame", args: { deviceId: "AAAAAAAA-2222-3333-4444-555555555555" } }, { op: "frame", args: { deviceId: "BBBBBBBB-2222-3333-4444-555555555555" } },
    { op: "frame", args: { deviceId: "CCCCCCCC-2222-3333-4444-555555555555", maxWidth: 1280 } }, { op: "frame", args: {} }, { op: "frame", args: { deviceId: UDID, platform: "android" } } ] },
  { name: "ios frames without a compressor", platform: "linux", settings: { deviceSimulators: true }, exec: [
    { cmd: "adb", startsWith: ["-s", "emulator-5554", "exec-out"], reply: ok(), stdoutBase64: b64(png(1080, 2400, 80)) }, { cmd: "adb", startsWith: ["-s", "emulator-5554", "shell", "input"], reply: ok(ADBINPUT) },
    { cmd: "adb", startsWith: ["-s", "emulator-5556", "exec-out"], reply: bad("device not found") }, { cmd: "adb", startsWith: ["-s", "emulator-5557", "exec-out"], reply: ok() },
    { cmd: "adb", startsWith: ["-s", "emulator-5558", "exec-out"], reply: ok(), stdoutBase64: b64(png(1080, 2400, 24)), pad: 600 * 1024 }, { cmd: "adb", startsWith: ["-s", "emulator-5558", "shell", "input"], reply: ok("tap <x> <y>") },
    { cmd: "adb", startsWith: ["-s", "emulator-5556", "shell", "input"], reply: ok("tap") }, ], steps: [
    { op: "frame", args: { deviceId: "emulator-5554" } }, { op: "frame", args: { deviceId: "emulator-5554", maxWidth: 1280 } }, { op: "frame", args: { deviceId: "emulator-5556" } }, { op: "frame", args: { deviceId: "emulator-5557" } },
    { op: "frame", args: { deviceId: "emulator-5558", maxWidth: 1280 } }, { op: "frame", args: { deviceId: "emulator-5558" } }, { op: "frame", args: { deviceId: UDID, platform: "ios" } } ] },
  { name: "android input", platform: "linux", settings: { deviceSimulators: true }, exec: [
    { cmd: "adb", startsWith: ["-s", "emulator-5554", "exec-out"], reply: ok(), stdoutBase64: b64(png(1080, 2400, 80)) }, { cmd: "adb", args: ["-s", "emulator-5554", "shell", "input"], reply: ok(ADBINPUT) },
    { cmd: "adb", args: ["-s", "emulator-5554", "shell", "settings", "get", "system", "user_rotation"], reply: ok("0\n") }, { cmd: "adb", args: ["-s", "emulator-5556", "shell", "settings", "get", "system", "user_rotation"], reply: ok("1\n") },
    { cmd: "adb", args: ["-s", "emulator-5556", "shell", "wm", "size"], reply: ok("Physical size: 1080x2400\nOverride size: 720x1600\n") }, { cmd: "adb", args: ["-s", "emulator-5558", "shell", "wm", "size"], reply: bad("") },
    { cmd: "adb", args: ["-s", "emulator-5560", "shell", "wm", "size"], reply: ok("Physical size: 0x0\n") },
    { cmd: "adb", startsWith: ["-s", "emulator-5562", "shell", "input", "tap"], reply: bad("tap failed") }, { cmd: "adb", args: ["-s", "emulator-5562", "shell", "wm", "size"], reply: ok("Override size: 100x200") },
    { cmd: "adb", startsWith: ["-s", "emulator-5562", "shell", "input", "swipe"], reply: bad("") }, { cmd: "adb", startsWith: ["-s", "emulator-5562", "shell", "input", "text"], reply: bad("") },
    { cmd: "adb", startsWith: ["-s", "emulator-5562", "shell", "input", "keyevent"], reply: bad("") }, ...NOSTUFF ], steps: [
    { op: "frame", args: { deviceId: "emulator-5554" } },
    ...[{ kind: "tap", x: 0.5, y: 0.5 }, { kind: "tap", x: 1, y: 1 }, { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 }, { kind: "swipe", x1: 0.1, y1: 0.8, x2: 0.1, y2: 0.2, durationMs: 80 }, { kind: "text", text: "Hi there! \"q\" 'a' $x & (y) | z; <a> ? * [b] # ~ ` \\" },
      { kind: "key", key: "home" }, { kind: "key", key: "back" }, { kind: "key", key: "recents" }, { kind: "key", key: "power" }, { kind: "key", key: "lock" }, { kind: "key", key: "volume_up" }, { kind: "key", key: "volume_down" }, { kind: "key", key: "enter" }, { kind: "key", key: "backspace" }, { kind: "key", key: "rotate" },
      { kind: "touch", gestureId: "g1", phase: "begin", x: 0.25, y: 0.5 }, { kind: "touch", gestureId: "g1", phase: "move", x: 1, y: 0 }, { kind: "touch", gestureId: "g1", phase: "end", x: 1, y: 0 }, { kind: "touch", gestureId: "g2", phase: "begin", x: 0.1, y: 0.1 }, { kind: "tap", x: 0.5, y: 0.5 },
      { kind: "touch", gestureId: "g3", phase: "begin", x: 0.1, y: 0.1 }, { kind: "touch", gestureId: "g4", phase: "begin", x: 0.1, y: 0.1 }, { kind: "touch", gestureId: "g3", phase: "end", x: 0, y: 0 }, { kind: "touch", gestureId: "g4", phase: "cancel", x: 0.9, y: 0.9 }, { kind: "touch", gestureId: "g4", phase: "move", x: 0, y: 0 },
      { kind: "touch", gestureId: "g5", phase: "begin", x: 0.1, y: 0.1 }, { kind: "touch", gestureId: "g5", phase: "begin", x: 0.1, y: 0.1 }].map((action) => ({ op: "input", args: { deviceId: "emulator-5554", action } })),
    { op: "release" },
    { op: "input", args: { deviceId: "emulator-5554", action: { kind: "tap", x: 5, y: 0 } } }, { op: "input", args: { deviceId: "bad id", action: { kind: "tap", x: 5, y: 0 } } }, { op: "input", args: { deviceId: "emulator-5554" } }, { op: "input", args: { deviceId: "emulator-5554", action: { kind: "shell" } } },
    { op: "input", args: { deviceId: "emulator-5556", action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { deviceId: "emulator-5556", action: { kind: "key", key: "rotate" } } }, { op: "input", args: { deviceId: "emulator-5558", action: { kind: "tap", x: 0.5, y: 0.5 } } },
    { op: "input", args: { deviceId: "emulator-5560", action: { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 } } }, { op: "input", args: { deviceId: "emulator-5562", action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { deviceId: "emulator-5562", action: { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 } } },
    { op: "input", args: { deviceId: "emulator-5562", action: { kind: "text", text: "a" } } }, { op: "input", args: { deviceId: "emulator-5562", action: { kind: "key", key: "home" } } },
    { op: "input", args: { deviceId: "emulator-5564", action: { kind: "touch", gestureId: "x", phase: "begin", x: 0, y: 0 } } }, { op: "input", args: { deviceId: "emulator-5554", action: { kind: "touch", gestureId: "x", phase: "move", x: 0, y: 0 } } },
    { op: "shutdown", args: { deviceId: "emulator-5554" } } ] },
  { name: "android without motion events", platform: "linux", settings: { deviceSimulators: true }, exec: [
    { cmd: "adb", args: ["-s", "emulator-5554", "shell", "input"], reply: { code: 1, stdout: "", stderr: "motionevent <DOWN|UP|MOVE> <x> <y>" } }, { cmd: "adb", args: ["-s", "emulator-5554", "shell", "wm", "size"], reply: ok("Physical size: 1080x2400\nOverride size: 720x1600\n") },
    { cmd: "adb", startsWith: ["-s", "emulator-5554", "shell", "input", "motionevent"], reply: ok() }, { cmd: "adb", args: ["-s", "emulator-5556", "shell", "input"], reply: ok("tap <x> <y>") } ], steps: [
    { op: "input", args: { deviceId: "emulator-5554", action: { kind: "touch", gestureId: "a", phase: "begin", x: 0.25, y: 0.5 } } }, { op: "release" },
    { op: "input", args: { deviceId: "emulator-5556", action: { kind: "touch", gestureId: "a", phase: "begin", x: 0.25, y: 0.5 } } } ] },
  { name: "ios input through the native helper", platform: "darwin", native: true, settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "io", UDID], reply: ok(), writesLast: b64(jpeg(1170, 2532)) }, ...NOSTUFF ], steps: [
    { op: "frame", args: { deviceId: UDID } },
    ...[{ kind: "tap", x: 0.5, y: 0.25 }, { kind: "swipe", x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 80 }, { kind: "text", text: "Hi! a_B-1" }, { kind: "text", text: "é😀\t\n" },
      { kind: "key", key: "home" }, { kind: "key", key: "lock" }, { kind: "key", key: "power" }, { kind: "key", key: "volume_up" }, { kind: "key", key: "volume_down" }, { kind: "key", key: "enter" }, { kind: "key", key: "backspace" }, { kind: "key", key: "back" }, { kind: "key", key: "recents" }, { kind: "key", key: "rotate" }, { kind: "key", key: "rotate" },
      { kind: "touch", gestureId: "g1", phase: "begin", x: 0.25, y: 0.5 }, { kind: "touch", gestureId: "g1", phase: "move", x: 0.5, y: 0.5 }, { kind: "touch", gestureId: "g1", phase: "cancel", x: 0.5, y: 0.5 }, { kind: "touch", gestureId: "g1", phase: "end", x: 0.5, y: 0.5 }].map((action) => ({ op: "input", args: { deviceId: UDID, action } })),
    { op: "toolchain" } ] },
  { name: "ios input without a helper", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", args: ["simctl", "getenv", UDID, "SIMULATOR_MAINSCREEN_WIDTH"], reply: ok("1170\n") }, { cmd: "xcrun", args: ["simctl", "getenv", UDID, "SIMULATOR_MAINSCREEN_HEIGHT"], reply: ok("2532\n") }, { cmd: "xcrun", args: ["simctl", "getenv", UDID, "SIMULATOR_MAINSCREEN_SCALE"], reply: ok("3.000000\n") },
    { cmd: "xcrun", args: ["simctl", "getenv", UDID2, "SIMULATOR_MAINSCREEN_WIDTH"], reply: bad("no env") }, { cmd: "xcrun", args: ["simctl", "getenv", UDID2, "SIMULATOR_MAINSCREEN_HEIGHT"], reply: ok("2532") },
    { cmd: "xcrun", startsWith: ["simctl", "getenv", "AAAAAAAA-2222-3333-4444-555555555555"], reply: ok("0") }, { cmd: "xcrun", startsWith: ["simctl", "getenv", "BBBBBBBB-2222-3333-4444-555555555555"], reply: bad("") },
    { cmd: "xcrun", startsWith: ["simctl", "io", UDID], reply: ok(), writesLast: b64(jpeg(2532, 1170)) }, ...NOSTUFF ], agentDevice: true, steps: [
    { op: "toolchain" }, { op: "frame", args: { deviceId: UDID } },
    ...[{ kind: "tap", x: 0.5, y: 0.5 }, { kind: "swipe", x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 }, { kind: "text", text: "abc" }, { kind: "key", key: "home" }, { kind: "key", key: "back" }, { kind: "key", key: "recents" }, { kind: "key", key: "enter" }, { kind: "key", key: "backspace" }, { kind: "key", key: "lock" }, { kind: "key", key: "rotate" },
      { kind: "touch", gestureId: "g", phase: "begin", x: 0, y: 0 }].map((action) => ({ op: "input", args: { deviceId: UDID, action } })),
    { op: "input", args: { deviceId: UDID2, action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { deviceId: "AAAAAAAA-2222-3333-4444-555555555555", action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { deviceId: "BBBBBBBB-2222-3333-4444-555555555555", action: { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 } } } ] },
  { name: "ios input with nothing to send it", platform: "darwin", settings: { deviceSimulators: true }, exec: NOSTUFF, steps: [
    { op: "input", args: { deviceId: UDID, action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "frame", args: { deviceId: UDID, platform: "ios" } }, { op: "input", args: { deviceId: UDID, action: { kind: "touch", gestureId: "g", phase: "begin", x: 0, y: 0 } } } ] },
  { name: "native helper that fails", platform: "darwin", native: "fail", settings: { deviceSimulators: true }, exec: NOSTUFF, steps: [
    { op: "input", args: { deviceId: UDID, action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { deviceId: UDID, action: { kind: "text", text: "a" } } }, { op: "input", args: { deviceId: UDID, action: { kind: "touch", gestureId: "g", phase: "begin", x: 0, y: 0 } } },
    { op: "input", args: { deviceId: UDID, action: { kind: "touch", gestureId: "g", phase: "end", x: 0, y: 0 } } } ] },
  { name: "paired computer does the work", platform: "linux", settings: { deviceSimulators: true }, exec: [{ cmd: "adb", args: ["devices", "-l"], reply: { code: 1, stdout: "", stderr: "", missing: true } }], peers: peers(), steps: [
    { op: "hosts" }, { op: "list", args: { hostId: "all" } }, { op: "list", args: { hostId: "Mac Studio" } }, { op: "list", args: { hostId: "mac-studio" } }, { op: "list", args: { hostId: "mac studio" } }, { op: "list", args: { hostId: "nobody" } },
    { op: "boot", args: { deviceId: UDID, platform: "ios" } }, { op: "boot", args: { deviceId: UDID } }, { op: "frame", args: { deviceId: UDID } }, { op: "frame", args: { hostId: "local", deviceId: UDID, platform: "ios" } }, { op: "frame", args: { deviceId: UDID, maxWidth: 99999, quality: 1 } },
    { op: "input", args: { deviceId: UDID, action: { kind: "tap", x: 0.5, y: 0.5 } } }, { op: "input", args: { hostId: "mac-studio", deviceId: UDID, platform: "ios", action: { kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1 } } },
    { op: "shutdown", args: { deviceId: UDID } }, { op: "resolveDevice", args: { allowAutoPick: true } }, { op: "resolveDevice", args: { query: "iphone", hostId: "Mac Studio" } }, { op: "resolveDevice", args: { query: "iphone", hostId: "local" } },
    { op: "resolveDevice", args: { allowAutoPick: true, hostId: "local" } }, { op: "frame", args: { deviceId: "emulator-5554" } }, { op: "forward", host: "mac-studio", action: "nonexistent", payload: { action: { kind: "key" } } } ] },
  { name: "peers that fail", platform: "darwin", settings: { deviceSimulators: true }, exec: [{ cmd: "xcrun", startsWith: ["simctl", "list"], reply: ok(SIMCTL) }, ...NOSTUFF], peers: {
    available: true, hosts: [{ serverId: "ok-host", name: "Fine" }, { serverId: "bad-host", name: "Broken" }, { serverId: "nosim-host", name: "NoSim" }, { serverId: "ops-host", name: "" }], replies: [
    { host: "ok-host", operation: "capabilities", reply: { simulators: { enabled: false, ios: true }, operations: [{ id: "simulator.list" }] } }, { host: "bad-host", operation: "capabilities", error: "offline" }, { host: "nosim-host", operation: "capabilities", reply: { operations: ["other"] } },
    { host: "ops-host", operation: "capabilities", reply: { operations: ["simulator.list"], simulators: { platform: "linux", android: true } } },
    { host: "ok-host", operation: "simulator.rpc", action: "list", reply: { devices: [{ id: "x1", name: "Remote A", platform: "android", state: "booted" }] } }, { host: "ops-host", operation: "simulator.rpc", action: "list", error: "rpc broke" }] }, steps: [
    { op: "hosts" }, { op: "list", args: { hostId: "all" } }, { op: "list", args: { hostId: "ok-host" } }, { op: "list", args: { hostId: "ops-host" } }, { op: "list", args: { hostId: "Fine" } }, { op: "list", args: { hostId: "ok-host" } } ] },
  { name: "peers that vanish", platform: "linux", settings: { deviceSimulators: true }, exec: [], peers: { available: false, hosts: [], replies: [] }, steps: [
    { op: "hosts" }, { op: "list", args: { hostId: "all" } }, { op: "list", args: { hostId: "mac-studio" } }, { op: "boot", args: { deviceId: UDID, platform: "ios" } }, { op: "boot", args: { deviceId: UDID } }, { op: "frame", args: { deviceId: UDID, hostId: "mac-studio" } } ] },
  { name: "no peers object", platform: "linux", settings: { deviceSimulators: true }, exec: [], steps: [{ op: "forward", host: "mac-studio", action: "list", payload: {} }, { op: "list", args: { hostId: "mac-studio" } }, { op: "boot", args: { deviceId: UDID, hostId: "mac-studio" } }] },
  { name: "device panels", platform: "darwin", settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "list"], reply: ok(SIMCTL) }, { cmd: "xcrun", args: ["simctl", "boot", UDID], reply: ok() }, { cmd: "adb", args: ["devices", "-l"], reply: ok(ADB) }, { cmd: "emulator", args: ["-list-avds"], reply: ok(AVDS) }, ...NOSTUFF ], steps: [
    { op: "open", args: { chatId: "chat-1", botId: "bot-1" } }, { op: "open", args: { chatId: "chat-1", hostId: "node-mac", hostName: "Mac Studio", deviceId: "UDID-1", deviceName: "iPhone 16 Pro", platform: "ios" } },
    { op: "open", args: { chatId: "chat-1", hostId: "node-mac", hostName: "Mac Studio", deviceId: "UDID-1", deviceName: "iPhone 16 Pro", platform: "ios" } }, { op: "open", args: { chatId: "chat-1", deviceId: "UDID-1", deviceName: "Renamed ".repeat(10), hostName: "H".repeat(80) } },
    { op: "open", args: { chatId: "chat-1", query: "pixel" } }, { op: "open", args: { chatId: "chat-1", platform: "ios" } }, { op: "open", args: { chatId: "chat-1", platform: "ios", deviceId: UDID, boot: true } }, { op: "open", args: { chatId: "chat-1", platform: "bogus" } },
    { op: "open", args: { chatId: "chat-1", deviceId: "bad id" } }, { op: "open", args: { chatId: "nope" } }, { op: "open", args: {} }, { op: "open", args: { chatId: "chat-1", hostId: "all" } }, { op: "open", args: { chatId: "chat-1", hostId: "local", deviceId: UDID2 } },
    { op: "open", args: { chatId: "chat-1", hostId: "other", hostName: "", deviceId: "X1" } }, { op: "open", args: { chatId: "chat-2", query: "zzz" } }, { op: "open", args: { chatId: "chat-2" } }, { op: "open", args: { chatId: "chat-2", deviceId: "emulator-5554" } }, { op: "pane", chat: "chat-1" }, { op: "pane", chat: "chat-2" } ] },
  { name: "device panels beside paired computers", platform: "linux", settings: { deviceSimulators: true }, exec: [{ cmd: "adb", args: ["devices", "-l"], reply: ok(ADB) }], peers: peers(), steps: [
    { op: "open", args: { chatId: "chat-1" } }, { op: "open", args: { chatId: "chat-1", deviceId: UDID } }, { op: "open", args: { chatId: "chat-1", hostId: "local", deviceId: UDID, platform: "ios" } }, { op: "open", args: { chatId: "chat-1", query: "iphone" } }, { op: "open", args: { chatId: "chat-1", platform: "android" } },
    { op: "open", args: { chatId: "chat-1", hostId: "Mac Studio", deviceId: "x" } }, { op: "open", args: { chatId: "chat-1", hostId: "mac-studio", deviceId: UDID, boot: true } }, { op: "pane", chat: "chat-1" } ] },
  { name: "bot tools", platform: "linux", settings: { deviceSimulators: true, deviceSimulatorAgentControl: true }, exec: [{ cmd: "adb", args: ["devices", "-l"], reply: ok(ADB) }], peers: peers(), steps: [
    { op: "tool", name: "simulator_list", args: {} }, { op: "tool", name: "simulator_list", args: { hostId: "mac-studio" } }, { op: "tool", name: "simulator_screenshot", args: {} }, { op: "tool", name: "simulator_input", args: { action: { type: "tap", x: 0.5, y: 0.5 } } }, { op: "tool", name: "simulator_close", args: {} },
    { op: "tool", name: "simulator_open", args: {} }, { op: "pane", chat: "chat-1" }, { op: "tool", name: "simulator_screenshot", args: {} }, { op: "tool", name: "simulator_screenshot", args: { deviceId: UDID, hostId: "Mac Studio", platform: "ios", maxWidth: 400 } }, { op: "tool", name: "simulator_input", args: { action: { type: "tap", x: 0.5, y: 0.5 } } },
    { op: "tool", name: "simulator_input", args: { action: { type: "tap", x: 5, y: 0.5 } } }, { op: "tool", name: "simulator_input", args: { deviceId: UDID, action: { type: "key", key: "home" } } }, { op: "tool", name: "simulator_input", args: {} },
    { op: "tool", name: "simulator_open", args: { platform: "android", deviceName: "Mine" } }, { op: "pane", chat: "chat-1" }, { op: "tool", name: "simulator_open", args: { device: "nonexistent thing" } }, { op: "tool", name: "simulator_open", args: { deviceId: "emulator-9999", boot: false } },
    { op: "tool", name: "simulator_open", args: { platform: "bogus" } }, { op: "tool", name: "simulator_close", args: { platform: "bogus" } }, { op: "tool", name: "simulator_close", args: { shutdown: true } }, { op: "tool", name: "simulator_close", args: { deviceId: UDID } }, { op: "tool", name: "simulator_close", args: {} }, { op: "tool", name: "simulator_close", args: {} },
    { op: "tool", name: "simulator_screenshot", args: {} }, { op: "tool", name: "simulator_input", args: { action: { type: "tap", x: 0.5, y: 0.5 } } }, { op: "pane", chat: "chat-1" }, { op: "tool", name: "simulator_open", args: { deviceId: UDID, boot: false } }, { op: "tool", name: "simulator_open", args: { device: "iPhone", hostId: "nobody" } }, { op: "tool", name: "simulator_open", args: { platform: "ios", hostId: "local" } }, { op: "tool", name: "simulator_open", args: { device: "Pixel" } },
    { op: "stopTurn" }, { op: "tool", name: "simulator_list", args: {} }, { op: "tool", name: "simulator_close", args: {} } ] },
  { name: "bot tools on a mac without peers", platform: "darwin", settings: { deviceSimulators: true, deviceSimulatorAgentControl: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "list"], reply: ok(SIMCTL) }, { cmd: "xcrun", args: ["simctl", "boot", UDID], reply: ok() }, { cmd: "xcrun", startsWith: ["simctl", "io", UDID], reply: ok(), writesLast: b64(jpeg(390, 844)) }, { cmd: "adb", args: ["devices", "-l"], reply: ok("") }, ...NOSTUFF ], native: true, steps: [
    { op: "tool", name: "simulator_open", args: { platform: "ios", device: "pro" } }, { op: "pane", chat: "chat-1" }, { op: "tool", name: "simulator_screenshot", args: {} }, { op: "tool", name: "simulator_input", args: { action: { type: "tap", x: 0.5, y: 0.5 } } }, { op: "tool", name: "simulator_list", args: {} },
    { op: "tool", name: "simulator_open", args: { device: UDID2 } }, { op: "tool", name: "simulator_open", args: { device: "ZZZZZZZZ-2222-3333-4444-555555555555", platform: "ios" } }, { op: "tool", name: "simulator_close", args: { deviceId: UDID, shutdown: true } }, { op: "pane", chat: "chat-1" } ] },
  { name: "bot tools on linux ask for a mac", platform: "linux", settings: { deviceSimulators: true, deviceSimulatorAgentControl: true }, exec: [{ cmd: "adb", args: ["devices", "-l"], reply: ok("") }, { cmd: "emulator", args: ["-list-avds"], reply: ok("") }], steps: [
    { op: "tool", name: "simulator_open", args: { platform: "ios" } }, { op: "tool", name: "simulator_open", args: {} }, { op: "tool", name: "simulator_open", args: { device: "iPhone 16" } }, { op: "tool", name: "simulator_open", args: { device: UDID } } ] },
  { name: "node rpc", platform: "darwin", native: true, settings: { deviceSimulators: true }, exec: [
    { cmd: "xcrun", startsWith: ["simctl", "list"], reply: ok(SIMCTL) }, { cmd: "xcrun", args: ["simctl", "boot", UDID], reply: ok() }, { cmd: "xcrun", args: ["simctl", "shutdown", UDID], reply: ok() }, { cmd: "xcrun", startsWith: ["simctl", "io", UDID], reply: ok(), writesLast: b64(jpeg(390, 844)) },
    { cmd: "adb", args: ["devices", "-l"], reply: ok("") }, { cmd: "xcrun", args: ["simctl", "help"], reply: ok() }, { cmd: "adb", args: ["version"], reply: bad() }, { cmd: "emulator", args: ["-version"], reply: bad() }, ...NOSTUFF ], nodeName: "My Mac", steps: [
    { op: "nodeRpc", args: { action: "list" } }, { op: "nodeRpc", args: { action: " boot ", deviceId: UDID, platform: "ios" } }, { op: "nodeRpc", args: { action: "shutdown", deviceId: UDID } }, { op: "nodeRpc", args: { action: "frame", deviceId: UDID, maxWidth: 500, quality: 50 } },
    { op: "nodeRpc", args: { action: "frame", deviceId: UDID, maxWidth: null } }, { op: "nodeRpc", args: { action: "input", deviceId: UDID, input: { kind: "key", key: "home" } } }, { op: "nodeRpc", args: { action: "input", deviceId: UDID, actionPayload: { kind: "tap", x: 0.5, y: 0.5 } } },
    { op: "nodeRpc", args: { action: "input", deviceId: UDID, data: { kind: "text", text: "x" } } }, { op: "nodeRpc", args: { action: "input", deviceId: UDID, event: { kind: "key", key: "lock" } } }, { op: "nodeRpc", args: { action: "input", deviceId: UDID } },
    { op: "nodeRpc", args: { action: "status" } }, { op: "nodeRpc", args: { action: "nonsense" } }, { op: "nodeRpc", args: {} }, { op: "nodeRpc", args: { action: null } }, { op: "nodeRpc", args: { action: 5 } }, { op: "nodeRpc", args: { action: "boot" } }, { op: "nodeRpc", args: { action: "boot", deviceId: "bad id" } },
    { op: "nodeCaps" }, { op: "probe" }, { op: "nodeCaps" } ] },
];

function makeStandIns(spec) {
  const log = [];
  const rules = spec.exec ?? [];
  const exec = async (cmd, args, options = {}) => {
    const name = basename(cmd) === "ffmpeg" ? "ffmpeg" : cmd;
    log.push({ run: name, args, timeout: options.timeout, buffer: options.encoding === "buffer" || undefined, env: options.env ? Object.keys(options.env).includes("PATH") : undefined });
    const rule = rules.find((r) => r.cmd === name && (r.args ? JSON.stringify(r.args) === JSON.stringify(args) : true) && (r.startsWith ? r.startsWith.every((v, i) => args[i] === v) : true));
    if (!rule) return { code: 1, stdout: "", stderr: "", missing: true };
    if (rule.writesLast !== undefined) writeFileSync(args.at(-1), Buffer.concat([Buffer.from(rule.writesLast, "base64"), Buffer.alloc(rule.pad ?? 0)]));
    if (rule.writesAfter) writeFileSync(args[args.indexOf(rule.writesAfter) + 1], Buffer.from(rule.writesBase64, "base64"));
    const reply = { ...rule.reply };
    if (rule.stdoutBase64 !== undefined) reply.stdout = Buffer.concat([Buffer.from(rule.stdoutBase64, "base64"), Buffer.alloc(rule.pad ?? 0)]);
    else if (options.encoding === "buffer") reply.stdout = Buffer.from(reply.stdout ?? "");
    return reply;
  };
  const spawn = (cmd, args) => {
    log.push({ spawn: cmd, args });
    return { unref() {}, once() {}, killed: false, kill() {} };
  };
  let hids = 0;
  const loadSimNative = spec.native === true
    ? () => {
        return {
          SimHID: class {
            constructor(udid) { this.udid = udid; log.push({ native: "new", udid }); }
            async setScreen(screen) { log.push({ native: "setScreen", screen }); }
            async touch(phase, x, y, w, h, finger) { log.push({ native: "touch", phase, x, y, w, h, finger }); }
            async key(phase, usage) { log.push({ native: "key", phase, usage }); }
            async button(name) { log.push({ native: "button", name }); }
            async buttonHid(page, usage, phase) { log.push({ native: "buttonHid", page, usage, phase }); }
            async orientation(value) { log.push({ native: "orientation", value }); }
          },
          axTypeKeyboardCharacter: async (udid, ch) => { log.push({ native: "ax", udid, ch }); },
        };
      }
    : undefined;
  void hids;
  return { log, exec, spawn, loadSimNative };
}

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const normal = (value, tmp) => JSON.parse(JSON.stringify(value, (key, v) => {
  if (typeof v !== "string") return v;
  if (UUID4.test(v)) return "<uuid>";
  return v.replaceAll(tmp, "<tmp>").replace(/\S*?\/botkins-sim-(frame|sips)-[A-Za-z0-9]+/g, "<os-tmp>/botkins-sim-$1-X").replace(/\/Users\/[^/]+/g, "<home>");
}));

for (const spec of scenarios) {
  const dir = mkdtempSync(join(tmpdir(), "bk-sim-gen-"));
  const toolsRoot = join(dir, "tools", "simulators");
  mkdirSync(toolsRoot, { recursive: true });
  if (spec.agentDevice) {
    mkdirSync(join(toolsRoot, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(toolsRoot, "node_modules", ".bin", "agent-device"), "");
  }
  // A helper that cannot be loaded is a file that is not a library: Node says why itself.
  if (spec.native === "fail") writeFileSync(join(dir, "none.node"), "not a library");
  const { log, exec, spawn, loadSimNative } = makeStandIns(spec);
  const chats = new Map([["chat-1", { id: "chat-1", botId: "bot-1", title: "T", messages: [] }], ["chat-2", { id: "chat-2", botId: "bot-2", title: "U", messages: [] }]]);
  const peerLog = [];
  const p = spec.peers;
  const teamworkPeers = p
    ? {
        available: () => p.available,
        hosts: async () => { peerLog.push({ hosts: true }); return p.hosts; },
        call: async (host, operation, payload) => {
          peerLog.push({ host, operation, payload });
          const rule = p.replies.find((r) => r.host === host && r.operation === operation && (!r.action || r.action === payload?.action));
          if (!rule) throw new Error(`Unexpected ${operation} ${payload?.action} on ${host}`);
          if (rule.error) throw new Error(rule.error);
          return JSON.parse(JSON.stringify(rule.reply));
        },
      }
    : null;
  const ws = { dir, state: { settings: { ...defaultSettings, ...spec.settings } }, chat: (id) => { const chat = chats.get(id); if (!chat) throw new Error("Unknown chat"); return chat; }, save() {}, active: new Map(), teamworkPeers, nodeHost: spec.nodeName ? { name: spec.nodeName } : null, closing: false };
  ws.sidepane = new SidePane(ws);
  const sims = new DeviceSimulators(ws, { platform: spec.platform, exec, spawn, loadSimNative, toolsRoot, bundledTouch: join(dir, "none.node"), fetch: async () => { throw new Error("no network"); } });
  const task = { stopped: false };
  ws.active.set("chat-1", task);
  const steps = [];
  const toolsFor = (step) => {
    const chat = { ...ws.chat("chat-1"), ...(step.chat ?? {}) };
    return sims.tools({ id: "bot-1", name: "Glory" }, chat, { id: "run-1", ...(step.run ?? {}) }, task, step.catalog ? { catalog: true } : undefined);
  };
  for (const step of spec.steps) {
    const before = log.length;
    const beforePeers = peerLog.length;
    const call = async () => {
      switch (step.op) {
        case "enabled": return [sims.enabled(), sims.agentControlEnabled()];
        case "setting": ws.state.settings[step.key] = step.value; return;
        case "list": return sims.list(step.args);
        case "hosts": return sims.hosts();
        case "boot": return sims.boot(step.args);
        case "shutdown": return sims.shutdown(step.args);
        case "frame": return sims.frame(step.args);
        case "input": return sims.input(step.args);
        case "release": return sims.releaseTouches();
        case "open": return sims.openInChat(step.args);
        case "nodeRpc": return sims.handleNodeRpc(step.args);
        case "probe": return sims.probeEnvironment(step.force);
        case "status": return sims.status({ force: step.force });
        case "toolchain": return sims.toolchainInfo();
        case "resolveDevice": return sims.resolveDevice(step.args);
        case "forward": return sims.forwardToNode(step.host, step.action, step.payload);
        case "stopTurn": task.stopped = true; return;
        case "pane": { const pane = ws.chat(step.chat).pane; return pane ?? null; }
        case "nodeCaps": return { operations: sims.enabled() ? ["simulator.list", "simulator.boot", "simulator.shutdown", "simulator.frame", "simulator.input"] : [], envCache: sims.envCache?.value ?? null };
        case "tools": return toolsFor(step).map((t) => t.name);
        case "catalog": return toolsFor({ ...step, catalog: true }).map((t) => ({ name: t.name, family: t.family, description: t.description, parameters: t.parameters, skipPermission: t.skipPermission, defer: t.defer }));
        case "tool": {
          const tool = toolsFor(step).find((t) => t.name === step.name);
          if (!tool) throw new Error(`no tool ${step.name}`);
          const out = await tool.handler(step.args);
          return JSON.parse(out);
        }
        default: throw new Error(`unknown op ${step.op}`);
      }
    };
    const result = await recordAsync(call);
    steps.push({ ...step, ...result, log: log.slice(before), peers: peerLog.slice(beforePeers) });
  }
  await sims.releaseTouches();
  const out = normal({ spec: { ...spec, steps: undefined }, steps }, dir);
  // The clock is held, so times are exact; the paths of this machine are not part of the answer.
  golden.scenarios.push(out);
  rmSync(dir, { recursive: true, force: true });
}

mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden/simulators.json"), JSON.stringify(golden));
console.log(`wrote ${golden.validate.length} validate, ${golden.scenarios.reduce((n, s) => n + s.steps.length, 0)} scenario steps`);
