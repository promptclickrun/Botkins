// electron-builder afterPack hook: copies the stage's own resources (scripts/stage-app.mjs), and
// stages the checksum-verified pinned MIT cua-driver binary into the packaged app's
// resources/cua-driver folder, the pinned Phonon runtime (ptts) into resources/ptts, the pinned
// speech to text runtime (sherpa-onnx) into resources/sherpa and the Botkins host program
// (scripts/build-host.mjs) into resources/host, before signing & notarization (all sit outside the
// ASAR).
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { stageHost } from "./build-host.mjs";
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
  const staged = context.packager?.projectDir && join(context.packager.projectDir, "resources");
  if (staged && existsSync(staged)) cpSync(staged, resourcesDirFor(context), { recursive: true });
  // The host program is what the app starts (desktop/shell/host-process.mjs). A Mac signs it with the app.
  if (process.env.BOTKINS_SKIP_HOST_BUNDLE === "1") console.log("Skipping the Botkins host (BOTKINS_SKIP_HOST_BUNDLE=1).");
  else {
    const host = join(resourcesDirFor(context), "host");
    stageHost({ platform, arch: targetArch, destDir: host, log: console.log });
    // On Windows electron-builder signs only what sits beside Botkins.exe, so these are asked for here.
    // It signs nothing when signing is off.
    if (platform === "win32") for (const name of ["botkins-host.exe", "bk-exec.exe"]) await context.packager.signIf(join(host, name));
  }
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
