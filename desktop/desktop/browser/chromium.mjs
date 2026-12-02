// Cross-platform Chromium binary discovery and hardened launch flags for the built-in browser.
//
// Security properties:
// - Always launches with `--remote-debugging-pipe` (inherited FDs 3/4, never a localhost TCP port).
// - Uses either an isolated persistent Botkins profile (`<dataDir>/browser-profile/default`, `0700`)
//   or a fresh private temp profile (`0700`), never touching the user's personal Chrome profile.
// - Disables Chromium password manager and autofill via seeded Preferences and `--password-store=basic` on Linux.
// - Preserves Chromium's OS sandbox by default; never silently disables sandbox on desktop.
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const NATIVE_BROWSER_DISPLAY_MODES = Object.freeze(["auto", "visible", "headless"]);

const X11_DISPLAY_RE = /^[\w.-]*:\d+(\.\d+)?$/;
const FORWARDED_ENV_VARS = [
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "USER",
  "LOGNAME",
];
const WINDOWS_ENV_VARS = [
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
];
const SINGLETON_FILES = ["SingletonLock", "SingletonCookie", "SingletonSocket"];

function isExecutable(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    if (process.platform === "win32") return existsSync(filePath);
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidatePaths(platform = process.platform, env = process.env) {
  const candidates = [];
  if (env.BOTKINS_CHROMIUM_PATH) candidates.push(env.BOTKINS_CHROMIUM_PATH);

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      join(homedir(), "Applications/Chromium.app/Contents/MacOS/Chromium"),
      "/opt/homebrew/bin/chromium",
      "/usr/local/bin/chromium",
    );
  } else if (platform === "win32") {
    const pf = env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    const roots = [local, pf, pf86].filter(Boolean);
    const suffixes = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
    ];
    for (const root of roots) {
      for (const suffix of suffixes) candidates.push(join(root, suffix));
    }
  } else {
    const dirs = [
      "/usr/bin",
      "/usr/local/bin",
      "/opt/google/chrome",
      "/opt/chromium.org/chromium",
      "/snap/bin",
      join(homedir(), ".local", "share", "botkins-desktop-tools", "bin"),
      ...(env.PATH ? env.PATH.split(":").filter(Boolean) : []),
    ];
    const names = [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "brave-browser",
      "microsoft-edge",
    ];
    const seen = new Set();
    for (const name of names) {
      for (const dir of dirs) {
        const full = join(dir, name);
        if (seen.has(full)) continue;
        seen.add(full);
        candidates.push(full);
      }
    }
  }
  return candidates;
}

/** Finds an installed Chromium-family executable on this computer, or returns null. */
export function findChromiumExecutable({ platform = process.platform, env = process.env, check = isExecutable } = {}) {
  for (const candidate of candidatePaths(platform, env)) {
    if (check(candidate)) return candidate;
  }
  return null;
}

function shouldDisableDevShm(platform = process.platform) {
  if (platform !== "linux") return false;
  try {
    const stat = statfsSync("/dev/shm");
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    return Number.isFinite(totalBytes) && totalBytes > 0 && totalBytes < 256 * 1024 * 1024;
  } catch {
    return false;
  }
}

/** Normalizes a native browser display preference to "auto", "visible", or "headless". */
export function normalizeNativeBrowserDisplay(value) {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (NATIVE_BROWSER_DISPLAY_MODES.includes(normalized)) return normalized;
  }
  return "auto";
}

/** Returns true when env.DISPLAY names a valid X11 display (such as ":103" or ":0.0"). */
export function hasValidX11Display(env = process.env) {
  const display = typeof env?.DISPLAY === "string" ? env.DISPLAY.trim() : "";
  return X11_DISPLAY_RE.test(display);
}

/**
 * Resolves display mode into concrete `{ mode, headless, visible }` launch flags.
 * On Linux with a valid X11 DISPLAY, "auto" launches headed (visible); otherwise "auto" launches headless.
 */
export function resolveDisplayMode({ displayMode, headless, platform = process.platform, env = process.env } = {}) {
  if (displayMode === undefined && typeof headless === "boolean") {
    return {
      mode: headless ? "headless" : "visible",
      headless,
      visible: !headless,
    };
  }
  const mode = normalizeNativeBrowserDisplay(displayMode);
  if (mode === "visible") return { mode, headless: false, visible: true };
  if (mode === "headless") return { mode, headless: true, visible: false };
  const visible = platform === "linux" && hasValidX11Display(env);
  return { mode, headless: !visible, visible };
}

/**
 * Seeds `<profileDir>/Default/Preferences` on first creation so Chromium never prompts
 * to save passwords or autofill payment/profile details outside Botkins' vault.
 */
export function seedProfilePreferences(profileDir) {
  if (!profileDir) return false;
  const defaultDir = join(profileDir, "Default");
  const prefsPath = join(defaultDir, "Preferences");
  if (existsSync(prefsPath)) return false;
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(defaultDir, 0o700); } catch {}
  }
  const initialPrefs = {
    credentials_enable_service: false,
    profile: {
      password_manager_enabled: false,
    },
    autofill: {
      profile_enabled: false,
      credit_card_enabled: false,
    },
  };
  writeFileSync(prefsPath, `${JSON.stringify(initialPrefs, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") {
    try { chmodSync(prefsPath, 0o600); } catch {}
  }
  return true;
}

/**
 * Returns the persistent Botkins built-in Chromium profile path (`<dataDir>/browser-profile/default`),
 * creating it with mode 0700 and seeding Default/Preferences on first creation.
 */
export function getPersistentProfileDir(dataDir) {
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("getPersistentProfileDir requires a non-empty dataDir.");
  }
  const rootDir = join(dataDir, "browser-profile");
  const dir = join(rootDir, "default");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(rootDir, 0o700); } catch {}
    try { chmodSync(dir, 0o700); } catch {}
  }
  seedProfilePreferences(dir);
  return dir;
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    return true;
  }
}

function readSingletonLockPid(lockPath) {
  let stat;
  try {
    stat = lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", pid: null };
    return { status: "error", pid: null };
  }
  let raw = "";
  try {
    if (stat.isSymbolicLink()) {
      raw = readlinkSync(lockPath);
    } else if (stat.isFile()) {
      raw = readFileSync(lockPath, "utf8").trim();
    } else {
      return { status: "unparseable", pid: null };
    }
  } catch {
    return { status: "error", pid: null };
  }
  const match = /-(\d+)$/.exec(raw) || /^(\d+)$/.exec(raw);
  const pid = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return { status: "unparseable", pid: null };
  return { status: "ok", pid };
}

/**
 * Removes stale Chromium SingletonLock/SingletonCookie/SingletonSocket files ONLY after
 * verifying that the PID recorded in SingletonLock is dead.
 */
export function cleanupStaleSingletonLocks(profileDir, { isPidAlive = defaultIsPidAlive } = {}) {
  if (!profileDir) return { cleaned: false, reason: "missing_dir", removed: [] };
  const lockPath = join(profileDir, "SingletonLock");
  const parsed = readSingletonLockPid(lockPath);
  if (parsed.status === "missing") return { cleaned: false, reason: "no_lock", removed: [] };
  if (parsed.status !== "ok") return { cleaned: false, reason: "unparseable_pid", removed: [] };
  if (isPidAlive(parsed.pid)) {
    return { cleaned: false, reason: "pid_alive", pid: parsed.pid, removed: [] };
  }
  const removed = [];
  for (const name of SINGLETON_FILES) {
    const target = join(profileDir, name);
    try {
      lstatSync(target);
    } catch {
      continue;
    }
    try {
      rmSync(target, { force: true });
      removed.push(name);
    } catch {}
  }
  return { cleaned: removed.length > 0, reason: "stale_removed", pid: parsed.pid, removed };
}

/** Creates an isolated 0700 profile directory for one Chromium session. */
export function createPrivateProfileDir(prefix = "botkins-native-browser-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch {}
  }
  seedProfilePreferences(dir);
  return dir;
}

/** Best-effort removal of a temporary or cleared profile directory. */
export function removePrivateProfileDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  } catch {}
}

/**
 * Builds the minimal, secret-free spawn environment for Chromium, forwarding
 * display, X11, D-Bus, and locale variables when present.
 */
export function buildChromiumEnv({ env = process.env, platform = process.platform } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const out = {};
  if (source.PATH) out.PATH = source.PATH;
  else out.PATH = platform === "win32" ? `${source.SystemRoot || "C:\\Windows"}\\System32` : "/usr/local/bin:/usr/bin:/bin";
  out.HOME = source.HOME || homedir();
  const names = platform === "win32" ? [...FORWARDED_ENV_VARS, ...WINDOWS_ENV_VARS] : FORWARDED_ENV_VARS;
  for (const name of names) {
    if (source[name]) out[name] = source[name];
  }
  return out;
}

/** Builds hardened Chromium CLI flags for `--remote-debugging-pipe`. */
export function buildChromiumArgs({
  profileDir,
  headless,
  displayMode,
  platform = process.platform,
  env = process.env,
  extraArgs = [],
}) {
  const resolved = resolveDisplayMode({ displayMode, headless, platform, env });
  const args = [
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    ...(resolved.headless ? ["--headless=new"] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints",
    "--metrics-recording-only",
    "--mute-audio",
    ...(resolved.headless ? ["--hide-scrollbars"] : ["--window-position=0,0"]),
    "--window-size=1280,900",
    "--force-color-profile=srgb",
  ];
  if (platform === "linux") {
    args.push("--password-store=basic");
  }
  if (shouldDisableDevShm(platform)) {
    args.push("--disable-dev-shm-usage");
  }
  if (platform === "linux" && env?.BOTKINS_CHROMIUM_NO_SANDBOX === "1") {
    args.push("--no-sandbox");
  }
  if (Array.isArray(extraArgs) && extraArgs.length) {
    args.push(...extraArgs);
  }
  args.push("about:blank");
  return args;
}
