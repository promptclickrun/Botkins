// electron-builder afterPack hook: stages the checksum-verified pinned MIT cua-driver binary
// into the packaged app's resources/cua-driver folder, the pinned Phonon runtime (ptts) into
// resources/ptts and the pinned speech to text runtime (sherpa-onnx) into resources/sherpa, before
// signing & notarization (all sit outside the ASAR).
import { join } from "node:path";
import { stageCuaDriver } from "./cua-driver.mjs";
import { stagePtts } from "./ptts.mjs";
import { stageSherpa } from "./sherpa.mjs";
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

export default async function afterPack(context) {
  const platform = context.electronPlatformName;
  const arch = archName(context.arch);
  const targetArch = platform === "darwin" && arch === "universal" ? "arm64" : arch;
  if (platform === "darwin" && targetArch === "arm64") await stageSimulatorTouch(join(resourcesDirFor(context), "simulator-touch"));
  if (process.env.BOTKINS_SKIP_PTTS_DOWNLOAD === "1") console.log("Skipping ptts bundling (BOTKINS_SKIP_PTTS_DOWNLOAD=1).");
  else await stagePtts({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "ptts"), log: console.log });
  if (process.env.BOTKINS_SKIP_SHERPA_DOWNLOAD === "1") console.log("Skipping sherpa-onnx bundling (BOTKINS_SKIP_SHERPA_DOWNLOAD=1).");
  else await stageSherpa({ platform, arch: targetArch, destDir: join(resourcesDirFor(context), "sherpa"), log: console.log });
  if (process.env.BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD === "1") {
    console.log("Skipping cua-driver bundling (BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD=1).");
    return;
  }
  const destDir = join(resourcesDirFor(context), "cua-driver");
  await stageCuaDriver({
    platform,
    arch: targetArch,
    destDir,
    log: console.log,
  });
}
