// Run from a clean, tagged release checkout on the Mac signing host.
//
//   npm run release -- [--notes <file>] [--resume] [--latest]
//
// The draft is marked as a prerelease and not the latest, so publishing it puts it on the preview
// lane; `npm run promote -- <version>` makes it the latest later, with the same files. With --latest
// the draft is a full release, which becomes the latest one the moment it is published.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isSigned, programsIn } from "./sign-windows-programs.mjs";

const repo = "promptclickrun/Botkins";
const repoArgs = ["--repo", repo];
const root = fileURLToPath(new URL("..", import.meta.url));
function run(tool, args, capture = false) {
  return execFileSync(tool, args, { cwd: root, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
}

function existingDraft(tag, run) {
  const list = JSON.parse(run("gh", ["release", "list", ...repoArgs, "--limit", "100", "--json", "tagName,isDraft"], true));
  const existing = list.find(release => release.tagName === tag);
  if (existing && !existing.isDraft) throw Error(tag + " is already published.");
  return existing;
}

export function uploadDraft({ version, names, local, notes, latest = false, run }) {
  const tag = "v" + version;
  const preview = version.includes("-preview.");
  if (latest && preview) throw Error("A preview is never the latest release.");
  for (const name of names) {
    if (!local.paths.has(name) || !local.files.has(name)) throw Error("Missing release file " + name);
  }
  const existing = existingDraft(tag, run);
  if (!existing) {
    // A prerelease and not the latest: only a copy that asked for previews sees it, until it is promoted.
    run("gh", ["release", "create", tag, ...repoArgs, "--verify-tag", "--draft", "--title", "Botkins " + version,
      ...(latest ? [] : ["--prerelease", "--latest=false"]),
      ...(notes ? ["--notes-file", notes] : ["--generate-notes"])]);
  }
  function remaining() {
    const draft = JSON.parse(run("gh", ["release", "view", tag, ...repoArgs, "--json", "isDraft,isPrerelease,assets"], true));
    if (!draft.isDraft) throw Error(tag + " is already published.");
    // What publishing it does depends on this flag, so a draft that says otherwise is not touched.
    if (draft.isPrerelease === latest) throw Error("The draft of " + tag + " is " + (latest ? "" : "not ") + "marked as a prerelease. " + (latest ? "Leave --latest out, or clear the mark: `gh release edit " + tag + " --repo " + repo + " --prerelease=false`." : "Mark it: `gh release edit " + tag + " --repo " + repo + " --prerelease --latest=false`."));
    const pending = new Set(names);
    for (const asset of draft.assets) {
      if (!pending.delete(asset.name) || asset.state !== "uploaded" || asset.digest !== "sha256:" + local.files.get(asset.name)) {
        throw Error("Draft asset does not match the release build: " + asset.name);
      }
    }
    return [...pending];
  }
  const missing = remaining();
  if (missing.length) run("gh", ["release", "upload", tag, ...repoArgs, ...missing.map(name => local.paths.get(name))]);
  if (remaining().length) throw Error("The draft upload is incomplete.");
  run(process.execPath, ["scripts/check-release.mjs", version]);
}

/** What a person does with the draft. */
export function nextSteps(version, latest) {
  const edit = "gh release edit v" + version + " --repo " + repo + " --draft=false ";
  if (latest) return "Publishing it makes it the latest release at once, for every copy:\n  " + edit + "--latest";
  const publish = "Publish it on the preview lane:\n  " + edit + "--prerelease --latest=false";
  return version.includes("-preview.") ? publish : publish + "\nTry it with \"Preview builds\" on. When it is good, make it the latest:\n  npm run promote -- " + version;
}

// The standalone package commands each build dist first. A full release builds it once from the
// validated tag and hands the same dist to all three packagers, which then skip their own build.
export function packageRelease({ root, version, commit, resume, run }) {
  const out = join(root, "release", version);
  const receipt = join(root, "release", ".built-" + version);
  if (resume) {
    if (!existsSync(receipt) || readFileSync(receipt, "utf8") !== commit) throw Error("Finish packaging this tagged commit before resuming its upload.");
    return;
  }
  if (existsSync(out)) throw Error("This version already has build output. Resume its completed build or use a fresh checkout.");
  // package-windows.mjs and package-linux.mjs run `npm ci` through the npm that started this run.
  if (!process.env.npm_execpath) throw Error("Start the release with npm run release.");
  rmSync(join(root, "dist"), { recursive: true, force: true });
  run("npm", ["run", "build"]);
  run(process.execPath, [join(root, "scripts/package-mac.mjs")]);
  run(process.execPath, [join(root, "scripts/package-windows.mjs")]);
  run(process.execPath, [join(root, "scripts/package-linux.mjs")]);
  writeFileSync(receipt, commit);
}

/** The programs in the Windows zip that are signed with our own certificate. */
const OUR_PROGRAMS = ["Botkins.exe", "resources/host/botkins-host.exe", "resources/host/bk-exec.exe", "resources/ptts/ptts.exe", "resources/sherpa/sherpa-onnx-offline.exe"];

/**
 * Every program in the Windows zip is signed: ours with a signature that verifies, the ones others
 * ship with their own.
 */
export function verifyWindowsSignatures(zip, temp, run, { ca = process.env.BOTKINS_WINDOWS_CA_FILE } = {}) {
  run("unzip", ["-q", zip, "*.exe", "-d", temp]);
  const found = programsIn(temp);
  for (const name of [...OUR_PROGRAMS, "resources/cua-driver/cua-driver.exe"]) {
    if (!found.includes(name)) throw Error("Missing " + name + " in the Windows zip.");
  }
  const unsigned = found.filter((name) => !isSigned(join(temp, ...name.split("/"))));
  if (unsigned.length) throw Error("Not signed in the Windows zip: " + unsigned.join(", ") + ".");
  for (const name of OUR_PROGRAMS) {
    run("osslsigncode", ["verify", ...(ca ? ["-CAfile", ca, "-TSA-CAfile", ca] : []), "-in", join(temp, ...name.split("/"))]);
  }
}

function verifyDesktopSignatures(files, version) {
  const temp = mkdtempSync(join(tmpdir(), "botkins-verify-desktop-"));
  try {
    run("ditto", ["-x", "-k", files.get("Botkins-" + version + "-arm64-mac.zip"), temp]);
    const app = join(temp, "Botkins.app");
    run("codesign", ["--verify", "--deep", "--strict", app]);
    run("spctl", ["--assess", "--type", "execute", app]);
    run("xcrun", ["stapler", "validate", app]);
    const cuaApp = join(app, "Contents", "Resources", "cua-driver", "CuaDriver.app");
    if (!existsSync(join(cuaApp, "Contents", "MacOS", "cua-driver"))) {
      throw Error("Missing bundled cua-driver inside Botkins.app.");
    }
    if (existsSync(join(cuaApp, "Contents", "embedded.provisionprofile"))) {
      throw Error("Unexpected upstream embedded.provisionprofile inside bundled CuaDriver.app.");
    }
    run("codesign", ["--verify", "--deep", "--strict", cuaApp]);
    // The host and the programs beside it are signed with the app, like every Mach-O in Resources.
    for (const name of ["botkins-host", "bk-exec", "botkins"]) {
      const file = join(app, "Contents", "Resources", "host", name);
      if (!existsSync(file)) throw Error("Missing host/" + name + " inside Botkins.app.");
      run("codesign", ["--verify", "--strict", file]);
    }
    // The Phonon runtime for local reading voices.
    const ptts = join(app, "Contents", "Resources", "ptts", "ptts");
    if (!existsSync(ptts)) throw Error("Missing bundled ptts inside Botkins.app.");
    run("codesign", ["--verify", "--strict", ptts]);
    // The speech to text runtime and its ONNX Runtime library, signed with the app the same way.
    for (const name of ["sherpa-onnx-offline", "libonnxruntime.dylib"]) {
      const file = join(app, "Contents", "Resources", "sherpa", name);
      if (!existsSync(file)) throw Error("Missing bundled sherpa/" + name + " inside Botkins.app.");
      run("codesign", ["--verify", "--strict", file]);
    }
    verifyWindowsSignatures(files.get("Botkins-" + version + "-win.zip"), join(temp, "windows"), run);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { resume: { type: "boolean" }, notes: { type: "string" }, latest: { type: "boolean" } } });
  const notes = values.notes && resolve(values.notes);
  if (notes) readFileSync(notes);
  if (!existsSync(join(root, "scripts/check-release.mjs"))) throw Error("This checkout needs the shared desktop and terminal release gate.");
  const { expectedFiles, readFolders, checkRelease, isPreview, notedPlatforms } = await import("./check-release.mjs");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  // A preview's notes (--notes) name its platforms.
  const platforms = isPreview(version) ? notedPlatforms(notes && readFileSync(notes, "utf8")) : undefined;
  const names = expectedFiles(version, platforms).map(file => file.name);
  const tag = "refs/tags/v" + version;
  const commit = run("git", ["rev-parse", "HEAD"], true).trim();
  if (run("git", ["status", "--porcelain", "--untracked-files=all"], true).trim()) throw Error("Build the release from a clean checkout.");
  const refs = run("git", ["ls-remote", "--exit-code", "https://github.com/" + repo + ".git", tag, tag + "^{}"], true);
  const tags = new Map(refs.trim().split("\n").map(line => line.split("\t").reverse()));
  if ((tags.get(tag + "^{}") ?? tags.get(tag)) !== commit) throw Error("Check out the commit tagged v" + version + " on GitHub.");
  if (process.platform !== "darwin" || process.env.BOTKINS_SIGN === "off") throw Error("Use the Mac release host with Windows signing enabled.");

  if (existingDraft("v" + version, run) && !values.resume) throw Error("A draft already exists. Resume its original build.");
  const out = join(root, "release", version);
  packageRelease({ root, version, commit, resume: values.resume, run });
  const local = await readFolders([out, join(out, "windows"), join(out, "linux")]);
  const problems = checkRelease({ version, platforms, ...local });
  if (problems.length) throw Error(problems.join("\n"));
  verifyDesktopSignatures(local.paths, version);
  uploadDraft({ version, names, local, notes, latest: values.latest === true, run });
  console.log("Verified GitHub draft for Botkins " + version + ".\n\n" + nextSteps(version, values.latest === true));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
