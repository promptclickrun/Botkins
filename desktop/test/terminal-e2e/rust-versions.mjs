// For test/terminal-e2e/update-rust.sh: makes three versions of the Rust host out of one built
// tarball, so it can be updated for real.
//
//   node rust-versions.mjs --tarball <built tarball> --out <folder> --mirror <url> --key <public key file> --fingerprint <its fingerprint>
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
// otherwise, on purpose.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

const REPO = "https://github.com/promptclickrun/Botkins";
const API = "https://api.github.com/repos/promptclickrun/Botkins";
const FINGERPRINT = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";

const { values } = parseArgs({ options: { tarball: { type: "string" }, out: { type: "string" }, mirror: { type: "string" }, key: { type: "string" }, fingerprint: { type: "string" } } });
for (const name of ["tarball", "out", "mirror", "key", "fingerprint"]) if (!values[name]) throw new Error("--" + name + " is needed.");
if (values.mirror.length !== REPO.length) throw new Error("--mirror has to be " + REPO.length + " characters, as long as the address it stands in for.");
if (values.fingerprint.length !== FINGERPRINT.length) throw new Error("--fingerprint is not a key's fingerprint.");
const [, from, system] = /^botkins-terminal-(\d+\.\d+\.\d+)-(.+)\.tar\.gz$/.exec(basename(values.tarball));
const [major, minor, patch] = from.split(".");
// The next two versions, written with as many characters as this one.
const later = (step) => [major, Number(minor) + 1, "1" + "0".repeat(patch.length - 1)].join(".").replace(/\d$/, (last) => String(Number(last) + step));
const [b, c] = [later(0), later(1)];
if (b.length !== from.length || c.length !== from.length) throw new Error("There is no later version of the same length as " + from + ".");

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
/** Packs a version's folder as a release has it. */
function pack(version) {
  const name = "botkins-terminal-" + version + "-" + system;
  mkdirSync(join(values.out, "v" + version), { recursive: true });
  execFileSync("tar", [...owner, "-czf", join(values.out, "v" + version, name + ".tar.gz"), "-C", work, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}
/** The next version: the folder of `earlier` under a new name, saying `version`. */
function next(earlier, version) {
  const folder = folderOf(version);
  cpSync(folderOf(earlier), folder, { recursive: true, verbatimSymlinks: true });
  must(folder, earlier, version);
  const file = join(folder, "package.json");
  const about = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...about, version }, null, 2) + "\n");
  return folder;
}

execFileSync("tar", ["-xzf", values.tarball, "-C", work]);
const a = folderOf(from);
must(a, REPO, values.mirror);
must(a, FINGERPRINT, values.fingerprint);
// The second way to ask what the latest release is leads nowhere here.
replace(a, API, (values.mirror + "/").padEnd(API.length, "x"));
writeFileSync(join(a, "desktop/linux-service/botkins-release.asc"), readFileSync(values.key));
pack(from);
next(from, b);
pack(b);
const broken = next(b, c);
renameSync(join(broken, "bin/botkins-host"), join(broken, "bin/botkins-host.real"));
writeFileSync(
  join(broken, "bin/botkins-host"),
  '#!/bin/sh\ncase " $* " in *" serve "*) echo "This version does not stay up (it is made that way for the test)." >&2; exit 1 ;; esac\nexec "$(dirname "$0")/botkins-host.real" "$@"\n',
);
chmodSync(join(broken, "bin/botkins-host"), 0o755);
pack(c);
rmSync(work, { recursive: true, force: true });
console.log("A " + from + "\nB " + b + "\nC " + c);
