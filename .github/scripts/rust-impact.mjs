// Shadow only. The workflow always runs both full shards, all OSes and host integration.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listCrates, planShards } from "./rust-ci-shards.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const all = listCrates();
// Admit only reviewed owners. Shared infrastructure and any new package stay full.
const owners = new Set(["bk-browser", "bk-cards", "bk-channels", "bk-computer", "bk-pages", "bk-simulators"]);
// Fixed vectors, permissions, fault/recovery tests and binaries exercised outside the Cargo graph.
const fixed = ["bk-base", "bk-methods", "bk-trust", "bk-ipc", "bk-gate", "bk-integration", "bk-host", "bk-compute", "bk-cli"];

export function metadata() {
  const data = execFileSync("cargo", ["metadata", "--locked", "--offline", "--no-deps", "--format-version", "1"],
    { cwd: join(root, "rust"), maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(data);
}

function reverseGraph(graph) {
  const edges = new Map(all.map(name => [name, new Set()]));
  const members = new Set(graph.workspace_members);
  if (!all.length || graph.packages.length !== all.length || members.size !== all.length ||
      new Set(graph.packages.map(p => p.name)).size !== all.length) throw Error("incomplete workspace");
  const dir = name => join(graph.workspace_root, "crates", name);
  for (const pkg of graph.packages) {
    if (!members.delete(pkg.id) || !edges.has(pkg.name) || dirname(pkg.manifest_path) !== dir(pkg.name))
      throw Error("unknown owner");
    // --no-deps still lists direct declarations, including dev, build, renamed,
    // optional and target-specific dependencies. Never filter by the runner's OS.
    for (const dep of pkg.dependencies) {
      if (!dep.path && !edges.has(dep.name)) continue;
      if (!edges.has(dep.name) || dep.path !== dir(dep.name)) throw Error("unknown dependency");
      edges.get(dep.name).add(pkg.name);
    }
  }
  return edges;
}

function full(reason) {
  if (!all.length) throw Error("empty workspace");
  return { full: true, reason, crates: all };
}

export function impact(changes, graph) {
  if (!changes.length) return full("empty diff");
  const direct = new Set();
  for (const [status, path] of changes) {
    if (status !== "M" && status !== "A") return full("removed, moved or ambiguous file");
    const match = /^rust\/crates\/(bk-[a-z0-9-]+)\/(src|tests)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.rs$/.exec(path);
    if (!match || !owners.has(match[1]) || /generated|config|build|golden|fixture|shared|common|bindings|schema/i.test(path))
      return full("shared, generated or unreviewed input");
    direct.add(match[1]);
  }
  let edges;
  try { edges = reverseGraph(graph); } catch { return full("unavailable or incomplete Cargo graph"); }
  if (![...direct, ...fixed].every(n => edges.has(n))) return full("missing owner or smoke contract");
  const selected = new Set(direct);
  for (const name of selected) for (const consumer of edges.get(name)) selected.add(consumer);
  for (const name of fixed) selected.add(name);
  return { full: false, reason: [...direct].sort().join(", ") + " + transitive consumers + fixed native and golden contracts",
    crates: [...selected].sort() };
}

export function shadow(base) {
  try {
    // Diff the merge under test against its actual first parent. Disabling rename
    // detection makes even a rename with edits include a deletion.
    const raw = execFileSync("git", ["diff", "--name-status", "--no-renames", "-z", base, "HEAD", "--"],
      { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const fields = raw.split("\0");
    if (fields.pop() !== "" || fields.length % 2) return full("ambiguous diff");
    return impact(Array.from({ length: fields.length / 2 }, (_, i) => fields.slice(i * 2, i * 2 + 2)), metadata());
  } catch { return full("diff or Cargo metadata unavailable"); }
}

export function compare(plan, outcome, log) {
  if (outcome === "success") return "full shard passed";
  const failures = new Set(Array.from(log.replace(/\x1b\[[0-9;]*m/g, "").matchAll(/to rerun pass .-p (bk-[a-z0-9-]+)/g), m => m[1]));
  const missed = [...failures].filter(n => !plan.crates.includes(n));
  if (missed.length) return "missed failures: " + missed.join(", ");
  return failures.size ? "selected known failures: " + [...failures].join(", ") : "inconclusive: no attributable result";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { RUNNER_OS, SHARD, GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY, OUTCOME, RUNNER_TEMP } = process.env;
  const plan = GITHUB_EVENT_NAME === "pull_request" ? shadow("HEAD^1") : full("comprehensive run");
  const shard = planShards(all, RUNNER_OS)[Number(SHARD) - 1];
  const proposed = shard.filter(n => plan.crates.includes(n));
  if (!proposed.length) throw Error("Empty candidate shard");
  const log = OUTCOME === "failure" ? readFileSync(join(RUNNER_TEMP, "rust-tests.log"), "utf8") : "";
  const report = [
    "### Rust shadow · " + RUNNER_OS + " " + SHARD + " · " + compare(plan, OUTCOME, log),
    "Proposed " + proposed.length + "/" + shard.length + " · " + plan.reason,
    proposed.join(" "), "Execution unchanged. Both shards, lints and native host integration stay required by this workflow.", "",
  ].join("\n\n");
  console.log(report);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, report);
}
