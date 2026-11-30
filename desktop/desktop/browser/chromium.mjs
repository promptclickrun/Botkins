// Cross-platform Chromium binary discovery and hardened launch flags for the built-in browser.
//
// Security properties:
// - Always launches with `--remote-debugging-pipe` (inherited FDs 3/4, never a localhost TCP port).
// - Always uses a fresh private temp profile (`0700`) cleaned up on exit.
// - Preserves Chromium's OS sandbox by default; never silently disables sandbox on desktop.
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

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

/** Creates an isolated 0700 profile directory for one Chromium session. */
export function createPrivateProfileDir(prefix = "botkins-native-browser-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch {}
  }
  return dir;
}

/** Best-effort removal of a temporary profile directory. */
export function removePrivateProfileDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  } catch {}
}

/** Builds hardened Chromium CLI flags for `--remote-debugging-pipe`. */
export function buildChromiumArgs({ profileDir, headless = true, platform = process.platform, env = process.env, extraArgs = [] }) {
  const args = [
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    ...(headless ? ["--headless=new"] : []),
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
    "--hide-scrollbars",
    "--window-size=1280,900",
    "--force-color-profile=srgb",
  ];
  if (shouldDisableDevShm(platform)) {
    args.push("--disable-dev-shm-usage");
  }
  if (platform === "linux" && env.BOTKINS_CHROMIUM_NO_SANDBOX === "1") {
    args.push("--no-sandbox");
  }
  if (Array.isArray(extraArgs) && extraArgs.length) {
    args.push(...extraArgs);
  }
  args.push("about:blank");
  return args;
}
