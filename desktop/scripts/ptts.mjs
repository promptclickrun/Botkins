// Stages the pinned Phonon runtime (ptts, desktop/speech/ptts-bundle.mjs) for one target: downloads
// the release archive, checks its SHA-256 against the pin, and puts the binary and its licenses in
// `destDir`. Used by after-pack.mjs (Electron, outside the ASAR, before signing), package-terminal.mjs
// (vendor/ptts) and the Dockerfile. Never runs an upstream installer. On macOS the binary is signed
// with Botkins' identity by electron-builder with the rest of the app (it sits in Resources).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PTTS_LICENSE, PTTS_VERSION, pttsAsset } from "../desktop/speech/ptts-bundle.mjs";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

export async function stagePtts({ platform, arch, destDir, cacheDir = process.env.BOTKINS_PTTS_CACHE || join(homedir(), ".cache", "botkins", "ptts", PTTS_VERSION), fetchImpl = fetch, log = () => {}, run = execFileSync } = {}) {
  const asset = pttsAsset(platform, arch);
  if (!asset) {
    log(`No pinned ptts for ${platform}-${arch}: local reading voices are off on that build.`);
    return null;
  }
  mkdirSync(cacheDir, { recursive: true });
  const archive = join(cacheDir, asset.file);
  if (!existsSync(archive) || sha256(archive) !== asset.sha256) {
    log(`Downloading ${asset.file}...`);
    const response = await fetchImpl(asset.url, { redirect: "follow" });
    if (!response.ok) throw new Error(`Failed to download ${asset.url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== asset.sha256) throw new Error(`SHA-256 mismatch for ${asset.file}: expected ${asset.sha256}, got ${digest}`);
    writeFileSync(archive, bytes);
  }
  const work = mkdtempSync(join(tmpdir(), "botkins-ptts-"));
  try {
    if (asset.format === "zip") {
      if (process.platform === "win32") run("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${work.replace(/'/g, "''")}' -Force`], { stdio: "pipe" });
      else run("unzip", ["-q", "-o", archive, "-d", work], { stdio: "pipe" });
    } else run("tar", ["-xzf", archive, "-C", work], { stdio: "pipe" });
    const root = join(work, asset.folder);
    const binary = join(root, asset.binary);
    if (!existsSync(binary)) throw new Error(`Expected ${asset.folder}/${asset.binary} in ${asset.file}`);
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    copyFileSync(binary, join(destDir, asset.binary));
    if (asset.binary === "ptts") chmodSync(join(destDir, asset.binary), 0o755);
    for (const notice of ["LICENSE-APACHE", "LICENSE-MIT"]) if (existsSync(join(root, notice))) copyFileSync(join(root, notice), join(destDir, notice));
    writeFileSync(join(destDir, "manifest.json"), JSON.stringify({ version: PTTS_VERSION, license: PTTS_LICENSE, target: asset.key, sha256: asset.sha256, binary: asset.binary }, null, 2) + "\n");
    return { binaryPath: join(destDir, asset.binary), asset };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const platform = process.argv[2] || process.platform;
  const arch = process.argv[3] || process.arch;
  const destDir = process.argv[4] || join(dirname(fileURLToPath(new URL("../package.json", import.meta.url))), "vendor", "ptts");
  stagePtts({ platform, arch, destDir, log: console.log })
    .then((staged) => staged && console.log("Staged ptts:", staged.binaryPath))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
