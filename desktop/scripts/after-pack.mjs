import { stageVoice } from "./stage-voice.mjs";
// electron-builder afterPack hook: copies the stage's own resources (scripts/stage-app.mjs), and
// stages the checksum-verified pinned MIT cua-driver binary into the packaged app's
// resources/cua-driver folder, the pinned Phonon runtime (ptts) into resources/ptts, the pinned
// speech to text runtime (sherpa-onnx) into resources/sherpa and the Botkins host program
// (scripts/build-host.mjs) into resources/host, before signing & notarization (all sit outside the
// ASAR). The third-party notices go into resources. On Windows it then signs the programs.
import { copyFileSync, cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { stageHost } from "./build-host.mjs";
import { stageCuaDriver } from "./cua-driver.mjs";
import { stagePtts } from "./ptts.mjs";
import { stageSherpa } from "./sherpa.mjs";
import { signPrograms } from "./sign-windows-programs.mjs";
import { stageSimulatorTouch } from "./simulator-touch.mjs";

const ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
};

function archName(arch) {
  if (typeof arch === "string") return arch;
  return ARCH_NAMES[arch] ?? process.arch;
}

function resourcesDirFor(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  if (electronPlatformName === "darwin") {
    const product = packager?.appInfo?.productFilename ?? "Botkins";
    return join(appOutDir, `${product}.app`, "Contents", "Resources");
  }
  return join(appOutDir, "resources");
}

// `sign` stands in for the signing step in a test.
export default async function afterPack(context, { sign } = {}) {
  const platform = context.electronPlatformName;
  const arch = archName(context.arch);
  const targetArch = platform === "darwin" && arch === "universal" ? "arm64" : arch;
  const staged = context.packager?.projectDir && join(context.packager.projectDir, "resources");
  if (staged && existsSync(staged)) cpSync(staged, resourcesDirFor(context), { recursive: true });
  stageVoice(resourcesDirFor(context), platform, targetArch);
  // The licenses of what the package carries, GitHub's Copilot runtime among them.
  copyFileSync(new URL("../desktop/THIRD-PARTY-NOTICES.txt", import.meta.url), join(resourcesDirFor(context), "THIRD-PARTY-NOTICES.txt"));
  // The host program is what the app starts (desktop/shell/host-process.mjs). A Mac signs it with the app.
  if (process.env.BOTKINS_SKIP_HOST_BUNDLE === "1") console.log("Skipping the Botkins host (BOTKINS_SKIP_HOST_BUNDLE=1).");
  else stageHost({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "host"), log: console.log });
  if (platform === "darwin" && targetArch === "arm64") await stageSimulatorTouch(join(resourcesDirFor(context), "simulator-touch"));
  if (process.env.BOTKINS_SKIP_PTTS_DOWNLOAD === "1") console.log("Skipping ptts bundling (BOTKINS_SKIP_PTTS_DOWNLOAD=1).");
  else await stagePtts({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "ptts"), log: console.log });
  if (process.env.BOTKINS_SKIP_SHERPA_DOWNLOAD === "1") console.log("Skipping sherpa-onnx bundling (BOTKINS_SKIP_SHERPA_DOWNLOAD=1).");
  else await stageSherpa({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "sherpa"), log: console.log });
  if (process.env.BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD === "1") console.log("Skipping cua-driver bundling (BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD=1).");
  else await stageCuaDriver({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "cua-driver"), log: console.log });
  // Last, when every program is in place. A Mac signs them with the app.
  if (platform === "win32" && process.env.BOTKINS_SIGN !== "off") await signPrograms(resourcesDirFor(context), { sign, log: console.log });
}
