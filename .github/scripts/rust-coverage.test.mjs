import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { listCrates } from "./rust-ci-shards.mjs";
import { compared, gaps, tested } from "./rust-coverage.mjs";

const workflow = (run, env = "") => `jobs:
  rust:
    steps:
      - name: Build
        run: cargo build --workspace --exclude bk-a
      # A comment that names -p bk-c.
      - name: Tests
        run: ${run}
${env}
  hosts:
    steps:
      - name: The same answers on both hosts
        run: |
          for area in base tools; do
            node run.mjs --area "$area" -p bk-c
          done
`;
const all = ["bk-a", "bk-a-more", "bk-b", "bk-c"];

test("the crates of the Tests step count, and no other step's", () => {
  assert.deepEqual(tested(workflow("cargo test --workspace --locked"), all), all);
  assert.deepEqual(tested(workflow("cargo test --workspace --exclude bk-a"), all), ["bk-a-more", "bk-b", "bk-c"]);
  assert.deepEqual(tested(workflow("cargo test $CRATES", "        env:\n          CRATES: >-\n            -p bk-a -p bk-b\n"), all), ["bk-a", "bk-b"]);
  assert.deepEqual(tested(workflow("echo nothing"), all), []);
  assert.throws(() => tested("jobs:\n", all), /no step "Tests"/);
  assert.deepEqual(compared(workflow("cargo test --workspace")), ["base", "tools"]);
});

test("a crate that is missing needs a reason, and a reason needs a crate that is missing", () => {
  assert.deepEqual(gaps("crate", all, all, {}), []);
  assert.deepEqual(gaps("crate", all, ["bk-a", "bk-a-more", "bk-c"], { "bk-b": "It needs a screen." }), []);
  assert.match(gaps("crate", all, ["bk-a", "bk-a-more", "bk-c"], {}).join(), /bk-b isn't run/);
  assert.match(gaps("crate", all, ["bk-a", "bk-a-more", "bk-c"], { "bk-b": " " }).join(), /bk-b isn't run/);
  assert.match(gaps("crate", all, all, { "bk-b": "It needs a screen." }).join(), /bk-b runs/);
  assert.match(gaps("crate", all, all, { "bk-gone": "It is slow." }).join(), /no such crate/);
  assert.match(gaps("area", ["base"], ["base", "gone"], {}).join(), /gone, which doesn't exist/);
});

// Catch a change that accidentally removes one CI shard or replaces the planner with a partial list.
test("the actual shard matrix and planner must cover the entire workspace", () => {
  const actual = readFileSync(new URL("../workflows/rust.yml", import.meta.url), "utf8");
  const names = listCrates();
  assert.deepEqual(tested(actual, names).sort(), names);
  assert.deepEqual(tested(actual.replace("shard: [1, 2]", "shard: [1]"), names), []);
  assert.deepEqual(tested(actual.replace("rust-ci-shards.mjs", "other.mjs"), names), []);
});
