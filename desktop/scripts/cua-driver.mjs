// MIT-licensed cua-driver downloader, verifier and macOS re-signing helper.
// Never invokes upstream curl/shell installers. It resolves a GitHub Release (the newest stable
// `cua-driver-rs-vX.Y.Z`, or BOTKINS_CUA_DRIVER_VERSION), downloads the target's archive, and refuses
// it unless its bytes match the SHA-256 digest GitHub publishes for that release asset.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CUA_DRIVER_LICENSE,
  CUA_DRIVER_MIN_VERSION,
  CUA_DRIVER_REPO,
  CUA_DRIVER_TARGETS,
  assetFor,
  compareCuaDriverVersions,
  cuaDriverTag,
  normalizeTarget,
  parseCuaDriverVersion,
  resolveBundledCuaDriver,
} from "../desktop/cua-driver-bundle.mjs";

export {
  CUA_DRIVER_LICENSE,
  CUA_DRIVER_MIN_VERSION,
  CUA_DRIVER_REPO,
  CUA_DRIVER_TARGETS,
  assetFor,
  normalizeTarget,
  resolveBundledCuaDriver,
};

const API = `https://api.github.com/repos/${CUA_DRIVER_REPO}`;

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function defaultCacheDir(env = process.env) {
  if (env.BOTKINS_CUA_DRIVER_CACHE) return env.BOTKINS_CUA_DRIVER_CACHE;
  return join(homedir(), ".cache", "botkins", "cua-driver");
}

function githubHeaders(env) {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  return { accept: "application/vnd.github+json", "user-agent": "botkins-build", ...(token && { authorization: `Bearer ${token}` }) };
}

async function getJson(url, { fetchImpl, env }) {
  const response = await fetchImpl(url, { headers: githubHeaders(env), redirect: "follow" });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${url}`);
  return response.json();
}

/** The SHA-256 GitHub publishes for each asset of a release, by file name. */
function assetDigests(release) {
  const digests = {};
  for (const asset of release?.assets ?? []) {
    const match = /^sha256:([0-9a-f]{64})$/.exec(String(asset?.digest ?? ""));
    if (asset?.name && match) digests[asset.name] = match[1];
  }
  return digests;
}

/**
 * Picks the cua-driver release to bundle: BOTKINS_CUA_DRIVER_VERSION when set, otherwise the newest
 * stable `cua-driver-rs-vX.Y.Z` release at or above CUA_DRIVER_MIN_VERSION. Returns its version and
 * the per-asset SHA-256 digests GitHub publishes for it.
 */
export async function resolveCuaDriverRelease({ env = process.env, fetchImpl = fetch } = {}) {
  const wanted = env.BOTKINS_CUA_DRIVER_VERSION;
  if (wanted) {
    const version = parseCuaDriverVersion(wanted);
    if (!version) throw new Error(`BOTKINS_CUA_DRIVER_VERSION is not a release version: ${wanted}`);
    const release = await getJson(`${API}/releases/tags/${cuaDriverTag(version)}`, { fetchImpl, env });
    return { version, digests: assetDigests(release) };
  }
  // Every upstream driver release is marked pre-release, so /releases/latest does not find them.
  for (let page = 1; page <= 5; page++) {
    const releases = await getJson(`${API}/releases?per_page=100&page=${page}`, { fetchImpl, env });
    if (!Array.isArray(releases) || releases.length === 0) break;
    const stable = releases
      .filter((release) => !release.draft)
      .map((release) => ({ release, version: parseCuaDriverVersion(release.tag_name) }))
      .filter(({ release, version }) => version && release.tag_name === cuaDriverTag(version))
      .filter(({ version }) => compareCuaDriverVersions(version, CUA_DRIVER_MIN_VERSION) >= 0)
      .sort((a, b) => compareCuaDriverVersions(b.version, a.version));
    if (stable.length) return { version: stable[0].version, digests: assetDigests(stable[0].release) };
  }
  throw new Error(`No stable cua-driver release at or above ${CUA_DRIVER_MIN_VERSION} was found in ${CUA_DRIVER_REPO}.`);
}

/**
 * Downloads the target's archive for `release` into cacheDir (reusing a cached copy whose SHA-256
 * matches) and throws if the bytes do not match the digest GitHub publishes for that asset.
 */
export async function ensureArchive(platform, arch, release, { cacheDir = defaultCacheDir(), fetchImpl = fetch, log = () => {} } = {}) {
  const asset = assetFor(platform, arch, release.version);
  const sha256 = release.digests?.[asset.file];
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) {
    throw new Error(`GitHub publishes no SHA-256 digest for ${asset.file} in ${cuaDriverTag(release.version)}; refusing to bundle it.`);
  }
  const dir = join(cacheDir, release.version);
  mkdirSync(dir, { recursive: true });
  const archivePath = join(dir, asset.file);
  if (existsSync(archivePath)) {
    if (sha256File(archivePath) === sha256) return { asset: { ...asset, sha256 }, archivePath };
    rmSync(archivePath, { force: true });
  }
  log(`Downloading ${asset.file} (${cuaDriverTag(release.version)})...`);
  const response = await fetchImpl(asset.url, { redirect: "follow" });
  if (!response.ok) throw new Error(`Failed to download ${asset.url}: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(buffer).digest("hex");
  if (digest !== sha256) {
    throw new Error(`SHA-256 mismatch for ${asset.file}: expected ${sha256}, got ${digest}`);
  }
  const tmp = archivePath + ".part-" + process.pid;
  writeFileSync(tmp, buffer);
  copyFileSync(tmp, archivePath);
  rmSync(tmp, { force: true });
  return { asset: { ...asset, sha256 }, archivePath };
}

/**
 * Extracts the verified archive into `destDir`, strips upstream provisioning profile on macOS
 * (so Botkins' own Developer ID signing + notarization signs cleanly under Botkins' Team ID),
 * sets executable bits on Unix binaries, and records the version in manifest.json.
 */
export function extractArchive(archivePath, asset, destDir, { run = execFileSync } = {}) {
  const work = mkdtempSync(join(tmpdir(), "botkins-cua-extract-"));
  try {
    if (asset.format === "tar.gz") {
      run("tar", ["-xzf", archivePath, "-C", work], { stdio: "pipe" });
    } else if (asset.format === "zip") {
      if (process.platform === "win32") {
        run("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${work.replace(/'/g, "''")}' -Force`], { stdio: "pipe" });
      } else {
        run("unzip", ["-q", "-o", archivePath, "-d", work], { stdio: "pipe" });
      }
    } else {
      throw new Error(`Unknown archive format: ${asset.format}`);
    }

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });

    // Upstream release archives wrap their files in a single top-level directory
    // (e.g. `cua-driver-rs-0.73.0-darwin-universal/`). Unwrap it when present.
    let root = work;
    const expectedRel = asset.appBundleRelPath || asset.binaryRelPath;
    if (!existsSync(join(root, expectedRel))) {
      const entries = readdirSync(work).filter((name) => !name.startsWith(".") && name !== "__MACOSX");
      if (entries.length === 1 && statSync(join(work, entries[0])).isDirectory()) {
        root = join(work, entries[0]);
      }
    }

    if (asset.appBundleRelPath) {
      const appSrc = join(root, asset.appBundleRelPath);
      if (!existsSync(appSrc)) throw new Error(`Expected ${asset.appBundleRelPath} in ${basename(archivePath)}`);
      const appDest = join(destDir, asset.appBundleRelPath);
      cpSync(appSrc, appDest, { recursive: true });
      // Upstream ships an embedded provisioning profile tied to trycua's Team ID (no restricted
      // entitlements). Strip it before Botkins re-signs with Botkins' Developer ID + hardened runtime.
      rmSync(join(appDest, "Contents", "embedded.provisionprofile"), { force: true });
      for (const binName of ["cua-driver", "cua-cursor-theme"]) {
        const binPath = join(appDest, "Contents", "MacOS", binName);
        if (existsSync(binPath)) chmodSync(binPath, 0o755);
      }
    } else {
      const binSrc = join(root, asset.binaryRelPath);
      if (!existsSync(binSrc)) throw new Error(`Expected ${asset.binaryRelPath} in ${basename(archivePath)}`);
      const binDest = join(destDir, asset.binaryRelPath);
      copyFileSync(binSrc, binDest);
      if (!asset.binaryRelPath.endsWith(".exe")) chmodSync(binDest, 0o755);
    }

    for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      const noticeSrc = join(root, notice);
      if (existsSync(noticeSrc)) copyFileSync(noticeSrc, join(destDir, notice));
    }

    const binaryPath = join(destDir, asset.binaryRelPath);
    if (!existsSync(binaryPath)) throw new Error(`Missing staged binary: ${binaryPath}`);
    writeFileSync(
      join(destDir, "manifest.json"),
      JSON.stringify({ version: asset.version, tag: cuaDriverTag(asset.version), license: CUA_DRIVER_LICENSE, target: asset.key, sha256: asset.sha256, binary: asset.binaryRelPath }, null, 2) + "\n",
    );
    return { binaryPath, destDir };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Re-signs a staged macOS CuaDriver.app bundle with Botkins' Developer ID identity and hardened
 * runtime (inside-out: helper executables first, then the .app bundle).
 */
export function signMacCuaDriver(destDir, { identity, entitlements, run = execFileSync } = {}) {
  const appDir = join(destDir, "CuaDriver.app");
  if (!existsSync(appDir)) throw new Error(`Missing CuaDriver.app in ${destDir}`);
  rmSync(join(appDir, "Contents", "embedded.provisionprofile"), { force: true });
  const signId = identity || process.env.BOTKINS_MAC_SIGN_IDENTITY || process.env.CSC_NAME;
  if (!signId) return { signed: false, appDir };
  const baseArgs = ["--force", "--timestamp", "--options", "runtime", "--sign", signId];
  const entArgs = entitlements ? ["--entitlements", entitlements] : [];
  for (const binName of ["cua-cursor-theme", "cua-driver"]) {
    const binPath = join(appDir, "Contents", "MacOS", binName);
    if (existsSync(binPath)) run("codesign", [...baseArgs, ...entArgs, binPath], { stdio: "inherit" });
  }
  run("codesign", [...baseArgs, ...entArgs, appDir], { stdio: "inherit" });
  run("codesign", ["--verify", "--deep", "--strict", appDir], { stdio: "inherit" });
  return { signed: true, appDir };
}

export async function stageCuaDriver({ platform, arch, destDir, cacheDir, fetchImpl = fetch, env = process.env, release, log, signIdentity, entitlements, run } = {}) {
  const chosen = release ?? (await resolveCuaDriverRelease({ env, fetchImpl }));
  log?.(`Bundling cua-driver ${chosen.version}.`);
  const { asset, archivePath } = await ensureArchive(platform, arch, chosen, { cacheDir, fetchImpl, log });
  const staged = extractArchive(archivePath, asset, destDir, { run });
  if (asset.key.startsWith("darwin-") && signIdentity) {
    signMacCuaDriver(destDir, { identity: signIdentity, entitlements, run });
  }
  return { ...staged, asset, version: chosen.version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const platform = process.argv[2] || process.platform;
  const arch = process.argv[3] || process.arch;
  const destDir = process.argv[4] || join(dirname(fileURLToPath(new URL("../package.json", import.meta.url))), "vendor", "cua-driver");
  const signIdentity = process.env.BOTKINS_MAC_SIGN_IDENTITY || process.env.CSC_NAME || undefined;
  stageCuaDriver({ platform, arch, destDir, signIdentity, log: console.log })
    .then(({ binaryPath, version }) => console.log(`Staged cua-driver ${version}:`, binaryPath))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
