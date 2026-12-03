// The pinned speech to text runtime (sherpa-onnx `sherpa-onnx-offline`, k2-fsa, Apache-2.0, with
// Microsoft's ONNX Runtime, MIT) that runs Parakeet on this computer. Shipped like ptts
// (ptts-bundle.mjs): scripts/sherpa.mjs downloads the prebuilt archive for each target, checks it
// against the SHA-256 here, and stages the program and its ONNX Runtime library side by side outside
// the ASAR (Electron), in vendor/sherpa (terminal tarball) and in the Docker image. These are the
// "no-tts" builds, which leave out the text to speech code and with it eSpeak NG (GPL); Linux on Arm has
// no build by that name, and its CPU build's program has no eSpeak in it either (only the program and
// libonnxruntime are copied, never libsherpa-onnx-c-api). No model is bundled.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SHERPA_VERSION = "2.0.3";
export const SHERPA_LICENSE = "Apache-2.0 (sherpa-onnx); MIT (ONNX Runtime)";
const BASE = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_VERSION}`;
const asset = (name, sha256, libs, windows = false) => Object.freeze({
  file: `sherpa-onnx-v${SHERPA_VERSION}-${name}.tar.bz2`,
  url: `${BASE}/sherpa-onnx-v${SHERPA_VERSION}-${name}.tar.bz2`,
  sha256,
  folder: `sherpa-onnx-v${SHERPA_VERSION}-${name}`,
  binary: windows ? "sherpa-onnx-offline.exe" : "sherpa-onnx-offline",
  // Paths inside the archive folder, copied flat next to the binary (which looks beside itself first).
  files: Object.freeze([`bin/${windows ? "sherpa-onnx-offline.exe" : "sherpa-onnx-offline"}`, ...libs]),
});

export const SHERPA_ASSETS = Object.freeze({
  "darwin-arm64": asset("osx-arm64-shared-no-tts", "611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd", ["lib/libonnxruntime.dylib"]),
  "darwin-x64": asset("osx-x64-shared-no-tts", "d44a9a15dfd318e4db403676056fd89a4984b363dd466a74f130928eb62a325d", ["lib/libonnxruntime.dylib"]),
  "linux-arm64": asset("linux-aarch64-shared-cpu", "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53", ["lib/libonnxruntime.so"]),
  "linux-x64": asset("linux-x64-shared-no-tts", "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af", ["lib/libonnxruntime.so"]),
  "win32-x64": asset("win-x64-shared-MT-Release-no-tts", "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc", ["bin/onnxruntime.dll", "bin/onnxruntime_providers_shared.dll"], true),
});

export function sherpaAsset(platform, arch) {
  const os = platform === "macos" || platform === "mac" ? "darwin" : platform === "windows" ? "win32" : platform;
  const cpu = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch;
  const key = `${os}-${cpu}`;
  return SHERPA_ASSETS[key] ? { key, ...SHERPA_ASSETS[key] } : null;
}

/** Where the staged program is: Electron resources, the terminal's vendor folder, or a dev build. */
export function resolveBundledSherpa({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  resourcesPath = process.resourcesPath,
  packageRoot = dirname(fileURLToPath(new URL("../../package.json", import.meta.url))),
} = {}) {
  if (env.BOTKINS_SHERPA_BIN) return existsSync(env.BOTKINS_SHERPA_BIN) ? env.BOTKINS_SHERPA_BIN : null;
  const found = sherpaAsset(platform, arch);
  if (!found) return null;
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, "sherpa", found.binary)] : []),
    join(packageRoot, "vendor", "sherpa", found.binary),
    join(packageRoot, "build", "sherpa", found.key, found.binary),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}
