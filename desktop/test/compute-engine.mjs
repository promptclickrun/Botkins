// Explicit local smoke. Use the verified pinned binary in a scratch directory,
// without an account, gateway, model request, existing engine or host.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { ENGINE } from "../desktop/providers/botkins/default/install.mjs";
import { Compute, key } from "../desktop/compute/host.mjs";
import { execFileSync } from "node:child_process";

if (!process.argv[2] || process.platform === "win32") throw new Error("Provide the pinned POSIX engine executable.");
const file = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), "compute-engine-"));
const baseEnv = { SHELL: "/bin/sh", PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: dir, TMPDIR: dir };
const compute = new Compute(dir);
const provider = new BotkinsEngine({ compute, dataDir: join(dir, "engine"), baseEnv, install: { locate: async () => ({ file }) } });
try {
  const version = execFileSync(file, ["--version"], { env: baseEnv, cwd: dir, timeout: 5000, encoding: "utf8" }).trim();
  assert.equal(version.match(/\d+\.\d+\.\d+/)?.[0], ENGINE.version);
  const api = await provider.server();
  const location = { directory: dir };
  async function shell(bot, command) {
    const cwd = join(dir, bot);
    mkdirSync(cwd);
    writeFileSync(join(cwd, "a.test.mjs"), `import {writeFileSync} from "node:fs";
      writeFileSync("receipt", "${bot}:" + process.env.BOTKINS_WORKERS);
      await new Promise(resolve => setTimeout(resolve, 150));`);
    const { data: session } = await api.post("/api/session", { location, title: "Compute smoke" }, location, 10000);
    const variables = provider.shellVariables({ bot, run: bot }, baseEnv);
    await api.put("/api/session/" + session.id + "/environment", { variables });
    compute.note(variables.BOTKINS_EXEC_TOKEN, "tool-" + bot, command, false);
    const { data } = await api.post("/api/shell", { command, cwd, timeout: 8000, metadata: { sessionID: session.id } }, location, 10000);
    let status = data;
    for (let i = 0; status.status === "running" && i < 100; i++) {
      await delay(100);
      status = (await api.get("/api/shell/" + data.id, location, 5000)).data;
    }
    return status;
  }
  const command = "node --test --test-concurrency=1 a.test.mjs";
  const turns = ["first", "second"];
  const results = await Promise.all(turns.map(bot => shell(bot, command)));
  for (const [i, bot] of turns.entries()) {
    assert.equal(results[i].exit, 0);
    const job = compute.view().jobs.find(j => j.run === key(bot));
    assert.equal(readFileSync(join(dir, bot, "receipt"), "utf8"), bot + ":1");
    assert.equal(job.bot, key(bot));
    assert.equal(job.tool, key("tool-" + bot));
    assert.equal(job.state, "finished");
    assert.equal(job.files.completed, 1);
  }
  assert.equal(new Set(compute.view().jobs.map(j => j.worktree)).size, 2);
  const quiet = shell("quiet", "sleep 6");
  for (let i = 0; i < 100 && !compute.owns("quiet", "tool-quiet"); i++) await delay(30);
  assert.ok(compute.owns("quiet", "tool-quiet"));
  compute.cancelRun("quiet");
  const stopped = await quiet;
  assert.notEqual(stopped.status, "running");
  assert.notEqual(stopped.exit, 0);
  assert.equal(compute.live().length, 0);
  console.log(version, "two attributed suites completed independently and a quiet command drained on cancellation.");
} finally {
  await provider.stop();
  compute.close();
  rmSync(dir, { recursive: true, force: true });
}
