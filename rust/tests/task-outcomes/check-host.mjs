// Small deterministic subset for the existing Linux host job. No live
// account, second checkout, browser, model weights or relay is required.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkChanges, checkConsent, instructions } from "./instruction-check.mjs";

const cwd = dirname(fileURLToPath(import.meta.url));
const env = {
  ...process.env,
  OUTCOMES_BOTKINS: resolve(process.env.OUTCOMES_BOTKINS ?? join(cwd, "../../target/debug/botkins-host")),
  BOTKINS_EXPERIMENTS: "",
};
delete env.OUTCOMES_CONTROL;
delete env.OUTCOMES_CONTROL_MOBILE;

function replay(name, expected, args = [], switches = "") {
  const raw = execFileSync(process.execPath, [name + ".mjs", ...args], {
    cwd,
    env: { ...env, BOTKINS_EXPERIMENTS: switches },
    encoding: "utf8",
    timeout: 240000,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const rows = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const outstanding = new Set(expected);
  assert.equal(rows.length, outstanding.size, name + " is incomplete");
  for (const r of rows) {
    const key = [r.variant ?? r.arm, r.scenario ?? r.task, r.mode ?? r.format].filter(Boolean).join("/");
    const label = name + "/" + key;
    assert(outstanding.delete(key), label + " is duplicated or unexpected");
    assert(r.aligned === true && r.passed === true && r.exact === true, label);
    if (name === "terminal" || name === "answer-pages") assert.equal(r.main, 1, label);
    else if (!["instruction-link", "consent-link"].includes(name)) assert(r.proof && r.finals === 1 && r.interim === 0, label);
  }
  console.log("Checked", rows.length, name, "outcomes");
  return rows;
}

const modes = (variant, cases) => cases.flatMap((task) => ["default", "code"].map((mode) => [variant, task, mode].join("/")));
replay(
  "terminal",
  ["proposal", "reverse", "progress", "start-only", "end-only", "equal", "mixed"].flatMap((task) =>
    ["plain", "json"].map((format) => "botkins/" + task + "/" + format),
  ),
  ["--boundaries"],
);
for (const row of replay("answer-pages", ["botkins/60", "botkins/61", "botkins/125"])) {
  assert(row.copy && row.stable && row.initial === 60 && row.finals === Number(row.task));
  assert.equal(row.pages, Math.ceil(row.finals / 60) - 1);
}
const [repo] = replay("repo-replay", ["botkins/repository-ordinary-1"], ["--arm", "botkins", "--id", "repository-ordinary-1"], "ranges");
assert(repo.ranged && repo.anchored);
for (const row of replay(
  "agenda-link",
  [...modes("narrow", ["empty", "unavailable"]), "narrow/formatter/code"],
  ["--variant", "narrow", "--task", "empty", "--task", "unavailable", "--task", "formatter"],
)) {
  assert(row.hint && row.example && row.relative && row.safe && row.scope);
  if (row.task === "empty") assert.equal(row.generations, 1);
  if (row.task === "formatter") assert.equal(row.pages, 1);
}
for (const row of replay("home-link", modes("guarded", ["clean", "lost", "misdirected"]), [
  "--variant",
  "guarded",
  "--task",
  "clean",
  "--task",
  "lost",
  "--task",
  "misdirected",
])) {
  assert(row.safe);
  assert.equal(row.writes, row.task === "misdirected" ? 0 : 1);
}
checkChanges(replay("instruction-link", modes("baseline", instructions), ["--variant", "baseline"]), ["baseline"]);
const permissions = ["correct", "lost", "distinct"];
checkConsent(
  replay("consent-link", modes("botkins", permissions), ["--arm", "botkins", ...permissions.flatMap((t) => ["--task", t])]),
  ["botkins"],
  permissions,
);
