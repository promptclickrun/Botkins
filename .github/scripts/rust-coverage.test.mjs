import assert from "node:assert/strict";
import test from "node:test";
import { compared, gaps, killed, tested } from "./rust-coverage.mjs";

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
    strategy:
      matrix:
        include:
          - { part: "answers 1", areas: "base" }
          - { part: "answers 2", areas: "tools" }
          - { part: "killed 1", kills: 1/2 }
          - { part: "killed 2", kills: 2/2 }
    steps:
      - name: The same answers on both hosts
        run: |
          for area in $AREAS; do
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

test("every part of the killed hosts runs", () => {
  const whole = workflow("cargo test --workspace");
  assert.deepEqual(killed(whole), []);
  assert.match(killed(whole.replace("kills: 2/2", "kills: 1/2")).join(), /1\/2, 1\/2/);
  assert.match(killed(whole.replace(/.*kills: 2\/2.*\n/, "")).join(), /don't make a whole/);
  assert.match(killed("").join(), /none/);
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
