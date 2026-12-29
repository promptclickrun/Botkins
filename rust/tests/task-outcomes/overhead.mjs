// Opt-in, Linux-only process clock experiment. Each observation is a fresh
// project. Only the disposable paired hosts are observed. Timings leave
// out fixture generation, onboarding, page setup and trace file parsing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runHost } from "./botkins.mjs";
import { repository, fixture, effort, model } from "./fixture.mjs";
import { fingerprint } from "./suite.mjs";
import { timeline } from "./warm.mjs";
import { overhead } from "./overhead-report.mjs";
import spec from "./overhead.json" with { type: "json" };

const { values } = parseArgs({ options: { smoke: { type: "boolean" }, report: { type: "string" } } });
const smoke = !!values.smoke;
const print = (row) => console.log(JSON.stringify(row));

function attachClock(session, executable) {
  // startRust only has identities for its own root. Recheck them at
  // the end so a role restart invalidates the block.
  const roles = () => spec.roles.map((role) => session.host.pid(role));
  let ids;
  session.cpuClock = () => {
    if (!ids) {
      ids = roles();
      assert(ids.every((pid) => Number.isSafeInteger(pid) && pid > 0) && new Set(ids).size === ids.length, "missing isolated host role");
    }
    const reading = execFileSync(executable, ids.map(String), { encoding: "utf8" }).trim().split("\n").map(Number);
    assert(reading.length === ids.length && reading.every((n) => Number.isSafeInteger(n) && n >= 0));
    return reading;
  };
  session.stable = () => assert.deepEqual(roles(), ids, "host roles changed during collection");
  return session;
}

async function turn(dir, session, label) {
  const { arm, seed } = label;
  const folder = join(dir, arm, String(seed));
  await mkdir(folder, { recursive: true });
  const job = await repository(folder, spec.source, seed);
  job.switches = arm === "trace" ? "trace" : "";
  const server = await fixture(job, false, session);
  const result = await runHost("botkins", job, server, false, session);
  const { timing, cpu } = session;
  const main = server.requests.filter((r) => r.main);
  const trace = result.trace;
  const aligned = main.length > 0 && main.every((r) => r.model === model && r.effort === effort && r.wire === "chat");
  const exact =
    result.text === job.proofs.join("\n") && job.proofs.every((proof) => server.seen.has(proof)) && !server.error && !result.code && !result.timedOut;
  const checked = !trace
    ? null
    : trace.attempts === 2 &&
      trace.accepted === 2 &&
      trace.tools === 1 &&
      trace.unfinished === 0 &&
      trace.accounting.attempts === 2 &&
      trace.accounting.workers === 0 &&
      trace.segments.length === 1 &&
      trace.segments[0].final === true &&
      !!trace.hostCommitUs;
  print({
    ...label,
    snapshot: job.snapshot,
    aligned,
    exact,
    checked,
    finals: result.finals,
    interim: result.interim,
    reads: main.filter((r) => r.action === "read").length,
    calls: main.filter((r) => r.action).length,
    results: main.at(-1)?.results ?? null,
    requests: main.length,
    auxiliary: server.requests.length - main.length,
    timing,
    cpu,
  });
}

async function block(dir, exe, program, block) {
  const sessions = new Map(spec.variant.map((arm) => [arm, attachClock({ project: timeline() }, exe)]));
  try {
    for (let index = 0; index < spec.primePairs + (smoke ? 1 : spec.pairsPerBlock); index++) {
      const seed = spec.firstSeed + block * (spec.pairsPerBlock + spec.primePairs) + index;
      for (let position = 0; position < 2; position++) {
        const arm = spec.variant[(block + index + position) % 2];
        await turn(dir, sessions.get(arm), { smoke, program, block, index, position, arm, seed, prime: index < spec.primePairs });
      }
    }
    // No requests or sampling during the comparison window.
    await wait(smoke ? 250 : 1500);
    const idle = [...sessions].map(([arm, session]) => ({
      arm,
      session,
      count: session.server.requests.length,
      start: session.cpuClock(),
      at: performance.now(),
    }));
    await wait(1000 * (smoke ? 1 : spec.idleSeconds));
    const rows = idle.map(({ arm, session, count, start, at }) => {
      const cpu = session.cpuClock().map((ns, i) => ns - start[i]);
      return {
        smoke,
        program,
        block,
        arm,
        idleUs: Math.round(1000 * (performance.now() - at)),
        cpu,
        requests: session.server.requests.length - count,
      };
    });
    for (const session of sessions.values()) session.stable();
    rows.forEach(print);
  } finally {
    await Promise.all(
      [...sessions.values()].map(async (session) => {
        session.phone?.client.stop();
        try {
          await session.host?.stop();
        } finally {
          session.server?.close();
        }
      }),
    );
  }
}

if (values.report) {
  const rows = (await readFile(values.report, "utf8")).trim().split("\n").map(JSON.parse);
  console.log(JSON.stringify(overhead(rows), null, 2));
} else {
  assert(process.platform === "linux" && process.env.OUTCOMES_BOTKINS, "Use Linux and set OUTCOMES_BOTKINS to the built host");
  assert(!process.env.OUTCOMES_REFERENCE && !process.env.KEEP);
  const dir = await mkdtemp(join(tmpdir(), "botkins-cpu-"));
  const exe = join(dir, "cpu-clock");
  try {
    const program = await fingerprint(process.env.OUTCOMES_BOTKINS);
    execFileSync("cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-pedantic",
      "-O2",
      fileURLToPath(new URL("cpu-clock.c", import.meta.url)),
      "-o",
      exe,
    ]);
    for (let i = 0; i < (smoke ? 1 : spec.blocks); i++) await block(dir, exe, program, i);
    assert.equal(await fingerprint(process.env.OUTCOMES_BOTKINS), program);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
