// Live iOS Simulator and Android Emulator management for Botkins.
//
// Design:
// - Off by default (`settings.deviceSimulators === false`). Agent tools require a second opt-in
//   switch (`settings.deviceSimulatorAgentControl === true`) and are NEVER exposed in member chats
//   or unattended runs (routines, scheduled tasks, helpers, panel refreshes).
// - Uses pinned MIT-licensed packages (`expo-device-hub@0.26.1`, `agent-device@0.21.41`) installed
//   on demand into `<data>/tools/simulators/`, plus graceful native fallback via `xcrun simctl`,
//   `adb`, and `emulator` so discovery/control works even before the optional toolchain is installed.
// - Loopback-only hub: binds 127.0.0.1 on an ephemeral OS port with a per-launch random bearer token.
// - Zero extra relay infrastructure: frames are size-bounded (<= 512 KiB) and travel over Botkins'
//   existing encrypted Link WebSocket (desktop/phone) and encrypted teamwork peer channel (Node Hosts).
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "./providers/provider.mjs";

export const SIMULATOR_TOOL_VERSIONS = Object.freeze({
  "expo-device-hub": "0.26.1",
  "agent-device": "0.21.41",
});
export const SIMULATOR_TOOL_LICENSE = "MIT";
export const LOCAL_HOST_ID = "local";
export const SIMULATOR_MAX_FRAME_BYTES = 512 * 1024;
export const SIMULATOR_HARDWARE_KEYS = Object.freeze([
  "home",
  "back",
  "recents",
  "power",
  "lock",
  "volume_up",
  "volume_down",
  "enter",
  "backspace",
  "rotate",
]);

const ENV_PROBE_TTL_MS = 30_000;
const HUB_START_TIMEOUT_MS = 15_000;
const DEFAULT_FRAME_MAX_WIDTH = 720;
const DEFAULT_FRAME_QUALITY = 70;
const MAX_TEXT_LENGTH = 500;
const DEVICE_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

const clamp = (value, low, high, fallback) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback;

const cleanId = (value, label = "deviceId") => {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s || !DEVICE_ID_RE.test(s)) throw new Error(`Invalid ${label}.`);
  return s;
};

const cleanPlatform = (value) => {
  if (value === undefined || value === null || value === "") return undefined;
  const p = String(value).trim().toLowerCase();
  if (p !== "ios" && p !== "android") throw new Error("Platform must be 'ios' or 'android'.");
  return p;
};

const cleanHostId = (value) => {
  if (value === undefined || value === null || value === "") return LOCAL_HOST_ID;
  const h = String(value).trim();
  if (h === LOCAL_HOST_ID || h === "all") return h;
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(h)) throw new Error("Invalid simulator host ID.");
  return h;
};

/** Validates and normalizes an interactive simulator input action. */
export function validateSimulatorInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Simulator input action must be an object.");
  }
  const kind = String(raw.kind ?? raw.type ?? "").trim().toLowerCase();
  if (kind === "tap") {
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      throw new Error("Tap requires numeric x and y between 0 and 1.");
    }
    return { kind: "tap", type: "tap", x, y };
  }
  if (kind === "swipe") {
    const x1 = Number(raw.x1);
    const y1 = Number(raw.y1);
    const x2 = Number(raw.x2);
    const y2 = Number(raw.y2);
    if (![x1, y1, x2, y2].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
      throw new Error("Swipe requires numeric x1, y1, x2, y2 between 0 and 1.");
    }
    const durationMs = Math.round(clamp(Number(raw.durationMs), 50, 3000, 300));
    return {
      kind: "swipe",
      type: "swipe",
      x1,
      y1,
      x2,
      y2,
      durationMs,
    };
  }
  if (kind === "text") {
    if (typeof raw.text !== "string" || !raw.text.length) throw new Error("Text input cannot be empty.");
    if (raw.text.length > MAX_TEXT_LENGTH) throw new Error(`Text input must be at most ${MAX_TEXT_LENGTH} characters.`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw.text)) {
      throw new Error("Text input contains disallowed control characters.");
    }
    return { kind: "text", type: "text", text: raw.text };
  }
  if (kind === "key") {
    const key = String(raw.key ?? "").trim().toLowerCase();
    if (!SIMULATOR_HARDWARE_KEYS.includes(key)) {
      throw new Error(`Unsupported hardware key '${key}'.`);
    }
    return { kind: "key", type: "key", key };
  }
  throw new Error("Unsupported simulator input kind; must be tap, swipe, text, or key.");
}

/** Parses `xcrun simctl list devices available -j` output into normalized simulator entries. */
export function parseSimctlDevices(jsonText) {
  let parsed;
  try {
    parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  } catch {
    return [];
  }
  const byRuntime = parsed?.devices;
  if (!byRuntime || typeof byRuntime !== "object") return [];
  const devices = [];
  for (const [runtime, list] of Object.entries(byRuntime)) {
    if (!Array.isArray(list)) continue;
    // Runtime looks like "com.apple.CoreSimulator.SimRuntime.iOS-18-4"
    const match = /SimRuntime\.([A-Za-z]+)-([\d-]+)/.exec(runtime);
    const osFamily = match?.[1] || "iOS";
    if (!/^(iOS|tvOS|watchOS|xrOS|visionOS)$/i.test(osFamily)) continue;
    if (/watchOS|tvOS/i.test(osFamily)) continue;
    const osVersion = match ? `${osFamily} ${match[2].replace(/-/g, ".")}` : osFamily;
    for (const item of list) {
      if (!item || item.isAvailable === false || typeof item.udid !== "string") continue;
      const state = String(item.state ?? "").toLowerCase() === "booted" ? "booted" : "shutdown";
      devices.push({
        id: item.udid,
        udid: item.udid,
        name: String(item.name || "iOS Simulator"),
        platform: "ios",
        state,
        osVersion,
        model: String(item.deviceTypeIdentifier || "").split(".").pop() || String(item.name || ""),
        canStream: true,
      });
    }
  }
  return devices;
}

/** Parses `adb devices -l` output into running Android devices/emulators. */
export function parseAdbDevices(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const devices = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    const id = parts[0];
    const status = parts[1];
    if (!id || !status || status === "offline" || status === "unauthorized") continue;
    const kv = {};
    for (const part of parts.slice(2)) {
      const idx = part.indexOf(":");
      if (idx > 0) kv[part.slice(0, idx)] = part.slice(idx + 1);
    }
    const model = (kv.model || kv.device || id).replace(/_/g, " ");
    devices.push({
      id,
      udid: id,
      name: model,
      platform: "android",
      state: status === "device" ? "booted" : "shutdown",
      osVersion: "Android",
      model,
      isEmulator: id.startsWith("emulator-"),
      canStream: true,
    });
  }
  return devices;
}

/** Parses `emulator -list-avds` output into stopped/available Android AVD definitions. */
export function parseEmulatorAvds(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const avds = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("INFO") || line.startsWith("WARNING") || line.startsWith("ERROR")) continue;
    if (!DEVICE_ID_RE.test(line)) continue;
    avds.push({
      id: line,
      udid: line,
      name: line.replace(/_/g, " "),
      platform: "android",
      state: "shutdown",
      osVersion: "Android AVD",
      model: line,
      avdName: line,
      isEmulator: true,
      canStream: true,
    });
  }
  return avds;
}

function defaultExec(file, args, { timeout = 15_000, encoding = "utf8", maxBuffer = 8 * 1024 * 1024, env } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout, maxBuffer, encoding, windowsHide: true, ...(env ? { env } : {}) },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
          stderr: typeof stderr === "string" ? stderr : stderr ? stderr.toString("utf8") : "",
          missing: error?.code === "ENOENT",
          timedOut: Boolean(error?.killed),
        });
      },
    );
    child.stdin?.end();
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function resolveAndroidBinary(name, platform) {
  const ext = platform === "win32" ? ".exe" : "";
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  const candidates =
    name === "adb"
      ? [join(sdk, "platform-tools", "adb" + ext), "adb" + ext]
      : [join(sdk, "emulator", "emulator" + ext), "emulator" + ext];
  for (const candidate of candidates) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return name + ext;
}

function resolveFfmpegBinary(platform) {
  if (platform === "darwin") {
    for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
}

// US-QWERTY ASCII -> [USB HID Keyboard/Keypad usage code, shiftRequired].
const HID_SHIFT = 0xe1;
const HID_ASCII_MAP = Object.freeze({
  a: [0x04, false], b: [0x05, false], c: [0x06, false], d: [0x07, false], e: [0x08, false],
  f: [0x09, false], g: [0x0a, false], h: [0x0b, false], i: [0x0c, false], j: [0x0d, false],
  k: [0x0e, false], l: [0x0f, false], m: [0x10, false], n: [0x11, false], o: [0x12, false],
  p: [0x13, false], q: [0x14, false], r: [0x15, false], s: [0x16, false], t: [0x17, false],
  u: [0x18, false], v: [0x19, false], w: [0x1a, false], x: [0x1b, false], y: [0x1c, false],
  z: [0x1d, false],
  "1": [0x1e, false], "2": [0x1f, false], "3": [0x20, false], "4": [0x21, false], "5": [0x22, false],
  "6": [0x23, false], "7": [0x24, false], "8": [0x25, false], "9": [0x26, false], "0": [0x27, false],
  "!": [0x1e, true], "@": [0x1f, true], "#": [0x20, true], "$": [0x21, true], "%": [0x22, true],
  "^": [0x23, true], "&": [0x24, true], "*": [0x25, true], "(": [0x26, true], ")": [0x27, true],
  "\n": [0x28, false], "\r": [0x28, false], "\t": [0x2b, false], " ": [0x2c, false],
  "-": [0x2d, false], "_": [0x2d, true], "=": [0x2e, false], "+": [0x2e, true],
  "[": [0x2f, false], "{": [0x2f, true], "]": [0x30, false], "}": [0x30, true],
  "\\": [0x31, false], "|": [0x31, true], ";": [0x33, false], ":": [0x33, true],
  "'": [0x34, false], '"': [0x34, true], "`": [0x35, false], "~": [0x35, true],
  ",": [0x36, false], "<": [0x36, true], ".": [0x37, false], ">": [0x37, true],
  "/": [0x38, false], "?": [0x38, true],
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads dimensions of a PNG or JPEG buffer (0 if unrecognized). */
export function imageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return { width: 0, height: 0 };
  // PNG signature
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG SOF0/SOF2 scan
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}

export class DeviceSimulators {
  constructor(ws, options = {}) {
    this.ws = ws;
    this.platform = options.platform ?? process.platform;
    this.exec = options.exec ?? defaultExec;
    this.spawn = options.spawn ?? spawn;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.loadSimNative = options.loadSimNative ?? null;
    this.toolsRoot = options.toolsRoot ?? join(ws.dir, "tools", "simulators");
    this.hub = null; // { child, port, token, baseUrl }
    this.hubStarting = null;
    this.installing = null;
    this.lastInstallError = "";
    this.envCache = null;
    this.lastDimensions = new Map(); // deviceId -> { width, height }
    this.simNative = undefined;
    this.simHids = new Map(); // deviceId -> { hid, orientation }
  }

  enabled() {
    return this.ws.state.settings?.deviceSimulators === true;
  }

  agentControlEnabled() {
    return this.enabled() && this.ws.state.settings?.deviceSimulatorAgentControl === true;
  }

  toolchainInfo() {
    const binDir = join(this.toolsRoot, "node_modules", ".bin");
    const ext = this.platform === "win32" ? ".cmd" : "";
    const hubPkg = join(this.toolsRoot, "node_modules", "expo-device-hub", "package.json");
    const agentBin = join(binDir, "agent-device" + ext);
    const hubBin = join(binDir, "expo-device-hub" + ext);
    const versionsPath = join(this.toolsRoot, "versions.json");
    let installedVersions = null;
    if (existsSync(versionsPath)) {
      try {
        installedVersions = JSON.parse(readFileSync(versionsPath, "utf8"));
      } catch {
        installedVersions = null;
      }
    }
    const hubInstalled = existsSync(hubPkg) || existsSync(hubBin);
    const agentInstalled = existsSync(agentBin);
    return {
      installed: hubInstalled && agentInstalled,
      installing: Boolean(this.installing),
      root: this.toolsRoot,
      hubBin: hubInstalled ? hubBin : null,
      agentDeviceBin: agentInstalled ? agentBin : null,
      pinned: { ...SIMULATOR_TOOL_VERSIONS },
      installedVersions,
      license: SIMULATOR_TOOL_LICENSE,
      error: this.lastInstallError || undefined,
    };
  }

  async probeEnvironment(force = false) {
    const now = Date.now();
    if (!force && this.envCache && now - this.envCache.at < ENV_PROBE_TTL_MS) {
      return this.envCache.value;
    }
    const [xcrun, adb, emulator, ffmpeg] = await Promise.all([
      this.platform === "darwin" ? this.exec("xcrun", ["simctl", "help"], { timeout: 4000 }) : Promise.resolve({ code: 1, missing: true }),
      this.exec(resolveAndroidBinary("adb", this.platform), ["version"], { timeout: 4000 }),
      this.exec(resolveAndroidBinary("emulator", this.platform), ["-version"], { timeout: 4000 }),
      this.exec(resolveFfmpegBinary(this.platform), ["-version"], { timeout: 4000 }),
    ]);
    const value = {
      ios: this.platform === "darwin" && xcrun.code === 0,
      android: adb.code === 0,
      emulator: emulator.code === 0,
      ffmpeg: ffmpeg.code === 0,
    };
    this.envCache = { at: now, value };
    return value;
  }

  async status({ force = false } = {}) {
    const capabilities = await this.probeEnvironment(force);
    const toolchain = this.toolchainInfo();
    return {
      enabled: this.enabled(),
      agentControl: this.agentControlEnabled(),
      platform: this.platform,
      capabilities,
      toolchain,
      hubRunning: Boolean(this.hub && !this.hub.child.killed),
    };
  }

  async installToolchain() {
    if (this.installing) return this.installing;
    this.lastInstallError = "";
    const run = (async () => {
      const parent = join(this.toolsRoot, "..");
      mkdirSync(parent, { recursive: true });
      const stageDir = join(parent, `.simulators-stage-${randomUUID().slice(0, 8)}`);
      mkdirSync(stageDir, { recursive: true });
      try {
        writeFileSync(
          join(stageDir, "package.json"),
          JSON.stringify({ name: "botkins-simulators-toolchain", private: true }, null, 2),
        );
        const npmCmd = this.platform === "win32" ? "npm.cmd" : "npm";
        const specs = Object.entries(SIMULATOR_TOOL_VERSIONS).map(([pkg, ver]) => `${pkg}@${ver}`);
        const res = await this.exec(
          npmCmd,
          ["install", "--no-audit", "--no-fund", "--omit=dev", "--prefix", stageDir, ...specs],
          { timeout: 180_000 },
        );
        if (res.code !== 0) {
          const detail = (res.stderr || res.stdout || "npm install failed").trim().slice(0, 400);
          throw new Error(`Could not install simulator toolchain: ${detail}`);
        }
        writeFileSync(
          join(stageDir, "versions.json"),
          JSON.stringify({ ...SIMULATOR_TOOL_VERSIONS, installedAt: Date.now() }, null, 2),
        );
        this.stopHub();
        const backup = existsSync(this.toolsRoot) ? `${this.toolsRoot}.old-${randomUUID().slice(0, 6)}` : null;
        if (backup) renameSync(this.toolsRoot, backup);
        try {
          renameSync(stageDir, this.toolsRoot);
          if (backup) rmSync(backup, { recursive: true, force: true });
        } catch (swapErr) {
          if (backup && !existsSync(this.toolsRoot)) renameSync(backup, this.toolsRoot);
          throw swapErr;
        }
        this.lastInstallError = "";
      } catch (err) {
        this.lastInstallError = String(err?.message || err);
        rmSync(stageDir, { recursive: true, force: true });
        throw err;
      } finally {
        this.installing = null;
        this.ws.notify?.();
      }
      return this.status({ force: true });
    })();
    this.installing = run;
    this.ws.notify?.();
    return run;
  }

  stopHub() {
    const current = this.hub;
    this.hub = null;
    this.hubStarting = null;
    this.simNative = undefined;
    this.simHids.clear();
    if (current?.child && !current.child.killed) {
      try {
        current.child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
  }

  /** Lazily starts loopback-only `expo-device-hub` if installed. Returns null if not installed. */
  async ensureHub() {
    if (this.hub && !this.hub.child.killed) return this.hub;
    if (this.hubStarting) return this.hubStarting;
    const tc = this.toolchainInfo();
    if (!tc.hubBin) return null;

    this.hubStarting = (async () => {
      const port = await findFreePort();
      const token = randomBytes(32).toString("hex");
      const baseUrl = `http://127.0.0.1:${port}`;
      const child = this.spawn(tc.hubBin, ["--host", "127.0.0.1", "--port", String(port)], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          EXPO_DEVICE_HUB_TOKEN: token,
          DEVICE_HUB_TOKEN: token,
          HOST: "127.0.0.1",
          PORT: String(port),
        },
      });
      let exited = false;
      child.once("exit", () => {
        exited = true;
        if (this.hub?.child === child) this.hub = null;
      });
      const deadline = Date.now() + HUB_START_TIMEOUT_MS;
      while (Date.now() < deadline && !exited) {
        try {
          const res = await this.fetch(`${baseUrl}/api/devices`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(1500),
          });
          if (res.ok || res.status === 401 || res.status === 200) {
            this.hub = { child, port, token, baseUrl };
            return this.hub;
          }
        } catch {
          // Waiting for loopback listener.
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      return null;
    })().finally(() => {
      this.hubStarting = null;
    });
    return this.hubStarting;
  }

  async hubFetch(path, init = {}) {
    const hub = await this.ensureHub();
    if (!hub) return null;
    const headers = {
      authorization: `Bearer ${hub.token}`,
      ...(init.headers || {}),
    };
    return this.fetch(`${hub.baseUrl}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
  }

  /** Lists local host + online paired Node Hosts that expose simulators. */
  async hosts() {
    const localCaps = await this.probeEnvironment();
    const out = [
      {
        id: LOCAL_HOST_ID,
        name: "This computer",
        local: true,
        online: true,
        enabled: this.enabled(),
        platform: this.platform,
        ios: localCaps.ios,
        android: localCaps.android || localCaps.emulator,
      },
    ];
    const peers = this.ws.teamworkPeers;
    if (peers && typeof peers.available === "function" && peers.available()) {
      try {
        const list = await peers.hosts();
        const checked = await Promise.all(
          list.map(async (host) => {
            try {
              const caps = await peers.call(host.serverId, "capabilities", {});
              const ops = Array.isArray(caps?.operations) ? caps.operations : [];
              const hasSim = Boolean(caps?.simulators?.enabled) || ops.some((o) => o === "simulator.list" || o?.id === "simulator.list");
              if (!hasSim) return null;
              return {
                id: host.serverId,
                name: host.name || host.serverId,
                local: false,
                online: true,
                enabled: Boolean(caps?.simulators?.enabled),
                platform: caps?.simulators?.platform || "unknown",
                ios: Boolean(caps?.simulators?.ios),
                android: Boolean(caps?.simulators?.android),
              };
            } catch {
              return null;
            }
          }),
        );
        for (const item of checked) if (item) out.push(item);
      } catch {
        // Paired peer directory temporarily unreachable; still return local host.
      }
    }
    return out;
  }

  async listLocal() {
    const map = new Map();
    const put = (dev) => {
      if (!dev?.id) return;
      const existing = map.get(dev.id);
      if (!existing || (existing.state !== "booted" && dev.state === "booted")) {
        map.set(dev.id, {
          ...dev,
          hostId: LOCAL_HOST_ID,
          hostName: "This computer",
        });
      }
    };

    // 1. Try expo-device-hub if installed and running/startable.
    try {
      const res = await this.hubFetch("/api/devices", { signal: AbortSignal.timeout(5000) });
      if (res?.ok) {
        const data = await res.json();
        const items = Array.isArray(data) ? data : Array.isArray(data?.devices) ? data.devices : [];
        for (const item of items) {
          const id = String(item.udid || item.id || item.serial || "").trim();
          if (!id) continue;
          const platform = String(item.platform || item.os || "").toLowerCase().includes("ios") ? "ios" : "android";
          const stateRaw = String(item.state || item.status || "").toLowerCase();
          put({
            id,
            udid: id,
            name: String(item.name || item.model || id),
            platform,
            state: stateRaw === "booted" || stateRaw === "online" || stateRaw === "running" || stateRaw === "device" ? "booted" : "shutdown",
            osVersion: String(item.osVersion || item.runtime || (platform === "ios" ? "iOS" : "Android")),
            model: String(item.model || item.name || id),
            canStream: true,
          });
        }
      }
    } catch {
      // Fall through to native SDK discovery.
    }

    // 2. Native macOS iOS Simulators via xcrun simctl.
    if (this.platform === "darwin") {
      const simRes = await this.exec("xcrun", ["simctl", "list", "devices", "available", "-j"], { timeout: 8000 });
      if (simRes.code === 0) {
        for (const dev of parseSimctlDevices(simRes.stdout)) put(dev);
      }
    }

    // 3. Native Android devices/emulators via adb + emulator -list-avds.
    const [adbRes, avdRes] = await Promise.all([
      this.exec(resolveAndroidBinary("adb", this.platform), ["devices", "-l"], { timeout: 6000 }),
      this.exec(resolveAndroidBinary("emulator", this.platform), ["-list-avds"], { timeout: 6000 }),
    ]);
    if (adbRes.code === 0) {
      for (const dev of parseAdbDevices(adbRes.stdout)) put(dev);
    }
    if (avdRes.code === 0) {
      for (const avd of parseEmulatorAvds(avdRes.stdout)) {
        if (!map.has(avd.id)) put(avd);
      }
    }

    const rank = (d) => (d.state === "booted" ? 0 : 1);
    return [...map.values()].sort((a, b) => rank(a) - rank(b) || a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
  }

  async forwardToNode(hostId, action, payload = {}) {
    const peers = this.ws.teamworkPeers;
    if (!peers || typeof peers.call !== "function") {
      throw new Error("Node host forwarding is not available on this computer.");
    }
    return peers.call(hostId, "simulator.rpc", { ...payload, action });
  }

  async list({ hostId = "all" } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Access.");
    }
    const target = cleanHostId(hostId);
    if (target === LOCAL_HOST_ID) {
      return { devices: (await this.listLocal()).map((d) => ({ ...d, local: true })), errors: [] };
    }
    if (target !== "all") {
      const res = await this.forwardToNode(target, "list", {});
      const devices = Array.isArray(res?.devices) ? res.devices : [];
      return {
        devices: devices.map((d) => ({ ...d, hostId: target, hostName: res?.hostName || d.hostName || target, local: false })),
        errors: [],
      };
    }
    const allHosts = await this.hosts();
    const results = await Promise.all(
      allHosts.map(async (h) => {
        try {
          if (h.local) {
            return { devices: (await this.listLocal()).map((d) => ({ ...d, local: true })), error: null };
          }
          const res = await this.forwardToNode(h.id, "list", {});
          const devices = (Array.isArray(res?.devices) ? res.devices : []).map((d) => ({
            ...d,
            hostId: h.id,
            hostName: h.name,
            local: false,
          }));
          return { devices, error: null };
        } catch (err) {
          return { devices: [], error: { hostId: h.id, hostName: h.name, error: String(err?.message || err) } };
        }
      }),
    );
    const devices = results.flatMap((r) => r.devices);
    const errors = results.map((r) => r.error).filter(Boolean);
    const rank = (d) => (d.state === "booted" ? 0 : 1);
    devices.sort((a, b) => rank(a) - rank(b) || a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
    return { devices, errors };
  }

  async boot({ hostId = LOCAL_HOST_ID, deviceId, platform } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Access.");
    }
    const target = cleanHostId(hostId);
    const id = cleanId(deviceId);
    const plat = cleanPlatform(platform);
    if (target !== LOCAL_HOST_ID) {
      return this.forwardToNode(target, "boot", { deviceId: id, platform: plat });
    }
    // Prefer expo-device-hub when available.
    try {
      const res = await this.hubFetch("/api/devices/boot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, udid: id, platform: plat }),
        signal: AbortSignal.timeout(45_000),
      });
      if (res?.ok) {
        if (plat === "ios") {
          // Idempotently attach serve-sim helper for streaming/input.
          await this.hubFetch("/vendor/serve-sim/grid/api/start", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ udid: id }),
            signal: AbortSignal.timeout(15_000),
          }).catch(() => {});
        }
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: plat || "ios", state: "booted" };
      }
    } catch {
      // Fall back to native boot commands.
    }

    const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
    if (resolvedPlatform === "ios") {
      if (this.platform !== "darwin") throw new Error("iOS Simulators require macOS (pair a Mac Node Host to run iOS simulators).");
      const res = await this.exec("xcrun", ["simctl", "boot", id], { timeout: 30_000 });
      // Exit code 149 means already booted.
      if (res.code !== 0 && !/Unable to boot device in current state: Booted/i.test(res.stderr)) {
        throw new Error(res.stderr.trim() || "Could not boot iOS simulator.");
      }
      return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: "ios", state: "booted" };
    }
    if (resolvedPlatform === "android") {
      const adbDevices = parseAdbDevices((await this.exec(resolveAndroidBinary("adb", this.platform), ["devices", "-l"], { timeout: 6000 })).stdout);
      if (adbDevices.some((d) => d.id === id && d.state === "booted")) {
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: "android", state: "booted" };
      }
      const emuBin = resolveAndroidBinary("emulator", this.platform);
      const child = this.spawn(emuBin, ["-avd", id, "-no-snapshot-save", "-no-boot-anim"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: "android", state: "booting" };
    }
    throw new Error("Could not determine platform for simulator.");
  }

  async shutdown({ hostId = LOCAL_HOST_ID, deviceId, platform } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Access.");
    }
    const target = cleanHostId(hostId);
    const id = cleanId(deviceId);
    const plat = cleanPlatform(platform);
    if (target !== LOCAL_HOST_ID) {
      return this.forwardToNode(target, "shutdown", { deviceId: id, platform: plat });
    }
    const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
    try {
      const endpoint = resolvedPlatform === "ios" ? "/vendor/serve-sim/grid/api/shutdown" : "/api/devices/shutdown";
      const res = await this.hubFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, udid: id, platform: resolvedPlatform }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res?.ok) return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: resolvedPlatform, state: "shutdown" };
    } catch {
      // Fall back to native commands.
    }

    if (resolvedPlatform === "ios") {
      if (this.platform !== "darwin") throw new Error("iOS Simulators require macOS.");
      const res = await this.exec("xcrun", ["simctl", "shutdown", id], { timeout: 20_000 });
      if (res.code !== 0 && !/Unable to shutdown device in current state: Shutdown/i.test(res.stderr)) {
        throw new Error(res.stderr.trim() || "Could not shut down iOS simulator.");
      }
      return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: "ios", state: "shutdown" };
    }
    if (resolvedPlatform === "android") {
      const res = await this.exec(resolveAndroidBinary("adb", this.platform), ["-s", id, "emu", "kill"], { timeout: 10_000 });
      if (res.code !== 0) throw new Error(res.stderr.trim() || "Could not shut down Android emulator.");
      return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, platform: "android", state: "shutdown" };
    }
    throw new Error("Could not determine platform for simulator.");
  }

  async inferLocalPlatform(deviceId) {
    if (deviceId.startsWith("emulator-")) return "android";
    if (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(deviceId)) return "ios";
    const devices = await this.listLocal();
    return devices.find((d) => d.id === deviceId)?.platform ?? (this.platform === "darwin" ? "ios" : "android");
  }

  async compressToJpeg(buffer, { maxWidth = DEFAULT_FRAME_MAX_WIDTH, quality = DEFAULT_FRAME_QUALITY } = {}) {
    const width = Math.round(clamp(maxWidth, 240, 1280, DEFAULT_FRAME_MAX_WIDTH));
    const boundedQuality = Math.round(clamp(quality, 25, 90, DEFAULT_FRAME_QUALITY));

    // 1. Prefer ffmpeg when installed to guarantee a small JPEG well under 512 KiB.
    const caps = await this.probeEnvironment();
    if (caps.ffmpeg) {
      const q = Math.round(clamp(Math.round(((100 - boundedQuality) / 75) * 20 + 2), 2, 28, 8));
      const ffmpegOut = await new Promise((resolve) => {
        const child = this.spawn(
          resolveFfmpegBinary(this.platform),
          ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vf", `scale='min(${width},iw)':-2`, "-q:v", String(q), "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
          { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
        );
        const chunks = [];
        let total = 0;
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolve(null);
        }, 6000);
        child.stdout.on("data", (chunk) => {
          total += chunk.length;
          if (total <= SIMULATOR_MAX_FRAME_BYTES * 2) chunks.push(chunk);
        });
        child.once("error", () => {
          clearTimeout(timer);
          resolve(null);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (code !== 0 || !chunks.length) return resolve(null);
          resolve(Buffer.concat(chunks, total));
        });
        child.stdin.end(buffer);
      });
      if (ffmpegOut && ffmpegOut.length > 0) return ffmpegOut;
    }

    // 2. macOS built-in sips fallback when ffmpeg is absent or unavailable in GUI PATH.
    if (this.platform === "darwin") {
      const workDir = mkdtempSync(join(tmpdir(), "botkins-sim-sips-"));
      try {
        const inPath = join(workDir, "in.img");
        const outPath = join(workDir, "out.jpg");
        writeFileSync(inPath, buffer);
        const dims = imageDimensions(buffer);
        const args = [];
        if (!dims.width || dims.width > width) {
          args.push("--resampleWidth", String(width));
        }
        args.push("-s", "format", "jpeg", "-s", "formatOptions", String(boundedQuality), inPath, "--out", outPath);
        const res = await this.exec("/usr/bin/sips", args, { timeout: 6000 });
        if (res.code === 0 && existsSync(outPath)) {
          const out = readFileSync(outPath);
          if (out.length > 0) return out;
        }
      } catch {
        // Fall through to null.
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }

    return null;
  }

  /** Loads expo-device-hub's native CoreSimulator HID addon (N-API) on macOS when installed. */
  getSimNative() {
    if (this.simNative !== undefined) return this.simNative;
    if (this.loadSimNative) {
      try {
        this.simNative = this.loadSimNative() ?? null;
      } catch {
        this.simNative = null;
      }
      return this.simNative;
    }
    if (this.platform !== "darwin") {
      this.simNative = null;
      return null;
    }
    const addonPath = join(
      this.toolsRoot,
      "node_modules",
      "expo-device-hub",
      "vendor",
      "serve-sim",
      "dist",
      "native",
      "serve-sim-native.node",
    );
    if (!existsSync(addonPath)) {
      return null;
    }
    try {
      const req = createRequire(import.meta.url);
      this.simNative = req(addonPath);
    } catch {
      this.simNative = null;
    }
    return this.simNative;
  }

  async sendIosNativeInput(deviceId, cleanAction, dims) {
    const native = this.getSimNative();
    if (!native?.SimHID) return false;
    let entry = this.simHids.get(deviceId);
    if (!entry) {
      const hid = new native.SimHID(deviceId);
      await hid.setScreen(0);
      entry = { hid, orientation: 1 };
      this.simHids.set(deviceId, entry);
    }
    const { hid } = entry;
    const width = dims.width || 390;
    const height = dims.height || 844;

    const performSwipe = async (x1, y1, x2, y2, durationMs) => {
      const steps = Math.max(4, Math.min(20, Math.round(durationMs / 25)));
      const stepDelay = Math.max(8, Math.round(durationMs / steps));
      await hid.touch("begin", x1, y1, width, height, 0);
      for (let i = 1; i < steps; i++) {
        await sleep(stepDelay);
        const t = i / steps;
        await hid.touch("move", x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, width, height, 0);
      }
      await sleep(stepDelay);
      await hid.touch("end", x2, y2, width, height, 0);
    };

    try {
      if (cleanAction.type === "tap") {
        await hid.touch("begin", cleanAction.x, cleanAction.y, width, height, 0);
        await sleep(40);
        await hid.touch("end", cleanAction.x, cleanAction.y, width, height, 0);
        return true;
      }
      if (cleanAction.type === "swipe") {
        await performSwipe(cleanAction.x1, cleanAction.y1, cleanAction.x2, cleanAction.y2, cleanAction.durationMs);
        return true;
      }
      if (cleanAction.type === "text") {
        for (const ch of cleanAction.text) {
          const lower = ch.toLowerCase();
          const isUpperAlpha = ch >= "A" && ch <= "Z";
          const mapped = isUpperAlpha ? [HID_ASCII_MAP[lower][0], true] : HID_ASCII_MAP[ch];
          if (mapped) {
            const [usage, shifted] = mapped;
            if (shifted) await hid.key("down", HID_SHIFT);
            await hid.key("down", usage);
            await hid.key("up", usage);
            if (shifted) await hid.key("up", HID_SHIFT);
          } else if (typeof native.axTypeKeyboardCharacter === "function") {
            await native.axTypeKeyboardCharacter(deviceId, ch);
          }
        }
        return true;
      }
      if (cleanAction.type === "key") {
        if (cleanAction.key === "home") {
          await hid.button("home");
          return true;
        }
        if (cleanAction.key === "lock" || cleanAction.key === "power") {
          await hid.button("lock");
          return true;
        }
        if (cleanAction.key === "volume_up") {
          await hid.buttonHid(0x0c, 0xe9, "press");
          return true;
        }
        if (cleanAction.key === "volume_down") {
          await hid.buttonHid(0x0c, 0xea, "press");
          return true;
        }
        if (cleanAction.key === "enter") {
          await hid.key("down", 0x28);
          await hid.key("up", 0x28);
          return true;
        }
        if (cleanAction.key === "backspace") {
          await hid.key("down", 0x2a);
          await hid.key("up", 0x2a);
          return true;
        }
        if (cleanAction.key === "back") {
          await performSwipe(0.02, 0.5, 0.65, 0.5, 220);
          return true;
        }
        if (cleanAction.key === "recents") {
          await performSwipe(0.5, 0.99, 0.5, 0.55, 350);
          return true;
        }
        if (cleanAction.key === "rotate") {
          const next = entry.orientation === 1 ? 3 : 1;
          await hid.orientation(next);
          entry.orientation = next;
          return true;
        }
      }
      return false;
    } catch (err) {
      this.simHids.delete(deviceId);
      throw err;
    }
  }

  /** Captures one size-bounded frame (<= 512 KiB) for streaming over Link / Node Host or screenshots. */
  async frame({ hostId = LOCAL_HOST_ID, deviceId, platform, maxWidth = DEFAULT_FRAME_MAX_WIDTH, quality = DEFAULT_FRAME_QUALITY } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Access.");
    }
    const target = cleanHostId(hostId);
    const id = cleanId(deviceId);
    const plat = cleanPlatform(platform);
    const boundedWidth = Math.round(clamp(Number(maxWidth), 240, 1280, DEFAULT_FRAME_MAX_WIDTH));
    const boundedQuality = Math.round(clamp(Number(quality), 25, 90, DEFAULT_FRAME_QUALITY));

    if (target !== LOCAL_HOST_ID) {
      const remote = await this.forwardToNode(target, "frame", {
        deviceId: id,
        platform: plat,
        maxWidth: boundedWidth,
        quality: boundedQuality,
      });
      if (remote && typeof remote === "object" && !remote.data && typeof remote.dataBase64 === "string") {
        return { ...remote, data: remote.dataBase64 };
      }
      return remote;
    }

    const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
    let raw = null;
    let mime = "image/jpeg";
    let source = "native";

    // 1. Try expo-device-hub helper screenshot endpoint first (fastest when hub is running).
    if (resolvedPlatform === "ios") {
      try {
        const res = await this.hubFetch(`/vendor/serve-sim/helper/${encodeURIComponent(id)}/screenshot`, {
          signal: AbortSignal.timeout(4000),
        });
        if (res?.ok) {
          raw = Buffer.from(await res.arrayBuffer());
          mime = res.headers.get("content-type")?.includes("png") ? "image/png" : "image/jpeg";
          source = "hub";
        }
      } catch {
        // Fall back to simctl.
      }
    }

    // 2. Native capture fallback.
    if (!raw || !raw.length) {
      if (resolvedPlatform === "ios") {
        if (this.platform !== "darwin") throw new Error("iOS Simulators require macOS.");
        // Always write to a temp file: recent Xcode simctl treats "-" as a literal filename in cwd.
        const captureDir = mkdtempSync(join(tmpdir(), "botkins-sim-frame-"));
        const capturePath = join(captureDir, "frame.jpg");
        try {
          const res = await this.exec("xcrun", ["simctl", "io", id, "screenshot", "--type=jpeg", capturePath], {
            timeout: 8000,
          });
          if (res.code !== 0 || !existsSync(capturePath)) {
            throw new Error(res.stderr.trim() || "Could not capture iOS simulator frame.");
          }
          raw = readFileSync(capturePath);
          if (!raw.length) {
            throw new Error(res.stderr.trim() || "Could not capture iOS simulator frame.");
          }
          mime = "image/jpeg";
        } finally {
          rmSync(captureDir, { recursive: true, force: true });
        }
      } else {
        const res = await this.exec(resolveAndroidBinary("adb", this.platform), ["-s", id, "exec-out", "screencap", "-p"], {
          encoding: "buffer",
          timeout: 8000,
          maxBuffer: 16 * 1024 * 1024,
        });
        if (res.code !== 0 || !res.stdout?.length) {
          throw new Error(res.stderr.trim() || "Could not capture Android emulator frame.");
        }
        raw = res.stdout;
        mime = "image/png";
      }
    }

    // Ensure frame stays within transport ceiling (and convert heavy PNGs to JPEG when ffmpeg/sips exists).
    let finalBuf = raw;
    let finalMime = mime;
    if (finalMime === "image/png" || finalBuf.length > SIMULATOR_MAX_FRAME_BYTES || boundedWidth < 1000) {
      const jpeg = await this.compressToJpeg(raw, { maxWidth: boundedWidth, quality: boundedQuality });
      if (jpeg && jpeg.length > 0 && jpeg.length < finalBuf.length) {
        finalBuf = jpeg;
        finalMime = "image/jpeg";
      }
    }
    if (finalBuf.length > SIMULATOR_MAX_FRAME_BYTES) {
      const tighter = await this.compressToJpeg(raw, { maxWidth: Math.min(boundedWidth, 540), quality: 45 });
      if (tighter && tighter.length > 0) {
        finalBuf = tighter;
        finalMime = "image/jpeg";
      }
    }
    if (finalBuf.length > SIMULATOR_MAX_FRAME_BYTES) {
      throw new Error(`Simulator frame exceeds ${SIMULATOR_MAX_FRAME_BYTES}-byte transport ceiling. Install ffmpeg for JPEG compression.`);
    }

    const dims = imageDimensions(finalBuf);
    if (dims.width > 0 && dims.height > 0) {
      this.lastDimensions.set(id, dims);
    }
    return {
      hostId: LOCAL_HOST_ID,
      deviceId: id,
      platform: resolvedPlatform,
      mime: finalMime,
      width: dims.width,
      height: dims.height,
      bytes: finalBuf.length,
      data: finalBuf.toString("base64"),
      capturedAt: Date.now(),
      source,
    };
  }

  /** Sends validated pointer/swipe/text/hardware input to a simulator/emulator. */
  async input({ hostId = LOCAL_HOST_ID, deviceId, platform, action } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Access.");
    }
    const target = cleanHostId(hostId);
    const id = cleanId(deviceId);
    const plat = cleanPlatform(platform);
    const cleanAction = validateSimulatorInput(action);

    if (target !== LOCAL_HOST_ID) {
      return this.forwardToNode(target, "input", { deviceId: id, platform: plat, input: cleanAction });
    }
    const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
    const dims = this.lastDimensions.get(id) ?? { width: 390, height: 844 };

    // 1. Android via adb input (fast, reliable, no daemon required).
    if (resolvedPlatform === "android") {
      const adb = resolveAndroidBinary("adb", this.platform);
      if (cleanAction.type === "tap") {
        const px = Math.round(cleanAction.x * dims.width);
        const py = Math.round(cleanAction.y * dims.height);
        const res = await this.exec(adb, ["-s", id, "shell", "input", "tap", String(px), String(py)], { timeout: 6000 });
        if (res.code !== 0) throw new Error(res.stderr.trim() || "Android tap failed.");
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
      if (cleanAction.type === "swipe") {
        const x1 = Math.round(cleanAction.x1 * dims.width);
        const y1 = Math.round(cleanAction.y1 * dims.height);
        const x2 = Math.round(cleanAction.x2 * dims.width);
        const y2 = Math.round(cleanAction.y2 * dims.height);
        const res = await this.exec(
          adb,
          ["-s", id, "shell", "input", "swipe", String(x1), String(y1), String(x2), String(y2), String(cleanAction.durationMs)],
          { timeout: 8000 },
        );
        if (res.code !== 0) throw new Error(res.stderr.trim() || "Android swipe failed.");
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
      if (cleanAction.type === "text") {
        // Escape spaces/shell metacharacters safely for `adb shell input text`.
        const escaped = cleanAction.text.replace(/(["'\\`$()&|;<>?*[\]#~! ])/g, "\\$1");
        const res = await this.exec(adb, ["-s", id, "shell", "input", "text", escaped], { timeout: 6000 });
        if (res.code !== 0) throw new Error(res.stderr.trim() || "Android text input failed.");
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
      if (cleanAction.type === "key") {
        const keyMap = {
          home: "KEYCODE_HOME",
          back: "KEYCODE_BACK",
          recents: "KEYCODE_APP_SWITCH",
          power: "KEYCODE_POWER",
          lock: "KEYCODE_POWER",
          volume_up: "KEYCODE_VOLUME_UP",
          volume_down: "KEYCODE_VOLUME_DOWN",
          enter: "KEYCODE_ENTER",
          backspace: "KEYCODE_DEL",
        };
        if (cleanAction.key === "rotate") {
          await this.exec(adb, ["-s", id, "shell", "settings", "put", "system", "accelerometer_rotation", "0"], { timeout: 4000 });
          const cur = await this.exec(adb, ["-s", id, "shell", "settings", "get", "system", "user_rotation"], { timeout: 4000 });
          const next = (Number.parseInt(cur.stdout.trim(), 10) || 0) === 0 ? "1" : "0";
          await this.exec(adb, ["-s", id, "shell", "settings", "put", "system", "user_rotation", next], { timeout: 4000 });
          return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
        }
        const keycode = keyMap[cleanAction.key];
        const res = await this.exec(adb, ["-s", id, "shell", "input", "keyevent", keycode], { timeout: 6000 });
        if (res.code !== 0) throw new Error(res.stderr.trim() || "Android key event failed.");
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
    }

    // 2. iOS via expo-device-hub native CoreSimulator HID addon (direct, sessionless).
    try {
      if (await this.sendIosNativeInput(id, cleanAction, dims)) {
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
    } catch {
      this.simHids.delete(id);
    }

    // 3. Fallback: agent-device CLI (when installed) or expo-device-hub helper.
    const tc = this.toolchainInfo();
    if (tc.agentDeviceBin) {
      const px = (v, size) => String(Math.round(v * size));
      let args = null;
      if (cleanAction.type === "tap") {
        args = ["--udid", id, "press", px(cleanAction.x, dims.width), px(cleanAction.y, dims.height)];
      } else if (cleanAction.type === "swipe") {
        args = [
          "--udid",
          id,
          "swipe",
          px(cleanAction.x1, dims.width),
          px(cleanAction.y1, dims.height),
          px(cleanAction.x2, dims.width),
          px(cleanAction.y2, dims.height),
        ];
      } else if (cleanAction.type === "text") {
        args = ["--udid", id, "type", cleanAction.text];
      } else if (cleanAction.type === "key") {
        const map = { home: "home", back: "back", recents: "app-switcher", enter: "enter", backspace: "backspace" };
        if (map[cleanAction.key]) args = ["--udid", id, map[cleanAction.key]];
      }
      if (args) {
        const res = await this.exec(tc.agentDeviceBin, args, { timeout: 10_000 });
        if (res.code === 0) return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
    }

    // Fallback: expo-device-hub REST input endpoint if present.
    try {
      const res = await this.hubFetch(`/vendor/serve-sim/helper/${encodeURIComponent(id)}/input`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cleanAction),
        signal: AbortSignal.timeout(6000),
      });
      if (res?.ok) return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
    } catch {
      // Fall through to descriptive error.
    }
    throw new Error("Install the simulator toolchain in Settings › Simulators to send interactive touch/key input to iOS Simulators.");
  }

  /** Opens or updates a `kind: "device"` tab in a chat's Side Pane (used by Desktop/Phone UI). */
  async openInChat(chatIdOrOptions, maybeOptions) {
    if (!this.enabled()) throw new Error("Device simulators are turned off. Enable them in Settings › Simulators.");
    const isObj = chatIdOrOptions && typeof chatIdOrOptions === "object";
    const opts = isObj ? chatIdOrOptions : (maybeOptions ?? {});
    const chatId = isObj ? chatIdOrOptions.chatId : chatIdOrOptions;
    const { hostId = LOCAL_HOST_ID, hostName, deviceId = "", deviceName, platform, boot = false } = opts;
    const chat = this.ws.chat(String(chatId));
    const target = cleanHostId(hostId);
    const id = typeof deviceId === "string" && deviceId.trim() ? cleanId(deviceId) : "";
    const plat = cleanPlatform(platform) ?? (id && target === LOCAL_HOST_ID ? await this.inferLocalPlatform(id) : undefined);
    if (boot && id) {
      await this.boot({ hostId: target, deviceId: id, platform: plat });
    }
    const label = (typeof deviceName === "string" && deviceName.trim() ? deviceName.trim() : id || "Simulator").slice(0, 60);
    const resolvedHostName =
      typeof hostName === "string" && hostName.trim()
        ? hostName.trim().slice(0, 60)
        : target === LOCAL_HOST_ID
          ? "This computer"
          : target;
    const pane = this.ws.sidepane.pane(chat);
    const existing = id
      ? pane.panels.find((p) => p.kind === "device" && p.deviceId === id && (p.hostId || LOCAL_HOST_ID) === target)
      : pane.panels.find((p) => p.kind === "device");
    let panel;
    if (existing) {
      if (id) {
        existing.deviceId = id;
        existing.deviceName = label;
        existing.title = label;
        existing.hostId = target;
        existing.hostName = resolvedHostName;
        if (plat) existing.platform = plat;
      }
      existing.updatedAt = Date.now();
      delete existing.unseen;
      panel = existing;
    } else {
      panel = {
        id: randomUUID(),
        kind: "device",
        title: label,
        botId: chat.botId || "",
        hostId: target,
        hostName: resolvedHostName,
        deviceId: id,
        deviceName: label,
        ...(plat && { platform: plat }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      pane.panels.push(panel);
    }
    pane.active = panel.id;
    delete pane.closed;
    this.ws.save();
    return { panel };
  }

  /** Handles incoming `simulator.rpc` from an owner-verified peer computer (Node Host mode). */
  async handleNodeRpc(payload = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are off on this node host. Enable them in Settings › Simulators.");
    }
    const action = String(payload?.action ?? "").trim();
    if (action === "status") return this.status();
    if (action === "list") {
      const hostName = this.ws.nodeHost?.name || "Node host";
      return { hostName, devices: await this.listLocal() };
    }
    if (action === "boot") {
      return this.boot({ hostId: LOCAL_HOST_ID, deviceId: payload.deviceId, platform: payload.platform });
    }
    if (action === "shutdown") {
      return this.shutdown({ hostId: LOCAL_HOST_ID, deviceId: payload.deviceId, platform: payload.platform });
    }
    if (action === "frame") {
      return this.frame({
        hostId: LOCAL_HOST_ID,
        deviceId: payload.deviceId,
        platform: payload.platform,
        maxWidth: payload.maxWidth,
        quality: payload.quality,
      });
    }
    if (action === "input") {
      return this.input({
        hostId: LOCAL_HOST_ID,
        deviceId: payload.deviceId,
        platform: payload.platform,
        action: payload.input ?? payload.actionPayload ?? payload.data ?? payload.event,
      });
    }
    throw new Error(`Unknown simulator RPC action '${action}'.`);
  }

  /**
   * Session tools exposed to a bot turn.
   * Strictly gated:
   * - Requires BOTH `deviceSimulators === true` AND `deviceSimulatorAgentControl === true` (unless `catalog: true`).
   * - Never offered in helper turns or unattended runs (routines, tasks, panel refreshes).
   * - Caller (`workspace.mjs`) also excludes member chats (`access.member`).
   */
  tools(bot, chat, run, task, { catalog = false } = {}) {
    if (!catalog && !this.agentControlEnabled()) return [];
    if (!catalog && (chat?.helper || run?.panelId || run?.scheduleId || run?.taskId)) return [];

    const assertActive = () => {
      if (task?.stopped || this.ws.closing || !run || this.ws.active.get(chat.id) !== task) {
        throw new Error("This turn is no longer active");
      }
      if (!this.agentControlEnabled()) {
        throw new Error("Simulator agent control is turned off in Settings › Simulators.");
      }
    };

    const tc = this.toolchainInfo();
    const agentHint = tc.agentDeviceBin
      ? `Local agent-device CLI: ${tc.agentDeviceBin}`
      : "Install simulator toolchain in Settings › Simulators for local agent-device CLI.";

    return [
      defineTool("simulator_list", {
        family: "simulators",
        description:
          "List available iOS Simulators and Android Emulators across this computer and paired Node Hosts, including booted/shutdown state and host IDs.",
        parameters: {
          type: "object",
          properties: {
            hostId: { type: "string", description: "Optional host ID ('local', 'all', or a Node Host ID). Defaults to 'all'." },
          },
          additionalProperties: false,
        },
        skipPermission: true,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const result = await this.list({ hostId: args?.hostId ?? "all" });
          return JSON.stringify({ ...result, agentDeviceBin: tc.agentDeviceBin });
        },
      }),
      defineTool("simulator_open", {
        family: "simulators",
        description:
          "Boot (if needed) an iOS Simulator or Android Emulator and show its live interactive display in the chat's Side Pane. Works for both local simulators and paired Node Hosts.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Simulator UDID, ADB serial, or Android AVD name from simulator_list." },
            platform: { type: "string", enum: ["ios", "android"], description: "Simulator platform." },
            hostId: { type: "string", description: "Host ID from simulator_list (defaults to 'local')." },
            deviceName: { type: "string", description: "Optional display name for the Side Pane tab." },
            boot: { type: "boolean", description: "Boot the simulator if it is currently shut down (default true)." },
          },
          required: ["deviceId"],
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const hostId = cleanHostId(args?.hostId ?? LOCAL_HOST_ID);
          const deviceId = cleanId(args?.deviceId);
          const platform = cleanPlatform(args?.platform);
          const shouldBoot = args?.boot !== false;
          if (shouldBoot) {
            await this.boot({ hostId, deviceId, platform });
          }
          const hosts = await this.hosts();
          const hostName = hosts.find((h) => h.id === hostId)?.name || (hostId === LOCAL_HOST_ID ? "This computer" : hostId);
          const { panel } = await this.openInChat(chat.id, {
            hostId,
            hostName,
            deviceId,
            deviceName: args?.deviceName || deviceId,
            platform,
            boot: false,
          });
          // Trigger side pane open request respecting person's closed/pinned state.
          const front = this.ws.sidepane.front(chat, bot, run, panel);
          this.ws.save();
          return JSON.stringify({
            opened: front.opened,
            panelId: panel.id,
            hostId,
            hostName,
            deviceId,
            platform: panel.platform,
            hint: agentHint,
            ...(front.note && { note: front.note }),
          });
        },
      }),
      defineTool("simulator_screenshot", {
        family: "simulators",
        description:
          "Capture a current screenshot of a running iOS Simulator or Android Emulator (local or on a paired Node Host) and return image metadata + base64 JPEG.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Simulator UDID or ADB serial." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Host ID (defaults to 'local')." },
            maxWidth: { type: "number", description: "Optional max width in pixels (240..1280, default 720)." },
          },
          required: ["deviceId"],
          additionalProperties: false,
        },
        skipPermission: true,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const captured = await this.frame({
            hostId: args?.hostId ?? LOCAL_HOST_ID,
            deviceId: args?.deviceId,
            platform: args?.platform,
            maxWidth: args?.maxWidth ?? DEFAULT_FRAME_MAX_WIDTH,
          });
          return JSON.stringify(captured);
        },
      }),
      defineTool("simulator_input", {
        family: "simulators",
        description:
          "Send an interactive touch, swipe, text, or hardware key event to a running iOS Simulator or Android Emulator.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Simulator UDID or ADB serial." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Host ID (defaults to 'local')." },
            action: {
              type: "object",
              description: "One action: {type:'tap',x,y}, {type:'swipe',x1,y1,x2,y2,durationMs?}, {type:'text',text}, or {type:'key',key}. Coordinates are 0..1 normalized.",
            },
          },
          required: ["deviceId", "action"],
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const res = await this.input({
            hostId: args?.hostId ?? LOCAL_HOST_ID,
            deviceId: args?.deviceId,
            platform: args?.platform,
            action: args?.action,
          });
          return JSON.stringify(res);
        },
      }),
      defineTool("simulator_close", {
        family: "simulators",
        description:
          "Close a simulator's Side Pane tab in this chat, and optionally shut down the simulator/emulator.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Simulator UDID or ADB serial." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Host ID (defaults to 'local')." },
            shutdown: { type: "boolean", description: "Also shut down the simulator/emulator (default false)." },
          },
          required: ["deviceId"],
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const hostId = cleanHostId(args?.hostId ?? LOCAL_HOST_ID);
          const deviceId = cleanId(args?.deviceId);
          const platform = cleanPlatform(args?.platform);
          const pane = this.ws.sidepane.pane(chat);
          const panel = pane.panels.find((p) => p.kind === "device" && p.deviceId === deviceId && (p.hostId || LOCAL_HOST_ID) === hostId);
          if (panel) this.ws.sidepane.drop(chat, panel);
          if (args?.shutdown === true) {
            await this.shutdown({ hostId, deviceId, platform });
          }
          this.ws.save();
          return JSON.stringify({ closed: true, shutdown: args?.shutdown === true, hostId, deviceId });
        },
      }),
    ];
  }

  close() {
    this.stopHub();
  }
}
