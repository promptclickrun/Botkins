import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { chmod, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { run, versionOf } from "../../cli.mjs";
import { ProviderCli } from "../../cli-resolver.mjs";

/**
 * The engine release the Botkins harness runs, pinned with each archive's SHA-256 (the release's own
 * SHA256SUMS). A newer engine is a code change here, so every install runs one known version.
 */
export const ENGINE = {
  version: "2.3.2",
  /**
   * The only engine version this harness runs: the gateway's clean-up of the engine's own prompt
   * text (harness/botkins-scrub.mjs) is verified against it, so another version is never used.
   */
  minimum: "2.3.2",
  base: "https://github.com/anomalyco/opencode/releases/download/v",
  assets: {
    "darwin-arm64": { file: "opencode-darwin-arm64.zip", sha256: "31ab5a06a29edc7e49b895f35c2b64ebfe7c7f0437b0f2581b006efcd79fee1a" },
    "darwin-x64": { file: "opencode-darwin-x64.zip", sha256: "1875a6d1106702f04c9468831563c061bd00337f891a1b4a6cd151155e6aaf5c" },
    "linux-arm64": { file: "opencode-linux-arm64.tar.gz", sha256: "9d10185acdb72336e086e699ca363a6065f410fd3c1caed0dc8046e95ac06ccb" },
    "linux-x64": { file: "opencode-linux-x64.tar.gz", sha256: "563b5d663637226b6e3bb4bb6803281bc39b0d2cd88db06d674b6420aab009b0" },
    "win32-arm64": { file: "opencode-windows-arm64.zip", sha256: "13dabbf6874c8abfc7ff44bee0e64c3758e918a0e27f56f74173c353d56a842d" },
    "win32-x64": { file: "opencode-windows-x64.zip", sha256: "8ad59f1992a0594d8bd72b5ed3be1f5bfffcd9d1756853eec7e5d3141c25be1f" },
  },
};

const EXE = process.platform === "win32" ? "opencode.exe" : "opencode";

/** The whole download may take this long (the release is about 100 MB). */
export const DOWNLOAD_MS = 10 * 60_000;
/** A download that sends nothing for this long has stalled, and is stopped. */
export const IDLE_MS = 60_000;

/** An engine problem, said the Botkins way. The engine's own name and output never reach the person. */
export class EngineError extends Error {
  constructor(message, code = "BOTKINS_ENGINE") {
    super(message);
    this.code = code;
  }
}

/** -1, 0 or 1 as version a is older, the same or newer than b ("2.3.2" style; anything after a "-" is ignored). */
export function compareVersions(a, b) {
  const parts = (v) => String(v ?? "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

/** This computer's release asset, or null when the engine has none for it. */
export function assetFor(platform = process.platform, arch = process.arch) {
  return ENGINE.assets[platform + "-" + arch] ?? null;
}

/**
 * Finds, checks and installs the engine program.
 *   1. The Botkins-managed copy in the data folder (installed here before).
 *   2. A copy on PATH, only when it is exactly the pinned version.
 *   3. The pinned release, downloaded into the data folder and checked against its SHA-256.
 * Any other version is never used: PATH is no silent fallback for an engine Botkins hasn't verified.
 */
export class EngineInstall {
  /**
   * @param options.dir      The folder the managed copy lives in (under the Botkins data folder).
   * @param options.fetcher  fetch, for tests.
   * @param options.onPath   Looks the program up on PATH (findBinary), for tests.
   * @param options.versionOf  Reads a program's version, for tests.
   * @param options.download False to never download (tests).
   */
  /**
   * @param options.onInstall  Called when a download starts, so a turn can say so (the harness's status line).
   * @param options.downloadMs / options.idleMs  The download's limits, for tests.
   */
  constructor({ dir, fetcher = fetch, onPath, versionOf: readVersion, download = true, platform = process.platform, arch = process.arch, onInstall = () => {}, downloadMs = DOWNLOAD_MS, idleMs = IDLE_MS } = {}) {
    if (!dir) throw new Error("The engine install needs a folder in the Botkins data folder.");
    this.dir = dir;
    this.fetcher = fetcher;
    if (!onPath) this.resolver = new ProviderCli({ command: "opencode", prefer: ready => ready.find(item => item.version === ENGINE.version) });
    this.onPath = onPath;
    this.readVersion = readVersion ?? (async (file) => versionOf((await run(file, ["--version"], { env: { PATH: process.env.PATH ?? "" }, timeoutMs: 15000 })).stdout));
    this.download = download;
    this.platform = platform;
    this.arch = arch;
    this.installing = null;
    this.onInstall = onInstall;
    this.downloadMs = downloadMs;
    this.idleMs = idleMs;
  }
  /** Where the managed copy of the pinned version is. */
  get managed() {
    return join(this.dir, ENGINE.version, this.platform === "win32" ? "opencode.exe" : EXE);
  }
  async usable(file) {
    if (!file) return null;
    const version = await this.readVersion(file).catch(() => "");
    if (!version) return { file, version: "", ok: false };
    // The exact release only: a prerelease (2.3.2-beta.1) or a custom build (2.3.2+fork) is not
    // the verified release, and its prompt text may not match the gateway's check.
    return { file, version, ok: version === ENGINE.version };
  }
  async external() {
    if (this.onPath) return this.usable(await this.onPath());
    const { selected } = await this.resolver.scan();
    return selected && { file: selected.path, version: selected.version, ok: selected.version === ENGINE.version };
  }
  /** Checks for an already-installed verified binary without downloading. */
  async findInstalled() {
    if (existsSync(this.managed)) {
      const found = await this.usable(this.managed);
      if (found?.ok) return found;
    }
    const onPath = await this.external();
    return onPath?.ok ? onPath : null;
  }
  /** Whether this platform has a release asset and downloads are enabled. */
  canDownload() {
    return Boolean(this.download) && assetFor(this.platform, this.arch) !== null;
  }
  /** Whether the verified engine is already installed locally or downloadable on this platform. */
  async available() {
    if (this.canDownload()) return true;
    return (await this.findInstalled().catch(() => null)) !== null;
  }
  /** The program to run: { file, version }. Throws EngineError when none can run. */
  async locate() {
    if (existsSync(this.managed)) {
      const found = await this.usable(this.managed);
      if (found?.ok) return found;
    }
    const onPath = await this.external();
    if (onPath?.ok) return onPath;
    if (!this.download) {
      if (onPath && onPath.version) throw new EngineError("The Botkins harness engine on this computer is version " + onPath.version + ". It needs version " + ENGINE.version + ".", "BOTKINS_ENGINE_OLD");
      throw new EngineError("The Botkins harness engine isn't installed yet.", "BOTKINS_ENGINE_MISSING");
    }
    this.installing ??= this.install().finally(() => {
      this.installing = null;
    });
    return this.installing;
  }
  /** Downloads the pinned release into the data folder, checks its SHA-256 and unpacks it. */
  async install() {
    const asset = assetFor(this.platform, this.arch);
    if (!asset) throw new EngineError("The Botkins harness engine has no release for this computer (" + this.platform + " " + this.arch + ").", "BOTKINS_ENGINE_UNSUPPORTED");
    const folder = join(this.dir, ENGINE.version);
    const staging = folder + ".part-" + process.pid;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      const archive = join(staging, asset.file);
      this.onInstall();
      // A download that takes too long in all, or sends nothing for a while, is stopped: a turn never waits forever.
      const stop = new AbortController();
      const stalled = () => stop.abort(new EngineError("The Botkins harness engine download stalled. Check the internet connection and try again.", "BOTKINS_ENGINE_DOWNLOAD"));
      let idle = setTimeout(stalled, this.idleMs);
      const overall = setTimeout(stalled, this.downloadMs);
      try {
        const response = await this.fetcher(ENGINE.base + ENGINE.version + "/" + asset.file, { signal: stop.signal }).catch(() => null);
        if (!response?.ok || !response.body) throw new EngineError("Botkins couldn't download its harness engine. Check the internet connection and try again.", "BOTKINS_ENGINE_DOWNLOAD");
        const sha = createHash("sha256");
        const body = Readable.fromWeb(response.body);
        body.on("data", (chunk) => {
          sha.update(chunk);
          clearTimeout(idle);
          idle = setTimeout(stalled, this.idleMs);
        });
        await pipeline(body, createWriteStream(archive, { mode: 0o600 }), { signal: stop.signal }).catch((error) => {
          throw stop.signal.reason instanceof EngineError ? stop.signal.reason : error;
        });
        if (sha.digest("hex") !== asset.sha256) throw new EngineError("The Botkins harness engine download didn't match its checksum, so it wasn't installed.", "BOTKINS_ENGINE_CHECKSUM");
      } finally {
        clearTimeout(idle);
        clearTimeout(overall);
      }
      await unpack(archive, staging);
      rmSync(archive, { force: true });
      const file = await findExe(staging);
      if (!file) throw new EngineError("The Botkins harness engine download had no program in it.", "BOTKINS_ENGINE_DOWNLOAD");
      if (this.platform !== "win32") await chmod(file, 0o755);
      if (file !== join(staging, EXE)) renameSync(file, join(staging, EXE));
      rmSync(folder, { recursive: true, force: true });
      renameSync(staging, folder);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error instanceof EngineError ? error : new EngineError("Botkins couldn't install its harness engine.", "BOTKINS_ENGINE_DOWNLOAD");
    }
    const found = await this.usable(this.managed);
    if (!found?.ok) throw new EngineError("The Botkins harness engine didn't start after it was installed.", "BOTKINS_ENGINE_DOWNLOAD");
    return found;
  }
}

/** Unpacks a release archive with the system's tar (bsdtar on macOS and Windows reads zip too). */
async function unpack(archive, into) {
  const args = archive.endsWith(".zip") && process.platform === "linux" ? null : ["-xf", archive, "-C", into];
  if (args) {
    const { code } = await run("tar", args, { timeoutMs: 120000 });
    if (code !== 0) throw new EngineError("Botkins couldn't unpack its harness engine.", "BOTKINS_ENGINE_DOWNLOAD");
    return;
  }
  const { code } = await run("unzip", ["-q", "-o", archive, "-d", into], { timeoutMs: 120000 });
  if (code !== 0) throw new EngineError("Botkins couldn't unpack its harness engine.", "BOTKINS_ENGINE_DOWNLOAD");
}

async function findExe(dir, depth = 0) {
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    const info = await stat(path);
    if (info.isFile() && (entry === "opencode" || entry === "opencode.exe")) return path;
    if (info.isDirectory() && depth < 2) {
      const found = await findExe(path, depth + 1);
      if (found) return found;
    }
  }
  return null;
}
