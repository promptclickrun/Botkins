import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Compute, select, capacity } from "../desktop/compute/host.mjs";
import { classify, budget } from "../desktop/compute/runner.mjs";
import { effective, sameProcess, isolation } from "../desktop/compute/system.mjs";
import { supervise } from "../desktop/compute/supervise.mjs";
import { Verification } from "../desktop/compute/verify.mjs";
import { AgentWork } from "../desktop/agent-work.mjs";

const idle = { cores: 8, runnable: 1, pressure: 0, lag: 0 };
function fixture(t, load = idle) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-compute-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => {
    const host = new Compute(dir, { sample: () => load });
    t.after(() => host.close());
    return host;
  };
  return { dir, open, host: open() };
}
async function until(check) {
  for (let i = 0; i < 160; i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail("condition did not settle");
}
const request = (bot, extra) => ({ bot, run: bot, kind: "test", ...extra });

test("affinity, hierarchical quota and contention reduce grants, with progress on tiny hosts", () => {
  assert.equal(effective(8, ["max 100000", "250000 100000"]), 2);
  assert.equal(effective(1, ["20000 100000"]), 1);
  assert.equal(capacity(idle), 7);
  for (const metric of [{ runnable: 40 }, { pressure: 95 }, { lag: 400 }])
    assert.ok(capacity({ ...idle, ...metric }) < 7);
  assert.equal(capacity({ ...idle, cores: 1, pressure: 95 }), 1);
  assert.match(isolation({ linux: true, writable: false, v2: true }), /ProtectControlGroups/);
});

test("two producer processes share one budget and queued abort cannot hold it", async t => {
  const { host, open, dir } = fixture(t);
  const second = open();
  const a = await host.acquire(request("one", { cwd: dir, prompt: "private words" }));
  const b = await second.acquire(request("two"));
  assert.ok(a.workers + b.workers <= 7);
  const stop = new AbortController();
  const c = host.acquire(request("three"), stop.signal);
  await until(() => second.view().jobs.some(j => j.state === "queued"));
  assert.equal(second.view().jobs.filter(j => j.state === "queued").length, 1);
  const agents = new AgentWork();
  await Promise.all(Array.from({ length: 48 }, () => agents.acquire({}, "turn")));
  assert.equal(agents.running.size, 48);
  agents.close();
  const light = await host.acquire({ kind: "unknown" });
  assert.equal(light.workers, 0);
  light.finish();
  stop.abort();
  await assert.rejects(c);
  a.finish(); b.finish();
  assert.doesNotMatch(JSON.stringify(host.view()), /private words|botkins-compute-/);
  assert.equal(host.view().jobs.filter(j => j.state !== "finished").length, 0);
});

test("owners rotate, interactive wins ties and age outranks a stream of fresh work", () => {
  const row = (owner, created, interactive = false) => ({ owner, created, interactive, state: "queued", kind: "test" });
  const rows = [row("a", 10), row("b", 11), row("a", 12, true)];
  assert.equal(select(rows, 15, "a").owner, "b");
  assert.equal(select(rows, 15).interactive, true);
  assert.equal(select([...rows, row("c", 50000, true)], 50001, "a").created, 10);
});

test("native argv, nested workers, unknowns and tighter explicit settings", () => {
  assert.equal(classify("cd desktop && node --import tsx --test *.ts").kind, "test");
  assert.equal(classify("echo npm test").kind, "unknown");
  assert.equal(classify("npm ci").kind, "install");
  assert.equal(classify("cargo build").kind, "build");
  assert.deepEqual(budget(["--import","tsx","--test","x"], 2), ["--test-concurrency=2","--import","tsx","--test","x"]);
  assert.deepEqual(budget(["--test","--test-concurrency=1"], 3), ["--test","--test-concurrency=1"]);
  assert.deepEqual(budget(["--test","--test-concurrency","7"], 2), ["--test","--test-concurrency","2"]);
  assert.deepEqual(budget(["file.js","--test"], 2), ["file.js","--test"]);
});

test("a PID is never an identity, dead supervisors recover after restart", async t => {
  assert.equal(sameProcess({ pid: 77, birth: "a" }, { pid: 77, birth: "b" }), false);
  assert.equal(sameProcess({ pid: 77 }, { pid: 77 }), false);
  const { host, open } = fixture(t, { ...idle, cores: 1 });
  const old = await host.acquire(request("a"));
  old.update({ supervisor: { pid: process.pid, birth: "wrong" } });
  host.close();
  const restarted = open();
  await restarted.recover();
  assert.equal(restarted.view().jobs[0].state, "cleanup uncertain");
  (await restarted.acquire(request("b"))).finish();
});

test("quiet descendants stay charged until cancellation drains the group", { skip: process.platform === "win32" }, async t => {
  const { host, dir } = fixture(t);
  const file = join(dir, "child");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const done = supervise(host, { ...request("a"), file: "/bin/sh", args: ["-c", 'sleep 12 & echo $! > child; wait'], cwd: dir, signal: controller.signal });
  await until(() => existsSync(file) && host.view().jobs[0]?.descendants >= 1);
  const pid = Number(readFileSync(file));
  assert.ok(pid > 1);
  assert.doesNotThrow(() => process.kill(pid, 0));
  controller.abort();
  await done;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  assert.equal(host.view().jobs[0].state, "finished");
});

test("an intentional background lease survives turn cancellation and is reaped", async t => {
  const { host } = fixture(t);
  const done = supervise(host, { ...request("bg"), background: true, file: process.execPath, args: ["-e", "setTimeout(()=>{}, 400)"] });
  await until(() => host.view().jobs[0]?.state === "detached");
  host.cancelRun("bg");
  assert.equal((await done).code, 0);
  assert.equal(host.view().jobs[0].state, "finished");
});

test("only immutable verification shares work, cancellation belongs to each waiter", async t => {
  const { dir } = fixture(t);
  const calls = [];
  const job = { cwd: dir, source: Buffer.from("const ok=1"), mode: "module" };
  const run = async signal => { calls.push(signal); await delay(30); return 0; };
  const stop = new AbortController();
  const pool = new Verification(run);
  const a = pool.check(job, stop.signal);
  const b = pool.check(job);
  stop.abort();
  await assert.rejects(a);
  await Promise.all([b, pool.check({ ...job, source: Buffer.from("dirty") }), pool.check({ ...job, cwd: tmpdir() })]);
  assert.equal(calls.length, 3);
  assert.ok(!calls[0].aborted);
});

test("Next server shell runs a real suite through its session environment with native flags", { skip: process.platform === "win32" }, async t => {
  const { BotkinsEngine } = await import("../desktop/providers/botkins/default/index.mjs");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { host, dir } = fixture(t);
  const provider = new BotkinsEngine({ dataDir: join(dir, "engine"), compute: host, baseEnv: { SHELL: "/bin/sh", PATH: process.env.PATH } });
  const { env } = await provider.serverEnv({ password: "fake" });
  assert.notEqual(env.SHELL, "/bin/sh");
  const session = provider.shellVariables({ run: "turn", bot: "one" }, { PATH: process.env.PATH });
  const cmd = "node --test --test-concurrency=1 a.test.mjs";
  host.note(session.BOTKINS_EXEC_TOKEN, "tool", cmd, false);
  writeFileSync(join(dir, "a.test.mjs"), 'import {writeFileSync} from "node:fs"; writeFileSync("received", JSON.stringify([process.execArgv, process.env.BOTKINS_WORKERS, process.env.BOTKINS_EXEC_TOKEN]));');
  await promisify(execFile)(env.SHELL, ["-c", cmd], { env: session, cwd: dir, timeout: 60_000 });
  const [argv, workers, token] = JSON.parse(readFileSync(join(dir, "received")));
  assert.equal(token, null);
  assert.equal(workers, "1");
  assert.ok(argv.includes("--import"));
  const job = host.view().jobs[0];
  assert.equal(job.workers, 1);
  assert.ok(job.tool && job.bot && job.run);
  assert.ok(job.root?.birth && job.root.pid === job.group);
  assert.equal(job.files.completed, 1);
  assert.equal(job.state, "finished");
  assert.doesNotMatch(JSON.stringify(job), /a.test.mjs|received|fake/);
});

test("resource reads stay on the selected computer and refuse teammates and gadgets", async () => {
  const { authorize } = await import("../desktop/link/team.mjs");
  const { remoteArgs, REMOTE_METHODS } = await import("../desktop/link/methods.mjs");
  const { routeUnifiedCall } = await import("../desktop/unified-hosts.mjs");
  assert.ok(REMOTE_METHODS.has("hostResources"));
  assert.deepEqual(remoteArgs("hostResources", []), []);
  assert.throws(() => remoteArgs("hostResources", ["other"]));
  assert.equal(authorize({ kind: "owner" }, {}, "hostResources"), "");
  assert.ok(authorize({ kind: "owner" }, {}, "hostResources", [], { gadget: true }));
  assert.ok(authorize({ kind: "member", memberId: "a" }, { members: [] }, "hostResources"));
  assert.equal(routeUnifiedCall("hostResources", [], { settingsHost: "second" }).hostId, "second");
});

test("a background child stays attributed after its shell exits", { skip: process.platform === "win32" }, async t => {
  const { host, dir } = fixture(t);
  const done = supervise(host, { ...request("daemon"), cwd: dir, background: true, file: "/bin/sh",
    args: ["-c", "(sleep 0.5; echo ok > ready) </dev/null >/dev/null 2>&1 &"] });
  await until(() => host.view().jobs[0]?.state === "detached" || host.view().jobs[0]?.state === "finished");
  host.cancelRun("daemon");
  await done;
  assert.equal(readFileSync(join(dir, "ready"), "utf8").trim(), "ok");
  assert.equal(host.view().jobs[0].state, "finished");
});

test("an explicit timeout cancels the guarded process, even without output", { skip: process.platform === "win32" }, async t => {
  const { host } = fixture(t);
  const result = await supervise(host, { ...request("limit"), timeoutMs: 100, file: "/bin/sh", args: ["-c", "sleep 4"] });
  assert.equal(result.signal, "SIGKILL");
  assert.equal(host.view().jobs[0].state, "finished");
});

test("a provider Node adapter cannot resolve itself through a different name for the data folder", { skip: process.platform === "win32" }, async t => {
  const { providerEnvironment, resolveTool } = await import("../desktop/compute/launch.mjs");
  const { dir } = fixture(t);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias, "dir");
  const realBin = dirname(process.execPath);
  const { PATH } = providerEnvironment({ dir: alias }, { PATH: realBin });
  const wrapper = PATH.split(":")[0];
  const canonical = join(dir, "compute/provider");
  assert.equal(resolveTool(`${canonical}:${realBin}`, "node", wrapper), join(realBin, "node"));
});

test("provider-owned node launches join the budget while plain probes pass through", { skip: process.platform === "win32" }, async t => {
  const { providerEnvironment } = await import("../desktop/compute/launch.mjs");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { host, dir } = fixture(t);
  const env = providerEnvironment(host, { PATH: process.env.PATH, BOTKINS_BOT_ID: "test" });
  const run = args => promisify(execFile)("node", args, { cwd: dir, env });
  assert.equal((await run(["-v"])).stdout.trim(), process.version);
  assert.equal(host.view().jobs.length, 0);
  writeFileSync(join(dir, "test.mjs"), 'if (process.env.BOTKINS_WORKERS !== "1") throw Error("missing budget");');
  await run(["--test", "--test-concurrency=1", "test.mjs"]);
  assert.equal(host.view().jobs[0].workers, 1);
  assert.equal(host.view().jobs[0].files.completed, 1);
});

test("a real second producer losing its process cannot strand its lease", async t => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { host, dir } = fixture(t, { ...idle, cores: 1 });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Compute } from "${new URL("../desktop/compute/host.mjs", import.meta.url).href}";
    const host = new Compute(process.argv[1], { sample: () => ({ cores: 1 }) });
    await host.acquire({ kind: "build" });
    process.send("held");
    setTimeout(() => {}, 5000);
  `, dir], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode == null && !child.signalCode) child.kill(); });
  await once(child, "message", { signal: AbortSignal.timeout(4000) });
  const next = host.acquire(request("other"));
  await until(() => host.view().jobs.some(j => j.state === "queued"));
  await host.recover();
  assert.equal(host.view().jobs.filter(j => j.state === "running").length, 1);
  const exit = once(child, "exit");
  child.kill();
  await exit;
  await host.recover();
  (await next).finish();
  assert.equal(host.live().length, 0);
  assert.ok(host.view().jobs.some(j => j.state === "cleanup uncertain"));
});

test("npm scripts inherit a single lease and report worker CPU without retaining paths", { skip: process.platform === "win32" }, async t => {
  const { host, dir } = fixture(t, { ...idle, cores: 1 });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test nested.test.mjs" } }));
  writeFileSync(join(dir, "nested.test.mjs"), 'if (process.env.BOTKINS_WORKERS !== "1") process.exit(1);');
  const result = await supervise(host, { command: "npm test", file: "/bin/sh", args: ["-c", "npm test"], cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, npm_config_offline: "true" } });
  assert.equal(result.code, 0);
  const { jobs } = host.view();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].files.completed, 1);
  assert.ok(jobs[0].files.cpuMs > 0 && jobs[0].cpuMs >= jobs[0].files.cpuMs);
  assert.doesNotMatch(JSON.stringify(jobs), /nested\.test/);
});

test("safe verification checks the captured bytes and forgets finished results", async t => {
  const { host, dir } = fixture(t);
  const check = source => host.verification.check({ source, cwd: dir, mode: "module" });
  assert.deepEqual(await Promise.all([check("export default 1"), check("export default 1")]), [0, 0]);
  assert.notEqual(await check("export default = ;"), 0);
  assert.equal(host.verification.pending.size, 0);
  assert.equal(host.view().jobs.length, 2);
  assert.ok(host.view().jobs.every(j => j.state === "finished" && j.workers === 0));
  assert.doesNotMatch(JSON.stringify(host.view()), /export default/);
});

test("the native fallback waits for compute only after consent and reports uncertain cleanup", async t => {
  const { BotkinsEngine, BotkinsSession } = await import("../desktop/providers/botkins/default/index.mjs");
  const { host, dir } = fixture(t, { ...idle, cores: 1 });
  const provider = new BotkinsEngine({ dataDir: join(dir, "engine"), compute: host });
  provider.nativeAdmission = true;
  const session = new BotkinsSession(provider, { sessionId: "a", folder: dir, model: {}, approval: "allow", execution: { bot: "one", run: "r" } });
  const held = await host.acquire(request("other"));
  const decisions = [];
  const reply = id => session.permissionReply({ post: async (_, body) => { decisions.push(body.decision); } }, { action: "shell", source: { id } });
  session.calls.set("a", { name: "shell", input: { command: "npm test" }, complete: true });
  await reply("a")("reject");
  assert.equal(host.live().length, 1);
  const wait = reply("a")("once");
  await until(() => host.live().some(j => j.state === "queued"));
  assert.deepEqual(decisions, ["reject"]);
  held.finish();
  await wait;
  assert.deepEqual(decisions, ["reject", "once"]);
  assert.ok(host.owns("r", "a"));
  session.onAbort();
  assert.equal(host.live().length, 0);
  assert.equal(host.view().jobs[0].state, "cleanup uncertain");
});

test("Linux accounting uses boot identity and start ticks without retaining process names", async () => {
  const { linuxRecord } = await import("../desktop/compute/system.mjs");
  const text = "75 (private ) name) R 5 45 45 0 0 0 0 0 0 0 50 25 0 0 0 0 1 0 888 512 12";
  const row = linuxRecord(text, "boot", 100, 4096);
  assert.deepEqual(row, { pid: 75, parent: 5, group: 45, birth: "boot/888", running: true, cpuMs: 750, memory: 49152 });
  assert.equal(linuxRecord(text.replace(" R ", " Z "), "boot", 100, 4096), null);
});

test("watchdog skips an owned quiet tool only and chat release keeps the compute charge", async t => {
  const { Workspace } = await import("../desktop/workspace.mjs");
  const { host } = fixture(t);
  const lease = await host.acquire(request("turn", { tool: "quiet" }));
  const task = { compute: host };
  const steps = ["quiet", "other"].map(id => ({ id, started: 1, status: "Running" }));
  const run = { id: "turn", steps };
  assert.equal(Workspace.prototype.findTimedOutStep.call(task, run, 100000, 1000).id, "other");
  host.cancelRun("turn");
  assert.ok(lease.cancelled());
  assert.equal(host.live()[0].workers, lease.workers);
  lease.finish();
  await assert.rejects(host.acquire(request("turn")), /cancelled/);
});

test("a spawned Copilot runtime gets only the private PATH addition, never a global PATH change", async t => {
  const { CopilotProvider } = await import("../desktop/providers/copilot/index.mjs");
  const { host, dir } = fixture(t);
  const before = process.env.PATH;
  const options = CopilotProvider.prototype.spawnedRuntime.call({ compute: host },
    { forSpawnedStdio: opts => opts }, dir, { path: "fixture" });
  if (process.platform !== "win32") assert.ok(options.env?.PATH.startsWith(join(dir, "compute", "provider")));
  assert.equal(process.env.PATH, before);
});
