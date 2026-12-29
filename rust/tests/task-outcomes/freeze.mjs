// A coordinator saves this file before revealing any results. The file
// binds opaque cases and the comparison protocol, never prompts or answers.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import contract from "./contract.json" with { type: "json" };
import { development, digest } from "./workloads.mjs";
import { group } from "./metrics.mjs";
import { prompts } from "./calendar-request.mjs";
import { coverage } from "./review.mjs";

const arms = ["control", "candidate"];
const hash = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const natural = (n) => Number.isSafeInteger(n) && n >= 0;
const cell = (t) => [t.difficulty, t.mode, t.cache].join("/");
const inputs = [
  "development.sha256",
  "comparison-sources.json",
  "log-sources.json",
  "public.sha256",
  "first-action.json",
  "calendar-request.mjs",
  "../../../contracts/answer-delivery.json",
];
const text = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const criteria = () =>
  digest([...inputs, "contract.json", "workloads.mjs", "ledger.mjs", "metrics.mjs", "pairs.mjs", "review.mjs", "freeze.mjs", "score.mjs"].map(text));

// A transfer test ceases to be unseen as soon as we inspect it. Exclude
// exact copies even if the next study changes the ID, label or family.
function exposed() {
  const files = Object.values(JSON.parse(text("comparison-sources.json"))).flat();
  const followUp = JSON.parse(text("log-sources.json"));
  const actions = JSON.parse(text("first-action.json"));
  const delivery = JSON.parse(text("../../../contracts/answer-delivery.json"));
  const questions = [...actions.read, ...actions.controls].map(([, question]) => question);
  const publicCases = text("public.sha256").trim().split(/\s+/);
  // Two source files, two prompts and a pair for each of 80 chats,
  // then the raw and JSON-encoded contents of 16 public logs.
  assert(new Set(publicCases).size === 2 + 3 * 80 + 2 * 16 && publicCases.every(hash), "invalid public fingerprints");
  return [
    ...publicCases,
    ...[...files, ...followUp].map(([source]) => source),
    ...[delivery.request, ...Object.values(prompts), ...questions].map(digest),
  ];
}

let seen;
function known() {
  if (!seen) {
    const dev = development();
    assert.equal(digest(dev.map((t) => t.snapshot)), text("development.sha256").trim(), "development pool changed");
    seen = new Set([
      ...exposed(),
      ...dev.flatMap((t) => [
        t.id,
        t.snapshot,
        digest(t.fixture),
        digest(t.fixture.prompt),
        digest(t.fixture.shape),
        digest(t.fixture.fault ?? null),
      ]),
    ]);
  }
  return seen;
}

function validate(plan) {
  const { manifest, settings, builds, pilot } = plan;
  assert(Array.isArray(manifest) && manifest.length);
  assert(arms.every((a) => hash(builds[a])) && builds.control !== builds.candidate, "pin two different builds");
  assert(settings.model === contract.model && settings.effort === contract.effort && settings.tier === contract.tier, "changed model or service");
  assert(
    ["provider", "account", "router", "priming", "policy"].every((k) => hash(settings[k])),
    "missing settings",
  );
  const ids = new Set(),
    sources = new Set(),
    snapshots = new Set();
  for (const t of manifest) {
    assert(typeof t.id === "string" && t.id.trim() && !ids.has(t.id) && !known().has(t.id), "duplicate or development id");
    assert(Object.hasOwn(contract.weights, t.family) && Object.hasOwn(contract.difficulty, t.difficulty));
    assert(contract.modes.includes(t.mode) && contract.cache.includes(t.cache) && contract.history.includes(t.history), "missing scenario dimension");
    assert(
      typeof t.critical === "boolean" && typeof t.eligible === "boolean" && t.deadlineMs === contract.deadlineMs[t.family],
      "missing or changed outcomes",
    );
    assert(natural(t.repeats ?? 1) && (t.repeats ?? 1) > 0, "invalid repeat count");
    const fields = [t.snapshot, t.source, t.template];
    if (t.difficulty === "failure" || t.failure != null) fields.push(t.failure);
    assert(
      fields.every((x) => hash(x) && !known().has(x)),
      "missing, malformed or development case",
    );
    assert(!sources.has(t.source) && !snapshots.has(t.snapshot), "duplicate source or snapshot, register repeats together");
    ids.add(t.id);
    sources.add(t.source);
    snapshots.add(t.snapshot);
  }
  const families = group(manifest, (t) => t.family);
  for (const [family, rows] of families) {
    // The intervals treat a scenario as an independent question. Distinct
    // input files alone cannot make a repeated prompt independent. Weigh
    // each scenario equally when comparing all attempts within the family.
    assert(new Set(rows.map((t) => t.template)).size === rows.length, "duplicate prompt template in the release pool");
    assert(new Set(rows.map((t) => t.repeats ?? 1)).size === 1, "unequal repeat counts within a release family");
    const p = pilot[family];
    assert(
      p && [p.minimum, p.powerPairs, p.additionalBlockers].every(natural) && Number.isFinite(p.variance) && p.variance >= 0,
      "missing pilot size",
    );
    const eligible = rows.filter((t) => t.eligible);
    assert(
      eligible.length >= p.minimum &&
        p.minimum >= Math.max(contract.minimumPairs, p.powerPairs) &&
        rows.length - eligible.length >= p.additionalBlockers,
      "too few independent pairs",
    );
    const strata = group(eligible, cell);
    const byDifficulty = group(eligible, (t) => t.difficulty);
    assert(
      Object.keys(contract.difficulty).every((k) => byDifficulty.has(k)),
      "missing difficulty",
    );
    assert(Object.keys(p.tail).length === strata.size, "pilot and comparison cells differ");
    let n = 0;
    for (const [key, tests] of strata) {
      const c = p.tail[key];
      assert(
        c &&
          [c.scenarios, c.common, c.minimum].every(natural) &&
          c.common > 0 &&
          c.common <= c.scenarios &&
          c.minimum >= Math.ceil((contract.minimumTail * c.scenarios) / c.common) &&
          tests.length >= c.minimum,
        "undersized timing cell",
      );
      n += c.scenarios;
    }
    assert(n >= 30, "insufficient independent pilot cases");
  }
  return families;
}

const blocks = (manifest) =>
  group(
    manifest.map((t, i) => ({ t, i })),
    ({ t }) => [t.family, cell(t), t.eligible, t.repeats ?? 1].join("/"),
  );
export function register(plan) {
  validate(plan);
  const order = new Array(plan.manifest.length);
  for (const rows of blocks(plan.manifest).values()) {
    // Randomize the first arm within each cell. Alternate on extra
    // repetitions to keep the balance without inflating the sample size.
    for (let i = rows.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    const first = randomInt(2);
    rows.forEach(({ t, i }, j) => {
      order[i] = Array.from({ length: t.repeats ?? 1 }, (_, k) => arms[(first + j + k) % 2]);
    });
  }
  const spec = {
    nonce: randomUUID(),
    criteria: criteria(),
    manifest: digest(plan.manifest),
    protocol: digest(plan.settings),
    builds: plan.builds,
    pilot: plan.pilot,
    order,
  };
  return { id: digest(spec), ...spec };
}

export function verify(input, registration) {
  const { id, ...spec } = registration;
  assert(hash(id) && id === digest(spec) && spec.criteria === criteria(), "registration or scoring rules changed");
  const { manifest, experiment } = input;
  assert(digest(manifest) === spec.manifest && spec.order.length === manifest.length, "case list, critical cases or eligibility changed");
  const families = validate({ manifest, settings: input.settings, builds: spec.builds, pilot: spec.pilot });
  assert(spec.protocol === digest(input.settings), "request settings changed");
  for (const rows of blocks(manifest).values()) {
    const positions = rows.map(({ t, i }) => {
      const sequence = spec.order[i];
      assert(sequence.length === (t.repeats ?? 1) && sequence.every((x, j) => arms.includes(x) && x !== sequence[j - 1]), "bad repeat order");
      return sequence[0];
    });
    assert(Math.abs(positions.filter((x) => x === arms[0]).length * 2 - positions.length) <= 1, "unbalanced schedule");
  }
  const at = new Map(manifest.map((t, i) => [t.id, i]));
  const workspaces = new Map();
  for (const arm of arms)
    for (const run of input[arm].runs) {
      const i = at.get(run.scenario),
        first = spec.order[i]?.[run.repeat ?? 0];
      assert(first && run.position === (first === arm ? 1 : 2), "actual order differs");
      assert(run.build === spec.builds[arm] && run.protocol === spec.protocol, "wrong build or protocol");
      assert(hash(run.workspace), "missing workspace pseudonym");
      const owner = workspaces.get(run.workspace),
        warm = manifest[i].cache === "warm";
      assert(!owner || (warm && owner === arm), "workspace reused across arms or cold trials");
      workspaces.set(run.workspace, warm ? arm : "cold");
    }
  for (const [family, rows] of families) {
    const config = experiment[family],
      review = config.review;
    assert(config.pool === "held-out" && config.pilotSize === spec.pilot[family].minimum, "different pool or pilot");
    const expected = coverage(rows.map((t) => ({ scenario: t.id, critical: t.critical })));
    assert(
      review?.registration === id && review.coverage === expected && review.pairs === contract.reviewPairs + rows.filter((t) => t.critical).length,
      "review does not cover this registered pool",
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [source, path] = process.argv.slice(2);
  assert(source && path, "supply a proposed plan and a new registration filename");
  const registration = register(JSON.parse(await readFile(source, "utf8")));
  await writeFile(path, JSON.stringify(registration, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(registration.id);
}
