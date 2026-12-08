// Cross-platform Chromium binary discovery and hardened launch flags for the built-in browser.
//
// Security properties:
// - Always launches with `--remote-debugging-pipe` (inherited FDs 3/4, never a localhost TCP port).
// - Uses either an isolated persistent Botkins profile (`<dataDir>/browser-profile/default`, `0700`)
//   or a fresh private temp profile (`0700`), never touching the user's personal Chrome profile.
// - Disables Chromium password manager and autofill via seeded Preferences and `--password-store=basic` on Linux.
// - Preserves Chromium's OS sandbox by default; never silently disables sandbox on desktop.
// - Turns off the `AutomationControlled` Blink feature so `navigator.webdriver` reads false. With it on,
//   Google sign-in rejects the browser ("This browser or app may not be secure", issue #736).
// - Extra flags from the person (setting `nativeBrowserArgs` or env `BOTKINS_CHROMIUM_ARGS`) go through
//   `parseExtraChromiumArgs`, which refuses any flag that would weaken the properties above.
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

/** Blink features turned off on every launch. AutomationControlled sets navigator.webdriver (issue #736). */
export const DISABLED_BLINK_FEATURES = Object.freeze(["AutomationControlled"]);

/** Most characters the extra-flags setting may hold. */
export const EXTRA_CHROMIUM_ARGS_MAX = 2000;

// Flags the person may not add: they would open a debugging port, swap the profile, load code,
// drop the sandbox or web security, or replace a flag Botkins depends on.
const BLOCKED_EXTRA_FLAGS = new Set([
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--remote-debugging-pipe",
  "--remote-allow-origins",
  "--user-data-dir",
  "--profile-directory",
  "--load-extension",
  "--disable-extensions-except",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-web-security",
  "--allow-running-insecure-content",
  "--ignore-certificate-errors",
  "--ignore-certificate-errors-spki-list",
  "--user-agent",
  "--headless",
  "--password-store",
  "--proxy-server",
  "--proxy-pac-url",
  "--host-resolver-rules",
  "--host-rules",
  "--enable-automation",
  "--renderer-cmd-prefix",
  "--gpu-launcher",
  "--utility-cmd-prefix",
  "--browser-subprocess-path",
  "--js-flags",
]);

/**
 * Parses extra Chromium flags from a setting or env value (a string split on whitespace, or an array).
 * Each flag must look like `--name` or `--name=value`. Returns `{ args, rejected }`; a rejected flag
 * is left out with the reason.
 */
export function parseExtraChromiumArgs(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s+/) : [];
  const args = [];
  const rejected = [];
  for (const raw of list) {
    const flag = typeof raw === "string" ? raw.trim() : "";
    if (!flag) continue;
    if (!/^--[a-z0-9][a-z0-9-]*(=[^\s]*)?$/i.test(flag)) {
      rejected.push({ flag, reason: "not a --flag" });
      continue;
    }
    const name = flag.split("=", 1)[0].toLowerCase();
    if (BLOCKED_EXTRA_FLAGS.has(name)) {
      rejected.push({ flag, reason: "not allowed: it weakens the built-in browser's isolation" });
      continue;
    }
    args.push(flag);
  }
  return { args, rejected };
}

/** Throws when a value for the `nativeBrowserArgs` setting has a flag that is not allowed. Returns it trimmed. */
export function validateExtraChromiumArgs(value) {
  if (typeof value !== "string" || value.length > EXTRA_CHROMIUM_ARGS_MAX)
    throw new Error(`Use up to ${EXTRA_CHROMIUM_ARGS_MAX} characters of Chromium flags.`);
  const { rejected } = parseExtraChromiumArgs(value);
  if (rejected.length) throw new Error(`Chromium flag ${rejected[0].flag} is ${rejected[0].reason}.`);
  return value.trim();
}

// Folds every --disable-blink-features value into one flag (Chromium keeps only the last copy of a switch).
function mergeBlinkFeatures(extraArgs) {
  const features = [...DISABLED_BLINK_FEATURES];
  const rest = [];
  for (const arg of extraArgs) {
    const m = /^--disable-blink-features=(.*)$/i.exec(arg);
    if (!m) {
      rest.push(arg);
      continue;
    }
    for (const f of m[1].split(",")) if (f && !features.includes(f)) features.push(f);
  }
  return { flag: `--disable-blink-features=${features.join(",")}`, rest };
}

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
  userArgs = "",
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
  // extraArgs come from Botkins' own code (tests use them for self-signed certs) and are trusted.
  // userArgs (the nativeBrowserArgs setting) and env BOTKINS_CHROMIUM_ARGS come from the person and are filtered.
  const extra = mergeBlinkFeatures([
    ...parseExtraChromiumArgs(env?.BOTKINS_CHROMIUM_ARGS).args,
    ...parseExtraChromiumArgs(userArgs).args,
    ...(Array.isArray(extraArgs) ? extraArgs : []),
  ]);
  args.push(extra.flag);
  if (platform === "linux") {
    args.push("--password-store=basic");
  }
  if (shouldDisableDevShm(platform)) {
    args.push("--disable-dev-shm-usage");
  }
  if (platform === "linux" && env?.BOTKINS_CHROMIUM_NO_SANDBOX === "1") {
    args.push("--no-sandbox");
  }
  args.push(...extra.rest);
  args.push("about:blank");
  return args;
}
