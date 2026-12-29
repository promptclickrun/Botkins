import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, fingerprint, joinedRuns } from "./provenance.mjs";

test("a split comparison must retain the host, terminal, native runner, external launchers and fixture identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "outcome-stamp-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { PATH: root, OUTCOMES_NATIVE_TEST: join(root, "native") };
  const file = (name) => writeFile(name, "fixture-" + name, { mode: 0o700 });
  await file(env.OUTCOMES_NATIVE_TEST);
  for (const name of ["oppi", "codex", "pi", "openclaw", "hermes"]) await file(join(root, name));
  for (const arm of ["CONTROL", "BOTKINS"]) {
    await mkdir(join(root, arm));
    for (const name of ["bk-exec", "botkins-host", "botkins"]) await file(join(root, arm, name));
    env["OUTCOMES_" + arm] = join(root, arm, "botkins-host");
  }
  const native = new Set(["timing", "reads"]);
  const take = async (...names) => {
    const records = names.map((name) => ({ name, script: native.has(name) ? "runner-pilot" : name }));
    return { ...(await capture(records, env)), records };
  };
  const all = [await take("rivals", "terminal"), await take("portable"), await take("timing"), await take("reads")];
  const combined = joinedRuns(all, native);
  assert.equal(combined.programs.oppi, await fingerprint(join(root, "oppi")));
  assert.equal(combined.programs.native, await fingerprint(env.OUTCOMES_NATIVE_TEST));
  assert(!JSON.stringify(all).includes(root), "do not copy local paths");
  for (const [index, key] of [
    [0, "candidateCLI"],
    [1, "controlExec"],
    [1, "hermes"],
    [2, "native"],
  ]) {
    const rows = structuredClone(all);
    delete rows[index].programs[key];
    assert.throws(() => joinedRuns(rows, native), /missing program/);
  }
  for (const patch of [{ system: "different" }, { cpus: combined.cpus + 1 }, { protocol: "0".repeat(64) }]) {
    const rows = structuredClone(all);
    Object.assign(rows[3], patch);
    assert.throws(() => joinedRuns(rows, native), /mixed runtime/);
  }
  await writeFile(join(root, "pi"), "new");
  assert.throws(() => joinedRuns([all[0], { ...all[1], programs: { ...all[1].programs, pi: "0".repeat(64) } }], native), /mixed program/);
  const changed = await take("portable");
  assert.throws(() => joinedRuns([all[0], changed], native), /mixed program for pi/);
  await writeFile(env.OUTCOMES_NATIVE_TEST, "replacement");
  const rerun = await take("timing");
  assert.throws(() => joinedRuns([all[0], all[3], rerun], native), /mixed program for native/);
});
