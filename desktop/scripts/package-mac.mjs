// Builds the Mac app for Apple silicon: release/<version>/Botkins-<version>-arm64-mac.zip.
//
//   npm run package                       signed and notarized, as a release is
//   BOTKINS_NOTARIZE=off npm run package  signed only: runs on this Mac, and isn't for sending to others
//   BOTKINS_SIGN=off npm run package      with no certificate (signed ad hoc): the system asks before such
//                                         an app may read the keys that the installed one keeps in the keychain
//
// A copy that isn't notarized is for the Mac it was made on. It says so in its own package.json
// ("updates": false), and then never replaces itself with a release.
//
//   --dir         leaves Botkins.app in a folder and makes no zip
//   --out <dir>   puts it there
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stageApp, withModules } from "./stage-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const ARCH = "arm64";

/** electron-builder's settings for a Mac, by what is asked for. */
export function macBuild(build, { sign = true, notarize = true, output } = {}) {
  const mac = { ...build.mac, notarize: sign && notarize, ...(!sign && { identity: "-", forceCodeSigning: false }) };
  return { ...build, mac, afterPack: join(root, "scripts/after-pack.mjs"), npmRebuild: false, directories: { ...build.directories, output } };
}

export function packageMac({ sign, notarize, dir = false, output } = {}) {
  if (process.platform !== "darwin") throw new Error("The Mac app is packaged on a Mac.");
  const { version, build } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const stage = mkdtempSync(join(tmpdir(), "botkins-mac-"));
  try {
    const out = output ?? join(root, build.directories.output.replace("${version}", version));
    const target = { platform: "darwin", arch: ARCH };
    withModules(target, (modules) => stageApp({ stage, modules, ...target, updates: sign && notarize, build: macBuild(build, { sign, notarize, output: out }) }));
    const builder = join(root, "node_modules/electron-builder/cli.js");
    execFileSync(process.execPath, [builder, "--projectDir", stage, "--mac", dir ? "dir" : "zip", "--" + ARCH, "--publish", "never"], { cwd: root, stdio: "inherit" });
    return out;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { dir: { type: "boolean" }, out: { type: "string" } } });
  const sign = process.env.BOTKINS_SIGN !== "off";
  const out = packageMac({ sign, notarize: process.env.BOTKINS_NOTARIZE !== "off", dir: values.dir, output: values.out });
  console.log("Packaged in " + out);
}
