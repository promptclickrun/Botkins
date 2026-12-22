// Reuse the real parity client and hosts inside the same sandbox as the benchmark.
// An inventory is a diagnostic on the supplied build. It never publishes timings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { buildMacTools, isolatedEnv, privateArtifact, sandboxProfile } from "./bench/macos.mjs";
import { jsMethods, methodCoverage, releaseMethods } from "./bench/release.mjs";
import { isolatedHost } from "./host.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const [program, copy, ...args] = process.argv.slice(2);
const area = args[0] === "--area" ? args.splice(0, 2)[1] : "turns";
assert.ok(["turns", "spaces-routines"].includes(area), "Unknown integration area");
const [selection, ...rest] = args;
assert.ok(process.platform === "darwin" && program && copy && !rest.length,
  "Use macOS and node paired.mjs /path/to/debug/botkins-host /path/to/opencode [--inventory | [--area turns|spaces-routines] [scenario name]]");
const bin = realpathSync(program), engine = realpathSync(copy);
assert.ok(!privateArtifact(bin) && !privateArtifact(engine));
const target = dirname(dirname(bin));
assert.equal(bin, join(target, "debug", "botkins-host"));
const inventory = selection === "--inventory";
if (!inventory && selection) {
  const scenarios = (await import(`../parity/scenarios/${area}.mjs`)).default;
  assert.ok(scenarios.some(s => s.name === selection), "Unknown " + area + " scenario");
}
const root = mkdtempSync("/private/tmp/bk-astra-pair-");
try {
  const env = { ...isolatedEnv(root), CARGO_TARGET_DIR: target, BOTKINS_TEST_ENGINE: engine };
  const { bind } = buildMacTools(root, env);
  const args = inventory ? ["--input-type=module", "--eval", `
    import { startJs } from "./rust/tests/parity/lib.mjs";
    const host = await startJs();
    try { console.log(JSON.stringify(await host.handlers())); } finally { await host.stop(); }
  `] : ["rust/tests/parity/run.mjs", "--bin-ready", "--serial", "--area", area, ...(selection ? ["--only", selection] : [])];
  const profile = sandboxProfile(root, repo, [bin, engine]);
  const child = spawnSync("/usr/bin/sandbox-exec", [
    "-p", profile, "/usr/bin/env",
    "DYLD_INSERT_LIBRARIES=" + bind, "NODE_OPTIONS=--import=" + new URL("./bench/js-transport.mjs", import.meta.url).href,
    process.execPath, ...args,
  ], { cwd: repo, env, stdio: ["ignore", inventory ? "pipe" : "inherit", "inherit"], encoding: "utf8" });
  // If the client dies during pairing, stop only the hosts this invocation
  // made, before removing their private control sockets.
  if (child.status !== 0) {
    for (const entry of readdirSync(env.TMPDIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^bk-rs-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const home = join(env.TMPDIR, entry.name);
      const boot = join(home, "run", "boot");
      if (!existsSync(boot)) continue;
      spawnSync("/usr/bin/sandbox-exec", ["-p", profile, bin, "--root", home, "stop"],
        { cwd: home, env, timeout: 10_000, stdio: "ignore" });
      const until = performance.now() + 10_000;
      while (existsSync(boot) && performance.now() < until) await sleep(100);
      if (existsSync(boot)) throw new Error("A test host did not acknowledge shutdown.");
    }
  }
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
  if (inventory && child.status === 0) {
    const js = jsMethods(JSON.parse(child.stdout));
    const own = mkdtempSync("/private/tmp/bk-astra-methods-");
    try {
      const host = isolatedHost(own, bin, engine);
      try {
        await host.start();
        const rust = releaseMethods(await host.ctl("methods"));
        const { missing, dropped } = methodCoverage(js, rust);
        console.log(JSON.stringify({ js: js.length, rust: rust.length, missing, dropped,
          reason: dropped.length ? "These package operations extend only the retired Pi harness. The Rust host uses Next." : undefined }));
        if (missing.length) process.exitCode = 1;
      } finally { await host.stop(); }
    } finally { rmSync(own, { recursive: true, force: true }); }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
