import assert from "node:assert/strict";
import test from "node:test";
import { gaps, scenarioAreas, tested } from "./rust-coverage.mjs";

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
      - name: Rust host scenarios
        run: |
          for area in base tools; do
            node tests/parity/run.mjs --bin-ready --rust-only --area "$area"
          done
`;
const all = ["bk-a", "bk-a-more", "bk-b", "bk-c"];

test("the crates of the Tests step count, and no other step's", () => {
  assert.deepEqual(tested(workflow("cargo test --workspace --locked"), all), all);
  assert.deepEqual(tested(workflow("cargo test --workspace --exclude bk-a"), all), ["bk-a-more", "bk-b", "bk-c"]);
  assert.deepEqual(tested(workflow("cargo test $CRATES", "        env:\n          CRATES: >-\n            -p bk-a -p bk-b\n"), all), ["bk-a", "bk-b"]);
  assert.deepEqual(tested(workflow("echo nothing"), all), []);
  assert.throws(() => tested("jobs:\n", all), /no step "Tests"/);
});

test("scenario coverage requires the Rust-only runner and the selected area", () => {
  const yaml = workflow("cargo test --workspace");
  assert.deepEqual(scenarioAreas(yaml), ["base", "tools"]);
  assert.deepEqual(scenarioAreas(yaml.replace("--rust-only", "--serial")), []);
  assert.deepEqual(scenarioAreas(yaml.replace('"$area"', '"base"')), []);
  assert.deepEqual(scenarioAreas(yaml.replace("node tests/parity/run.mjs", "echo")), []);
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
