import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FINGERPRINT, checkFiles, checkInstaller, checkMacManifest, checkRelease, checkSignature, compareVersions, expectedFiles, hasLanes, laneOf, notedPlatforms, parseSums, platformsFor, readFolders, readGitHub } from "../scripts/check-release.mjs";
import { fakeWorld } from "./fixtures/fake-release.mjs";

const VERSION = "1.4.2";
const sha = (text) => createHash("sha256").update(text).digest("hex");
/** A whole release: every expected file, its made-up bytes, and a SHA256SUMS that fits. */
function whole(version = VERSION) {
  const bytes = new Map(expectedFiles(version).map(({ name }) => [name, "bytes of " + name]));
  bytes.set("latest-mac.yml", "version: " + version + "\nfiles:\n  - url: Botkins-" + version + "-arm64-mac.zip\npath: Botkins-" + version + "-arm64-mac.zip\n");
  bytes.set("install.sh", '#!/bin/sh\nREPO="promptclickrun/Botkins"\nFINGERPRINT="' + FINGERPRINT + '"\n');
  bytes.set("SHA256SUMS", expectedFiles(version).filter((file) => file.signed).map(({ name }) => sha(bytes.get(name)) + "  " + name).join("\n") + "\n");
  return { bytes, files: new Map([...bytes].map(([name, text]) => [name, sha(text)])), sums: bytes.get("SHA256SUMS") };
}
const hasGpg = (() => {
  try {
    execFileSync("gpg", ["--version"], { stdio: "ignore" });
    execFileSync("gpgv", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
/** A signing key made for one test: { home, fingerprint, sign(file), exportTo(file) }. */
function testKey(t) {
  const home = mkdtempSync(join(tmpdir(), "bk-key-"));
  t.after(() => {
    try {
      execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
    } catch {
      // No agent was started.
    }
    rmSync(home, { recursive: true, force: true });
  });
  const gpg = (args) => execFileSync("gpg", ["--batch", "--yes", "--homedir", home, "--pinentry-mode", "loopback", "--passphrase", "", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  gpg(["--quick-generate-key", "Release check test <test@example.invalid>", "ed25519", "sign", "never"]);
  const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(gpg(["--list-keys", "--with-colons"]))[1];
  return { fingerprint, sign: (file) => gpg(["--armor", "--detach-sign", "--output", file + ".asc", file]), exportTo: (file) => gpg(["--armor", "--output", file, "--export", fingerprint]) };
}

test("a release has fifteen files, and only a stable version names one", () => {
  const names = expectedFiles(VERSION).map((file) => file.name);
  assert.equal(names.length, 15);
  assert.equal(new Set(names).size, 15);
  for (const target of ["linux-x64", "linux-arm64", "macos-arm64"]) assert.ok(names.includes("botkins-terminal-1.4.2-" + target + ".tar.gz"));
  assert.ok(!names.includes("botkins-terminal-1.4.2-macos-x64.tar.gz"));
  assert.ok(names.includes("install.sh"));
  // What the desktop app's updaters look for (desktop/updates.mjs).
  for (const name of ["Botkins-1.4.2-arm64-mac.zip", "latest-mac.yml", "botkins-desktop-1.4.2.tar.gz", "botkins-desktop-1.4.2-arm64.tar.gz"]) assert.ok(names.includes(name));
  assert.deepEqual(expectedFiles(VERSION).filter((file) => file.signed).length, 7);
  for (const bad of ["1.4", "v1.4.2", "1.4.2-beta.1", ""]) assert.throws(() => expectedFiles(bad), /version like 1\.2\.3/);
});

test("0.18.2 was the last release with a build for Intel Macs, and the last with no lanes", () => {
  const before = expectedFiles("0.18.2");
  assert.equal(before.length, 16);
  assert.ok(before.some((file) => file.name === "botkins-terminal-0.18.2-macos-x64.tar.gz"));
  assert.equal(expectedFiles("0.18.3").length, 15);
  for (const [version, lanes] of [["0.18.2", false], ["0.18.3", true], ["0.19.0", true], ["1.0.0", true], ["0.18.3-preview.1", false], ["0.9.0", false]]) assert.equal(hasLanes(version), lanes, version);
  assert.ok(compareVersions("0.18.10", "0.18.9") > 0 && compareVersions("0.18.2", "0.18.3") < 0 && compareVersions("1.0.0", "1.0.0") === 0);
  assert.deepEqual(platformsFor("0.18.3"), ["mac-app", "windows-app", "linux-app-x64", "linux-app-arm64", "terminal-linux-x64", "terminal-linux-arm64", "terminal-macos-arm64", "docker"]);
  assert.ok(platformsFor("0.18.2").includes("terminal-macos-x64"));
  assert.deepEqual([laneOf({ draft: true, prerelease: true }), laneOf({ prerelease: true }), laneOf({ prerelease: false })], ["draft", "preview", "stable"]);

  const { files, sums } = whole();
  const intel = "botkins-terminal-1.4.2-macos-x64.tar.gz";
  const problems = checkFiles({ version: VERSION, files: new Map(files).set(intel, sha("old")), sums: sums + sha("old") + "  " + intel + "\n" });
  assert.ok(problems.includes(intel + " is for Intel Macs, and 0.18.2 was the last version for them."), problems.join("\n"));
});

test("a whole release has no problems", () => {
  const { files, sums } = whole();
  assert.deepEqual(checkFiles({ version: VERSION, files, sums }), []);
});

test("a missing file is named with who needs it", () => {
  const { files, sums } = whole();
  files.delete("botkins-terminal-1.4.2-linux-arm64.tar.gz");
  files.delete("install.sh");
  const problems = checkFiles({ version: VERSION, files, sums });
  assert.ok(problems.includes("botkins-terminal-1.4.2-linux-arm64.tar.gz is missing. It is needed for `botkins update` and the installer on linux/arm64."));
  assert.ok(problems.includes("install.sh is missing. It is needed for the one-line installer."));
  // A missing file is reported once, not again for its line in SHA256SUMS.
  assert.equal(problems.length, 2);
});

test("a release without the terminal host is refused, as every release before it would be", () => {
  const { files, sums } = whole();
  const desktopOnly = new Map([...files].filter(([name]) => !name.startsWith("botkins-terminal-") && name !== "install.sh"));
  const desktopSums = sums.split("\n").filter((line) => !line.includes("botkins-terminal-")).join("\n");
  const problems = checkFiles({ version: VERSION, files: desktopOnly, sums: desktopSums });
  assert.equal(problems.length, 4);
  assert.ok(problems.every((problem) => / is missing\. /.test(problem)));
});

test("checksums: a file left out, a file that changed, a file of another version, a line that is not one", () => {
  const { files, sums } = whole();
  const without = sums.split("\n").filter((line) => !line.endsWith("  Botkins-1.4.2.AppImage")).join("\n");
  assert.deepEqual(checkFiles({ version: VERSION, files, sums: without }), ["SHA256SUMS does not list Botkins-1.4.2.AppImage, so no updater will install it."]);

  const changed = new Map(files).set("botkins-desktop-1.4.2.tar.gz", sha("other bytes"));
  assert.deepEqual(checkFiles({ version: VERSION, files: changed, sums }), ["botkins-desktop-1.4.2.tar.gz does not match its checksum in SHA256SUMS."]);

  const stale = sums + sha("old") + "  botkins-desktop-1.4.1.tar.gz\n";
  assert.deepEqual(checkFiles({ version: VERSION, files, sums: stale }), ["SHA256SUMS lists botkins-desktop-1.4.1.tar.gz, which is not a file of 1.4.2."]);

  assert.deepEqual(parseSums("not a checksum line\n" + sums).problems, ["SHA256SUMS has a line that is not a checksum and a name: not a checksum line"]);
  assert.deepEqual(parseSums(sums + sums).problems.length, 7);

  const unknown = new Map(files).set("Botkins-1.4.2.AppImage", undefined);
  assert.match(checkFiles({ version: VERSION, files: unknown, sums })[0], /The checksum of Botkins-1\.4\.2\.AppImage is not known here/);
});

test("the Mac manifest and the installer are for this release", () => {
  const { bytes } = whole();
  assert.deepEqual(checkMacManifest(bytes.get("latest-mac.yml"), VERSION), []);
  assert.equal(checkMacManifest(bytes.get("latest-mac.yml"), "1.4.3").length, 2);
  // 1.4.20 is not 1.4.2.
  assert.equal(checkMacManifest("version: 1.4.20\npath: Botkins-1.4.20-arm64-mac.zip\n", VERSION).length, 2);
  assert.deepEqual(checkInstaller(bytes.get("install.sh")), []);
  assert.deepEqual(checkInstaller('FINGERPRINT="' + "A".repeat(40) + '"\n'), ["install.sh trusts the key " + "A".repeat(40) + ", not the Botkins release key."]);
  assert.deepEqual(checkInstaller("echo hello\n"), ["install.sh trusts no key, not the Botkins release key."]);
});

test("the signature must be good, and the release key's", { skip: !hasGpg && "GnuPG is not installed" }, (t) => {
  const key = testKey(t);
  const dir = mkdtempSync(join(tmpdir(), "bk-sig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { sums: join(dir, "SHA256SUMS"), signature: join(dir, "SHA256SUMS.asc"), key: join(dir, "botkins-release.asc") };
  writeFileSync(paths.sums, whole().sums);
  key.sign(paths.sums);
  key.exportTo(paths.key);
  assert.deepEqual(checkSignature(paths, key.fingerprint), []);
  // A good signature from another key is not enough: the fingerprint is fixed here, not taken from the release.
  assert.deepEqual(checkSignature(paths), ["SHA256SUMS is signed by " + key.fingerprint + ", not the Botkins release key (" + FINGERPRINT + ")."]);
  writeFileSync(paths.sums, whole().sums + "\n");
  assert.deepEqual(checkSignature(paths, key.fingerprint), ["SHA256SUMS has no good signature from the key in botkins-release.asc."]);
  writeFileSync(paths.key, "not a key");
  assert.equal(checkSignature(paths, key.fingerprint).length, 1);
});

test("a folder of files is hashed and checked as a whole", { skip: !hasGpg && "GnuPG is not installed" }, async (t) => {
  const key = testKey(t);
  const [mac, linux] = [mkdtempSync(join(tmpdir(), "bk-mac-")), mkdtempSync(join(tmpdir(), "bk-linux-"))];
  t.after(() => [mac, linux].forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const { bytes } = whole();
  // As the package scripts leave them: the Mac and Windows files in one folder, the rest in another.
  for (const [name, text] of bytes) writeFileSync(join(/mac|win|latest/.test(name) && !name.includes("terminal") ? mac : linux, name), text);
  key.sign(join(linux, "SHA256SUMS"));
  key.exportTo(join(linux, "botkins-release.asc"));
  const found = await readFolders([mac, linux]);
  assert.equal(found.files.size, 15);
  assert.deepEqual(checkRelease({ version: VERSION, ...found, fingerprint: key.fingerprint }), []);

  writeFileSync(join(linux, "botkins-terminal-1.4.2-macos-arm64.tar.gz"), "changed after signing");
  assert.deepEqual(checkRelease({ version: VERSION, ...(await readFolders([mac, linux])), fingerprint: key.fingerprint }), ["botkins-terminal-1.4.2-macos-arm64.tar.gz does not match its checksum in SHA256SUMS."]);
});

test("a draft on GitHub is found by its tag, with GitHub's own checksums", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-gh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bytes, files } = whole();
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === "api") {
      return JSON.stringify([
        { tag_name: "v1.4.1", draft: false, prerelease: false, assets: [] },
        { tag_name: "v1.4.2", draft: true, prerelease: false, assets: [...files].map(([name, hex]) => ({ name, digest: name === "Botkins-1.4.2-win.zip" ? null : "sha256:" + hex })) },
      ]);
    }
    for (const name of args.filter((_, index) => args[index - 1] === "--pattern")) writeFileSync(join(dir, name), bytes.get(name));
    return "";
  };
  const found = readGitHub(VERSION, dir, gh);
  assert.equal(found.where, "a draft on GitHub");
  assert.equal(found.files.get("Botkins-1.4.2.AppImage"), files.get("Botkins-1.4.2.AppImage"));
  assert.equal(found.files.get("Botkins-1.4.2-win.zip"), undefined);
  // Only the small files are downloaded.
  assert.deepEqual(calls[1].filter((_, index) => calls[1][index - 1] === "--pattern"), ["SHA256SUMS", "SHA256SUMS.asc", "botkins-release.asc", "latest-mac.yml", "install.sh"]);
  assert.deepEqual(checkFiles({ version: VERSION, files: found.files, sums: bytes.get("SHA256SUMS") }), []);
  assert.throws(() => readGitHub("9.9.9", dir, gh), /GitHub has no release v9\.9\.9/);
});

test("it says which lane a release is on, and asks no plain release for a \"Platforms:\" line", { skip: process.platform === "win32" ? "A release is made from a Mac or from Linux." : !hasGpg && "GnuPG is not installed" }, async (t) => {
  const at = await fakeWorld(t, { checks: [] });
  const script = fileURLToPath(new URL("../scripts/check-release.mjs", import.meta.url));
  const check = (version = at.version) => spawnSync(process.execPath, [script, version], { encoding: "utf8", env: { ...process.env, PATH: at.bin + delimiter + process.env.PATH, FAKE_GH_DIR: at.dir } });
  const onlyTheKey = new RegExp("is not whole:\\n\\n  - SHA256SUMS is signed by " + at.key.fingerprint + ", not the Botkins release key \\(" + FINGERPRINT + "\\)\\.\\n\\n");
  for (const [state, lane, then] of [
    [{ prerelease: true, draft: true }, "(a draft on GitHub, not on a lane yet)", "Do not publish it."],
    [{ prerelease: true, draft: false }, "(a prerelease on GitHub, on the preview lane)", "Do not promote it."],
    [{ prerelease: false, draft: false }, "(published on GitHub, on the stable lane)", "It is already out. The next version has to put this right."],
  ]) {
    at.edit((s, release) => Object.assign(release, state));
    const done = check();
    assert.equal(done.status, 1, done.stderr);
    assert.ok(done.stdout.startsWith("Botkins 0.18.3 " + lane + " "), done.stdout);
    assert.match(done.stdout, onlyTheKey);
    assert.ok(done.stdout.trimEnd().endsWith(then), done.stdout);
  }
  assert.equal(check("0.18.9").status, 2);
});

test("a preview is checked against the platforms its notes name, and a changed file is found", () => {
  const version = "1.4.3-preview.1";
  const platforms = notedPlatforms("## Preview\r\nPlatforms: mac-app, terminal-linux-x64, docker\r\nMore.");
  assert.deepEqual(platforms, ["mac-app", "terminal-linux-x64", "docker"]);
  const names = expectedFiles(version, platforms).map((file) => file.name);
  assert.deepEqual(names, ["Botkins-1.4.3-preview.1-arm64-mac.zip", "Botkins-1.4.3-preview.1-arm64-mac.zip.blockmap", "latest-mac.yml", "botkins-terminal-1.4.3-preview.1-linux-x64.tar.gz", "SHA256SUMS", "SHA256SUMS.asc", "botkins-release.asc"]);
  const bytes = new Map(names.map((name) => [name, "bytes of " + name]));
  bytes.set("SHA256SUMS", expectedFiles(version, platforms).filter((file) => file.signed).map(({ name }) => sha(bytes.get(name)) + "  " + name).join("\n") + "\n");
  const files = new Map([...bytes].map(([name, text]) => [name, sha(text)]));
  const check = (over = {}) => checkFiles({ version, platforms, files, sums: bytes.get("SHA256SUMS"), ...over });
  assert.deepEqual(check(), []);
  assert.match(check({ files: new Map([...files, [names[3], sha("tampered")]]) }).join(), /does not match its checksum/);
  const missing = new Map(files);
  missing.delete("latest-mac.yml");
  assert.match(check({ files: missing }).join(), /latest-mac\.yml is missing/);
  assert.match(check({ files: new Map([...files, ["Botkins-1.4.3-preview.1-win.zip", "x"]]) }).join(), /win\.zip is for windows-app, which the "Platforms:" line does not name/);
  assert.match(check({ platforms: [] }).join(), /names its platforms on a "Platforms:" line/);
  assert.match(check({ platforms: ["windows"] }).join(), /names windows\. The names are/);
});
