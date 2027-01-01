import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { listCrates, planShards } from "./rust-ci-shards.mjs";
import { impact, metadata, compare } from "./rust-impact.mjs";

const graph = metadata();
const names = listCrates();
const files = (...paths) => paths.map(path => ["M", "rust/crates/" + path]);
const mac = files("bk-computer/src/computer.rs", "bk-computer/tests/mac_secrets.rs");

test("the Mac password fix (#1539) keeps native consumers, golden and fault tests across OSes", () => {
  const plan = impact(mac, graph);
  assert.equal(plan.full, false);
  for (const name of ["bk-computer", "bk-node", "bk-bundles", "bk-host", "bk-integration", "bk-methods", "bk-base", "bk-ipc", "bk-gate"])
    assert.ok(plan.crates.includes(name), name);
  assert.ok(plan.crates.length < names.length);
  for (const os of ["Linux", "macOS", "Windows"]) {
    const shards = planShards(names, os).map(s => s.filter(n => plan.crates.includes(n)));
    assert.ok(shards.every(s => s.length));
    assert.deepEqual(shards.flat().sort(), plan.crates.filter(n => os !== "Windows" || n !== "bk-cli"));
  }
});

test("file listing (#1608) and a conditional, renamed dev dependency propagate even through cycles", () => {
  const edits = [...files("bk-cards/src/artifacts.rs", "bk-cards/src/install.rs", "bk-cards/tests/pages.rs", "bk-pages/src/versions.rs"),
    ["A", "rust/crates/bk-cards/tests/listing.rs"]];
  const copy = structuredClone(graph);
  const pkg = name => copy.packages.find(p => p.name === name);
  pkg("bk-browser").dependencies.push({name: "bk-pages", path: dirname(pkg("bk-pages").manifest_path),
    kind: "dev", target: "cfg(windows)", rename: "pages"});
  const plan = impact(edits, copy);
  assert.equal(plan.full, false);
  for (const name of ["bk-pages", "bk-cards", "bk-browser", "bk-checkout", "bk-control"]) assert.ok(plan.crates.includes(name), name);
  assert.deepEqual(impact(edits.reverse(), copy), plan);
});

test("partial or missing inputs never produce a narrow or empty green plan", () => {
  const bad = structuredClone(graph);
  bad.packages.pop();
  for (const plan of [impact([], graph), impact(mac, null), impact(mac, bad),
    ...["D", "R100", "T", "U"].map(status => impact([[status, mac[0][1]]], graph)),
    ...["rust/Cargo.lock", "rust/Cargo.toml", ".cargo/config.toml", "rust/crates/bk-browser/build.rs",
      "rust/crates/bk-computer/src/config.rs", "rust/crates/bk-pages/src/generated/foo.rs",
      "rust/crates/bk-pages/tests/golden/cases.json", "rust/crates/bk-base/src/js.rs", "rust/crates/bk-unknown/src/lib.rs",
      "contracts/dock-v1.json", ".github/scripts/rust-impact.mjs", "rust/crates/bk-computer/tests/common/mod.rs",
      "rust/crates/bk-pages/src/../foo.rs"].map(path => impact([...mac, ["M", path]], graph))]) {
    assert.equal(plan.full, true, plan.reason);
    assert.deepEqual(plan.crates, names);
  }
});

test("a red full shard identifies missed cases and never treats unknown failures as agreement", () => {
  const plan = impact(mac, graph);
  const fail = crate => "error: test failed, to rerun pass `-p " + crate + " --test edge`";
  assert.match(compare(plan, "failure", fail("bk-gate")), /selected.*bk-gate/);
  assert.match(compare(plan, "failure", fail("bk-gate") + "\n" + fail("bk-browser")), /missed.*bk-browser/);
  assert.match(compare(plan, "failure", "link failed"), /inconclusive/);
});

test("the proposed plan never feeds the test command, promotion or a cache writer", () => {
  const workflow = readFileSync(new URL("../workflows/rust.yml", import.meta.url), "utf8");
  const matrix = workflow.split("\n  rust:\n")[1].split("\n  hosts:\n")[0];
  assert.match(matrix, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.match(matrix, /shard: \[1, 2\]/);
  assert.match(matrix, /set -o pipefail[^]*cargo test --locked --no-fail-fast[^]*rust-impact\.mjs/);
  assert.doesNotMatch(matrix.split("cargo test --locked")[0], /rust-impact|inputs\.legacy_reference/);
  assert.match(matrix, /github.event_name == 'schedule' && github.ref == 'refs\/heads\/main' && matrix.shard == 1[^]*mv target\/debug\/build\/bk-\*[^]*if: steps.separate.outcome == 'success'\n +uses: actions\/cache\/save/);
  assert.match(workflow, /AT=4 node tests\/parity\/once-killed\.mjs --bin-ready/);
});
