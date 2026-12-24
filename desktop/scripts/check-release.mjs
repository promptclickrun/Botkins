#!/usr/bin/env node
// Checks that a release is whole, before it is published and before it becomes the latest one.
//
//   node scripts/check-release.mjs [version] [--dir <folder>]… [--platforms <list>] [--json]
//
// Every copy of Botkins looks for its update in a published release: the desktop app, a Linux
// tarball under systemd, and the terminal host (`botkins update`, and the one-line installer at
// releases/latest/download/install.sh). A release that is missing one file leaves one of them
// with "no build for this system". So a release is made as a draft, this check is run on the
// draft, and the draft is published only when it passes.
//
// From 0.18.3 on a version is plain (0.18.3) and has two lanes, which GitHub's `prerelease` flag
// tells apart: it is published as a prerelease (the preview lane), and later promoted to the
// latest release (the stable lane, scripts/promote.mjs) with the very same files. Every such
// release has every platform. Up to 0.18.2 a plain version was never a prerelease, and Intel Macs
// still had a build.
//
// A preview build of the old kind is a prerelease versioned 1.2.3-preview.1. No new ones are made.
// It may be for some platforms only, which its notes name on one line:
//   Platforms: mac-app, windows-app, linux-app-x64, terminal-linux-x64, docker
// It is checked against those (--platforms a,b for folders, which have no notes).
//
// Without --dir it reads the GitHub release v<version> (a draft too) with the GitHub CLI and
// compares the checksums GitHub reports, so nothing large is downloaded. With --dir it reads the
// files in those folders, as the package scripts leave them, and hashes each one.
//
// It checks that:
//   - every file a release must have is there (expectedFiles below is the one list);
//   - SHA256SUMS lists every tarball and AppImage, lists nothing else, and each checksum matches;
//   - SHA256SUMS carries a good signature from the Botkins release key (the fingerprint the
//     updaters and install.sh trust);
//   - latest-mac.yml is for this version, and install.sh trusts the same key.
//
// The Docker image is not a file of the release, so it is looked for where it is published:
// scripts/promote.mjs and .github/workflows/release.yml.
//
// It exits 0 when the release is whole, 1 when it is not, and 2 when it could not be read.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const REPO = "promptclickrun/Botkins";
/** The release key. desktop/linux-service/botkins-update-helper.mjs and install/install.sh trust the same one. */
export const FINGERPRINT = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// The same form desktop/desktop/updates.mjs takes. Written out here: the release check installs no packages.
const PREVIEW = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.[1-9]\d*$/;
const TERMINAL = ["linux-x64", "linux-arm64", "macos-x64", "macos-arm64"];
/** Every platform there has been: the names a "Platforms:" line may use. */
export const PLATFORMS = ["mac-app", "windows-app", "linux-app-x64", "linux-app-arm64", ...TERMINAL.map((target) => "terminal-" + target), "docker"];
/** The last release with a build for Intel Macs, and the last whose plain version was never a prerelease. */
export const INTEL_MAC_LAST = "0.18.2";
export const isPreview = (version) => PREVIEW.test(version);
export const isStable = (version) => STABLE.test(version);
/** Negative, zero or positive as the plain version `a` is older than, the same as or newer than `b`. */
export function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}
/** Whether a release has the preview lane and the stable lane: a plain version from 0.18.3 on. */
export const hasLanes = (version) => STABLE.test(version) && compareVersions(version, INTEL_MAC_LAST) > 0;
/** The platforms that every plain release of `version` has, on both lanes. */
export const platformsFor = (version) => (hasLanes(version) ? PLATFORMS.filter((platform) => platform !== "terminal-macos-x64") : PLATFORMS);
/** The lane of a release as GitHub tells it, or "draft" while it is on none. */
export const laneOf = (release) => (release.draft ? "draft" : release.prerelease ? "preview" : "stable");
/** The platforms a release's notes name, or [] when they name none. */
export const notedPlatforms = (notes) => (/^Platforms:[ \t]*(.+?)[ \t]*$/im.exec(notes ?? "")?.[1] ?? "").split(",").map((one) => one.trim()).filter(Boolean);

/** Every file there can be, each with the platform it is for (none: every release has it). */
function releaseFiles(version) {
  const file = (platform, name, use, signed = false) => ({ platform, name, signed, use });
  return [
    file("mac-app", "Botkins-" + version + "-arm64-mac.zip", "the desktop app on a Mac"),
    file("mac-app", "Botkins-" + version + "-arm64-mac.zip.blockmap", "the desktop app's update on a Mac"),
    file("mac-app", "latest-mac.yml", "the desktop app's update on a Mac"),
    file("windows-app", "Botkins-" + version + "-win.zip", "the desktop app on Windows"),
    file("linux-app-x64", "Botkins-" + version + ".AppImage", "the desktop app on Linux", true),
    file("linux-app-arm64", "Botkins-" + version + "-arm64.AppImage", "the desktop app on Linux", true),
    file("linux-app-x64", "botkins-desktop-" + version + ".tar.gz", "the desktop app's update on Linux", true),
    file("linux-app-arm64", "botkins-desktop-" + version + "-arm64.tar.gz", "the desktop app's update on Linux", true),
    ...TERMINAL.map((target) => file("terminal-" + target, "botkins-terminal-" + version + "-" + target + ".tar.gz", "`botkins update` and the installer on " + target.replace("-", "/"), true)),
    // The one-line installer takes the latest release, which a preview never is.
    file("installer", "install.sh", "the one-line installer"),
    file(undefined, "SHA256SUMS", "every updater's check"),
    file(undefined, "SHA256SUMS.asc", "every updater's check"),
    file(undefined, "botkins-release.asc", "a person who checks a download by hand"),
  ];
}

/**
 * Every file a release of `version` must have. A plain release has every platform of its time; a
 * preview has the ones it names.
 * @returns [{ name, signed, use }]: `signed` files must be in SHA256SUMS; `use` says who needs the file.
 */
export function expectedFiles(version, platforms) {
  const preview = PREVIEW.test(version);
  if (!preview && !STABLE.test(version)) throw new Error("A release has a version like 1.2.3 or 1.2.3-preview.1, not " + version + ".");
  if (preview) {
    if (!platforms?.length) throw new Error("A preview names its platforms on a \"Platforms:\" line in its notes: " + PLATFORMS.join(", ") + ".");
    const unknown = platforms.filter((one) => !PLATFORMS.includes(one));
    if (unknown.length) throw new Error("The \"Platforms:\" line names " + unknown.join(", ") + ". The names are: " + PLATFORMS.join(", ") + ".");
  }
  const wanted = preview ? [...platforms] : [...platformsFor(version), "installer"];
  return releaseFiles(version)
    .filter(({ platform }) => !platform || wanted.includes(platform))
    .map(({ name, signed, use }) => ({ name, signed, use }));
}

/** SHA256SUMS as { sums: Map(name → hex), problems }. */
export function parseSums(text) {
  const sums = new Map();
  const problems = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([a-f0-9]{64})  (\S.*)$/.exec(line);
    if (!match) problems.push("SHA256SUMS has a line that is not a checksum and a name: " + line.slice(0, 80));
    else if (sums.has(match[2])) problems.push("SHA256SUMS lists " + match[2] + " twice.");
    else sums.set(match[2], match[1]);
  }
  return { sums, problems };
}

/**
 * Compares what a release has with what it must have.
 * @param options.files  Map(name → the file's SHA-256 as hex, or undefined when it is not known).
 * @param options.sums   The text of SHA256SUMS, or undefined when the release has none.
 * @returns the problems, one sentence each. None means the files are right.
 */
export function checkFiles({ version, files, sums, platforms }) {
  let expected;
  try {
    expected = expectedFiles(version, platforms);
  } catch (error) {
    return [error.message];
  }
  const problems = expected.filter(({ name }) => !files.has(name)).map(({ name, use }) => name + " is missing. It is needed for " + use + ".");
  // A build for Intel Macs would be offered to them, and there is no such build any more.
  if (hasLanes(version)) {
    problems.push(...releaseFiles(version).filter(({ name, platform }) => platform === "terminal-macos-x64" && files.has(name)).map(({ name }) => name + " is for Intel Macs, and " + INTEL_MAC_LAST + " was the last version for them."));
  }
  // A preview's build for a platform it doesn't name would still be offered to that platform.
  if (PREVIEW.test(version)) {
    const named = new Set(expected.map(({ name }) => name));
    problems.push(...releaseFiles(version).filter(({ name }) => files.has(name) && !named.has(name) && name !== "install.sh").map(({ name, platform }) => name + " is for " + platform + ", which the \"Platforms:\" line does not name."));
  }
  if (sums === undefined) return problems;
  const parsed = parseSums(sums);
  problems.push(...parsed.problems);
  const signed = new Set(expected.filter((file) => file.signed).map((file) => file.name));
  for (const name of signed) {
    if (!files.has(name)) continue;
    const listed = parsed.sums.get(name);
    if (!listed) problems.push("SHA256SUMS does not list " + name + ", so no updater will install it.");
    else if (!files.get(name)) problems.push("The checksum of " + name + " is not known here, so it was not compared. Check the files themselves with --dir.");
    else if (listed !== files.get(name)) problems.push(name + " does not match its checksum in SHA256SUMS.");
  }
  for (const name of parsed.sums.keys()) {
    if (!signed.has(name)) problems.push("SHA256SUMS lists " + name + ", which is not a file of " + version + ".");
  }
  return problems;
}

/** latest-mac.yml must be for this version and name this version's ZIP. */
export function checkMacManifest(text, version) {
  const problems = [];
  if (!new RegExp("^version: " + version.replaceAll(".", "\\.") + "\\s*$", "m").test(text)) problems.push("latest-mac.yml is not for " + version + ", so a Mac will not take this update.");
  if (!text.includes("Botkins-" + version + "-arm64-mac.zip")) problems.push("latest-mac.yml does not name Botkins-" + version + "-arm64-mac.zip.");
  return problems;
}

/** install.sh must trust the release key and no other. */
export function checkInstaller(text) {
  const trusted = /^FINGERPRINT="([0-9A-F]+)"$/m.exec(text)?.[1];
  return trusted === FINGERPRINT ? [] : ["install.sh trusts " + (trusted ? "the key " + trusted : "no key") + ", not the Botkins release key."];
}

/**
 * SHA256SUMS must carry a good signature from the release key.
 * @param paths { sums, signature, key }: SHA256SUMS, SHA256SUMS.asc and botkins-release.asc.
 */
export function checkSignature(paths, fingerprint = FINGERPRINT) {
  const home = mkdtempSync(join(tmpdir(), "botkins-release-check-"));
  try {
    const keyring = join(home, "release.gpg");
    execFileSync("gpg", ["--batch", "--yes", "--homedir", home, "--dearmor", "--output", keyring, paths.key], { stdio: "ignore" });
    let status;
    try {
      status = execFileSync("gpgv", ["--homedir", home, "--status-fd=1", "--keyring", keyring, paths.signature, paths.sums], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return ["SHA256SUMS has no good signature from the key in botkins-release.asc."];
    }
    const signer = status.split("\n").map((line) => line.split(" ")).find((words) => words[0] === "[GNUPG:]" && words[1] === "VALIDSIG")?.[2];
    return signer === fingerprint ? [] : ["SHA256SUMS is signed by " + (signer ?? "an unknown key") + ", not the Botkins release key (" + fingerprint + ")."];
  } catch (error) {
    if (error.code === "ENOENT") return ["GnuPG is needed to check the signature, and it is not installed."];
    return ["botkins-release.asc could not be read as a key."];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The whole check, on files that are already listed and within reach. */
export function checkRelease({ version, files, paths, platforms, fingerprint = FINGERPRINT }) {
  const read = (name) => (paths.has(name) ? readFileSync(paths.get(name), "utf8") : undefined);
  const problems = checkFiles({ version, files, platforms, sums: read("SHA256SUMS") });
  if (["SHA256SUMS", "SHA256SUMS.asc", "botkins-release.asc"].every((name) => paths.has(name))) {
    problems.push(...checkSignature({ sums: paths.get("SHA256SUMS"), signature: paths.get("SHA256SUMS.asc"), key: paths.get("botkins-release.asc") }, fingerprint));
  }
  if (paths.has("latest-mac.yml")) problems.push(...checkMacManifest(read("latest-mac.yml"), version));
  if (paths.has("install.sh")) problems.push(...checkInstaller(read("install.sh")));
  return problems;
}

const SMALL = ["SHA256SUMS", "SHA256SUMS.asc", "botkins-release.asc", "latest-mac.yml", "install.sh"];

/** The GitHub release v<version>, a draft too: its files with GitHub's own checksums, and the small files downloaded into `dir`. */
export function readGitHub(version, dir, gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })) {
  // A draft has no address by its tag, so the release is found in the list.
  const release = JSON.parse(gh(["api", "repos/" + REPO + "/releases?per_page=100"])).find((entry) => entry.tag_name === "v" + version);
  if (!release) throw new Error("GitHub has no release v" + version + " that this account can see.");
  const files = new Map(release.assets.map((asset) => [asset.name, /^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "") ? asset.digest.slice(7) : undefined]));
  const small = SMALL.filter((name) => files.has(name));
  if (small.length) gh(["release", "download", "v" + version, "--repo", REPO, "--dir", dir, "--clobber", ...small.flatMap((name) => ["--pattern", name])]);
  return { files, paths: new Map(small.map((name) => [name, join(dir, name)])), where: release.draft ? "a draft on GitHub" : release.prerelease ? "a prerelease on GitHub" : "published on GitHub", lane: laneOf(release), prerelease: release.prerelease === true, notes: release.body ?? "", release };
}

/** The files in `dirs`, each hashed. */
export async function readFolders(dirs) {
  const files = new Map();
  const paths = new Map();
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!statSync(path).isFile() || files.has(name)) continue;
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(path)) hash.update(bytes);
      files.set(name, hash.digest("hex"));
      paths.set(name, path);
    }
  }
  return { files, paths, where: "in " + dirs.join(" and ") };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: "string", multiple: true }, platforms: { type: "string" }, json: { type: "boolean" } } });
  const version = (positionals[0] ?? JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version).replace(/^v/, "");
  const temp = mkdtempSync(join(tmpdir(), "botkins-release-files-"));
  try {
    const found = values.dir ? await readFolders(values.dir) : readGitHub(version, temp);
    const preview = isPreview(version);
    const platforms = preview ? (values.platforms ? notedPlatforms("Platforms: " + values.platforms) : notedPlatforms(found.notes)) : isStable(version) ? platformsFor(version) : undefined;
    const problems = checkRelease({ version, files: found.files, paths: found.paths, platforms: preview ? platforms : undefined });
    if (preview && found.prerelease === false) problems.push("The release is not marked as a prerelease. A preview must be, or it becomes the latest release and no copy can read it.");
    if (!preview && !hasLanes(version) && found.prerelease) problems.push("The release is marked as a prerelease. No copy of Botkins updates to a stable version marked as one.");
    const lane = { draft: "not on a lane yet", preview: "on the preview lane", stable: "on the stable lane" }[found.lane];
    const what = "Botkins " + version + " (" + found.where + (lane ? ", " + lane : "") + ")";
    const refusal = preview ? "Do not publish it." : !hasLanes(version) ? "Do not publish it as the latest release." : { preview: "Do not promote it.", stable: "It is already out. The next version has to put this right." }[found.lane] ?? "Do not publish it.";
    if (values.json) console.log(JSON.stringify({ version, where: found.where, ...(found.lane && { lane: found.lane }), ok: problems.length === 0, problems, ...(platforms && { platforms }) }));
    else if (problems.length) console.log(what + " is not whole:\n\n" + problems.map((problem) => "  - " + problem).join("\n") + "\n\n" + refusal);
    else console.log(what + " is whole: " + expectedFiles(version, platforms).length + " files and signed checksums that match" + (preview ? ", for " + platforms.join(", ") + "." : ", and an installer and a Mac manifest for this version.") + (hasLanes(version) ? " The Docker image is not one of the files, and was not looked for here." : ""));
    process.exitCode = problems.length ? 1 : 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
