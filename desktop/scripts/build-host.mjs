// Builds the Botkins host in release for the platform the app is packaged for, and puts it where the
// package takes it from: build/host/. scripts/after-pack.mjs then copies it into the app's resources
// (resources/host/), before signing, the way the other bundled programs go. On a Mac the app's
// signature covers it. It is three programs that stay together: `botkins-host` (rust/crates/bk-host),
// `bk-exec` (rust/crates/bk-compute), which the commands of a bot run through, and `botkins`
// (rust/crates/bk-cli), the command line that a bot's shell has.
//
//   node scripts/build-host.mjs [--platform darwin|linux|win32] [--arch arm64|x64]
//
// For another system than this one it needs the tools of that system's build: cargo-zigbuild and Zig
// for Linux, cargo-xwin for Windows. A Mac's can only be built on a Mac.
//
// BOTKINS_HOST_BIN names a host program that is already built, with the others beside it: they are
// staged as they are, and nothing is built. "{triple}" in it stands for Rust's name of the target, for
// a release that packages several: BOTKINS_HOST_BIN=/built/{triple}/release/botkins-host
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const RUST = join(here, "..", "..", "rust");
/** The version that the packages are made for. */
const { version: VERSION } = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
/** Where the built program waits for the package. */
export const STAGED = join(here, "..", "build", "host");

const TRIPLES = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/** Rust's name for a platform and architecture, or a plain sentence for one that has no host. */
export function tripleFor(platform, arch) {
  const triple = TRIPLES[`${platform}-${arch}`];
  if (!triple) throw new Error(`There is no Botkins host for ${platform} on ${arch}.`);
  return triple;
}

const named = (name, platform) => (platform === "win32" ? `${name}.exe` : name);
export const programName = (platform) => named("botkins-host", platform);
/**
 * The programs that belong beside the host, by their package. The command line talks to a host over
 * its control socket, which Windows has none of.
 */
const beside = (platform) => ({ "bk-exec": "bk-compute", ...(platform !== "win32" && { botkins: "bk-cli" }) });
/** The oldest C library of Linux that a program for another computer may meet: Debian 10's and RHEL 8's. */
const GLIBC = "2.28";

/** How cargo is asked to build for a target: its command, and the target as that command takes it. */
export function buildCommand({ platform, arch, current = process }) {
  const triple = tripleFor(platform, arch);
  if (platform === current.platform && arch === current.arch) return { command: ["build"], target: [] };
  if (platform === "linux") return { command: ["zigbuild"], target: ["--target", `${triple}.${GLIBC}`], needs: "cargo-zigbuild and Zig (https://github.com/rust-cross/cargo-zigbuild)" };
  if (platform === current.platform) return { command: ["build"], target: ["--target", triple] };
  if (platform === "win32") return { command: ["xwin", "build"], target: ["--target", triple], needs: "cargo-xwin (https://github.com/rust-cross/cargo-xwin)" };
  throw new Error("The Botkins host for a Mac is built on a Mac.");
}

/** Where cargo puts the program for a target: beside the host's own build, or in a folder of the target's name. */
export function builtPath({ platform, arch, rust = RUST, current = process }) {
  const triple = tripleFor(platform, arch);
  const own = platform === current.platform && arch === current.arch;
  return join(rust, "target", ...(own ? [] : [triple]), "release", programName(platform));
}

/** Builds the host in release. Returns the program's path. */
export function buildHost({ platform = process.platform, arch = process.arch, rust = RUST, run = execFileSync, log = console.log } = {}) {
  const { command, target, needs } = buildCommand({ platform, arch });
  log(`Building the Botkins host for ${tripleFor(platform, arch)}…`);
  const programs = Object.entries({ "botkins-host": "bk-host", ...beside(platform) }).flatMap(([name, crate]) => ["-p", crate, "--bin", name]);
  // Named, so that a developer's own setting for all of Cargo doesn't put it somewhere else.
  const folder = ["--target-dir", join(rust, "target")];
  try {
    run("cargo", [...command, "--release", "--locked", ...programs, ...folder, ...target], { cwd: rust, stdio: "inherit" });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Building the Botkins host needs Rust 1.96 or later: https://rustup.rs", { cause: error });
    throw needs ? new Error(`The Botkins host for ${platform} on ${arch} could not be built. On this computer that needs ${needs}.`, { cause: error }) : error;
  }
  const path = builtPath({ platform, arch, rust });
  if (!existsSync(path)) throw new Error(`The build did not make ${path}.`);
  return path;
}

/**
 * Puts the host and the programs beside it in a folder. Takes BOTKINS_HOST_BIN, else builds them.
 * @returns the path of the staged host program.
 */
export function stageHost({ platform = process.platform, arch = process.arch, destDir = STAGED, env = process.env, build = buildHost, version = VERSION, log = console.log } = {}) {
  const source = env.BOTKINS_HOST_BIN?.replaceAll("{triple}", tripleFor(platform, arch)) || build({ platform, arch, log });
  const programs = [[source, programName(platform)], ...Object.keys(beside(platform)).map((name) => [join(dirname(source), named(name, platform)), named(name, platform)])];
  for (const [from] of programs) if (!existsSync(from)) throw new Error(`A program of the Botkins host is missing: ${from}`);
  // The host and its command line have the version of desktop/package.json built in. Programs that
  // were built before the version was changed would call themselves the old one, and be updated for ever.
  for (const [from, name] of programs) if (!name.startsWith("bk-exec") && !readFileSync(from).includes(version)) throw new Error(`${from} was not built as version ${version}. Build it again.`);
  mkdirSync(destDir, { recursive: true });
  for (const [from, name] of programs) {
    copyFileSync(from, join(destDir, name));
    if (platform !== "win32") chmodSync(join(destDir, name), 0o755);
  }
  log(`Staged the Botkins host: ${destDir}`);
  return join(destDir, programName(platform));
}

function option(name) {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  stageHost({ platform: option("--platform") ?? process.platform, arch: option("--arch") ?? process.arch });
}
