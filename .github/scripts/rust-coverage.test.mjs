import assert from "node:assert/strict";
import test from "node:test";
import { compared, gaps, killed, shares, tested } from "./rust-coverage.mjs";
import { flags, parts } from "./rust-parts.mjs";

const RUN = "cargo test --locked $FLAGS";
const workflow = (run, linux = ["1/2", "2/2"]) => `jobs:
  rust-part:
    strategy:
      matrix:
        include:
${linux.map((part) => `          - { on: "Linux", os: ubuntu-latest, part: ${part} }`).join("\n")}
          - { on: "macOS", os: macos-latest, part: 1/1 }
    steps:
      - name: Build
        run: cargo build --workspace --exclude bk-a
      # A comment that names -p bk-c.
      - name: Tests
        run: ${run}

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

test("the crates of all parts count, when every system has all of its parts", () => {
  assert.deepEqual(shares(workflow(RUN)), { "ubuntu-latest": ["1/2", "2/2"], "macos-latest": ["1/1"] });
  assert.deepEqual(tested(workflow(RUN), all), all);
  assert.deepEqual(tested(workflow("node ../.github/scripts/rust-tests.mjs -- --locked $FLAGS"), all), all);
  assert.deepEqual(tested(workflow(RUN, ["1/2"]), all), parts(all, 2)[0]);
  assert.deepEqual(tested(workflow(RUN, ["1/2", "2/3"]), all).length < all.length, true);
  assert.deepEqual(tested(workflow("echo nothing"), all), []);
  assert.throws(() => tested("jobs:\n", all), /no step "Tests"/);
  assert.deepEqual(compared(workflow(RUN)), ["base", "tools"]);
});

test("a part names the features that the whole workspace gives its crates", () => {
  const metadata = {
    workspace_members: ["1", "2"],
    packages: [{ id: "1", name: "bk-a" }, { id: "2", name: "bk-b" }, { id: "3", name: "serde" }],
    resolve: { nodes: [{ id: "1", features: [] }, { id: "2", features: ["default", "gateway"] }, { id: "3", features: ["std"] }] },
  };
  assert.deepEqual(flags(["bk-a", "bk-b"], metadata), ["-p", "bk-a", "-p", "bk-b", "--features", "bk-b/default,bk-b/gateway"]);
  assert.deepEqual(flags(["bk-a"], metadata), ["-p", "bk-a"]);
});

test("every crate is in one part, and the parts are about as long", () => {
  const crates = ["bk-checkout", "bk-control", "bk-host", "bk-integration", "bk-new", ...Array.from({ length: 40 }, (_, index) => "bk-small-" + index)];
  for (const of of [1, 2, 3, 4]) {
    const made = parts(crates, of);
    assert.equal(made.length, of);
    assert.deepEqual(made.flat().sort(), [...crates].sort());
    assert.ok(made.every((part) => part.length > 0));
    // Built of nearly everything, so they are built on one computer.
    assert.equal(made.filter((part) => ["bk-host", "bk-control", "bk-integration"].some((name) => part.includes(name))).length, 1);
  }
});

test("every part of the killed hosts runs", () => {
  const whole = workflow(RUN);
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
