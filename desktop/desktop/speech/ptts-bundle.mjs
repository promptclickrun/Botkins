// The pinned Phonon runtime (`ptts`, Gradium, MIT OR Apache-2.0) that runs local reading voices on
// this computer. Shipped like cua-driver (cua-driver-bundle.mjs): scripts/ptts.mjs downloads the
// archive for each target, checks it against the SHA-256 here, and stages the binary outside the
// ASAR (Electron), in vendor/ptts (terminal tarball) and in the Docker image. No model is bundled.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PTTS_VERSION = "0.8.0";
export const PTTS_LICENSE = "MIT OR Apache-2.0";
const BASE = `https://github.com/gradium-ai/xn-ptts/releases/download/v${PTTS_VERSION}`;
const asset = (target, sha256, format = "tar.gz") => Object.freeze({
  file: `ptts-${PTTS_VERSION}-${target}.${format}`,
  url: `${BASE}/ptts-${PTTS_VERSION}-${target}.${format}`,
  sha256,
  format,
  folder: `ptts-${PTTS_VERSION}-${target}`,
  binary: format === "zip" ? "ptts.exe" : "ptts",
});

// Linux needs glibc 2.35+; x86 needs x86-64-v3 (AVX2); macOS needs 15+. There is no Windows on Arm build.
export const PTTS_ASSETS = Object.freeze({
  "darwin-arm64": asset("aarch64-apple-darwin", "2a17eb88fff18b7c76a064dda8044831e239777170928938901025d90ac5527c"),
  "darwin-x64": asset("x86_64-apple-darwin", "03669f8cb657532debd4b676792b74e14e0a9006cfd8184dcf5bb72b7d865c18"),
  "linux-arm64": asset("aarch64-unknown-linux-gnu", "c1d504f7bd6d58e346730da2202e38decdba1dcb5128069dd8cbbd8f21cc0015"),
  "linux-x64": asset("x86_64-unknown-linux-gnu", "a1738a28e3e9c2879de9de7df383d0a080e4f17b95b9eeb332dac5f01af7c209"),
  "win32-x64": asset("x86_64-pc-windows-msvc", "b95e39cedd3888ad3170ae8cd51e10f42752f48520d98849b7783546bc6258df", "zip"),
});

export function pttsAsset(platform, arch) {
  const os = platform === "macos" || platform === "mac" ? "darwin" : platform === "windows" ? "win32" : platform;
  const cpu = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch;
  const key = `${os}-${cpu}`;
  return PTTS_ASSETS[key] ? { key, ...PTTS_ASSETS[key] } : null;
}

/** Where the staged binary is: Electron resources, the terminal's vendor folder, or a dev build. */
export function resolveBundledPtts({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  resourcesPath = process.resourcesPath,
  packageRoot = dirname(fileURLToPath(new URL("../../package.json", import.meta.url))),
} = {}) {
  if (env.BOTKINS_PTTS_BIN) return existsSync(env.BOTKINS_PTTS_BIN) ? env.BOTKINS_PTTS_BIN : null;
  const found = pttsAsset(platform, arch);
  if (!found) return null;
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, "ptts", found.binary)] : []),
    join(packageRoot, "vendor", "ptts", found.binary),
    join(packageRoot, "build", "ptts", found.key, found.binary),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}
