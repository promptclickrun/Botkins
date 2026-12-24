import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { MODEL, startFixture } from "./fixture.mjs";
import { p95, readSample, summarize, unavailable } from "./metrics.mjs";

test("the smoke fixture advertises the model without a read file", async () => {
  const fixture = await startFixture();
  try {
    const models = await fetch(`${fixture.baseUrl}/models`);
    assert.equal(models.status, 200);
    assert.deepEqual((await models.json()).data.map(model => model.id), [MODEL]);
    assert.equal(fixture.modelLists, 1);
    assert.equal(fixture.invalid, 0);
  } finally {
    await fixture.close();
  }
});

test("process accounting separates engine work and does not invent counters for a lost process", () => {
  const first = readSample("21 0 100 0 0 100 1 2 3 4 5 6\n22 21 101 1 1 200 11 12 13 14 15 16\n");
  const second = readSample("21 0 100 0 0 150 3 4 5 6 7 8\n22 21 101 1 1 250 21 22 23 24 25 26\n");
  const all = summarize([first, second], true);
  assert.deepEqual(all.tree.rssBytes, { first: 300, last: 400, peak: 400 });
  assert.equal(all.tree.counters.cpuUserNs, 12);
  assert.equal(all.host.counters.readBytes, 2);
  assert.equal(all.engine.counters.idleWakeups, 10);
  const gone = readSample("21 0 100 0 0 150 3 4 5 6 7 8\n");
  assert.equal(summarize([first, gone], true).engine.counters, unavailable);
  assert.equal(summarize([first, readSample("unavailable")], true).tree, unavailable);
  assert.equal(summarize([first, second], false).engine, unavailable);
  assert.equal(p95(Array.from({ length: 20 }, (_, i) => 20 - i)), 19);
});

test("comparison refuses missing artifacts, debug and echo before launching a host", () => {
  const script = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, "--compare", ...args], { encoding: "utf8" });
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /requires a release/);
  const debug = run("--rust-bin", "target/debug/botkinsd", "--rust-revision", "a".repeat(40), "--next-engine", "opencode");
  assert.notEqual(debug.status, 0);
  assert.equal(debug.stdout, "");
  assert.match(debug.stderr, /not a debug host/);
  const echo = run("--engine", "echo");
  assert.notEqual(echo.status, 0);
  assert.equal(echo.stdout, "");
  assert.match(echo.stderr, /Invalid benchmark arguments/);
});
