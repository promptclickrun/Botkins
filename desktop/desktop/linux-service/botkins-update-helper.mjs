#!/usr/bin/env node
// Installed by the administrator in /usr/local/libexec; runs independently of the app service.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

// The app reads this line to see whether the installed helper is new enough for what it offers
// (rust/crates/bk-host/src/shell.rs). 2: a preview has a release's own name, and the way back also
// leads to the last release with the JavaScript host. Helpers before 2 don't have the line.
export const helperVersion = 2;

const repo = "https://github.com/promptclickrun/Botkins";
const fingerprint = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// A preview's own name, as previews had up to 0.18.2. Today a preview is a published release that is
// not the latest one yet. Either is taken only when this job is started as botkins-update@preview.service.
const preview = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.[1-9]\d*$/;
const versionFolder = /^botkins-desktop-(\d+\.\d+\.\d+(?:-preview\.[1-9]\d*)?)(?:-arm64)?$/;
// The last release with the JavaScript host: where whoever came from it can go back to.
const lastJavascript = "0.18.2";
const fail = message => { throw new Error(message); };
function rootDirectory(path) {
  for (;;) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) fail("The updater needs a root-owned install directory and parents.");
    if (path === dirname(path)) return;
    path = dirname(path);
  }
}

function directoryName(version, arch) {
  if (!(stable.test(version) || preview.test(version)) || !["arm64","x64"].includes(arch)) fail("Unsupported release version or architecture.");
  return "botkins-desktop-" + version + (arch === "arm64" ? "-arm64" : "");
}

// Semver order for the two forms taken here: 1.2.3-preview.2 < 1.2.3-preview.10 < 1.2.3.
function newer(next, current) {
  const parts = (version) => {
    const [core, number] = version.split("-preview.");
    return [...core.split(".").map(BigInt), number === undefined ? 1n : 0n, BigInt(number ?? 0)];
  };
  const a = parts(next), b = parts(current);
  const different = a.findIndex((part, i) => part !== b[i]);
  return different >= 0 && a[different] > b[different];
}

// Takes away every version directory but the ones in `keep` and the one `current` resolves to.
// Only real directories named like a version go; nothing here throws, since an update that went
// well is not undone by an old directory that wouldn't go.
export function pruneVersions(installRoot, currentLink, keep) {
  const removed = [];
  let inUse;
  try { inUse = basename(realpathSync(currentLink)); } catch { return removed; }
  let names;
  try { names = readdirSync(installRoot); } catch { return removed; }
  for (const name of names) {
    if (!versionFolder.test(name) || keep.includes(name) || name === inUse) continue;
    try {
      if (!lstatSync(join(installRoot, name)).isDirectory()) continue;
      rmSync(join(installRoot, name), {force:true, recursive:true});
      removed.push(name);
    } catch {}
  }
  return removed;
}

export function performUpdate({ archive, installRoot, currentLink, service, version, arch = process.arch,
  execFile = execFileSync, systemctl = "systemctl", verifyOwnership = true, healthWindowMs = 60_000, back = false }) {
  if (!isAbsolute(installRoot) || installRoot !== resolve(installRoot) || currentLink !== join(installRoot, "current") ||
      !/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*\.service$/.test(service)) fail("Invalid Botkins systemd install configuration.");
  if (verifyOwnership) rootDirectory(installRoot);
  const top = directoryName(version, arch);
  const target = join(installRoot, top);
  const prior = resolve(installRoot, readlinkSync(currentLink));
  const oldVersion = basename(prior).match(versionFolder)?.[1];
  if (dirname(prior) !== installRoot || !oldVersion || !lstatSync(prior).isDirectory()) fail("Invalid current Botkins version directory.");
  if (back) {
    if (!stable.test(version) || !newer(oldVersion, version)) fail("Going back needs a release that is older than the installed one.");
  } else if (!newer(version, oldVersion)) fail("The release must be newer than the installed version.");
  // The version wanted may be the one kept from before: whoever went back and comes again has it.
  // What was just verified takes its place.
  if (existsSync(target) && (target === prior || !lstatSync(target).isDirectory())) fail("Something else has the name of the requested version directory.");
  const names = execFile("tar", ["-tzf", archive], {encoding:"utf8", maxBuffer:32 * 1024 * 1024}).trimEnd().split("\n");
  if (names.some(path => path.split("/")[0] !== top || path.split("/").includes(".."))) fail("Unexpected paths in the signed release.");
  const temp = mkdtempSync(join(installRoot, ".update-"));
  const stage = join(temp, top);
  const restart = () => execFile(systemctl, ["restart", service], {stdio:"ignore", timeout:60_000});
  const kept = join(temp, "kept");
  let installed = false, switched = false;
  try {
    execFile("tar", ["--no-same-owner","--no-same-permissions","-xzf",archive,"-C",temp], {stdio:"ignore"});
    const sandbox = join(stage,"chrome-sandbox");
    if (!lstatSync(stage).isDirectory() || !lstatSync(sandbox).isFile() || !lstatSync(join(stage,"botkins-desktop")).isFile()) fail("Missing packaged Linux executable or sandbox.");
    if (verifyOwnership) chownSync(sandbox, 0, 0);
    chmodSync(sandbox, verifyOwnership ? 0o4755 : 0o755);
    symlinkSync(prior, join(temp,"previous"));
    symlinkSync(target, join(temp,"next"));
    // The kept copy steps aside for the one just verified, and comes back if that one fails.
    if (existsSync(target)) renameSync(target, kept);
    renameSync(stage, target);
    installed = true;
    renameSync(join(temp,"next"), currentLink);
    switched = true;
    restart();
    const until = Date.now() + healthWindowMs;
    let initial;
    for (;;) {
      execFile(systemctl, ["is-active","--quiet",service], {stdio:"ignore", timeout:15_000});
      const invocation = String(execFile(systemctl, ["show","-p","InvocationID","--value",service], {encoding:"utf8", timeout:15_000})).trim();
      if (verifyOwnership && !/^[0-9a-f]{32}$/i.test(invocation)) fail("The new service has no running invocation.");
      if (initial !== undefined && invocation !== initial) fail("The new Botkins service restarted during its health check.");
      initial = invocation;
      if (Date.now() >= until) break;
      execFile("sleep", ["1"]);
    }
    // Up and healthy: keep only this version and the one before it. After the restart and the
    // health window, so the service is never held back by it.
    pruneVersions(installRoot, currentLink, [top, basename(prior)]);
  } catch (error) {
    if (switched) {
      renameSync(join(temp,"previous"), currentLink);
      execFile(systemctl, ["reset-failed", service], {stdio:"ignore"});
      restart();
    }
    if (installed) rmSync(target, {force:true, recursive:true});
    if (existsSync(kept)) renameSync(kept, target);
    throw error;
  } finally {
    rmSync(temp, {force:true, recursive:true});
  }
}

export async function verifyRelease(dir, name, keyring, trusted = fingerprint) {
  const sums = join(dir, "SHA256SUMS");
  const status = execFileSync("gpgv", ["--homedir",dir,"--status-fd=1","--keyring",keyring,sums+".asc",sums], {encoding:"utf8"});
  if (!status.split("\n").some(line => line.split(" ").slice(0,3).join(" ") === "[GNUPG:] VALIDSIG " + trusted)) fail("Unknown Botkins release signing key.");
  const matches = readFileSync(sums,"utf8").split(/\r?\n/).map(line => /^([a-f0-9]{64})  (.+)$/.exec(line)).filter(m => m && m[2] === name);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(join(dir,name))) hash.update(bytes);
  if (matches.length !== 1 || matches[0][1] !== hash.digest("hex")) fail("The archive does not match its signed checksum.");
}

/**
 * The newest preview newer than `after` whose signed checksum list names this computer's tarball,
 * or nothing. Read from the release feed, which has every published release: with the latest one as
 * `after`, what is newer is published and not the latest. What is installed is still decided by the
 * signature.
 */
export async function newestPreview({ after, arch = process.arch, fetcher = fetch, headers }) {
  const feed = await fetcher(repo + "/releases.atom", {headers, signal:AbortSignal.timeout(30_000)});
  if (!feed.ok) return;
  const tag = repo + "/releases/tag/v";
  const found = [...(await feed.text()).matchAll(/href="([^"]+)"/g)]
    .flatMap(([, href]) => (href.startsWith(tag) ? [href.slice(tag.length)] : []))
    .filter(version => (stable.test(version) || preview.test(version)) && newer(version, after))
    .sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
  for (const version of found.slice(0, 5)) {
    const sums = await fetcher(repo + "/releases/download/v" + version + "/SHA256SUMS", {headers, signal:AbortSignal.timeout(30_000)});
    if (sums.ok && (await sums.text()).split(/\r?\n/).some(line => line.endsWith("  " + directoryName(version, arch) + ".tar.gz"))) return version;
  }
}

/**
 * The release that `installed` can go back to: the latest one while `installed` is ahead of it, else
 * the last one with the JavaScript host. Nobody else names a version.
 */
export function wayBack(installed, latest) {
  if (newer(installed, latest)) return latest;
  if (newer(installed, lastJavascript)) return lastJavascript;
  fail("There is no earlier release to go back to from Botkins " + installed + ".");
}

async function main() {
  // No argument: the latest release. The template unit passes --preview or --back.
  const mode = process.argv[2];
  if (mode !== undefined && mode !== "--preview" && mode !== "--back") fail("Unknown update mode.");
  const configPath = "/etc/botkins/update.json";
  rootDirectory(dirname(configPath));
  for (const file of [configPath, "/etc/botkins/release.gpg"]) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) fail("Unsafe Botkins updater configuration.");
  }
  const config = JSON.parse(readFileSync(configPath,"utf8"));
  const headers = { "User-Agent":"Botkins-systemd-updater" };
  // The release page, not GitHub's API: the API answers an address that is not signed in only 60
  // times an hour, counted for everyone behind that address, so a server can be refused through
  // no fault of its own. /releases/latest leads to the latest release that is neither a draft
  // nor a pre-release. What is installed is decided below, by the signature on its checksums.
  const page = await fetch(repo + "/releases/latest", {headers, redirect:"manual", signal:AbortSignal.timeout(30_000)});
  // Only the project's own address counts as an answer.
  const location = page.headers.get("location") ?? "";
  const latest = location.startsWith(repo + "/releases/tag/") ? /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(location.slice((repo + "/releases/tag/").length))?.[1] : undefined;
  if (!latest) fail("Cannot read the latest public Botkins release. Try again later.");
  const installed = () => basename(readlinkSync(config.currentLink)).match(versionFolder)?.[1] ?? fail("Invalid current Botkins version directory.");
  const version = mode === "--back" ? wayBack(installed(), latest) : (mode === "--preview" && await newestPreview({after:latest, headers})) || latest;
  const name = directoryName(version,process.arch) + ".tar.gz";
  const dir = mkdtempSync(join(tmpdir(), "botkins-download-"));
  try {
    for (const file of [name,"SHA256SUMS","SHA256SUMS.asc"]) {
      const url = repo + "/releases/download/v" + version + "/" + file;
      const asset = await fetch(url,{headers, signal:AbortSignal.timeout(300_000)});
      if (asset.status === 404) fail("Missing public release asset " + file);
      if (!asset.ok || !asset.body) fail("Failed to download " + file);
      await pipeline(asset.body,createWriteStream(join(dir,file),{flags:"wx",mode:0o600}));
    }
    await verifyRelease(dir, name, "/etc/botkins/release.gpg");
    const {installRoot,currentLink,service} = config;
    performUpdate({archive:join(dir,name), installRoot,currentLink,service, version, back: mode === "--back"});
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
