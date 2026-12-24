// Live iOS Simulator and Android Emulator management for Botkins.
//
// Design:
// - Off by default (`settings.deviceSimulators === false`). Agent tools require a second opt-in
//   switch (`settings.deviceSimulatorAgentControl === true`) and are NEVER exposed in member chats
//   or unattended runs (routines, scheduled tasks, helpers, panel refreshes).
// - Apple silicon builds ship the native touch helper. Xcode and adb provide local capture.
//   The full hub and agent-device are optional installs under `<data>/tools/simulators/`.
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
import { fileURLToPath } from "node:url";
import { defineTool } from "./providers/provider.mjs";
import { turnLive } from "./child-work.mjs";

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
const macToolEnv = () => ({ ...process.env, PATH: `${process.env.PATH || "/usr/bin:/bin"}:/opt/homebrew/bin:/usr/local/bin` });
const HOSTS_CACHE_TTL_MS = 15_000;
const DEVICE_HOST_CACHE_TTL_MS = 60_000;
const HUB_START_TIMEOUT_MS = 15_000;
const DEFAULT_FRAME_MAX_WIDTH = 720;
const DEFAULT_FRAME_QUALITY = 70;
const MAX_TEXT_LENGTH = 500;
const TOUCH_IDLE_MS = 10_000;
const pixel = (value, size) => String(Math.min(size - 1, Math.round(value * size)));
const DEVICE_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const IOS_REQUIRES_MAC_MSG =
  "iOS Simulators require macOS. Pair a Mac running Botkins in Node Host mode (with Device simulators enabled) to run iOS simulators from this host.";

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
  if (kind === "touch") {
    const { phase, gestureId, x, y } = raw;
    if (!["begin", "move", "end", "cancel"].includes(phase)) throw new Error("Invalid touch phase.");
    if (typeof gestureId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(gestureId)) throw new Error("Invalid touch gesture ID.");
    if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
      throw new Error("Touch requires numeric x and y between 0 and 1.");
    }
    return { kind, type: kind, phase, gestureId, x, y };
  }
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
  throw new Error("Unsupported simulator input kind; must be touch, tap, swipe, text, or key.");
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
    let settled = false;
    let graceTimer = null;
    const outChunks = [];
    const errChunks = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(result);
    };
    const child = execFile(
      file,
      args,
      { timeout, maxBuffer, encoding, windowsHide: true, ...(env ? { env } : {}) },
      (error, stdout, stderr) => {
        finish({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
          stderr: typeof stderr === "string" ? stderr : stderr ? stderr.toString("utf8") : "",
          missing: error?.code === "ENOENT",
          timedOut: Boolean(error?.killed),
        });
      },
    );
    child.stdout?.on("data", (chunk) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on("data", (chunk) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    // If a child spawns a detached daemon (such as `adb start-server`) that inherits stdout/stderr,
    // `execFile` waits for pipe close even after the child exits. Destroy lingering pipes after exit.
    child.once("exit", (code) => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        const outBuf = Buffer.concat(outChunks);
        const errBuf = Buffer.concat(errChunks);
        finish({
          code: typeof code === "number" ? code : 1,
          stdout: encoding === "buffer" ? outBuf : outBuf.toString("utf8"),
          stderr: errBuf.toString("utf8"),
          missing: false,
          timedOut: Boolean(child.killed),
        });
      }, 250);
      graceTimer.unref?.();
    });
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
    this.bundledTouch = options.bundledTouch ?? join(process.resourcesPath || fileURLToPath(new URL("../vendor/", import.meta.url)), "simulator-touch", "native", "serve-sim-native.node");
    this.hub = null; // { child, port, token, baseUrl }
    this.hubStarting = null;
    this.installing = null;
    this.lastInstallError = "";
    this.envCache = null;
    this.hostsCache = null; // { at, value }
    this.deviceHostCache = new Map(); // deviceId -> { hostId, hostName, platform, name, state, at }
    this.lastDimensions = new Map(); // Original capture pixels, before transport resizing.
    this.androidMotion = new Map();
    this.iosPointSizes = new Map();
    this.touches = new Map();
    this.inputQueues = new Map();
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
    const hubInstalled = existsSync(hubPkg) && existsSync(hubBin);
    const agentInstalled = existsSync(agentBin);
    return {
      installed: hubInstalled && agentInstalled,
      nativeTouch: this.platform === "darwin" && this.enabled() && Boolean(this.getSimNative()?.SimHID),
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
          { timeout: 180_000, ...(this.platform === "darwin" && { env: macToolEnv() }) },
        );
        if (res.code !== 0) {
          const detail = res.missing ? "npm was not found on this computer." : (res.stderr || res.stdout || "npm install failed").trim().slice(0, 400);
          throw new Error(`Could not install simulator toolchain: ${detail}`);
        }
        writeFileSync(
          join(stageDir, "versions.json"),
          JSON.stringify({ ...SIMULATOR_TOOL_VERSIONS, installedAt: Date.now() }, null, 2),
        );
        await this.stopHub();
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

  async stopHub() {
    await this.releaseTouches();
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
          ...(this.platform === "darwin" ? macToolEnv() : process.env),
          EXPO_DEVICE_HUB_TOKEN: token,
          DEVICE_HUB_TOKEN: token,
          HOST: "127.0.0.1",
          PORT: String(port),
        },
      });
      let exited = false;
      child.once("error", (error) => {
        exited = true;
        this.lastInstallError = `Could not start the simulator hub: ${error.message}`;
        if (this.hub?.child === child) this.hub = null;
      });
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
    this.hostsCache = { at: Date.now(), value: out };
    return out;
  }

  /** Remembers discovered device locations so high-frequency frame/input calls resolve Node Hosts without re-scanning. */
  rememberDevices(devices) {
    if (!Array.isArray(devices)) return;
    const now = Date.now();
    for (const d of devices) {
      if (!d?.id || !d?.hostId) continue;
      this.deviceHostCache.set(d.id, {
        hostId: d.hostId,
        hostName: d.hostName || (d.hostId === LOCAL_HOST_ID ? "This computer" : d.hostId),
        platform: d.platform,
        name: d.name || d.id,
        state: d.state || "shutdown",
        at: now,
      });
    }
  }

  /** Resolves an optional hostId or friendly host name (e.g. "Mac Studio") to a validated host ID. */
  async resolveHostId(rawHostId) {
    if (rawHostId === undefined || rawHostId === null) return "";
    const h = String(rawHostId).trim();
    if (!h) return "";
    if (h === LOCAL_HOST_ID || h === "all") return h;
    const lower = h.toLowerCase();
    const cachedHosts =
      this.hostsCache && Date.now() - this.hostsCache.at < HOSTS_CACHE_TTL_MS ? this.hostsCache.value : null;
    const matchIn = (list) =>
      list?.find((item) => item.id === h || (typeof item.name === "string" && item.name.toLowerCase() === lower));
    let matched = matchIn(cachedHosts);
    if (!matched && this.ws.teamworkPeers?.available?.()) {
      const fresh = await this.hosts();
      matched = matchIn(fresh);
    }
    if (matched) return matched.id;
    return cleanHostId(h);
  }

  /**
   * Resolves the real execution host for a device ID, transparently routing to paired Node Hosts
   * when hostId is omitted, "all", a friendly name, or a stale "local" targeting a Node Host device
   * (such as an iOS Simulator requested from a Linux host paired with a Mac Node Host).
   */
  async resolveExecutionTarget({ hostId, deviceId, platform } = {}) {
    const id = cleanId(deviceId);
    const plat = cleanPlatform(platform);
    const rawHost = await this.resolveHostId(hostId);

    if (rawHost && rawHost !== LOCAL_HOST_ID && rawHost !== "all") {
      const cached = this.deviceHostCache.get(id);
      return {
        hostId: rawHost,
        hostName: cached?.hostId === rawHost ? cached.hostName : undefined,
        deviceId: id,
        deviceName: cached?.hostId === rawHost ? cached.name : undefined,
        platform: plat ?? (cached?.hostId === rawHost ? cached.platform : undefined),
      };
    }

    const now = Date.now();
    const cached = this.deviceHostCache.get(id);
    const freshCached = cached && now - cached.at < DEVICE_HOST_CACHE_TTL_MS ? cached : null;
    const needsMac = this.platform !== "darwin" && (plat === "ios" || (!plat && UUID_RE.test(id)));

    if (freshCached && freshCached.hostId !== LOCAL_HOST_ID) {
      return {
        hostId: freshCached.hostId,
        hostName: freshCached.hostName,
        deviceId: id,
        deviceName: freshCached.name,
        platform: plat ?? freshCached.platform,
      };
    }

    const peersAvailable = Boolean(this.ws.teamworkPeers?.available?.());
    if (peersAvailable && (needsMac || !rawHost || rawHost === "all" || (rawHost === LOCAL_HOST_ID && !freshCached))) {
      // Only scan peers when either we cannot run locally (iOS on non-macOS) or the caller omitted hostId / passed "all",
      // or when the device is not present locally.
      let foundLocally = false;
      if (!needsMac && rawHost === LOCAL_HOST_ID) {
        try {
          const localDevices = await this.listLocal();
          this.rememberDevices(localDevices);
          foundLocally = localDevices.some((d) => d.id === id);
        } catch {
          foundLocally = false;
        }
      }
      if (!foundLocally) {
        try {
          const { devices } = await this.list({ hostId: "all" });
          const exact =
            (needsMac ? devices.find((d) => d.id === id && d.hostId !== LOCAL_HOST_ID) : null) ??
            devices.find((d) => d.id === id);
          if (exact) {
            return {
              hostId: exact.hostId,
              hostName: exact.hostName,
              deviceId: exact.id,
              deviceName: exact.name,
              platform: plat ?? exact.platform,
            };
          }
        } catch {
          // Fall through to local handling / actionable error.
        }
      }
    }

    if (needsMac) {
      throw new Error(IOS_REQUIRES_MAC_MSG);
    }
    return {
      hostId: LOCAL_HOST_ID,
      hostName: "This computer",
      deviceId: id,
      deviceName: freshCached?.name,
      platform: plat ?? freshCached?.platform,
    };
  }

  /**
   * Finds the best matching simulator across local and paired Node Hosts by ID, friendly name,
   * platform, or host. Used by `simulator_open` and `openInChat` so agents and users can open
   * simulators without memorizing UDIDs or opaque Node Host server IDs.
   */
  async resolveDevice({ hostId, deviceId, device, deviceName, platform, query, allowAutoPick = false } = {}) {
    const plat = cleanPlatform(platform);
    const requestedHost = await this.resolveHostId(hostId);
    const search = [deviceId, device, query, deviceName].find((v) => typeof v === "string" && v.trim())?.trim() || "";
    const listTarget =
      requestedHost && requestedHost !== LOCAL_HOST_ID && requestedHost !== "all" ? requestedHost : "all";
    const { devices } = await this.list({ hostId: listTarget });

    let candidates = plat ? devices.filter((d) => d.platform === plat) : devices;
    if (requestedHost && requestedHost !== "all") {
      const onRequestedHost = candidates.filter((d) => d.hostId === requestedHost);
      // If the caller asked for "local" (e.g. default) and nothing matches locally, keep Node Host candidates.
      if (onRequestedHost.length > 0 || requestedHost !== LOCAL_HOST_ID) {
        candidates = onRequestedHost;
      }
    }

    let matched = candidates;
    if (search) {
      const lower = search.toLowerCase();
      const byExactId = candidates.filter((d) => d.id === search || d.id.toLowerCase() === lower);
      const byExactName = candidates.filter((d) => d.name.toLowerCase() === lower);
      const byPartial = candidates.filter(
        (d) => d.name.toLowerCase().includes(lower) || d.id.toLowerCase().includes(lower),
      );
      matched = byExactId.length ? byExactId : byExactName.length ? byExactName : byPartial;
    } else if (!allowAutoPick) {
      return null;
    }

    if (matched.length === 0) return null;

    const score = (d) => {
      let s = 0;
      if (d.state === "booted") s += 1000;
      if (requestedHost && requestedHost !== "all" && d.hostId === requestedHost) s += 200;
      if (d.local) s += 20;
      if (/iphone|pixel/i.test(d.name)) s += 10;
      if (/watch|tv|vision/i.test(d.name)) s -= 50;
      return s;
    };
    matched.sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
    const best = matched[0];
    return {
      hostId: best.hostId,
      hostName: best.hostName || (best.hostId === LOCAL_HOST_ID ? "This computer" : best.hostId),
      deviceId: best.id,
      deviceName: best.name,
      platform: best.platform,
      state: best.state,
    };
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
      throw new Error("Device simulators are disabled. Enable them in Settings › Bot access.");
    }
    const target = (await this.resolveHostId(hostId)) || "all";
    if (target === LOCAL_HOST_ID) {
      const devices = (await this.listLocal()).map((d) => ({ ...d, local: true }));
      this.rememberDevices(devices);
      return { devices, errors: [] };
    }
    if (target !== "all") {
      const res = await this.forwardToNode(target, "list", {});
      const devices = Array.isArray(res?.devices) ? res.devices : [];
      const mapped = devices.map((d) => ({ ...d, hostId: target, hostName: res?.hostName || d.hostName || target, local: false }));
      this.rememberDevices(mapped);
      return { devices: mapped, errors: [] };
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
    this.rememberDevices(devices);
    return { devices, errors };
  }

  async boot({ hostId, deviceId, platform } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Bot access.");
    }
    const resolved = await this.resolveExecutionTarget({ hostId, deviceId, platform });
    const target = resolved.hostId;
    const id = resolved.deviceId;
    const plat = resolved.platform;
    if (target !== LOCAL_HOST_ID) {
      const remote = await this.forwardToNode(target, "boot", { deviceId: id, platform: plat });
      return remote && typeof remote === "object" ? { ...remote, hostId: target } : remote;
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

  async shutdown({ hostId, deviceId, platform } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Bot access.");
    }
    const resolved = await this.resolveExecutionTarget({ hostId, deviceId, platform });
    const target = resolved.hostId;
    const id = resolved.deviceId;
    const plat = resolved.platform;
    if (target !== LOCAL_HOST_ID) {
      const remote = await this.forwardToNode(target, "shutdown", { deviceId: id, platform: plat });
      return remote && typeof remote === "object" ? { ...remote, hostId: target } : remote;
    }
    const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
    await this.releaseTouches(id);
    this.simHids.delete(id);
    this.androidMotion.delete(id);
    this.lastDimensions.delete(id);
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
    const req = createRequire(import.meta.url);
    for (const candidate of [this.bundledTouch, addonPath]) {
      if (!existsSync(candidate)) continue;
      try {
        const native = req(candidate);
        if (!native?.SimHID) throw new Error("Missing SimHID export");
        this.nativeError = "";
        this.simNative = native;
        return native;
      } catch (error) {
        this.nativeError = `Simulator controls failed to load (${error.code || "invalid helper"}). Update Botkins on the Mac.`;
      }
    }
    return null;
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
      if (cleanAction.type === "touch") {
        const phase = cleanAction.phase === "cancel" ? "end" : cleanAction.phase;
        await hid.touch(phase, cleanAction.x, cleanAction.y, width, height, 0);
        return true;
      }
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
      if (cleanAction.type !== "touch") this.simHids.delete(deviceId);
      throw err;
    }
  }

  /** Captures one size-bounded frame (<= 512 KiB) for streaming over Link / Node Host or screenshots. */
  async frame({ hostId, deviceId, platform, maxWidth = DEFAULT_FRAME_MAX_WIDTH, quality = DEFAULT_FRAME_QUALITY } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Bot access.");
    }
    const resolved = await this.resolveExecutionTarget({ hostId, deviceId, platform });
    const target = resolved.hostId;
    const id = resolved.deviceId;
    const plat = resolved.platform;
    const boundedWidth = Math.round(clamp(Number(maxWidth), 240, 1280, DEFAULT_FRAME_MAX_WIDTH));
    const boundedQuality = Math.round(clamp(Number(quality), 25, 90, DEFAULT_FRAME_QUALITY));

    if (target !== LOCAL_HOST_ID) {
      const remote = await this.forwardToNode(target, "frame", {
        deviceId: id,
        platform: plat,
        maxWidth: boundedWidth,
        quality: boundedQuality,
      });
      if (remote && typeof remote === "object") {
        return {
          ...remote,
          hostId: target,
          ...(!remote.data && typeof remote.dataBase64 === "string" && { data: remote.dataBase64 }),
        };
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

    const original = imageDimensions(raw);
    const dims = finalBuf === raw ? original : imageDimensions(finalBuf);
    if (original.width > 0 && original.height > 0) {
      this.lastDimensions.set(id, original);
    }
    const controls = resolvedPlatform === "android"
      ? { inputMode: await this.supportsAndroidTouch(id) ? "touch" : "actions" }
      : this.iosControls();
    return {
      hostId: LOCAL_HOST_ID,
      deviceId: id,
      platform: resolvedPlatform,
      ...controls,
      mime: finalMime,
      width: dims.width,
      height: dims.height,
      bytes: finalBuf.length,
      data: finalBuf.toString("base64"),
      capturedAt: Date.now(),
      source,
    };
  }

  iosControls() {
    if (this.getSimNative()?.SimHID) return { inputMode: "touch" };
    const tools = this.toolchainInfo();
    if (tools.agentDeviceBin) return { inputMode: "actions" };
    if (tools.installing) return { inputMode: "preparing" };
    return {
      inputMode: "unavailable",
      inputError: this.nativeError || tools.error || "Install simulator tools in Settings › Bot access on the Mac running this simulator.",
    };
  }

  async supportsAndroidTouch(id) {
    const cached = this.androidMotion.get(id);
    if (cached && Date.now() - cached.at < ENV_PROBE_TTL_MS) return cached.supported;
    // Older Android versions print usage to stderr and exit nonzero with no arguments.
    const res = await this.exec(resolveAndroidBinary("adb", this.platform), ["-s", id, "shell", "input"], { timeout: 4000 });
    // Android 36 mentions the MotionEvent class in its preamble before listing the command.
    const usage = /^[ \t]*motionevent\b[^\r\n]*/m.exec(`${res.stdout}\n${res.stderr}`)?.[0] ?? "";
    const supported = /\bDOWN\b/i.test(usage) && /\bMOVE\b/i.test(usage) && /\bUP\b/i.test(usage);
    this.androidMotion.set(id, { at: Date.now(), supported, cancel: /\bCANCEL\b/i.test(usage) });
    return supported;
  }

  async androidDimensions(id) {
    const dims = this.lastDimensions.get(id);
    if (dims) return dims;
    const res = await this.exec(resolveAndroidBinary("adb", this.platform), ["-s", id, "shell", "wm", "size"], { timeout: 4000 });
    const size = [...String(res.stdout).matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)].at(-1);
    if (res.code !== 0 || !Number(size?.[1]) || !Number(size?.[2])) throw new Error("Could not determine Android screen size. Open a simulator frame first.");
    return { width: Number(size[1]), height: Number(size[2]) };
  }

  async iosPointDimensions(id, dims) {
    let size = this.iosPointSizes.get(id);
    if (!size) {
      // XCTest uses points. Recent Xcode versions omit screen dimensions from the device type plist.
      const [width, height, scale] = await Promise.all(["WIDTH", "HEIGHT", "SCALE"].map(async key => {
        const result = await this.exec("xcrun", ["simctl", "getenv", id, `SIMULATOR_MAINSCREEN_${key}`], { timeout: 4000 });
        if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read iOS simulator screen dimensions.");
        return Number(result.stdout);
      }));
      size = { width: width / scale, height: height / scale };
      if (!Object.values(size).every((v) => Number.isFinite(v) && v >= 1)) throw new Error("Invalid iOS simulator screen dimensions.");
      this.iosPointSizes.set(id, size);
    }
    return (dims.width > dims.height) === (size.width > size.height) ? size : { width: size.height, height: size.width };
  }

  queueInput(id, run, moveId) {
    const tail = this.inputQueues.get(id);
    if (moveId && tail?.moveId === moveId) {
      tail.run = run;
      return tail.result;
    }
    const item = { run, moveId };
    const next = async () => {
      item.moveId = undefined;
      try {
        return await item.run();
      } finally {
        if (this.inputQueues.get(id) === item) this.inputQueues.delete(id);
      }
    };
    item.result = (tail?.result ?? Promise.resolve()).then(next, next);
    this.inputQueues.set(id, item);
    return item.result;
  }

  async sendTouch(id, contact, action) {
    const { platform, dims, cancel } = contact;
    if (platform === "ios") {
      if (!(await this.sendIosNativeInput(id, action, dims))) throw new Error("iOS touch requires native simulator input.");
      return;
    }
    const event = { begin: "DOWN", move: "MOVE", end: "UP", cancel: cancel ? "CANCEL" : "UP" }[action.phase];
    const args = ["-s", id, "shell", "input", "motionevent", event, pixel(action.x, dims.width), pixel(action.y, dims.height)];
    const res = await this.exec(resolveAndroidBinary("adb", this.platform), args, { timeout: 4000 });
    if (res.code !== 0 || /error:|unknown command|invalid arguments/i.test(`${res.stdout}\n${res.stderr}`)) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || "Android touch failed.");
    }
  }

  async cancelTouch(id, contact = this.touches.get(id)) {
    if (!contact || this.touches.get(id) !== contact) return;
    this.touches.delete(id);
    clearTimeout(contact.timer);
    try {
      await this.sendTouch(id, contact, { ...contact.action, phase: "cancel" });
    } catch (err) {
      this.simHids.delete(id);
      console.warn("Could not release simulator touch:", err.message);
    }
  }

  async releaseTouches(deviceId) {
    const ids = deviceId ? [deviceId] : new Set([...this.touches.keys(), ...this.inputQueues.keys()]);
    await Promise.all([...ids].map((id) => this.queueInput(id, () => this.cancelTouch(id))));
  }

  async handleTouch(id, platform, action) {
    let contact = this.touches.get(id);
    if (action.phase === "begin") {
      if (contact?.action.gestureId === action.gestureId) throw new Error("Touch gesture already started.");
      if (platform === "android" && !(await this.supportsAndroidTouch(id))) throw new Error("This Android device does not support touch events.");
      if (platform === "ios" && !this.getSimNative()?.SimHID) throw new Error("iOS touch requires native simulator input.");
      const dims = platform === "android" ? await this.androidDimensions(id) : this.lastDimensions.get(id) ?? { width: 390, height: 844 };
      if (contact) await this.cancelTouch(id, contact);
      contact = { platform, dims, action, cancel: this.androidMotion.get(id)?.cancel };
      this.touches.set(id, contact);
    } else if (contact?.action.gestureId !== action.gestureId || contact.platform !== platform) {
      throw new Error("Touch gesture is no longer active.");
    }
    clearTimeout(contact.timer);
    try {
      await this.sendTouch(id, contact, action);
    } catch (err) {
      await this.cancelTouch(id, contact);
      this.simHids.delete(id);
      throw err;
    }
    if (action.phase === "end" || action.phase === "cancel") {
      this.touches.delete(id);
    } else {
      contact.action = action;
      contact.timer = setTimeout(() => this.queueInput(id, () => {
        if (contact.action === action) return this.cancelTouch(id, contact);
      }), TOUCH_IDLE_MS);
      contact.timer.unref?.();
    }
    return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action };
  }

  /** Sends validated pointer/swipe/text/hardware input to a simulator/emulator. */
  async input({ hostId, deviceId, platform, action } = {}) {
    if (!this.enabled()) {
      throw new Error("Device simulators are disabled. Enable them in Settings › Bot access.");
    }
    const resolved = await this.resolveExecutionTarget({ hostId, deviceId, platform });
    const target = resolved.hostId;
    const id = resolved.deviceId;
    const plat = resolved.platform;
    const cleanAction = validateSimulatorInput(action);

    if (target !== LOCAL_HOST_ID) {
      const remote = await this.forwardToNode(target, "input", { deviceId: id, platform: plat, input: cleanAction });
      return remote && typeof remote === "object" ? { ...remote, hostId: target } : remote;
    }
    const moveId = cleanAction.type === "touch" && cleanAction.phase === "move" ? `${plat}:${cleanAction.gestureId}` : undefined;
    return this.queueInput(id, async () => {
      const resolvedPlatform = plat ?? (await this.inferLocalPlatform(id));
      if (!this.enabled() || this.ws.closing) throw new Error("Simulator controls are off.");
      if (cleanAction.type === "touch") return this.handleTouch(id, resolvedPlatform, cleanAction);
      await this.cancelTouch(id);
      return this.sendLocalAction(id, resolvedPlatform, cleanAction);
    }, moveId);
  }

  async sendLocalAction(id, resolvedPlatform, cleanAction) {
    const pointer = cleanAction.type === "tap" || cleanAction.type === "swipe";
    const dims = this.lastDimensions.get(id) ?? { width: 390, height: 844 };

    // 1. Android via adb input (fast, reliable, no daemon required).
    if (resolvedPlatform === "android") {
      const adb = resolveAndroidBinary("adb", this.platform);
      const screen = pointer ? await this.androidDimensions(id) : null;
      if (cleanAction.type === "tap") {
        const px = pixel(cleanAction.x, screen.width);
        const py = pixel(cleanAction.y, screen.height);
        const res = await this.exec(adb, ["-s", id, "shell", "input", "tap", px, py], { timeout: 6000 });
        if (res.code !== 0) throw new Error(res.stderr.trim() || "Android tap failed.");
        return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
      }
      if (cleanAction.type === "swipe") {
        const x1 = pixel(cleanAction.x1, screen.width);
        const y1 = pixel(cleanAction.y1, screen.height);
        const x2 = pixel(cleanAction.x2, screen.width);
        const y2 = pixel(cleanAction.y2, screen.height);
        const res = await this.exec(
          adb,
          ["-s", id, "shell", "input", "swipe", x1, y1, x2, y2, String(cleanAction.durationMs)],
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
    } catch (error) {
      this.simHids.delete(id);
      // A partial swipe or text entry must never be replayed by another backend.
      throw error;
    }

    // 3. Fallback: agent-device CLI (when installed) or expo-device-hub helper.
    const tc = this.toolchainInfo();
    if (tc.agentDeviceBin) {
      const points = pointer ? await this.iosPointDimensions(id, dims) : null;
      let args = null;
      if (points && cleanAction.type === "tap") {
        args = ["--udid", id, "press", pixel(cleanAction.x, points.width), pixel(cleanAction.y, points.height)];
      } else if (points && cleanAction.type === "swipe") {
        args = [
          "--udid",
          id,
          "swipe",
          pixel(cleanAction.x1, points.width),
          pixel(cleanAction.y1, points.height),
          pixel(cleanAction.x2, points.width),
          pixel(cleanAction.y2, points.height),
        ];
      } else if (cleanAction.type === "text") {
        args = ["--udid", id, "type", cleanAction.text];
      } else if (cleanAction.type === "key") {
        const map = { home: "home", back: "back", recents: "app-switcher", enter: "enter", backspace: "backspace" };
        if (map[cleanAction.key]) args = ["--udid", id, map[cleanAction.key]];
      }
      if (args) {
        const res = await this.exec(tc.agentDeviceBin, args, { timeout: 10_000, env: macToolEnv() });
        if (res.code === 0) return { ok: true, hostId: LOCAL_HOST_ID, deviceId: id, action: cleanAction };
        throw new Error(res.missing ? "Simulator input tools are missing on the Mac." : "The Mac could not send input to this simulator. Check the simulator and try again.");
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
    throw new Error(this.iosControls().inputError || "This simulator does not support that control.");
  }

  /** Opens or updates a `kind: "device"` tab in a chat's Side Pane (used by Desktop/Phone UI). */
  async openInChat(chatIdOrOptions, maybeOptions) {
    if (!this.enabled()) throw new Error("Device simulators are turned off. Enable them in Settings › Bot access.");
    const isObj = chatIdOrOptions && typeof chatIdOrOptions === "object";
    const opts = isObj ? chatIdOrOptions : (maybeOptions ?? {});
    const chatId = isObj ? chatIdOrOptions.chatId : chatIdOrOptions;
    const { hostId, hostName, deviceId = "", deviceName, platform, query, boot = false } = opts;
    const chat = this.ws.chat(String(chatId));
    const explicitHost = hostId !== undefined && hostId !== null && String(hostId).trim() !== "" ? await this.resolveHostId(hostId) : "";
    let target = explicitHost || LOCAL_HOST_ID;
    let id = typeof deviceId === "string" && deviceId.trim() ? cleanId(deviceId) : "";
    let plat = cleanPlatform(platform);
    let resolvedDeviceName = typeof deviceName === "string" && deviceName.trim() ? deviceName.trim() : "";
    let resolvedHostName = typeof hostName === "string" && hostName.trim() ? hostName.trim() : "";

    const peersAvailable = Boolean(this.ws.teamworkPeers?.available?.());
    if (!id) {
      if (query || plat || peersAvailable) {
        try {
          const picked = await this.resolveDevice({
            hostId: explicitHost || undefined,
            platform: plat,
            query,
            allowAutoPick: true,
          });
          if (picked && (picked.state === "booted" || query || plat)) {
            target = picked.hostId;
            id = picked.deviceId;
            plat = picked.platform;
            resolvedDeviceName ||= picked.deviceName;
            resolvedHostName ||= picked.hostName;
          } else if (!explicitHost && peersAvailable) {
            target = "all";
          }
        } catch {
          if (!explicitHost && peersAvailable) target = "all";
        }
      }
    } else if (!explicitHost || explicitHost === "all" || (explicitHost === LOCAL_HOST_ID && peersAvailable)) {
      try {
        const execTarget = await this.resolveExecutionTarget({ hostId: explicitHost || undefined, deviceId: id, platform: plat });
        target = execTarget.hostId;
        id = execTarget.deviceId;
        plat = execTarget.platform ?? plat;
        resolvedDeviceName ||= execTarget.deviceName || "";
        resolvedHostName ||= execTarget.hostName || "";
      } catch {
        // Keep caller values if discovery failed and boot wasn't requested.
      }
    }

    if (!plat && id && target === LOCAL_HOST_ID) {
      plat = await this.inferLocalPlatform(id);
    }
    if (boot && id) {
      await this.boot({ hostId: target, deviceId: id, platform: plat });
    }
    const label = (resolvedDeviceName || id || "Simulator").slice(0, 60);
    if (!resolvedHostName) {
      if (target === LOCAL_HOST_ID) {
        resolvedHostName = "This computer";
      } else if (target === "all") {
        resolvedHostName = "All hosts";
      } else {
        const cachedHost = this.hostsCache?.value?.find((h) => h.id === target);
        resolvedHostName = cachedHost?.name || target;
      }
    }
    resolvedHostName = resolvedHostName.slice(0, 60);
    const pane = this.ws.sidepane.pane(chat);
    const existing = id
      ? pane.panels.find((p) => p.kind === "device" && p.deviceId === id && (p.hostId || LOCAL_HOST_ID) === target) ??
        pane.panels.find((p) => p.kind === "device" && p.deviceId === id)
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
      throw new Error("Device simulators are off on this node host. Enable them in Settings › Bot access.");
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
      if (task?.stopped || this.ws.closing || !run || !turnLive(this.ws, chat, task)) {
        throw new Error("This turn is no longer active");
      }
      if (!this.agentControlEnabled()) {
        throw new Error("Simulator agent control is turned off in Settings › Bot access.");
      }
    };

    const tc = this.toolchainInfo();
    const agentHint = tc.agentDeviceBin
      ? `Local agent-device CLI: ${tc.agentDeviceBin}`
      : "Install simulator toolchain in Settings › Bot access for local agent-device CLI.";

    const activeChatDevice = () => {
      const pane = this.ws.sidepane.pane(chat);
      const panels = Array.isArray(pane?.panels) ? pane.panels.filter((p) => p.kind === "device" && p.deviceId) : [];
      if (!panels.length) return null;
      return panels.find((p) => p.id === pane.active) ?? panels[panels.length - 1];
    };

    const resolveToolDevice = async (args) => {
      const active = activeChatDevice();
      const rawDeviceId = typeof args?.deviceId === "string" && args.deviceId.trim() ? args.deviceId.trim() : "";
      const rawHostId = typeof args?.hostId === "string" && args.hostId.trim() ? args.hostId.trim() : "";
      if (!rawDeviceId && active) {
        return {
          hostId: rawHostId ? (await this.resolveHostId(rawHostId)) || active.hostId : active.hostId || LOCAL_HOST_ID,
          deviceId: active.deviceId,
          platform: cleanPlatform(args?.platform) ?? active.platform,
        };
      }
      if (!rawDeviceId) {
        throw new Error("No simulator is open in this chat yet. Call simulator_open first or pass deviceId.");
      }
      const fallbackHost = rawHostId || (active && active.deviceId === rawDeviceId ? active.hostId : undefined);
      return this.resolveExecutionTarget({
        hostId: fallbackHost,
        deviceId: rawDeviceId,
        platform: args?.platform ?? (active && active.deviceId === rawDeviceId ? active.platform : undefined),
      });
    };

    return [
      defineTool("simulator_list", {
        family: "simulators",
        description:
          "List available iOS Simulators and Android Emulators across this computer and paired Node Hosts, including booted/shutdown state, host IDs, and host names.",
        parameters: {
          type: "object",
          properties: {
            hostId: { type: "string", description: "Optional host ID or host name ('local', 'all', a Node Host ID, or a computer name). Defaults to 'all'." },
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
          "Load an interactive iOS Simulator or Android Emulator into this chat's Side Pane so the user can see and control it on any device (desktop or phone). Automatically finds local simulators and paired Node Host simulators (such as a Mac Node Host from a Linux host), boots the device if needed, and displays it immediately. All parameters are optional: pass platform ('ios' or 'android'), a friendly device name like 'iPhone 16 Pro', an exact deviceId, or nothing to open the best available simulator.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Optional simulator UDID, ADB serial, AVD name, or friendly device name (e.g. 'iPhone 16 Pro'). Omit to pick a booted or best available simulator." },
            device: { type: "string", description: "Optional device name or query to match (e.g. 'iPhone 16', 'Pixel 9')." },
            platform: { type: "string", enum: ["ios", "android"], description: "Optional platform filter ('ios' or 'android')." },
            hostId: { type: "string", description: "Optional host ID or friendly computer name (e.g. 'local', 'all', Node Host ID, or 'Mac Studio'). Defaults to searching all available hosts." },
            deviceName: { type: "string", description: "Optional display name for the Side Pane tab." },
            boot: { type: "boolean", description: "Boot the simulator if it is currently shut down (default true)." },
          },
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const shouldBoot = args?.boot !== false;
          const requestedPlatform = cleanPlatform(args?.platform);
          const requestedDevice =
            (typeof args?.deviceId === "string" && args.deviceId.trim()) ||
            (typeof args?.device === "string" && args.device.trim()) ||
            "";
          let resolved = await this.resolveDevice({
            hostId: args?.hostId,
            deviceId: args?.deviceId,
            device: args?.device,
            platform: requestedPlatform,
            allowAutoPick: true,
          });
          if (!resolved && requestedDevice && DEVICE_ID_RE.test(requestedDevice)) {
            const direct = await this.resolveExecutionTarget({
              hostId: args?.hostId,
              deviceId: requestedDevice,
              platform: requestedPlatform,
            });
            resolved = {
              hostId: direct.hostId,
              hostName: direct.hostName,
              deviceId: direct.deviceId,
              deviceName: args?.deviceName || direct.deviceName || direct.deviceId,
              platform: direct.platform,
              state: "shutdown",
            };
          }
          if (!resolved) {
            if (requestedPlatform === "ios" && this.platform !== "darwin") {
              throw new Error(IOS_REQUIRES_MAC_MSG);
            }
            throw new Error(
              requestedDevice
                ? `No matching simulator found for '${requestedDevice}'. Run simulator_list to inspect available local and Node Host simulators.`
                : "No simulators found on this computer or paired Node Hosts. Install Xcode / Android SDK locally or pair a Mac/Android Node Host with Device simulators enabled.",
            );
          }

          if (shouldBoot && resolved.state !== "booted") {
            await this.boot({
              hostId: resolved.hostId,
              deviceId: resolved.deviceId,
              platform: resolved.platform,
            });
            resolved.state = "booted";
          }
          let hostName = resolved.hostName;
          if (!hostName) {
            const hosts = await this.hosts();
            hostName = hosts.find((h) => h.id === resolved.hostId)?.name || (resolved.hostId === LOCAL_HOST_ID ? "This computer" : resolved.hostId);
          }
          const { panel } = await this.openInChat(chat.id, {
            botId: bot.id,
            hostId: resolved.hostId,
            hostName,
            deviceId: resolved.deviceId,
            deviceName: args?.deviceName || resolved.deviceName || resolved.deviceId,
            platform: resolved.platform,
            boot: false,
          });
          // The panel waits as a new tab; the pane never opens by itself.
          const front = this.ws.sidepane.front(chat, bot, run, panel);
          this.ws.save();
          return JSON.stringify({
            opened: front.opened,
            panelId: panel.id,
            hostId: panel.hostId,
            hostName: panel.hostName,
            deviceId: panel.deviceId,
            deviceName: panel.deviceName,
            platform: panel.platform,
            state: resolved.state,
            hint: agentHint,
            ...(front.note && { note: front.note }),
          });
        },
      }),
      defineTool("simulator_screenshot", {
        family: "simulators",
        description:
          "Capture a current screenshot of a running iOS Simulator or Android Emulator (local or on a paired Node Host) and return image metadata + base64 JPEG. Omit deviceId/hostId to capture the simulator currently open in this chat.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Optional host ID or friendly name. Auto-resolved when omitted." },
            maxWidth: { type: "number", description: "Optional max width in pixels (240..1280, default 720)." },
          },
          additionalProperties: false,
        },
        skipPermission: true,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const target = await resolveToolDevice(args);
          const captured = await this.frame({
            hostId: target.hostId,
            deviceId: target.deviceId,
            platform: target.platform,
            maxWidth: args?.maxWidth ?? DEFAULT_FRAME_MAX_WIDTH,
          });
          return JSON.stringify(captured);
        },
      }),
      defineTool("simulator_input", {
        family: "simulators",
        description:
          "Send an interactive touch, swipe, text, or hardware key event to a running iOS Simulator or Android Emulator. Omit deviceId/hostId to target the simulator currently open in this chat.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Optional host ID or friendly name. Auto-resolved when omitted." },
            action: {
              type: "object",
              description: "One action: {type:'tap',x,y}, {type:'swipe',x1,y1,x2,y2,durationMs?}, {type:'text',text}, or {type:'key',key}. Coordinates are 0..1 normalized.",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const target = await resolveToolDevice(args);
          const res = await this.input({
            hostId: target.hostId,
            deviceId: target.deviceId,
            platform: target.platform,
            action: args?.action,
          });
          return JSON.stringify(res);
        },
      }),
      defineTool("simulator_close", {
        family: "simulators",
        description:
          "Close a simulator's Side Pane tab in this chat, and optionally shut down the simulator/emulator. Omit deviceId/hostId to close the simulator currently open in this chat.",
        parameters: {
          type: "object",
          properties: {
            deviceId: { type: "string", description: "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat." },
            platform: { type: "string", enum: ["ios", "android"] },
            hostId: { type: "string", description: "Optional host ID or friendly name. Auto-resolved when omitted." },
            shutdown: { type: "boolean", description: "Also shut down the simulator/emulator (default false)." },
          },
          additionalProperties: false,
        },
        skipPermission: false,
        defer: "auto",
        handler: async (args) => {
          assertActive();
          const pane = this.ws.sidepane.pane(chat);
          const active = activeChatDevice();
          const rawDeviceId = typeof args?.deviceId === "string" && args.deviceId.trim() ? args.deviceId.trim() : "";
          let panel = null;
          let hostId = LOCAL_HOST_ID;
          let deviceId = rawDeviceId;
          let platform = cleanPlatform(args?.platform);

          if (!rawDeviceId) {
            panel = active ?? pane.panels.find((p) => p.kind === "device") ?? null;
            if (panel) {
              hostId = panel.hostId || LOCAL_HOST_ID;
              deviceId = panel.deviceId || "";
              platform = platform ?? panel.platform;
            }
          } else {
            const resolved = await resolveToolDevice(args);
            hostId = resolved.hostId;
            deviceId = resolved.deviceId;
            platform = resolved.platform;
            panel =
              pane.panels.find((p) => p.kind === "device" && p.deviceId === deviceId && (p.hostId || LOCAL_HOST_ID) === hostId) ??
              pane.panels.find((p) => p.kind === "device" && p.deviceId === deviceId) ??
              null;
          }

          if (panel) this.ws.sidepane.drop(chat, panel);
          if (args?.shutdown === true && deviceId) {
            await this.shutdown({ hostId, deviceId, platform });
          }
          this.ws.save();
          return JSON.stringify({ closed: Boolean(panel), shutdown: args?.shutdown === true && Boolean(deviceId), hostId, deviceId });
        },
      }),
    ];
  }

  close() {
    return this.stopHub();
  }
}
