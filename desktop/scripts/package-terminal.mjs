// Builds the terminal host's release tarballs: the `botkins` command and the host it runs, for one
// system and with no Electron.
//
//   botkins-terminal-<version>-linux-x64.tar.gz     botkins-terminal-<version>-macos-x64.tar.gz
//   botkins-terminal-<version>-linux-arm64.tar.gz   botkins-terminal-<version>-macos-arm64.tar.gz
//
// Each holds one folder of the same name:
//
//   bin/              botkins (the command), botkins-host (the host) and bk-exec, from rust/
//   share/botkins/    what they read: the bundled skills, the design kit, the drivers for the screen and speech,
//                     and GitHub's runtime for the Copilot plan
//   docker/desktop/   Linux: the private desktop
//   cli/botkins.mjs   passes on to bin/botkins: the updater of a release before this one starts it with Node.js
//   package.json      the version, as an updater reads it
//
// With --js it is the JavaScript host instead: bin/botkins is a launcher (install/botkins), beside
// cli/, desktop/ and node_modules/. Node.js itself is not inside: the installer uses the computer's
// Node.js 24, or downloads one for Botkins alone.
//
//   node scripts/package-terminal.mjs [--out <dir>] [--only linux-arm64,macos-arm64] [--sums] [--js]
//
// The Rust programs are built for each target (scripts/build-host.mjs says what that needs), or
// taken from the folder BOTKINS_HOST_BIN points into, for one target.
//
// `--sums` also writes SHA256SUMS for what it built, unsigned, for trying the installer by hand.
// A release is signed by scripts/package-linux.mjs, which calls build() below before it writes
// and signs the one SHA256SUMS of the release, so the terminal host's tarballs are in it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stageHost } from "./build-host.mjs";
import { stageCopilot, stageForHost, withModules } from "./stage-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
export const TARGETS = ["linux-x64", "linux-arm64", "macos-x64", "macos-arm64"];
/** What the service never loads: the desktop app's updater, and the copies of Claude Code the SDK brings (the host uses the one that is installed). */
const LEFT_OUT = ["electron-updater", "builder-util-runtime"];

/** GNU tar and BSD tar name the owner of what they pack differently; everything is packed as root's. */
function tarOwner() {
  const gnu = /GNU tar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" }));
  return gnu ? ["--owner=0", "--group=0", "--numeric-owner"] : ["--uid", "0", "--gid", "0", "--numeric-owner"];
}

/** The host's own drivers, each pinned and checked against its SHA-256, into `folder`/<name>. No speech model is among them. */
function stageDrivers({ folder, system, arch }) {
  const platform = system === "macos" ? "darwin" : "linux";
  const stage = (script, ...args) => execFileSync(process.execPath, [join(root, "scripts", script), ...args], { stdio: "inherit" });
  if (system === "macos" && arch === "arm64") stage("simulator-touch.mjs", join(folder, "simulator-touch"));
  if (process.env.BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD !== "1") stage("cua-driver.mjs", platform, arch, join(folder, "cua-driver"));
  // The Phonon runtime for local reading voices (desktop/speech/ptts-bundle.mjs).
  if (process.env.BOTKINS_SKIP_PTTS_DOWNLOAD !== "1") stage("ptts.mjs", platform, arch, join(folder, "ptts"));
  // The speech to text runtime for Parakeet (desktop/speech/sherpa-bundle.mjs).
  if (process.env.BOTKINS_SKIP_SHERPA_DOWNLOAD !== "1") stage("sherpa.mjs", platform, arch, join(folder, "sherpa"));
}

/** What of the design kit a gadget's Botkin is drawn from. */
function stageKit(folder) {
  for (const item of ["customize.js", "motion", "avatars"]) cpSync(join(root, "design", "botkins-kit", item), join(folder, "design", "botkins-kit", item), { recursive: true });
}

/** The release's own package.json: what it is, and its version. */
function writePackage(stage, more = {}) {
  const { name, version, description, license, repository } = pkg;
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: name.replace(/-desktop$/, "-terminal"), version, description, license, private: true, repository, ...more }, null, 2) + "\n");
}

/** The Rust host: three programs, and what they read beside them. */
function stageRust({ stage, system, arch, host, log }) {
  host({ platform: system === "macos" ? "darwin" : "linux", arch, destDir: join(stage, "bin"), log });
  const share = join(stage, "share", "botkins");
  stageForHost(share);
  // The key that an update's signature is checked with.
  cpSync(join(root, "desktop", "linux-service", "botkins-release.asc"), join(stage, "desktop", "linux-service", "botkins-release.asc"));
  mkdirSync(join(stage, "cli"), { recursive: true });
  copyFileSync(join(root, "install", "botkins.mjs"), join(stage, "cli", "botkins.mjs"));
  writePackage(stage, { type: "module" });
  stageDrivers({ folder: share, system, arch });
  const target = { platform: system === "macos" ? "darwin" : "linux", arch };
  if (process.env.BOTKINS_SKIP_COPILOT_DOWNLOAD !== "1") withModules(target, (modules) => stageCopilot({ folder: share, modules, ...target }));
}

/** The JavaScript host with its dependencies, for the target system, whatever system this runs on. */
function stageJavaScript({ stage, system, arch, npm }) {
  for (const item of ["cli", "desktop", "src/fonts"]) cpSync(join(root, item), join(stage, item), { recursive: true });
  stageKit(stage);
  mkdirSync(join(stage, "bin"), { recursive: true });
  copyFileSync(join(root, "install", "botkins"), join(stage, "bin", "botkins"));
  chmodSync(join(stage, "bin", "botkins"), 0o755);
  const { type, bin, dependencies, botkinsShop } = pkg;
  writePackage(stage, { type, bin, dependencies, ...(botkinsShop && { botkinsShop: { clientId: botkinsShop.clientId, exchangeUrl: botkinsShop.exchangeUrl } }) });
  copyFileSync(join(root, "package-lock.json"), join(stage, "package-lock.json"));
  // No package's own script runs. Linux builds are for glibc (Debian, Ubuntu, Fedora and their kin),
  // which is what the Copilot runtime, the one large native part, is taken for. It comes once, not
  // once for each C library.
  const npmArgs = ["ci", "--omit=dev", "--os=" + (system === "macos" ? "darwin" : "linux"), "--cpu=" + arch, ...(system === "linux" ? ["--libc=glibc"] : []), "--ignore-scripts", "--no-audit", "--no-fund"];
  if (npm) execFileSync(process.execPath, [npm, ...npmArgs], { cwd: stage, stdio: "inherit" });
  else execFileSync("npm", npmArgs, { cwd: stage, stdio: "inherit" });
  const modules = join(stage, "node_modules");
  for (const dir of LEFT_OUT) rmSync(join(modules, dir), { recursive: true, force: true });
  for (const dir of existsSync(join(modules, "@anthropic-ai")) ? readdirSync(join(modules, "@anthropic-ai")) : []) if (dir.startsWith("claude-agent-sdk-")) rmSync(join(modules, "@anthropic-ai", dir), { recursive: true, force: true });
  for (const scope of ["@microsoft", "@koromix"]) for (const dir of existsSync(join(modules, scope)) ? readdirSync(join(modules, scope)) : []) if (/-linuxmusl-|-musl-/.test(dir)) rmSync(join(modules, scope, dir), { recursive: true, force: true });
  rmSync(join(modules, ".package-lock.json"), { force: true });
  stageDrivers({ folder: join(stage, "vendor"), system, arch });
}

/**
 * Builds the tarballs into `out`.
 * @param options.js    The JavaScript host instead of the Rust one.
 * @param options.host  Puts the host's programs into a folder. A test gives its own.
 * @returns the names of the files it wrote.
 */
export function build({ out, only = TARGETS, js = false, npm = process.env.npm_execpath, host = stageHost, log = console.log } = {}) {
  mkdirSync(out, { recursive: true });
  const built = [];
  for (const target of only) {
    if (!TARGETS.includes(target)) throw new Error("Unknown target " + target + ". The targets are " + TARGETS.join(", ") + ".");
    const [system, arch] = target.split("-");
    const name = "botkins-terminal-" + pkg.version + "-" + system + "-" + arch;
    const work = mkdtempSync(join(tmpdir(), "botkins-terminal-"));
    const stage = join(work, name);
    try {
      mkdirSync(stage, { recursive: true });
      if (system === "linux") cpSync(join(root, "docker", "desktop"), join(stage, "docker", "desktop"), { recursive: true });
      if (js) stageJavaScript({ stage, system, arch, npm });
      else stageRust({ stage, system, arch, host, log });
      const file = name + ".tar.gz";
      execFileSync("tar", [...tarOwner(), "-czf", join(out, file), "-C", work, name], { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
      built.push(file);
      log("Built " + file);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  // The installer goes out with the release, so one address gives the script and what it installs.
  copyFileSync(join(root, "install", "install.sh"), join(out, "install.sh"));
  return built;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { out: { type: "string" }, only: { type: "string" }, sums: { type: "boolean" }, js: { type: "boolean" } } });
  const out = values.out ?? join(root, "release", pkg.version, "terminal");
  const built = build({ out, js: values.js, ...(values.only && { only: values.only.split(",").map((target) => target.trim()) }) });
  if (values.sums) {
    writeFileSync(join(out, "SHA256SUMS"), built.map((file) => createHash("sha256").update(readFileSync(join(out, file))).digest("hex") + "  " + file).join("\n") + "\n");
    console.log("Wrote SHA256SUMS (unsigned: for trying the installer by hand, not for a release).");
  }
}
