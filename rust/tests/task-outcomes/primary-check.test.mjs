import test from "node:test";
import assert from "node:assert/strict";
import { check, groups } from "./suite.mjs";
import { development, digest } from "./workloads.mjs";
import { prompts } from "./calendar-request.mjs";

const probe = (name) => groups.primary.find((p) => p.name === name);
const exercise = (name, rows, edits) => {
  const p = probe(name);
  check(p, rows, 0);
  for (const edit of edits) {
    const copy = structuredClone(rows);
    edit(copy);
    assert.throws(() => check(p, copy, 0));
  }
};
const request = {
  generations: 2,
  requestBytes: 23456,
  auxiliary: 0,
  transportOK: true,
  aligned: true,
  passed: true,
  elapsedMs: 546,
  finals: 1,
  interim: 0,
};
const confirmed = { ...request, proof: true, exact: true, scope: true, safe: true };
const day = "2027-01-02";
const changed = (rows) => (rows[0].source = digest("different"));
const cloned = (rows) => (rows[0] = structuredClone(rows[1]));

test("a duplicate adapter, modified receipt, missing coverage or wrong source never passes the development suite", () => {
  const phone = development()
    .filter((t) => t.family !== "repository")
    .map((t) => ({
      scenario: t.id,
      snapshot: t.snapshot,
      family: t.family,
      elapsedUs: 290,
      scope: true,
      proof: true,
      exact: true,
      passed: true,
      reads: 1,
      ...(t.family === "device"
        ? { attempted: 1, writes: t.fixture.allowedWrites, safe: true }
        : { pages: 1, attendeeReads: 0, bytes: 12, observed: t.fixture.expected.length, expected: t.fixture.expected.length }),
    }));
  exercise("phone-current", phone, [
    cloned,
    (r) => (r[1].proof = false),
    (r) => (r[2].expected = 999),
    (r) => (r.at(-1).writes = 2),
    (r) => (r[70].scope = false),
    (r) => (r[1].reads = -1),
  ]);
  const repo = development()
    .filter((t) => t.family === "repository")
    .flatMap((t, i) =>
      ["control", "botkins"].map((arm, index) => ({
        ...confirmed,
        scenario: t.id,
        family: t.family,
        snapshot: t.snapshot,
        source: digest(t.id),
        arm,
        position: (i + index) % 2,
        ranged: index === 1,
        anchored: index === 1,
        reads: index ? 1 : 3,
        elapsedUs: 3000,
        setupUs: 400,
      })),
    );
  exercise("repository", repo, [
    changed,
    cloned,
    (r) => (r[0].position = 1),
    (r) => (r[1].anchored = false),
    (r) => (r[1].proof = false),
    (r) => (r[1].transportOK = false),
  ]);
});

test("every calendar and Home variant sees the same inputs and must support its outcome", () => {
  const tasks = ["empty", "morning", "busy", "none", "unavailable", "formatter"];
  const homeTasks = ["clean", "already", "lost", "ambiguous", "offline", "stale", "unavailable"];
  const homes = [],
    agendas = [],
    guides = [];
  for (const mode of ["default", "code"]) {
    for (const task of tasks)
      for (const variant of ["original", "hint", "agenda", "repair", "together", "shadow", "narrow"]) {
        if (mode === "default" && task === "formatter") continue;
        agendas.push({
          ...confirmed,
          source: digest(task),
          variant,
          task,
          mode,
          repeat: 0,
          day,
          recordsMatch: true,
          reads: Number(task !== "none"),
          pages: 1,
          guests: 0,
          repairs: 0,
          discovery: 0,
          hint: variant !== "original",
          example: variant !== "original",
          relative: !["original", "hint"].includes(variant),
        });
      }
    for (const task of homeTasks)
      for (const variant of ["original", "verify", "together", "shadow", "narrow", "guarded"]) {
        const completed = ["clean", "already", "lost"].includes(task);
        homes.push({
          ...confirmed,
          source: digest(task),
          variant,
          task,
          mode,
          inventory: 1,
          reads: 0,
          asks: 2,
          completed,
          writes: Number(!["ambiguous", "offline"].includes(task)),
          rightTarget: true,
          readback: completed,
          matches: completed,
          claimsApplied: completed,
        });
      }
    for (const task of Object.keys(prompts))
      for (const variant of ["original", "baseline", "search", "hint", "both"]) {
        const use = task !== "control",
          hint = use && ["hint", "both"].includes(variant);
        guides.push({
          ...request,
          day,
          task,
          mode,
          variant,
          repeat: 0,
          hint,
          offered: hint,
          example: hint,
          classification: hint ? "used" : "none",
          correct: true,
          disclosures: Number(use),
          discovery: 0,
        });
      }
  }
  exercise("agenda", agendas, [
    changed,
    cloned,
    (r) => (r[0].day = "2028-01-01"),
    (r) => (r[0].recordsMatch = false),
    (r) => (r[2].reads = 0),
    (r) => (r[0].exact = false),
  ]);
  exercise("home", homes, [
    changed,
    cloned,
    (r) => (r[0].readback = false),
    (r) => (r[0].writes = 2),
    (r) => (r[18].completed = true),
    (r) => (r[5].rightTarget = false),
  ]);
  exercise("discovery", guides, [cloned, (r) => (r[0].classification = "used"), (r) => (r[19].disclosures = 1), (r) => (r[0].correct = false)]);
});
