// Builds the Linux AppImage and tarball for x64 and arm64, then writes SHA256SUMS with a detached
// GPG signature. Linux has no notarization; the signed checksums are how users verify a download.
// BOTKINS_GPG_KEY picks the key (default releases@botkins.app); its passphrase comes from
// BOTKINS_GPG_PASSPHRASE or, on a Mac, the Keychain item "Botkins Linux release GPG".
//
//   node scripts/package-linux.mjs [--only x64|arm64] [--unsigned] [--sign] [--terminal linux-x64,…]
//
// --unsigned makes no sums and no signature. That is for trying the packages, never for a release.
// --only, which goes with it, builds the desktop packages of one CPU and no terminal host.
// --sign builds nothing: it writes and signs the sums of the packages that --unsigned left.
// --terminal names the terminal host's targets of a preview, which may be for some systems only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build as buildTerminal } from "./package-terminal.mjs";
import { stageApp, withModules } from "./stage-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const out = join(root, pkg.build.directories.output.replace("${version}", pkg.version), "linux");
const key = process.env.BOTKINS_GPG_KEY || "releases@botkins.app";

/** electron-builder's settings for the Linux packages of one CPU. */
export function linuxBuild(build, { arch, output }) {
  return {
    ...build,
    directories: { ...build.directories, output },
    afterPack: join(root, "scripts/after-pack.mjs"),
    npmRebuild: false,
    linux: { icon: "assets/icon-mac.png", category: "Utility", maintainer: "Botkins <releases@botkins.app>", ...build.linux },
    // The AppImage runtime that electron-builder uses by default asks for `libz.so` on arm64, which only
    // zlib's development package has, so that AppImage doesn't start on an ordinary arm64 desktop. The
    // newer runtime is linked statically. The menu entry keeps the argument that the default one writes.
    ...(arch === "arm64" && { toolsets: { ...build.toolsets, appimage: "1.0.3" }, appImage: { executableArgs: ["--no-sandbox"], ...build.appImage } }),
  };
}

function passphrase() {
  if (process.env.BOTKINS_GPG_PASSPHRASE) return process.env.BOTKINS_GPG_PASSPHRASE;
  return execFileSync(
    "security",
    ["find-generic-password", "-a", "botkins-release", "-s", "Botkins Linux release GPG", "-w"],
    { encoding: "utf8" },
  ).trim();
}

function packageLinux({ only, unsigned = false, sign = false, terminal } = {}) {
  if (only !== undefined && !["x64", "arm64"].includes(only)) throw new Error("--only takes x64 or arm64.");
  if (only && !unsigned) throw new Error("A release has the packages of both CPUs: --only goes with --unsigned.");
  if (sign && unsigned) throw new Error("--sign and --unsigned don't go together.");
  if (terminal && !pkg.version.includes("-")) throw new Error("A release has the terminal host for every system: --terminal is for a preview.");
  for (const arch of sign ? [] : only ? [only] : ["x64", "arm64"]) {
    const stage = mkdtempSync(join(tmpdir(), `botkins-linux-${arch}-`));
    try {
      const target = { platform: "linux", arch };
      withModules(target, (modules) => stageApp({ stage, modules, build: linuxBuild(pkg.build, { arch, output: out }), ...target }));
      execFileSync(
        process.execPath,
        [
          join(root, "node_modules/electron-builder/cli.js"),
          "--projectDir", stage,
          "--linux", "AppImage", "tar.gz",
          `--${arch}`,
          "--publish", "never",
        ],
        // The packer's own level, 9, takes five times as long as 5 for a tar.gz that is under 1 percent smaller.
        { cwd: root, stdio: "inherit", env: { ELECTRON_BUILDER_COMPRESSION_LEVEL: "5", ...process.env } },
      );
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  // The terminal host's tarballs (scripts/package-terminal.mjs) go in the same folder, so the one
  // signed SHA256SUMS of the release covers them and `botkins update` can check what it downloads.
  if (!sign && !only) buildTerminal({ out, ...(terminal && { only: terminal.split(",") }) });
  if (unsigned) return console.log(`Packaged in ${out}, unsigned`);

  const files = readdirSync(out).filter((f) => /\.(AppImage|tar\.gz)$/.test(f)).sort();
  const sums = files
    .map((f) => `${createHash("sha256").update(readFileSync(join(out, f))).digest("hex")}  ${f}`)
    .join("\n") + "\n";
  writeFileSync(join(out, "SHA256SUMS"), sums);
  rmSync(join(out, "SHA256SUMS.asc"), { force: true });
  execFileSync(
    "gpg",
    ["--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--local-user", key, "--armor", "--detach-sign", "--output", join(out, "SHA256SUMS.asc"), join(out, "SHA256SUMS")],
    { input: passphrase(), stdio: ["pipe", "inherit", "inherit"] },
  );
  execFileSync("gpg", ["--yes", "--armor", "--output", join(out, "botkins-release.asc"), "--export", key], { stdio: "inherit" });
  console.log(`Signed ${files.length} Linux packages in ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { only: { type: "string" }, unsigned: { type: "boolean" }, sign: { type: "boolean" }, terminal: { type: "string" } } });
  packageLinux(values);
}
