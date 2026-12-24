// For test/terminal-e2e/update-rust.sh and the macOS checks: makes three versions of the Rust host
// out of one built tarball, so it can be updated for real.
//
//   node rust-versions.mjs --tarball <built tarball> --out <folder> --mirror <url> --key <public key file> --fingerprint <its fingerprint> [--older-job] [--later <folder>]
//   node rust-versions.mjs --tarball <built tarball> --next      says which version B will be
//
// --later: botkins, botkins-host and bk-exec built a second time from the same checkout, with
// BOTKINS_VERSION set to what --next says. They are B's programs. Without it, B's version is written
// into A's programs, which does not reach every place on a Mac: there the compiler puts the host's
// own version, a short text, into the instructions, and that B would still call itself A.
//
// --older-job (macOS): A and B write a launchd job that lacks a setting or two of this checkout's, as
// an earlier version would, so each update has a job file to write and launchd to load again.
//
//   A   the tarball as it was built, taking its releases from <url> and trusting <key>
//   B   A under a higher version
//   C   B under a higher version still, with a host that ends as soon as it starts
//
// Each lands in <folder>/v<version>/ as a release does. They are not signed here: the script
// that called this signs them.
//
// The programs are built, so what they say is changed where it lies, each text for one of the same
// length: where a release comes from, whose signature it needs, and the version. The code that
// does the update is untouched. `botkins update` takes only the latest signed release from the
// project's own address, checked against the project's own key, and has no setting that says
// otherwise, on purpose. A Mac runs only programs whose signature matches, so a changed one is
// signed again (for this computer only, as the linker signs them).
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

const REPO = "https://github.com/promptclickrun/Botkins";
const API = "https://api.github.com/repos/promptclickrun/Botkins";
const FINGERPRINT = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";

const { values } = parseArgs({ options: { tarball: { type: "string" }, out: { type: "string" }, mirror: { type: "string" }, key: { type: "string" }, fingerprint: { type: "string" }, "older-job": { type: "boolean" }, later: { type: "string" }, next: { type: "boolean" } } });
for (const name of ["tarball", ...(values.next ? [] : ["out", "mirror", "key", "fingerprint"])]) if (!values[name]) throw new Error("--" + name + " is needed.");
const [, from, system] = /^botkins-terminal-(\d+\.\d+\.\d+)-(.+)\.tar\.gz$/.exec(basename(values.tarball));
const [major, minor, patch] = from.split(".");
// The next two versions, written with as many characters as this one.
const later = (step) => [major, Number(minor) + 1, "1" + "0".repeat(patch.length - 1)].join(".").replace(/\d$/, (last) => String(Number(last) + step));
const [b, c] = [later(0), later(1)];
if (b.length !== from.length || c.length !== from.length) throw new Error("There is no later version of the same length as " + from + ".");
if (values.next) {
  console.log(b);
  process.exit(0);
}
if (values.mirror.length !== REPO.length) throw new Error("--mirror has to be " + REPO.length + " characters, as long as the address it stands in for.");
if (values.fingerprint.length !== FINGERPRINT.length) throw new Error("--fingerprint is not a key's fingerprint.");

const work = mkdtempSync(join(tmpdir(), "bk-rust-versions-"));
const gnu = /GNU tar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" }));
const owner = gnu ? ["--owner=0", "--group=0", "--numeric-owner"] : ["--uid", "0", "--gid", "0", "--numeric-owner"];
const folderOf = (version) => join(work, "botkins-terminal-" + version + "-" + system);

/** Puts `after` wherever the programs of a version say `before`; says how often it did. */
function replace(folder, before, after) {
  const [was, is] = [Buffer.from(before), Buffer.from(after)];
  if (was.length !== is.length) throw new Error(JSON.stringify(after) + " is not as long as " + JSON.stringify(before));
  let count = 0;
  for (const name of readdirSync(join(folder, "bin"))) {
    const file = join(folder, "bin", name);
    const bytes = readFileSync(file);
    let at = bytes.indexOf(was);
    if (at < 0) continue;
    for (; at >= 0; at = bytes.indexOf(was, at + is.length), count += 1) is.copy(bytes, at);
    writeFileSync(file, bytes);
  }
  return count;
}
/** A text the programs have to say: its absence is a mistake in this script, not something to pass over. */
function must(folder, before, after) {
  if (!replace(folder, before, after)) throw new Error("No program says " + JSON.stringify(before));
}
/** Makes the programs of a version ask the mirror, and trust the key of this run. */
function point(folder) {
  must(folder, REPO, values.mirror);
  must(folder, FINGERPRINT, values.fingerprint);
  // The compiler for x64 keeps a piece of it a second time, as a number in the code: eight characters at a time.
  for (let at = 0; at < FINGERPRINT.length; at += 8) replace(folder, FINGERPRINT.slice(at, at + 8), values.fingerprint.slice(at, at + 8));
  // The second way to ask what the latest release is leads nowhere here.
  replace(folder, API, (values.mirror + "/").padEnd(API.length, "x"));
}
/** Takes a line out of the launchd job a version writes: an XML comment as long stands where it was. */
function comment(folder, line) {
  must(folder, line, "<!--" + " ".repeat(line.length - 7) + "-->");
}
/** Signs again the programs of a Mac that were changed above. */
function sign(folder) {
  if (process.platform !== "darwin") return;
  for (const name of readdirSync(join(folder, "bin"))) {
    const file = join(folder, "bin", name);
    if (readFileSync(file).subarray(0, 4).toString("hex") === "cffaedfe") execFileSync("codesign", ["--force", "--sign", "-", file]);
  }
}
/** Packs a version's folder as a release has it. */
function pack(version) {
  const name = "botkins-terminal-" + version + "-" + system;
  sign(join(work, name));
  mkdirSync(join(values.out, "v" + version), { recursive: true });
  execFileSync("tar", [...owner, "-czf", join(values.out, "v" + version, name + ".tar.gz"), "-C", work, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}
/** The next version: the folder of `earlier` under a new name, saying `version`; with its own programs if `programs` has them. */
function next(earlier, version, programs) {
  const folder = folderOf(version);
  cpSync(folderOf(earlier), folder, { recursive: true, verbatimSymlinks: true });
  if (programs) {
    for (const name of ["botkins", "botkins-host", "bk-exec"]) cpSync(join(programs, name), join(folder, "bin", name));
    point(folder);
  } else must(folder, earlier, version);
  const file = join(folder, "package.json");
  const about = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...about, version }, null, 2) + "\n");
  return folder;
}

execFileSync("tar", ["-xzf", values.tarball, "-C", work]);
const a = folderOf(from);
point(a);
writeFileSync(join(a, "desktop/linux-service/botkins-release.asc"), readFileSync(values.key));
const second = next(from, b, values.later);
const broken = next(b, c);
if (values["older-job"]) {
  for (const line of ["  <key>ProcessType</key>", "  <string>Background</string>"]) comment(a, line);
  for (const folder of [a, second]) for (const line of ["  <key>ExitTimeOut</key>", "  <integer>20</integer>"]) comment(folder, line);
}
renameSync(join(broken, "bin/botkins-host"), join(broken, "bin/botkins-host.real"));
writeFileSync(
  join(broken, "bin/botkins-host"),
  '#!/bin/sh\ncase " $* " in *" serve "*) echo "This version does not stay up (it is made that way for the test)." >&2; exit 1 ;; esac\nexec "$(dirname "$0")/botkins-host.real" "$@"\n',
);
chmodSync(join(broken, "bin/botkins-host"), 0o755);
for (const version of [from, b, c]) pack(version);
rmSync(work, { recursive: true, force: true });
console.log("A " + from + "\nB " + b + "\nC " + c);
