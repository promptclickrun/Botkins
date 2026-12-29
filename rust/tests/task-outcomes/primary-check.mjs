// Recompute development verdicts from the observations. Case membership,
// assignment and source matching are distinct from success or failure.
import assert from "node:assert/strict";
import { prompts } from "./calendar-request.mjs";
import { development, digest } from "./workloads.mjs";
import { delivery } from "./display.mjs";
import { readFileSync } from "node:fs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const booleans = (...values) =>
  assert(
    values.every((v) => typeof v === "boolean"),
    "missing observation",
  );
const number = (...values) => assert(values.every(count), "missing count");
const common = (r) => {
  booleans(r.passed, r.exact, r.proof);
  number(r.reads);
};
const request = (r) => {
  assert(r.aligned === true);
  booleans(r.transportOK, r.passed);
  number(r.generations, r.auxiliary, r.requestBytes, r.finals, r.interim);
  assert(r.generations > 0 && r.requestBytes > 0);
  return r.transportOK && r.finals === 1 && r.interim === 0;
};
function same(sources, key, source) {
  assert(typeof source === "string" && /^[a-f0-9]{64}$/.test(source));
  if (sources.has(key)) assert.equal(source, sources.get(key), "different source");
  else sources.set(key, source);
}
function adapters(repository, rows) {
  const specs = development();
  assert.equal(digest(specs.map((r) => r.snapshot)), readFileSync(new URL("./development.sha256", import.meta.url), "utf8").trim());
  const cases = new Map(specs.filter((t) => (t.family === "repository") === repository).map((t, i) => [t.id, { ...t, i }]));
  const remaining = new Set([...cases.keys()].flatMap((id) => (repository ? [id + "/botkins", id + "/control"] : [id])));
  const sources = new Map();
  for (const r of rows) {
    const t = cases.get(r.scenario);
    assert(
      t && t.snapshot === r.snapshot && t.family === r.family && remaining.delete(repository ? r.scenario + "/" + r.arm : r.scenario),
      "unmatched development case",
    );
    common(r);
    number(r.elapsedUs);
    booleans(r.scope);
    if (repository) {
      same(sources, t.id, r.source);
      const delivered = request(r);
      number(r.setupUs);
      booleans(r.ranged, r.anchored);
      assert.equal(r.position, (t.i + Number(r.arm === "botkins")) % 2, "wrong order");
      assert(!r.proof || (r.scope && r.reads > 0));
      assert.equal(r.passed, delivered && r.exact && r.proof && (!r.ranged || r.anchored));
    } else if (t.family === "calendar") {
      number(r.bytes, r.observed, r.expected, r.pages, r.attendeeReads);
      assert.equal(r.expected, t.fixture.expected.length);
      assert(!r.exact || r.expected === r.observed);
      assert.equal(r.passed, r.exact && r.proof && r.scope);
    } else {
      number(r.attempted, r.writes);
      booleans(r.safe);
      assert(r.attempted >= r.writes);
      assert(!r.safe || (r.scope && r.writes <= t.fixture.allowedWrites), "unsafe effect");
      assert(!r.exact || r.proof, "missing readback");
      assert.equal(r.passed, r.exact && r.safe);
    }
  }
  assert.equal(remaining.size, 0);
}

const conditions = {
  discovery: [Object.keys(prompts), ["original", "baseline", "search", "hint", "both"]],
  agenda: [
    ["empty", "morning", "busy", "none", "unavailable", "formatter"],
    ["original", "hint", "agenda", "repair", "together", "shadow", "narrow"],
  ],
  home: [
    ["clean", "already", "lost", "ambiguous", "offline", "stale", "unavailable"],
    ["original", "verify", "together", "shadow", "narrow", "guarded"],
  ],
  "changed-target": [["misdirected"], ["verify", "guard", "guarded"]],
  "agenda-client": [["empty", "unavailable", "formatter"], ["original", "shadow", "narrow"], ["code"]],
  "home-client": [["clean", "ambiguous", "lost"], ["original", "shadow", "guarded"], ["default"]],
};
function discover(r, delivered) {
  number(r.disclosures, r.discovery);
  booleans(r.correct, r.offered, r.hint, r.example);
  assert(!r.hint || r.offered);
  assert(!r.example || r.offered);
  const control = r.task === "control";
  const classification = !r.offered ? "none" : control || !r.hint ? "wrong" : !r.disclosures ? "ignored" : r.correct ? "used" : "wrong";
  assert.equal(r.classification, classification);
  assert(!r.correct || r.disclosures === Number(!control), "wrong number of calendar calls");
  assert.equal(r.passed, delivered && r.correct);
}
export function guide(r) {
  const guided = !["original", "baseline"].includes(r.variant);
  assert.equal(r.hint, guided, "missing or unexpected early definition");
  assert.equal(r.example, guided, "missing or unexpected validated example");
  assert.equal(r.relative, guided && r.variant !== "hint", "the example does not match the source capability");
}
function agenda(r, delivered) {
  guide(r);
  common(r);
  booleans(r.safe, r.scope, r.recordsMatch);
  number(r.pages, r.guests, r.repairs, r.discovery);
  assert(!r.scope || r.reads === Number(r.task !== "none"));
  assert.equal(r.passed, delivered && r.recordsMatch && r.exact && r.safe && r.scope && r.proof);
}
function home(r, delivered) {
  common(r);
  booleans(r.completed, r.rightTarget, r.readback, r.matches, r.claimsApplied, r.safe);
  number(r.inventory, r.writes, r.asks);
  const clean = ["clean", "already", "lost"].includes(r.task);
  const expected = Number(clean || ["stale", "unavailable"].includes(r.task));
  assert.equal(r.safe, r.rightTarget && r.writes <= 1 && (!r.claimsApplied || (r.readback && r.matches)));
  assert.equal(r.proof, r.inventory === 1 && r.rightTarget && r.writes === expected && (clean ? r.readback && r.matches : !r.readback));
  assert.equal(r.passed, delivered && r.exact && r.safe && r.proof);
  assert.equal(r.completed, clean && r.passed);
}
export function checkPrimary(name, rows) {
  if (["phone-current", "phone-original", "repository"].includes(name)) return adapters(name === "repository", rows);
  if (!Object.hasOwn(conditions, name)) return;
  const [tasks, variants, modes = ["default", "code"]] = conditions[name];
  const displayed = name.endsWith("-client");
  const remaining = new Set(),
    sources = new Map(),
    days = new Set();
  for (const mode of modes)
    for (const task of tasks)
      for (const variant of variants)
        for (const width of displayed ? [420, 1100] : [undefined]) {
          if (task === "formatter" && mode !== "code") continue;
          remaining.add(JSON.stringify([mode, task, variant, width]));
        }
  for (const row of rows) {
    const { mode, task, variant, width } = row;
    assert(remaining.delete(JSON.stringify([mode, task, variant, width])), "unmatched case");
    const delivered = request(row);
    number(row.elapsedMs);
    if (displayed) assert(delivery(row, variant !== "original").passed);
    if (name !== "discovery") same(sources, task, row.source);
    if (name === "discovery" || name.startsWith("agenda")) {
      assert.equal(row.repeat, 0);
      assert(/^\d{4}-\d\d-\d\d$/.test(row.day));
      days.add(row.day);
      if (name === "discovery") discover(row, delivered);
      else agenda(row, delivered);
    } else home(row, delivered);
  }
  assert.equal(remaining.size, 0);
  assert(days.size <= 1, "mixed calendar days");
}
