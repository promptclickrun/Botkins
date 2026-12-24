import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ALONE, programs, run, runAll, sideBySide } from "./rust-tests.mjs";

const artifact = (more) => ({ reason: "compiler-artifact", manifest_path: "/r/crates/bk-a/Cargo.toml", profile: { test: true }, executable: "/t/a-1", target: { name: "bk_a", kind: ["lib"] }, ...more });

test("only cargo's test programs are run, each in its crate's folder", () => {
  const found = programs([
    artifact(),
    artifact({ executable: "/t/b-1", target: { name: "golden", kind: ["test"] } }),
    artifact({ executable: null }),
    artifact({ profile: { test: false } }),
    { reason: "build-finished", success: true },
  ]);
  assert.deepEqual(found, [
    { name: "bk-a bk_a", crate: "bk-a", file: "/t/a-1", folder: "/r/crates/bk-a" },
    { name: "bk-a tests/golden", crate: "bk-a", file: "/t/b-1", folder: "/r/crates/bk-a" },
  ]);
  assert.ok(ALONE.includes("bk-checkout"));
});

test("as many as are allowed run at a time, and all of them run", async () => {
  let now = 0, most = 0;
  const results = await sideBySide([1, 2, 3, 4, 5, 6, 7], 3, async (one) => {
    most = Math.max(most, ++now);
    await new Promise((done) => setTimeout(done, 5));
    now--;
    return one;
  });
  assert.equal(most, 3);
  assert.deepEqual(results.sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test("what fails beside others counts as it does by itself, and nothing else is run twice", async () => {
  const calls = [];
  const start = async (one, { beside = false }) => (calls.push(one.name + (beside ? " beside" : " alone")), { name: one.name, ok: one.name === "good" || one.name === "chrome" || (one.name === "unsteady" && !beside) });
  const list = [{ name: "good", crate: "bk-a" }, { name: "unsteady", crate: "bk-a" }, { name: "broken", crate: "bk-a" }, { name: "chrome", crate: "bk-checkout" }];
  const results = Object.fromEntries((await runAll(list, 2, start)).map((one) => [one.name, one.ok]));
  assert.deepEqual(results, { good: true, unsteady: true, broken: false, chrome: true });
  assert.deepEqual(calls.sort(), ["broken alone", "broken beside", "chrome alone", "good beside", "unsteady alone", "unsteady beside"]);
  calls.length = 0;
  assert.equal((await runAll(list, 1, start)).length, 4);
  assert.equal(calls.length, 4);
});

test("a program that fails, hangs or can't be started is a failure, and what it said is shown", { skip: process.platform === "win32" }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "rust-tests-"));
  const program = (name, text) => {
    const file = join(folder, name);
    writeFileSync(file, "#!/bin/sh\n" + text + "\n");
    chmodSync(file, 0o755);
    return { name, crate: "bk-a", file, folder };
  };
  const said = [], options = { limit: 700, say: (text) => said.push(text) };
  try {
    const good = await run(program("good", "echo 'test result: ok. 12 passed; 0 failed; 0 ignored'; pwd"), options);
    assert.deepEqual([good.ok, good.passed], [true, 12]);
    assert.equal((await run(program("bad", "echo broken here; exit 101"), options)).ok, false);
    assert.match(said.at(-1), /::error::bad failed\nbroken here\n\nEnded with 101\./);
    assert.equal((await run(program("hung", "echo waiting; exec sleep 30"), options)).ok, false);
    assert.match(said.at(-1), /waiting\n\nIt hung/);
    assert.equal((await run({ name: "gone", crate: "bk-a", file: join(folder, "gone"), folder }, options)).ok, false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
