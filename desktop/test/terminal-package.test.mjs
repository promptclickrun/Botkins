// The terminal host's release tarball with the Rust host in it (scripts/package-terminal.mjs): what
// it holds, and that a JavaScript host's own updater installs it. The programs are stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { folderName, switchTo } from "../desktop/terminal/update-install.mjs";
import { build } from "../scripts/package-terminal.mjs";

const skip = process.platform === "win32" && "The terminal host runs on Linux and macOS.";
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tempDir = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-pkg-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A release for a target, with programs that only say what they were asked. */
function packed(t, dir, target) {
  const only = target && [target];
  for (const name of ["CUA_DRIVER", "PTTS", "SHERPA", "COPILOT"]) {
    const key = `BOTKINS_SKIP_${name}_DOWNLOAD`;
    const before = process.env[key];
    process.env[key] = "1";
    t.after(() => (before === undefined ? delete process.env[key] : (process.env[key] = before)));
  }
  const asked = [];
  const host = ({ platform, arch, destDir }) => {
    asked.push([platform, arch]);
    mkdirSync(destDir, { recursive: true });
    for (const program of ["botkins", "botkins-host", "bk-exec"]) {
      writeFileSync(join(destDir, program), '#!/bin/sh\nprintf \'{"changed":["%s"]}\' "$*"\n');
      chmodSync(join(destDir, program), 0o755);
    }
  };
  const files = build({ out: join(dir, "out"), ...(only && { only }), host, log() {} });
  return { archive: join(dir, "out", files[0]), files, asked };
}
const listed = (archive) => execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n");

test("a private build umask still lets the service account run the root-owned release", { skip }, (t) => {
  const dir = tempDir(t);
  const previous = process.umask(0o077);
  try {
    const { archive } = packed(t, dir, "linux-x64");
    execFileSync("tar", ["-xzpf", archive, "-C", dir]);
  } finally {
    process.umask(previous);
  }
  const folder = join(dir, folderName(version, "linux", "x64"));
  for (const name of [".", "bin", "bin/botkins", "share/botkins", "docker/desktop/botkins-desktop"]) {
    assert.equal(statSync(join(folder, name)).mode & 0o777, 0o755, name);
  }
  assert.equal(statSync(join(folder, "package.json")).mode & 0o777, 0o644);
});

test("a release holds the host's programs, what they read, and nothing of the JavaScript host", { skip }, (t) => {
  const dir = tempDir(t);
  const { archive, files, asked } = packed(t, dir, "linux-x64");
  assert.deepEqual(files, [`botkins-terminal-${version}-linux-x64.tar.gz`]);
  assert.deepEqual(asked, [["linux", "x64"]]);
  const top = folderName(version, "linux", "x64") + "/";
  const names = listed(archive);
  for (const file of ["bin/botkins", "bin/botkins-host", "bin/bk-exec", "cli/botkins.mjs", "package.json", "desktop/linux-service/botkins-release.asc", "docker/desktop/install-tools", "docker/desktop/botkins-desktop-session", "share/botkins/design/botkins-kit/customize.js"])
    assert.ok(names.includes(top + file), file);
  assert.ok(names.some((name) => name.startsWith(top + "share/botkins/desktop/skills/")), "the bundled skills");
  assert.equal(names.some((name) => name.includes("node_modules") || name === top + "desktop/workspace.mjs"), false);
  assert.ok(existsSync(join(dir, "out", "install.sh")), "the installer goes out with it");
  // The private desktop is for Linux.
  assert.equal(listed(packed(t, join(dir, "mac"), "macos-x64").archive).some((name) => name.includes("docker/")), false);
});

test("a release builds nothing for Intel Macs, and one can still be built by hand", { skip }, (t) => {
  // With no target named, as scripts/package-linux.mjs asks for a release. The case above builds macos-x64 by name.
  const { files, asked } = packed(t, tempDir(t));
  assert.deepEqual(files, ["linux-x64", "linux-arm64", "macos-arm64"].map((target) => `botkins-terminal-${version}-${target}.tar.gz`));
  assert.deepEqual(asked, [["linux", "x64"], ["linux", "arm64"], ["darwin", "arm64"]]);
});

test("the JavaScript host's updater installs the Rust release, and has it bring the service's files up to date", { skip }, async (t) => {
  const dir = tempDir(t);
  const [system, arch] = [process.platform === "darwin" ? "macos" : "linux", process.arch];
  const { archive } = packed(t, dir, `${system}-${arch}`);
  // The version in use is an earlier one, of the JavaScript host.
  const installRoot = join(dir, "opt");
  const earlier = folderName("0.17.0", process.platform, arch);
  mkdirSync(join(installRoot, earlier), { recursive: true });
  symlinkSync(earlier, join(installRoot, "current"));
  let written;
  const manager = {
    snapshot: () => ({ files: {} }),
    restore: async (saved, files) => void (written = files),
    restart: async () => {},
    status: async () => (written === undefined ? { active: false } : { active: true, pid: 7 }),
  };
  // It doesn't stay up, so the files are put back: those are the ones that the new version said it wrote.
  await assert.rejects(switchTo({ archive, installRoot, version, manager, healthMs: 20, pollMs: 5, checkOwner: false }), /Botkins 0\.17\.0 was put back/);
  assert.deepEqual(written, ["service refresh --no-restart --json"]);
  assert.equal(realpathSync(join(installRoot, "current")), join(installRoot, earlier));
  // And one that does stays.
  const done = await switchTo({ archive, installRoot, version, manager: { ...manager, status: async () => ({ active: true, pid: 7 }) }, healthMs: 20, pollMs: 5, checkOwner: false });
  assert.equal(done.previous, "0.17.0");
  assert.equal(execFileSync(join(installRoot, "current", "bin", "botkins"), ["--version"], { encoding: "utf8" }), '{"changed":["--version"]}');
});
