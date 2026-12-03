// Stages the pinned speech to text runtime (sherpa-onnx, desktop/speech/sherpa-bundle.mjs) for one
// target: downloads the release archive, checks its SHA-256 against the pin, and puts the program and
// its ONNX Runtime library side by side in `destDir`. Used by after-pack.mjs (Electron, outside the
// ASAR, before signing), package-terminal.mjs (vendor/sherpa) and the Dockerfile. On macOS both files
// are signed with Botkins' identity by electron-builder with the rest of the app (they sit in Resources).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHERPA_LICENSE, SHERPA_VERSION, sherpaAsset } from "../desktop/speech/sherpa-bundle.mjs";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const APACHE = "https://www.apache.org/licenses/LICENSE-2.0.txt";

export async function stageSherpa({ platform, arch, destDir, cacheDir = process.env.BOTKINS_SHERPA_CACHE || join(homedir(), ".cache", "botkins", "sherpa", SHERPA_VERSION), fetchImpl = fetch, log = () => {}, run = execFileSync } = {}) {
  const asset = sherpaAsset(platform, arch);
  if (!asset) {
    log(`No pinned sherpa-onnx for ${platform}-${arch}: local speech to text is off on that build.`);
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
  const work = mkdtempSync(join(tmpdir(), "botkins-sherpa-"));
  try {
    run("tar", ["-xjf", archive, "-C", work, ...asset.files.map((file) => `${asset.folder}/${file}`)], { stdio: "pipe" });
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    for (const file of asset.files) {
      const from = join(work, asset.folder, file);
      if (!existsSync(from)) throw new Error(`Expected ${asset.folder}/${file} in ${asset.file}`);
      copyFileSync(from, join(destDir, basename(file)));
    }
    if (!asset.binary.endsWith(".exe")) chmodSync(join(destDir, asset.binary), 0o755);
    writeFileSync(join(destDir, "NOTICE.txt"), [
      `sherpa-onnx ${SHERPA_VERSION} (https://github.com/k2-fsa/sherpa-onnx), Apache-2.0: ${APACHE}`,
      "ONNX Runtime (https://github.com/microsoft/onnxruntime), Copyright (c) Microsoft Corporation, MIT.",
      "",
    ].join("\n"));
    writeFileSync(join(destDir, "manifest.json"), JSON.stringify({ version: SHERPA_VERSION, license: SHERPA_LICENSE, target: asset.key, sha256: asset.sha256, binary: asset.binary }, null, 2) + "\n");
    return { binaryPath: join(destDir, asset.binary), asset };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const platform = process.argv[2] || process.platform;
  const arch = process.argv[3] || process.arch;
  const destDir = process.argv[4] || join(dirname(fileURLToPath(new URL("../package.json", import.meta.url))), "vendor", "sherpa");
  stageSherpa({ platform, arch, destDir, log: console.log })
    .then((staged) => staged && console.log("Staged sherpa-onnx:", staged.binaryPath))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
