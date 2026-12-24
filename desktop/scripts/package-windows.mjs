// Builds the Windows app: release/<version>/windows/Botkins-<version>-win.zip.
// Signs with Azure Artifact Signing (scripts/sign-windows.cjs). BOTKINS_SIGN=off builds unsigned.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageApp, withModules } from "./stage-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = { platform: "win32", arch: "x64" };
const stage = mkdtempSync(join(tmpdir(), "botkins-win-"));
try {
  const { version, build } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  build.directories.output = join(root, build.directories.output.replace("${version}", version), "windows");
  build.afterPack = join(root, "scripts/after-pack.mjs");
  build.npmRebuild = false;
  if (process.env.BOTKINS_SIGN !== "off") {
    if (!process.env.BOTKINS_SIGN_PUBLISHER) throw new Error("Set BOTKINS_SIGN_PUBLISHER to the publisher on the certificate.");
    build.win.signtoolOptions = {
      sign: join(root, "scripts/sign-windows.cjs"),
      signingHashAlgorithms: ["sha256"],
      publisherName: process.env.BOTKINS_SIGN_PUBLISHER,
    };
  } else {
    build.win.signExecutable = false;
  }
  withModules(target, (modules) => stageApp({ stage, modules, build, ...target }));
  execFileSync(process.execPath, [join(root, "node_modules/electron-builder/cli.js"), "--projectDir", stage, "--win", "zip", "--x64", "--publish", "never"], { cwd: root, stdio: "inherit" });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
