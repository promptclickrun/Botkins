// What the release's Docker image is made of (scripts/image-release.mjs): only the signed Linux
// tarballs of the release, unpacked for both processors. The key and the tarballs are made up.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpackForImage } from "../scripts/image-release.mjs";

const VERSION = "1.4.2";
const TARBALLS = ["x64", "arm64"].map((arch) => `botkins-terminal-${VERSION}-linux-${arch}`);
const skip = (() => {
  if (process.platform === "win32") return "The images are Linux's.";
  try {
    execFileSync("gpg", ["--version"], { stdio: "ignore" });
    execFileSync("gpgv", ["--version"], { stdio: "ignore" });
  } catch {
    return "GnuPG is not installed.";
  }
  return false;
})();

function release(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-image-"));
  const home = join(dir, "gnupg");
  mkdirSync(home, { mode: 0o700 });
  t.after(() => {
    try {
      execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
    } catch {
      // No agent was started.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const gpg = (args) => execFileSync("gpg", ["--batch", "--yes", "--homedir", home, "--pinentry-mode", "loopback", "--passphrase", "", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  gpg(["--quick-generate-key", "Image test <test@example.invalid>", "ed25519", "sign", "never"]);
  const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(gpg(["--list-keys", "--with-colons"]))[1];
  const from = join(dir, "release");
  mkdirSync(from);
  for (const name of TARBALLS) {
    const bin = join(dir, "stage", name, "bin");
    // The signing machine may have a private umask. Docker copies the tree as root.
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeFileSync(join(bin, "botkins"), "program of " + name, { mode: 0o700 });
    writeFileSync(join(dir, "stage", name, "package.json"), "{}", { mode: 0o600 });
    execFileSync("tar", ["-czf", join(from, name + ".tar.gz"), "-C", join(dir, "stage"), name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  }
  writeFileSync(join(from, "SHA256SUMS"), TARBALLS.map((name) => createHash("sha256").update(readFileSync(join(from, name + ".tar.gz"))).digest("hex") + "  " + name + ".tar.gz\n").join(""));
  gpg(["--armor", "--detach-sign", "--output", join(from, "SHA256SUMS.asc"), join(from, "SHA256SUMS")]);
  gpg(["--armor", "--output", join(from, "botkins-release.asc"), "--export", fingerprint]);
  return { from, out: join(dir, "out"), fingerprint };
}

test("both processors' releases are unpacked where the image looks for them", { skip }, (t) => {
  const { from, out, fingerprint } = release(t);
  unpackForImage({ version: VERSION, from, out, fingerprint });
  assert.equal(readFileSync(join(out, "amd64", "bin", "botkins"), "utf8"), "program of " + TARBALLS[0]);
  assert.equal(readFileSync(join(out, "arm64", "bin", "botkins"), "utf8"), "program of " + TARBALLS[1]);
  for (const arch of ["amd64", "arm64"]) {
    const mode = (path) => statSync(join(out, arch, path)).mode & 0o777;
    assert.equal(mode("bin"), 0o755);
    assert.equal(mode("bin/botkins"), 0o755);
    assert.equal(mode("package.json"), 0o644);
  }
});

test("nothing is unpacked from a tarball that was changed, or that another key signed", { skip }, (t) => {
  const { from, out, fingerprint } = release(t);
  assert.throws(() => unpackForImage({ version: VERSION, from, out }), /not the Botkins release key/);
  writeFileSync(join(from, TARBALLS[1] + ".tar.gz"), "something else");
  assert.throws(() => unpackForImage({ version: VERSION, from, out, fingerprint }), /arm64\.tar\.gz does not match its checksum/);
  assert.equal(existsSync(out), false);
});
