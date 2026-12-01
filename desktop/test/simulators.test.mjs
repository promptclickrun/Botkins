import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
