import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { render } from "./scorecard.mjs";
import { matrix, tables } from "./scorecard/tables.mjs";
import { plan, report } from "./transfer.mjs";

const programs = ["control", "trial"];

test("public conversations use the same two builds and keep split responses separate from single messages and markers", async () => {
  const { continuity } = await import("./scorecard/tables.mjs");
  const ids = { candidate: "c".repeat(64), control: "d".repeat(64) };
  const replay = report(
    plan().map((row) => {
      const step = {
        parts: 1,
        completed: true,
        currentRequest: true,
        live: true,
        saved: true,
        mobile: true,
        desktop: true,
        main: 1,
        auxiliary: 0,
        results: 0,
        bytes: 512,
      };
      const fails = row.arm === "original" && row.mode === "multipart" && row.id === 101;
      return {
        ...row,
        program: row.arm === "original" ? ids.control : ids.candidate,
        scripts: "e".repeat(64),
        prompts: 0,
        steps: [
          { ...step, parts: fails ? 2 : 1, mobile: !fails },
          { ...step, priorRequest: true, priorReply: true },
        ],
      };
    }),
  );
  const { table } = continuity(ids, replay);
  assert.equal(table.length, 9);
  assert.equal(table.filter((row) => row[1] === "50/50").length, 3);
  assert.equal(table.filter((row) => row[1] === "30/30").length, 5);
  assert.deepEqual(table.find((row) => row[1] === "29/30").slice(2), ["30/30", "29/30", 1, 0, 0, 0, "1,024"]);
  assert.throws(() => continuity({ ...ids, candidate: "f".repeat(64) }, replay), /different conversation build/);
});
const tasks = ["brief", "irregular"];
const sample = programs.flatMap((harness) =>
  tasks.flatMap((task) =>
    [2, 1, 0].map((repeat) => ({
      harness,
      task,
      repeat,
      totalMs: (task === "brief" ? 200 : 2) + repeat * 2,
      bytes: repeat + 1,
      outcome: task === "brief" || (harness === "trial" && repeat === 1) ? "verified" : "missing-evidence",
    })),
  ),
);
const make = (metric, data = sample) => matrix("File retrieval", data, tasks, programs, metric, "Note", []);
test("the same observations feed totals and ordered marks even after arm rotation", () => {
  const grid = make("results");
  assert.deepEqual(
    grid.table.map((r) => r[1]),
    ["3/6", "4/6"],
  );
  assert.deepEqual(
    grid.table[1][3].map((t) => t.pass),
    [false, true, false],
  );
  assert.equal(grid.selected, 1);
  assert.throws(() => make("results", sample.slice(1)));
  assert.throws(() => make("results", [sample[1], ...sample.slice(1)]));
});
test("speed compares common successful tasks only, body size retains failures, blockers stay separate", () => {
  const speeds = make("totalMs");
  assert.equal(speeds.table[0][1], "202.0");
  assert.equal(speeds.table[1][1], "202.0");
  assert.equal(speeds.table[0][3], "—");
  assert.equal(speeds.table[1][3], "4.0");
  assert.equal(make("bytes").table[0][3], "2");
  const blocked = sample.map((r) => ({ ...r, outcome: "handled" }));
  assert.equal(make("results", blocked).table[1][1], "0/6");
  assert.equal(matrix("Stop", blocked, tasks, programs, "results", "", [], true).table[1][1], "6/6");
});
test("never combine measurements from different programs or fixtures", () => {
  const identity = { protocol: "a", programs: { control: "1", candidate: "2" } };
  for (const alternative of [
    { ...identity, protocol: "b" },
    { ...identity, programs: { ...identity.programs, control: "3" } },
  ]) {
    assert.throws(() => tables({}, { identity }, { identity: alternative }), /different/);
  }
});
test("offline report includes the licensed typeface, inert JSON and a digest of only its viewer", async () => {
  const tricky = { key: "</script><script>alert('test')</script>&{{code}}$1" };
  const html = await render(tricky);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  assert.deepEqual(JSON.parse(scripts[0][1]), tricky);
  const hash = createHash("sha256").update(scripts[1][1]).digest("base64");
  assert(html.includes("script-src 'sha256-" + hash + "'"));
  assert(html.includes("SIL OPEN FONT LICENSE") && html.includes("default-src 'none'"));
  assert(!/<script\s+src|<link\s+rel/.test(html));
});

test("delivery and effort stay separate from a correct answer, with no combining screen widths", async () => {
  const { reading } = await import("./scorecard/tables.mjs");
  const result = {
    trials: 4,
    passed: 1,
    visible: 3,
    focused: 2,
    overhead: { alerts: 1 },
    duplicates: 1,
    overflow: 0,
    painted: { elapsedUs: 1012345 },
  };
  const series = { "control/420": result, "botkins/1100": { ...result, passed: 3, painted: { elapsedUs: null } } };
  const summary = reading({ clients: { client: { byArm: series } }, multipart: {} });
  assert.equal(summary.table.length, 2);
  assert.deepEqual(summary.table[0].slice(1), ["3/4", "1/4", "2/4", 1, 1, 0, "1012.3"]);
  assert.deepEqual(summary.table[1].slice(1), ["3/4", "3/4", "2/4", 1, 1, 0, "—"]);
  assert.throws(() => reading({ clients: { client: { byArm: { "control/420": { ...result, duplicates: undefined } } } }, multipart: {} }));
});

test("leave out each file shape without changing the frozen comparison or adding follow-up searches", async () => {
  const { fileMix } = await import("./scorecard/tables.mjs");
  const { default: study } = await import("./comparison.json", { with: { type: "json" } });
  const rows = [];
  for (const harness of ["control", "botkins", "trial", "oppi", "pi", "hermes", "codex", "openclaw"]) {
    for (const task of [...study.schedule, "search"])
      for (let repeat = 0; repeat < 3; repeat++) {
        const ok = harness === "trial" ? ["wide", "repeated", "search"].includes(task) : task === "brief" || task === "search";
        rows.push({ harness, task, repeat, outcome: ok ? "verified" : "unavailable" });
      }
  }
  const { table } = fileMix(rows);
  assert.deepEqual(table[0].slice(1), ["3/21", "0/12", "3/15", "3/15"]);
  assert.deepEqual(table[2].slice(1), ["6/21", "6/12", "0/15", "6/15"]);
  assert.throws(() => fileMix(rows.slice(1)));
  assert.throws(() => fileMix([...rows, rows[0]]));
});
