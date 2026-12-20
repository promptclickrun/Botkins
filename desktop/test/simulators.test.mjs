import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DeviceSimulators, validateSimulatorInput, parseSimctlDevices, parseAdbDevices, parseEmulatorAvds } from "../desktop/simulators.mjs";
import { SidePane } from "../desktop/sidepane.mjs";
import { defaultSettings } from "../desktop/preferences.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { TEAM_METHODS } from "../desktop/link/team.mjs";

function makeWorkspace(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-sim-test-"));
  const settings = { ...defaultSettings, ...overrides.settings };
  const chats = new Map();
  chats.set("chat-1", { id: "chat-1", botId: "bot-1", title: "Test chat", messages: [] });
  let saved = 0;
  const ws = {
    dir,
    state: { settings },
    chat: (id) => chats.get(id) ?? null,
    save: () => {
      saved += 1;
    },
    emit: () => {},
    active: new Map(),
    runningOf: () => null,
    teamworkPeers: overrides.teamworkPeers ?? null,
    nodeHost: overrides.nodeHost ?? null,
    _saved: () => saved,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  ws.sidepane = new SidePane(ws);
  return ws;
}

test("deviceSimulators and deviceSimulatorAgentControl default to false and gate operations", async () => {
  const ws = makeWorkspace();
  try {
    assert.equal(ws.state.settings.deviceSimulators, false);
    assert.equal(ws.state.settings.deviceSimulatorAgentControl, false);
    const sims = new DeviceSimulators(ws, {
      probe: async () => ({ platform: "linux", arch: "x64", ios: { available: false, reason: "macOS only" }, android: { available: false, reason: "no adb", avds: [] }, ffmpeg: false }),
    });
    assert.equal(sims.enabled(), false);
    assert.equal(sims.agentControlEnabled(), false);
    assert.deepEqual(sims.tools({ chatId: "chat-1", botId: "bot-1" }), []);
    await assert.rejects(() => sims.list({ hostId: "local" }), /disabled/i);
  } finally {
    ws.cleanup();
  }
});

test("a packaged Mac can control a simulator without npm, and closing releases its contact", async (t) => {
  const ws = makeWorkspace({ settings: { deviceSimulators: true } });
  t.after(ws.cleanup);
  const bundledTouch = join(ws.dir, "helper.cjs");
  writeFileSync(bundledTouch, `exports.SimHID = class {
    setScreen() {}
    touch(phase) { this.phase = phase; }
  };`);
  const sims = new DeviceSimulators(ws, { platform: "darwin", bundledTouch });
  assert.equal(sims.toolchainInfo().installed, false);
  assert.equal(sims.iosControls().inputMode, "touch");
  const deviceId = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";
  await sims.input({ hostId: "local", deviceId, platform: "ios", action: { kind: "touch", phase: "begin", gestureId: "a", x: 0.5, y: 0.5 } });
  const { hid } = sims.simHids.get(deviceId);
  assert.equal(hid.phase, "begin");
  ws.state.settings.deviceSimulators = false;
  await sims.close();
  assert.equal(hid.phase, "end");
});

test("bot simulator tools are offered only in attended owner chats when both toggles are enabled", () => {
  const ws = makeWorkspace({ settings: { deviceSimulators: true, deviceSimulatorAgentControl: true } });
  try {
    const sims = new DeviceSimulators(ws);
    const bot = { id: "bot-1", name: "Glory" };
    const chat = ws.chat("chat-1");
    const run = { id: "run-1" };
    const ownerTools = sims.tools(bot, chat, run, {});
    assert.deepEqual(ownerTools.map((t) => t.name), [
      "simulator_list",
      "simulator_open",
      "simulator_screenshot",
      "simulator_input",
      "simulator_close",
    ]);
    // Unattended (routine, task, panel refresh) or helper turns must receive zero simulator tools.
    assert.deepEqual(sims.tools(bot, { ...chat, helper: true }, run, {}), []);
    assert.deepEqual(sims.tools(bot, chat, { ...run, scheduleId: "sched-1" }, {}), []);
    assert.deepEqual(sims.tools(bot, chat, { ...run, taskId: "task-1" }, {}), []);
    assert.deepEqual(sims.tools(bot, chat, { ...run, panelId: "panel-1" }, {}), []);
    // Turning off agentControl hides bot tools while keeping user simulator viewing enabled.
    ws.state.settings.deviceSimulatorAgentControl = false;
    assert.equal(sims.enabled(), true);
    assert.deepEqual(sims.tools(bot, chat, run, {}), []);
  } finally {
    ws.cleanup();
  }
});

test("validateSimulatorInput validates coordinates, swipe duration, text length, and hardware keys", () => {
  assert.deepEqual(validateSimulatorInput({ kind: "tap", x: 0.5, y: 0.25 }), { kind: "tap", type: "tap", x: 0.5, y: 0.25 });
  assert.deepEqual(validateSimulatorInput({ kind: "swipe", x1: 0.1, y1: 0.8, x2: 0.1, y2: 0.2, durationMs: 300 }), {
    kind: "swipe",
    type: "swipe",
    x1: 0.1,
    y1: 0.8,
    x2: 0.1,
    y2: 0.2,
    durationMs: 300,
  });
  assert.deepEqual(validateSimulatorInput({ kind: "text", text: "hello" }), { kind: "text", type: "text", text: "hello" });
  assert.deepEqual(validateSimulatorInput({ kind: "key", key: "HOME" }), { kind: "key", type: "key", key: "home" });
  assert.throws(() => validateSimulatorInput({ kind: "tap", x: 1.2, y: 0.5 }), /between 0 and 1/);
  assert.throws(() => validateSimulatorInput({ kind: "key", key: "power_destroy" }), /Unsupported hardware key/);
  assert.throws(() => validateSimulatorInput({ kind: "text", text: "a".repeat(2000) }), /Text input/);
  assert.throws(() => validateSimulatorInput({ kind: "shell" }), /Unsupported simulator input kind/);
});

test("openInChat creates and reuses a device panel with optional deviceId", async () => {
  const ws = makeWorkspace({ settings: { deviceSimulators: true } });
  try {
    const sims = new DeviceSimulators(ws);
    const picker = await sims.openInChat({ chatId: "chat-1", botId: "bot-1" });
    assert.equal(picker.panel.kind, "device");
    assert.equal(picker.panel.title, "Simulator");
    assert.equal(picker.panel.hostId, "local");

    const opened = await sims.openInChat({
      chatId: "chat-1",
      botId: "bot-1",
      hostId: "node-mac",
      hostName: "Mac Studio",
      deviceId: "UDID-1",
      deviceName: "iPhone 16 Pro",
      platform: "ios",
    });
    assert.equal(opened.panel.kind, "device");
    assert.equal(opened.panel.deviceId, "UDID-1");
    assert.equal(opened.panel.platform, "ios");
    assert.equal(opened.panel.hostName, "Mac Studio");

    // Reopening the same device reuses the existing panel instead of duplicating tabs.
    const again = await sims.openInChat({
      chatId: "chat-1",
      botId: "bot-1",
      hostId: "node-mac",
      hostName: "Mac Studio",
      deviceId: "UDID-1",
      deviceName: "iPhone 16 Pro",
      platform: "ios",
    });
    assert.equal(again.panel.id, opened.panel.id);
    assert.equal(ws.chat("chat-1").pane.panels.length, 2);
  } finally {
    ws.cleanup();
  }
});

test("Node Host simulator.rpc forwards to paired peers and handleNodeRpc enforces enabled state", async () => {
  const forwarded = [];
  const ws = makeWorkspace({
    settings: { deviceSimulators: true },
    teamworkPeers: {
      list: () => [{ id: "mac-studio", name: "Mac Studio", status: "online", capabilities: { simulators: { ios: true, android: false } } }],
      call: async (hostId, operation, payload) => {
        forwarded.push({ hostId, operation, payload });
        return { hostName: "Mac Studio", devices: [{ id: "SIM-1", name: "iPhone 16", platform: "ios", state: "booted" }] };
      },
    },
  });
  try {
    const sims = new DeviceSimulators(ws, {
      probe: async () => ({ platform: "linux", arch: "x64", ios: { available: false, reason: "macOS only" }, android: { available: false, reason: "no adb", avds: [] }, ffmpeg: false }),
    });
    const res = await sims.list({ hostId: "mac-studio" });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].operation, "simulator.rpc");
    assert.equal(forwarded[0].payload.action, "list");
    assert.equal(res.devices.length, 1);
    assert.equal(res.devices[0].hostId, "mac-studio");
    assert.equal(res.devices[0].local, false);

    // On a node where simulators are disabled, handleNodeRpc refuses.
    ws.state.settings.deviceSimulators = false;
    await assert.rejects(() => sims.handleNodeRpc({ action: "list" }), /off|disabled/i);
  } finally {
    ws.cleanup();
  }
});

test("device parsers extract iOS simctl and Android adb devices accurately", () => {
  const ios = parseSimctlDevices(
    JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
          { udid: "A1", name: "iPhone 16", state: "Booted", isAvailable: true },
          { udid: "A2", name: "Old iPhone", state: "Shutdown", isAvailable: false },
        ],
      },
    }),
  );
  assert.equal(ios.length, 1);
  assert.equal(ios[0].id, "A1");
  assert.equal(ios[0].osVersion, "iOS 18.2");

  const adb = parseAdbDevices("List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_9\n");
  assert.equal(adb.length, 1);
  assert.equal(adb[0].state, "booted");
  const avds = parseEmulatorAvds("Pixel_9\nPixel_8_Pro\n");
  assert.deepEqual(avds.map((a) => a.id), ["Pixel_9", "Pixel_8_Pro"]);
  assert.equal(avds[0].state, "shutdown");
});

test("Link protocol registers all 9 simulators.* methods as owner-only with strict validation and matching mobile mirror", () => {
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
    assert.ok(REMOTE_METHODS.has(m), `${m} must be in REMOTE_METHODS`);
    assert.equal(TEAM_METHODS[m], "owner", `${m} must be strictly owner-only`);
  }
  assert.deepEqual(remoteArgs("simulators.list", [{ hostId: "all" }]), [{ hostId: "all" }]);
  assert.deepEqual(remoteArgs("simulators.input", [{ deviceId: "A1", action: { kind: "tap", x: 0.5, y: 0.5 } }]), [
    { deviceId: "A1", action: { kind: "tap", x: 0.5, y: 0.5 } },
  ]);
  assert.throws(() => remoteArgs("simulators.input", [{ deviceId: "A1", action: { kind: "tap", x: 2, y: 0.5 } }]), /between 0 and 1/);
  assert.throws(() => remoteArgs("simulators.boot", [{}]), /Choose a simulator/);

  // Verify mirror parity between desktop/desktop/link and mobile/link-host
  for (const file of ["methods.mjs", "team.mjs"]) {
    const desk = readFileSync(new URL(`../desktop/link/${file}`, import.meta.url), "utf8");
    const mob = readFileSync(new URL(`../../mobile/link-host/${file}`, import.meta.url), "utf8");
    assert.equal(desk, mob, `${file} mirror must match mobile/link-host/${file}`);
  }
});

// Minimal valid JPEG (>= 24 bytes) with a SOF0 header declaring width x height dimensions.
function makeTestJpeg(width = 390, height = 844) {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(16, 2);
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(9, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3;
  sof0[10] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

test("Bug 1 regression: iOS frame() writes to a temp file (never '-'), cleans up, and returns data", async () => {
  const ws = makeWorkspace({ settings: { deviceSimulators: true } });
  const sampleJpeg = makeTestJpeg(390, 844);
  const capturedPaths = [];
  let failNext = false;

  try {
    const sims = new DeviceSimulators(ws, {
      platform: "darwin",
      exec: async (cmd, args) => {
        if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "io") {
          const outPath = args[args.length - 1];
          assert.notEqual(outPath, "-", "simctl io screenshot must not pass '-' as output path");
          assert.ok(outPath.startsWith(tmpdir()), "screenshot output path must be inside os.tmpdir()");
          capturedPaths.push(outPath);
          if (failNext) {
            return { code: 1, stdout: "", stderr: "simctl capture failed" };
          }
          writeFileSync(outPath, sampleJpeg);
          return { code: 0, stdout: `Wrote screenshot to: ${outPath}\n`, stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    });

    const frame = await sims.frame({
      hostId: "local",
      deviceId: "28A56F1A-53DB-4918-958C-4F9D9D9E29A7",
      platform: "ios",
    });

    assert.equal(capturedPaths.length, 1);
    assert.equal(existsSync(dirname(capturedPaths[0])), false, "temp capture directory must be cleaned up after success");
    assert.equal(frame.mime, "image/jpeg");
    assert.equal(frame.width, 390);
    assert.equal(frame.height, 844);
    assert.equal(frame.bytes, sampleJpeg.length);
    assert.equal(frame.data, sampleJpeg.toString("base64"));
    assert.equal(frame.dataBase64, undefined);
    assert.equal(frame.inputMode, "unavailable");
    assert.match(frame.inputError, /Mac/);

    // Temp dir must also be cleaned up when simctl fails.
    failNext = true;
    await assert.rejects(
      () => sims.frame({ hostId: "local", deviceId: "28A56F1A-53DB-4918-958C-4F9D9D9E29A7", platform: "ios" }),
      /simctl capture failed/,
    );
    assert.equal(capturedPaths.length, 2);
    assert.equal(existsSync(dirname(capturedPaths[1])), false, "temp capture directory must be cleaned up after failure");
  } finally {
    ws.cleanup();
  }
});

test("Bug 2 regression: remote input() and forwardToNode() never overwrite RPC action and round-trip into handleNodeRpc", async () => {
  const sentPayloads = [];
  const remoteSimCalls = [];
  const sampleJpeg = makeTestJpeg(390, 844);

  const remoteWs = makeWorkspace({ settings: { deviceSimulators: true } });
  const localWs = makeWorkspace({
    settings: { deviceSimulators: true },
    teamworkPeers: {
      call: async (hostId, operation, payload) => {
        sentPayloads.push({ hostId, operation, payload });
        return remoteSims.handleNodeRpc(payload);
      },
    },
  });

  const remoteSims = new DeviceSimulators(remoteWs, {
    platform: "darwin",
    exec: async (cmd, args) => {
      remoteSimCalls.push({ cmd, args });
      if (cmd === "xcrun" && args[1] === "io") {
        writeFileSync(args[args.length - 1], sampleJpeg);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "xcrun" && (args[1] === "boot" || args[1] === "shutdown")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
    loadSimNative: () => ({
      SimHID: class FakeSimHID {
        constructor(udid) {
          this.udid = udid;
          remoteSimCalls.push({ native: "new", udid });
        }
        async setScreen(screen) {
          remoteSimCalls.push({ native: "setScreen", screen });
          return true;
        }
        async touch(phase, x, y, w, h) {
          remoteSimCalls.push({ native: "touch", phase, x, y, w, h });
        }
        async button(name) {
          remoteSimCalls.push({ native: "button", name });
        }
        async buttonHid(page, usage, phase) {
          remoteSimCalls.push({ native: "buttonHid", page, usage, phase });
        }
        async key(phase, usage) {
          remoteSimCalls.push({ native: "key", phase, usage });
        }
        async orientation(value) {
          remoteSimCalls.push({ native: "orientation", value });
          return true;
        }
      },
    }),
  });

  const localSims = new DeviceSimulators(localWs, { platform: "linux" });
  const udid = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";

  try {
    // Verify forwardToNode cannot have its RPC action overwritten by payload.action.
    await assert.rejects(
      () => localSims.forwardToNode("mac-studio", "nonexistent_rpc", { action: { kind: "key", key: "home" } }),
      /Unknown simulator RPC action 'nonexistent_rpc'/,
    );
    assert.equal(sentPayloads[sentPayloads.length - 1].payload.action, "nonexistent_rpc");

    // Verify boot, shutdown, and frame forward clean RPC action strings without collision.
    await localSims.boot({ hostId: "mac-studio", deviceId: udid, platform: "ios" });
    assert.equal(sentPayloads[sentPayloads.length - 1].payload.action, "boot");

    await localSims.shutdown({ hostId: "mac-studio", deviceId: udid, platform: "ios" });
    assert.equal(sentPayloads[sentPayloads.length - 1].payload.action, "shutdown");

    const frame = await localSims.frame({ hostId: "mac-studio", deviceId: udid, platform: "ios" });
    assert.equal(sentPayloads[sentPayloads.length - 1].payload.action, "frame");
    assert.equal(frame.data, sampleJpeg.toString("base64"));

    assert.equal(frame.inputMode, "touch");
    // Preserve the RPC action while forwarding the contact through the paired computer.
    const actions = [
      ...["begin", "move", "end"].map(phase => ({ kind: "touch", gestureId: "drag", phase, x: 0.2, y: 0.3 })),
      { kind: "tap", x: 0.5, y: 0.5 },
      { kind: "swipe", x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 80 },
      { kind: "text", text: "Hi!" },
      { kind: "key", key: "home" },
      { kind: "key", key: "lock" },
    ];
    for (const action of actions) {
      const res = await localSims.input({ hostId: "mac-studio", deviceId: udid, platform: "ios", action });
      assert.equal(res.ok, true);
      const last = sentPayloads[sentPayloads.length - 1];
      assert.equal(last.operation, "simulator.rpc");
      assert.equal(last.payload.action, "input", `RPC action must remain 'input' for ${action.kind}`);
      assert.equal(last.payload.input.kind, action.kind);
    }

    assert.ok(remoteSimCalls.some((c) => c.native === "touch" && c.phase === "begin"));
    assert.ok(remoteSimCalls.some((c) => c.native === "touch" && c.phase === "move"));
    assert.ok(remoteSimCalls.some((c) => c.native === "touch" && c.phase === "end"));
    assert.ok(remoteSimCalls.some((c) => c.native === "key" && c.usage === 0x0b)); // 'h'/'H'
    assert.ok(remoteSimCalls.some((c) => c.native === "button" && c.name === "home"));
    assert.ok(remoteSimCalls.some((c) => c.native === "button" && c.name === "lock"));
  } finally {
    localWs.cleanup();
    remoteWs.cleanup();
  }
});

test("multi-hop auto-resolution: Linux host routes omitted, friendly, or stale local hostId to paired Mac Node Host and tools default to active chat panel", async () => {
  const sampleJpeg = makeTestJpeg(390, 844);
  const forwarded = [];
  const udid = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";
  let remoteBooted = false;

  const ws = makeWorkspace({
    settings: { deviceSimulators: true, deviceSimulatorAgentControl: true },
    teamworkPeers: {
      available: () => true,
      hosts: async () => [{ serverId: "mac-studio", name: "Mac Studio" }],
      call: async (hostId, operation, payload) => {
        forwarded.push({ hostId, operation, payload });
        if (operation === "capabilities") {
          return {
            simulators: { enabled: true, platform: "darwin", ios: true, android: false },
            operations: ["simulator.list"],
          };
        }
        if (payload.action === "list") {
          return {
            hostName: "Mac Studio",
            devices: [
              { id: udid, name: "iPhone 16 Pro", platform: "ios", state: remoteBooted ? "booted" : "shutdown", osVersion: "iOS 18.2" },
            ],
          };
        }
        if (payload.action === "boot") {
          remoteBooted = true;
          return { ok: true, hostId: "local", deviceId: payload.deviceId, platform: "ios", state: "booted" };
        }
        if (payload.action === "shutdown") {
          remoteBooted = false;
          return { ok: true, hostId: "local", deviceId: payload.deviceId, platform: "ios", state: "shutdown" };
        }
        if (payload.action === "frame") {
          return {
            hostId: "local",
            deviceId: payload.deviceId,
            platform: "ios",
            mime: "image/jpeg",
            width: 390,
            height: 844,
            bytes: sampleJpeg.length,
            ts: Date.now(),
            data: sampleJpeg.toString("base64"),
          };
        }
        if (payload.action === "input") {
          return { ok: true, hostId: "local", deviceId: payload.deviceId, action: payload.input };
        }
        throw new Error(`Unexpected action ${payload.action}`);
      },
    },
  });

  try {
    const sims = new DeviceSimulators(ws, {
      platform: "linux",
      exec: async () => ({ code: 1, stdout: "", stderr: "", missing: true }),
      probe: async () => ({
        platform: "linux",
        arch: "x64",
        ios: { available: false, reason: "iOS Simulators require macOS." },
        android: { available: false, reason: "no adb", avds: [] },
        ffmpeg: false,
      }),
    });

    // 1. Opening a bare picker when paired peers exist defaults hostId to "all" (not "local").
    const picker = await sims.openInChat({ chatId: "chat-1", botId: "bot-1" });
    assert.equal(picker.panel.hostId, "all");

    // 2. Agent tool `simulator_open` works with zero arguments, auto-picks the Mac iOS simulator, boots it, and saves the real Node Host ID on the panel.
    const task = { stopped: false };
    ws.active.set("chat-1", task);
    const tools = Object.fromEntries(sims.tools({ id: "bot-1", name: "Glory" }, ws.chat("chat-1"), { id: "run-1" }, task).map((t) => [t.name, t]));
    const opened = JSON.parse(await tools.simulator_open.handler({}));
    assert.equal(opened.opened, false, "the panel waits as a tab; the pane never opens by itself");
    assert.equal(opened.hostId, "mac-studio");
    assert.equal(opened.hostName, "Mac Studio");
    assert.equal(opened.deviceId, udid);
    assert.equal(opened.platform, "ios");
    assert.equal(remoteBooted, true);

    // 3. Stale `hostId: "local"` on frame() or input() auto-resolves to the paired Mac Node Host instead of throwing "iOS Simulators require macOS.".
    const staleFrame = await sims.frame({ hostId: "local", deviceId: udid, platform: "ios" });
    assert.equal(staleFrame.hostId, "mac-studio");
    assert.equal(staleFrame.data, sampleJpeg.toString("base64"));

    // 4. Friendly host name ("Mac Studio") resolves to the peer's serverId.
    const byFriendly = await sims.list({ hostId: "Mac Studio" });
    assert.equal(byFriendly.devices.length, 1);
    assert.equal(byFriendly.devices[0].hostId, "mac-studio");

    // 5. `simulator_screenshot`, `simulator_input`, and `simulator_close` work with omitted deviceId/hostId using the chat's active device panel.
    const shot = JSON.parse(await tools.simulator_screenshot.handler({}));
    assert.equal(shot.hostId, "mac-studio");
    assert.equal(shot.deviceId, udid);

    const tapped = JSON.parse(await tools.simulator_input.handler({ action: { type: "tap", x: 0.5, y: 0.5 } }));
    assert.equal(tapped.ok, true);
    assert.equal(tapped.hostId, "mac-studio");

    const closed = JSON.parse(await tools.simulator_close.handler({ shutdown: true }));
    assert.equal(closed.closed, true);
    assert.equal(closed.shutdown, true);
    assert.equal(closed.hostId, "mac-studio");
    assert.equal(remoteBooted, false);
  } finally {
    ws.cleanup();
  }
});
