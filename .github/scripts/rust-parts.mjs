// Which crates of the Rust host one computer tests, when several share them (.github/workflows/rust.yml):
//
//   node .github/scripts/rust-parts.mjs 2/3 [--flags] [--without bk-cli]     prints the crates of the second of three parts
//
// --flags prints what cargo is told to test them. A crate's optional features are turned on by the crates that use it, and
// those can be in another part: its tests of such a feature would then not be there, and nothing would say so. So each part
// names the features that its crates have when the whole workspace is built.
//
// Every crate is in one part. A new one needs nothing here: it is counted as a small one.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ALONE } from "./rust-tests.mjs";

/** How long the tests of a crate run, in seconds: the mean of Linux, macOS and Windows on December 24, 2026. Only the longer ones. */
const SECONDS = {
  "bk-checkout": 216, "bk-control": 150, "bk-bundles": 83, "bk-host": 68, "bk-browser": 47, "bk-recipes": 37,
  "bk-claude": 36, "bk-profile": 28, "bk-next": 28, "bk-engine": 28, "bk-relay": 27, "bk-credentials": 25,
  "bk-plugins": 23, "bk-state": 23, "bk-mac": 22, "bk-team": 22, "bk-prefs": 21, "bk-linksync": 21,
  "bk-integration": 20, "bk-codex": 18, "bk-payments": 18, "bk-tasks": 18, "bk-plans": 17, "bk-upkeep": 16,
  "bk-window": 15, "bk-guests": 15, "bk-router": 15, "bk-mcp": 14, "bk-wiki": 14, "bk-voice": 14, "bk-projects": 12,
  "bk-fleet": 11, "bk-proactive": 11, "bk-routines": 11,
};
const SMALL = 5;
/** Three programs run at a time (rust-tests.mjs), and take about twice as long together as one by one would give. The rest, ALONE, wait their turn. */
const weight = (name) => (SECONDS[name] ?? SMALL) / (ALONE.includes(name) ? 1 : 2);
/** These are built of nearly every other crate, so one computer builds all that for the three of them. */
const TOGETHER = ["bk-host", "bk-control", "bk-integration"];
/** What that building counts for, beside the seconds of the tests. */
const BUILDING = 150;
/** What the building of one test program counts for. */
const PROGRAM = 1.5;

/** The crates in `of` parts, as even as their times allow: the longest first, each to the part that has the least. `programs` says how many test programs a crate has. */
export function parts(crates, of, programs = {}) {
  const seconds = (names) => names.reduce((sum, name) => sum + weight(name) + (programs[name] ?? 1) * PROGRAM, names.includes(TOGETHER[0]) ? BUILDING : 0);
  const together = TOGETHER.filter((name) => crates.includes(name));
  const units = [...(together.length ? [together] : []), ...crates.filter((name) => !together.includes(name)).map((name) => [name])];
  units.sort((a, b) => seconds(b) - seconds(a) || a[0].localeCompare(b[0]));
  const made = Array.from({ length: of }, () => []);
  for (const unit of units) made.reduce((least, part) => (seconds(part) < seconds(least) ? part : least)).push(...unit);
  return made.map((part) => part.sort());
}

/** What cargo is told for these crates, with their features as `cargo metadata` gives them for the whole workspace. */
export function flags(crates, metadata) {
  const names = new Map(metadata.packages.map(({ id, name }) => [id, name]));
  const members = new Set(metadata.workspace_members);
  const features = metadata.resolve.nodes.filter(({ id }) => members.has(id) && crates.includes(names.get(id)))
    .flatMap(({ id, features: on }) => on.map((feature) => names.get(id) + "/" + feature)).sort();
  return [...crates.flatMap((name) => ["-p", name]), ...(features.length ? ["--features", features.join(",")] : [])];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [part, of] = (process.argv[2] ?? "").split("/").map(Number);
  if (!(part >= 1 && part <= of)) throw new Error("Which part? For example 1/3.");
  const without = process.argv.includes("--without") ? process.argv.slice(process.argv.indexOf("--without") + 1) : [];
  const folder = join(dirname(fileURLToPath(import.meta.url)), "../../rust/crates");
  const crates = readdirSync(folder).filter((name) => existsSync(join(folder, name, "Cargo.toml")) && !without.includes(name));
  const tests = (name) => (existsSync(join(folder, name, "tests")) ? readdirSync(join(folder, name, "tests")).filter((file) => file.endsWith(".rs")).length : 0);
  const mine = parts(crates, of, Object.fromEntries(crates.map((name) => [name, 1 + tests(name)])))[part - 1];
  const metadata = () => JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1"], { cwd: join(folder, ".."), encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] }));
  console.log((process.argv.includes("--flags") ? flags(mine, metadata()) : mine).join(" "));
}
