// The workflow of the Rust host (.github/workflows/rust.yml) tests every crate, and compares every area with the
// JavaScript host. What it leaves out is named here with the reason. Anything else that is missing fails the check, so
// that a list made shorter for a day doesn't stay short.
//
//   node .github/scripts/rust-coverage.mjs
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parts } from "./rust-parts.mjs";

/** Crates that the workflow may leave out: `"bk-name": "why"`. */
export const crates = {};

const local = "Not on GitHub yet: run on a Mac before a release, with rust/tests/parity/run.mjs --area";
/** Areas of the comparison (rust/tests/parity/scenarios) that the workflow may leave out. */
export const areas = Object.fromEntries(["ai-sharing", "bots-chats", "channel-work", "chat", "copilot", "every-tool", "guests", "projects-tasks", "seams-b", "seams-c",
  "secrets-plugins", "spaces-routines", "topic-channels", "voice-screen", "window"].map((name) => [name, local]));
areas.takeover = "Not on GitHub yet: run on a Mac before a release, with rust/tests/parity/takeover.mjs";

/** The text of a step, from its name to the next step or job. */
const step = (workflow, name) => {
  const [, text] = new RegExp(`\\n {6}- name: ${name}\\n([^]*?)(?=\\n {6}- |\\n {0,4}\\S|$)`).exec(workflow) ?? [];
  if (!text) throw new Error(`The workflow has no step "${name}".`);
  return text.replace(/^ *#.*$/gm, "");
};

/** The parts that the workflow gives each system: { "ubuntu-latest": ["1/3", …], … }. */
export function shares(workflow) {
  const found = {};
  for (const [, os, part] of workflow.matchAll(/^ +- \{.* os: ([\w.-]+),.* part: (\d+\/\d+)\b.*\}$/gm)) (found[os] ??= []).push(part);
  return found;
}

/** The crates that the step "Tests" runs, of all there are: on each system those of its parts, and here those that every system runs. */
export function tested(workflow, all) {
  if (!/(?:cargo test|rust-tests\.mjs)\b.*\$\{CRATES\/\/bk-\/-p bk-\}/.test(step(workflow, "Tests"))) return [];
  const systems = Object.values(shares(workflow));
  const run = systems.map((given) => new Set(given.flatMap((one) => {
    const [part, of] = one.split("/").map(Number);
    return parts(all, of)[part - 1] ?? [];
  })));
  return run.length ? all.filter((name) => run.every((names) => names.has(name))) : [];
}

/** The areas that the parts of the job for both hosts compare: `areas: "…"` of each, which the step "The same answers on both hosts" goes through. */
export const compared = (workflow) => (/for area in \$AREAS; do/.test(step(workflow, "The same answers on both hosts"))
  ? [...workflow.matchAll(/^ +- \{.* areas: "([\w -]+)".*\}$/gm)].flatMap(([, areas]) => areas.trim().split(/\s+/)) : []);

/** What is wrong with the parts of the killed hosts: all of n/of have to run, each once. */
export function killed(workflow) {
  const parts = [...workflow.matchAll(/^ +- \{.* kills: (\d+)\/(\d+)\b.*\}$/gm)].map(([, part, of]) => [Number(part), Number(of)]);
  const all = Array.from({ length: parts.length }, (_, index) => index + 1);
  const whole = parts.length > 0 && parts.every(([, of]) => of === parts.length) && all.every((part) => parts.some(([one]) => one === part));
  return whole ? [] : ["The parts of the killed hosts (kills: n/of) don't make a whole: " + (parts.map((part) => part.join("/")).join(", ") || "none") + "."];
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
  const wrong = [...gaps("crate", members, tested(workflow, members), crates), ...gaps("area", scenarios, compared(workflow), areas), ...killed(workflow)];
  console.log(wrong.join("\n") || `All ${members.length} crates are tested. ${compared(workflow).length} of ${scenarios.length} areas are compared, and the others have a reason.`);
  process.exitCode = wrong.length ? 1 : 0;
}
