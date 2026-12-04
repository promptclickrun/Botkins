// MIT-licensed cua-driver release resolver and runtime binary resolver.
// Imported both by runtime code (desktop/computer-use.mjs) and build scripts (scripts/cua-driver.mjs).
//
// No driver version is hard-coded. At build time scripts/cua-driver.mjs asks GitHub for the newest
// stable `cua-driver-rs-vX.Y.Z` release (nightlies are skipped), or the one BOTKINS_CUA_DRIVER_VERSION
// names, and verifies each archive against the SHA-256 digest GitHub publishes for that asset. The
// version it staged is written to manifest.json beside the binary, and the runtime reads it from there.
// Botkins runs that bundled copy itself (`mcp --direct`, embedded), so a standalone CuaDriver.app of any
// other version on the computer is never in the call path.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CUA_DRIVER_LICENSE = "MIT";
export const CUA_DRIVER_REPO = "trycua/cua";
export const CUA_DRIVER_TAG_PREFIX = "cua-driver-rs-v";
/** Oldest release whose tool schemas Botkins' computer-use calls are written against. A floor, not a pin. */
export const CUA_DRIVER_MIN_VERSION = "0.63.2";

const STABLE_TAG = /^cua-driver-rs-v(\d+)\.(\d+)\.(\d+)$/;

// Per target: the release archive's name (built from the version) and where the binary sits inside it.
export const CUA_DRIVER_TARGETS = Object.freeze({
  "darwin-arm64": Object.freeze({ suffix: "darwin-universal", format: "tar.gz", binaryRelPath: "CuaDriver.app/Contents/MacOS/cua-driver", appBundleRelPath: "CuaDriver.app" }),
  "darwin-x64": Object.freeze({ suffix: "darwin-universal", format: "tar.gz", binaryRelPath: "CuaDriver.app/Contents/MacOS/cua-driver", appBundleRelPath: "CuaDriver.app" }),
  "linux-x64": Object.freeze({ suffix: "linux-x86_64", format: "tar.gz", binaryRelPath: "cua-driver" }),
  "linux-arm64": Object.freeze({ suffix: "linux-arm64", format: "tar.gz", binaryRelPath: "cua-driver" }),
  "win32-x64": Object.freeze({ suffix: "windows-x86_64", format: "zip", binaryRelPath: "cua-driver.exe" }),
  "win32-arm64": Object.freeze({ suffix: "windows-arm64", format: "zip", binaryRelPath: "cua-driver.exe" }),
});

/** "0.73.0" from "0.73.0", "v0.73.0" or "cua-driver-rs-v0.73.0"; null for anything else (nightlies too). */
export function parseCuaDriverVersion(value) {
  const text = String(value ?? "").trim();
  const tag = text.startsWith(CUA_DRIVER_TAG_PREFIX) ? text : CUA_DRIVER_TAG_PREFIX + text.replace(/^v/, "");
  const match = STABLE_TAG.exec(tag);
  return match ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}` : null;
}

export function compareCuaDriverVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

export function cuaDriverTag(version) {
  return CUA_DRIVER_TAG_PREFIX + version;
}

export function normalizeTarget(platform, arch) {
  const os = platform === "macos" || platform === "mac" ? "darwin" : platform === "win" || platform === "windows" ? "win32" : platform;
  const cpu = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch;
  return `${os}-${cpu}`;
}

/** The target's layout. With a version, also the archive's file name and download URL. */
export function assetFor(platform, arch, version) {
  const key = normalizeTarget(platform, arch);
  const target = CUA_DRIVER_TARGETS[key];
  if (!target) throw new Error(`Unsupported cua-driver target: ${key}`);
  if (!version) return { key, ...target };
  const file = `cua-driver-rs-${version}-${target.suffix}.${target.format}`;
  return { key, ...target, version, file, url: `https://github.com/${CUA_DRIVER_REPO}/releases/download/${cuaDriverTag(version)}/${file}` };
}

/** The version recorded in a staged folder's manifest.json, or null. */
export function readStagedCuaDriverVersion(stagedDir) {
  try {
    return parseCuaDriverVersion(JSON.parse(readFileSync(join(stagedDir, "manifest.json"), "utf8")).version);
  } catch {
    return null;
  }
}

/**
 * Resolves the bundled cua-driver binary at runtime across packaged Electron apps, terminal
 * host installations, local development checkouts, and explicit test/dev overrides.
 */
export function resolveBundledCuaDriver({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  resourcesPath = process.resourcesPath,
  packageRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url))),
} = {}) {
  if (env.BOTKINS_CUA_DRIVER_BIN) {
    return { path: env.BOTKINS_CUA_DRIVER_BIN, source: "env", version: null };
  }
  let asset;
  try {
    asset = assetFor(platform, arch);
  } catch {
    return null;
  }
  const dirs = [];
  if (resourcesPath) dirs.push({ dir: join(resourcesPath, "cua-driver"), source: "electron-resources" });
  if (packageRoot) {
    dirs.push({ dir: join(packageRoot, "vendor", "cua-driver"), source: "vendor" });
    dirs.push({ dir: join(packageRoot, "build", "cua-driver", asset.key), source: "build" });
  }
  for (const { dir, source } of dirs) {
    const path = join(dir, asset.binaryRelPath);
    if (existsSync(path)) return { path, source, version: readStagedCuaDriverVersion(dir) };
  }
  return null;
}
