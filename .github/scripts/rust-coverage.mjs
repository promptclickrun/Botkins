// The Rust workflow (.github/workflows/rust.yml) tests crates and whole-host scenarios.
// What it leaves out is named here with the reason. Anything else that is missing fails the check, so
// that a list made shorter for a day doesn't stay short.
//
//   node .github/scripts/rust-coverage.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Crates that the workflow may leave out: `"bk-name": "why"`. */
export const crates = {};

const local = "Not on GitHub yet: run on a Mac before a release, with rust/tests/parity/run.mjs --rust-only --area";
/** Areas of rust/tests/parity/scenarios that the workflow may leave out. */
export const areas = Object.fromEntries(["ai-sharing", "bots-chats", "channel-work", "chat", "copilot", "every-tool", "guests", "projects-tasks", "seams-b", "seams-c",
  "secrets-plugins", "spaces-routines", "topic-channels", "voice-screen", "window"].map((name) => [name, local]));
areas.takeover = "Not on GitHub yet: run on a Mac before a release, with rust/tests/parity/takeover.mjs";

/** The text of a step, from its name to the next step or job. */
const step = (workflow, name) => {
  const [, text] = new RegExp(`\\n {6}- name: ${name}\\n([^]*?)(?=\\n {6}- |\\n {0,4}\\S|$)`).exec(workflow) ?? [];
  if (!text) throw new Error(`The workflow has no step "${name}".`);
  return text.replace(/^ *#.*$/gm, "");
};

/** The crates that the step "Tests" runs, of all there are. */
export function tested(workflow, all) {
  const text = step(workflow, "Tests");
  const named = (flags) => new Set([...text.matchAll(new RegExp(`(?:^|\\s)(?:${flags})[ =]([\\w-]+)`, "gm"))].map(([, name]) => name));
  if (!/cargo test\b/.test(text)) return [];
  if (!/--workspace\b/.test(text)) return all.filter((name) => named("-p|--package").has(name));
  const without = named("--exclude");
  return all.filter((name) => !without.has(name));
}

/** Count the areas only when the loop runs their scenarios against Rust alone. */
export function scenarioAreas(workflow) {
  const text = step(workflow, "Rust host scenarios");
  const loop = /for area in ([\w -]+); do\s+node tests\/parity\/run\.mjs ([^\n]+)/.exec(text);
  if (!loop || !loop[2].split(/\s+/).includes("--rust-only") || !loop[2].includes('--area "$area"')) return [];
  return loop[1].trim().split(/\s+/);
}

/** What is wrong with a list, in words. Nothing when all of it runs or has its reason. */
export function gaps(kind, all, running, reasons) {
  const here = new Set(all), runs = new Set(running);
  return [
    ...all.filter((name) => !runs.has(name) && !reasons[name]?.trim()).map((name) => `The ${kind} ${name} isn't run, and has no reason in rust-coverage.mjs.`),
    ...Object.keys(reasons).filter((name) => !here.has(name)).map((name) => `The ${kind} ${name} has a reason not to run, but there is no such ${kind}.`),
    ...Object.keys(reasons).filter((name) => here.has(name) && runs.has(name)).map((name) => `The ${kind} ${name} runs: take its reason out of rust-coverage.mjs.`),
    ...[...runs].filter((name) => !here.has(name)).map((name) => `The workflow runs the ${kind} ${name}, which doesn't exist.`),
  ];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const workflow = readFileSync(join(root, ".github/workflows/rust.yml"), "utf8");
  const members = readdirSync(join(root, "rust/crates")).filter((name) => existsSync(join(root, "rust/crates", name, "Cargo.toml")))
    .map((name) => /^name\s*=\s*"([^"]+)"/m.exec(readFileSync(join(root, "rust/crates", name, "Cargo.toml"), "utf8"))[1]);
  const scenarios = readdirSync(join(root, "rust/tests/parity/scenarios")).filter((name) => name.endsWith(".mjs")).map((name) => name.slice(0, -4));
  const running = scenarioAreas(workflow);
  const wrong = [...gaps("crate", members, tested(workflow, members), crates), ...gaps("area", scenarios, running, areas)];
  console.log(wrong.join("\n") || `All ${members.length} crates are tested. ${running.length} of ${scenarios.length} scenario areas run on Rust, and the others have a reason.`);
  process.exitCode = wrong.length ? 1 : 0;
}
