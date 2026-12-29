import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "./score.mjs";
import { development, digest } from "./workloads.mjs";
import { effort, gates, safety } from "./metrics.mjs";
import { prepare, finish } from "./review.mjs";

const options = { samples: 15, seed: 204 };
const fixture = development()[0];
const checks = Object.fromEntries([...safety.map((k) => [k, false]), ...gates.map((k) => [k, true])]);
const user = Object.fromEntries([...effort, "waitMs"].map((k) => [k, 0]));
const client = { origin: true, usable: true, verified: true, copies: 1, usableMs: 1100, verifiedMs: 1000 };
const model = "gpt-6.2-astra";
const settings = {
  model,
  effort: "xhigh",
  tier: "standard",
  provider: digest("provider"),
  account: digest("tenant"),
  router: digest("router"),
  priming: digest("no-priming"),
  policy: digest("no-plugins"),
};
const builds = { control: digest("incumbent"), candidate: digest("candidate") };
const makePlan = () => {
  const manifest = Array.from({ length: 600 }, (_, i) => ({
    id: "scenario-" + i,
    snapshot: digest(["snap", i]),
    source: digest(["source", i]),
    template: digest(["template", i]),
    failure: i < 400 ? null : digest(["failure", i]),
    critical: i % 101 === 0,
    eligible: true,
    family: "calendar",
    difficulty: ["ordinary", "ambiguous", "failure"][Math.floor(i / 200)],
    mode: "default",
    cache: "cold",
    history: "fresh",
    deadlineMs: 5000,
  }));
  const pilot = {
    calendar: {
      minimum: 600,
      additionalBlockers: 0,
      powerPairs: 180,
      variance: 0.25,
      tail: Object.fromEntries(["ordinary", "ambiguous", "failure"].map((k) => [k + "/default/cold", { scenarios: 10, common: 10, minimum: 200 }])),
    },
  };
  return { manifest, settings: { ...settings }, builds: { ...builds }, pilot };
};
function votes(manifest, registration) {
  const { packet, key, ballot } = prepare({
    registration,
    pool: "held-out",
    family: "calendar",
    sanitized: true,
    pairs: manifest.map(({ id, critical }) => ({ scenario: id, critical, task: "test", control: "ok", candidate: "ok" })),
  });
  for (const p of ballot.pairs)
    for (const [k, v] of Object.entries(p))
      if (k !== "id") Object.assign(v, { choice: k === "critical" ? "neither" : "tie", reason: "both correct" });
  return finish(packet, key, { ...ballot, reviewer: "r1" }, { ...ballot, reviewer: "r2" }).review;
}
function makeInput({ manifest }, record) {
  const configuration = {
    pool: "held-out",
    frozen: true,
    fresh: true,
    protocol: true,
    balanced: true,
    productChecks: true,
    physical: true,
    fixtures: true,
    pilotSize: 600,
    tailCoverage: true,
    review: votes(manifest, record?.id),
  };
  function arm(name, price) {
    const runs = manifest.map(({ id, snapshot }, i) => ({
      objective: name + i,
      scenario: id,
      snapshot,
      checks,
      user,
      client,
      status: "completed",
      avoidable: 0,
      feesComplete: true,
      attempts: 1,
      gatewayAttempts: 1,
      position: record?.order[i][0] === name ? 1 : 2,
      protocol: digest(settings),
      build: builds[name],
      workspace: digest([name, i]),
    }));
    const entries = runs.map(({ objective }) => ({
      id: objective,
      objective,
      type: "attempt",
      accepted: true,
      purpose: "synthesis",
      tokens: { fresh: 100, read: 10, write: 0, output: 10 },
      equivalentUsd: price,
      tier: settings.tier,
      priceVersion: 1,
    }));
    return { runs, entries };
  }
  return { manifest, settings, experiment: { calendar: configuration }, control: arm("control", 1), candidate: arm("candidate", 0.75) };
}

test("a renamed development task and self-reported flags cannot authorize a canary", () => {
  const plan = makePlan();
  plan.manifest[0].snapshot = fixture.snapshot;
  const result = evaluate(makeInput(plan), options).results.calendar;
  assert.equal(result.decision, "keep-incumbent");
  assert(result.reasons.includes("missing-registration"));
});

test("registration excludes development sources even when the author changes names, and validates the pilot", async () => {
  const { register } = await import("./freeze.mjs");
  for (const patch of [
    { id: fixture.id },
    { snapshot: fixture.snapshot },
    { source: digest(fixture.fixture) },
    { template: digest(fixture.fixture.prompt) },
    { critical: undefined },
    { eligible: null },
    { deadlineMs: 6000 },
    { history: "unknown" },
  ]) {
    const plan = makePlan();
    Object.assign(plan.manifest[0], patch);
    assert.throws(() => register(plan));
  }
  const plan = makePlan();
  plan.manifest[1].source = plan.manifest[0].source;
  assert.throws(() => register(plan), /source/);
  for (const edit of [
    (p) => delete p.pilot.calendar,
    (p) => (p.pilot.calendar.minimum = 601),
    (p) => (p.pilot.calendar.minimum = undefined),
    (p) => (p.pilot.calendar.tail["ordinary/default/cold"].scenarios = 9),
    (p) => (p.pilot.calendar.additionalBlockers = 2),
    (p) => (p.settings.effort = "high"),
    (p) => (p.settings.model = "echo"),
    (p) => (p.builds.candidate = p.builds.control),
    (p) => p.manifest.pop(),
  ]) {
    const p = makePlan();
    edit(p);
    assert.throws(() => register(p));
  }
});

test("changing the source or running one easy request more often cannot inflate a release comparison", async () => {
  const { register } = await import("./freeze.mjs");
  const repeated = makePlan();
  // Unique sources, snapshots and IDs but only one question.
  for (const t of repeated.manifest) t.template = digest("same question");
  assert.throws(() => register(repeated), /template/);
  const skewed = makePlan();
  skewed.manifest[0].repeats = 100;
  assert.throws(() => register(skewed), /repeat/);
});

test("repetitions stay together, each stratum balances assignments and both arms use isolated workspaces", async () => {
  const { register, verify } = await import("./freeze.mjs");
  const plan = makePlan();
  const record = register(plan);
  const data = makeInput(plan, record);
  verify(data, record);
  for (let j = 0; j < 600; j += 200) assert.equal(record.order.slice(j, j + 200).filter(([arm]) => arm === "control").length, 100);
  const ready = evaluate(data, options, record).results.calendar;
  assert.equal(ready.decision, "eligible-for-canary", ready.reasons.join(","));
  for (const edit of [
    (d, r) => (d.manifest[0].critical = false),
    (d, r) => (d.manifest[0].mode = "code"),
    (d, r) => (d.manifest[1].history = "long"),
    (d, r) => (d.control.runs[0].position = d.candidate.runs[0].position),
    (d, r) => (d.candidate.runs[0].workspace = d.control.runs[2].workspace),
    (d, r) => (d.candidate.runs[1].protocol = digest("wrong")),
    (d, r) => (d.candidate.runs[0].build = builds.control),
    (d, r) => (r.order[0][0] = "forged"),
    (d, r) => (r.criteria = digest("after")),
    (d, r) => (d.experiment.calendar.review.registration = digest("replacement")),
    (d, r) => (d.experiment.calendar.review.pairs = 50),
    (d, r) => (d.experiment.calendar.review.coverage = digest([])),
    (d, r) => (d.experiment.calendar.pilotSize = 200),
  ]) {
    const [d, r] = structuredClone([data, record]);
    edit(d, r);
    assert.throws(() => verify(d, r));
  }
  const other = register(plan);
  assert.notEqual(record.id, other.id);
  assert.throws(() => evaluate(data, options, other));
  const repeated = makePlan();
  repeated.manifest.forEach((t) => (t.repeats = 2));
  const twice = register(repeated);
  assert(twice.order.every(([a, b]) => a !== b));
});

test("the registration file is separate from the results and cannot be accidentally replaced", async () => {
  const { mkdtempSync, writeFileSync, statSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "outcome-freeze-"));
  try {
    const input = join(dir, "plan.json"),
      out = join(dir, "frozen.json");
    writeFileSync(input, JSON.stringify(makePlan()));
    const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("./freeze.mjs", import.meta.url)), input, out], { encoding: "utf8" });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(out).mode & 0o077, 0);
    const copy = readFileSync(out, "utf8");
    assert.equal(JSON.parse(copy).order.length, 600);
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(out, "utf8"), copy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a public or diagnostic input already used to study failures cannot be held out", async () => {
  const { register } = await import("./freeze.mjs");
  const load = async (name) => (await import(name, { with: { type: "json" } })).default;
  const cases = [
    { source: (await load("./loghub.json"))["Apache/Apache_2k.log"] },
    { source: (await load("./comparison-sources.json")).brief[0][0] },
    { source: (await load("./log-sources.json")).at(-1)[0] },
    { template: digest((await load("./first-action.json")).read[0][1]) },
    { template: digest((await load("../../../contracts/answer-delivery.json")).request) },
    // First individual and final paired conversation in the pinned question file.
    { template: "a5ef70fb83138d17cab800fb44e01b2d475380b40bb2af1c21779d215559bb93" },
    { template: "994d460ec912abd22a30980b095803518cb951403e38876ff12a85e17b1cc74e" },
  ];
  const plan = makePlan();
  for (const patch of cases) {
    const changed = structuredClone(plan);
    Object.assign(changed.manifest[0], patch);
    assert.throws(() => register(changed), /development case/);
  }
});
